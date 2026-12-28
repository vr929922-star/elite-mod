from __future__ import annotations

import html
import time
from collections import defaultdict, deque
from pathlib import Path
from aiogram import F, Router
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command
from aiogram.types import (
    CallbackQuery,
    FSInputFile,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    Message,
)
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from config import get_settings
from database.repositories import GuardianRepository
from modules.summary.service import ChatSummaryService, SummaryAIError, SummaryEntry
from utils.auto_delete import schedule_auto_delete

router = Router(name="commands")

START_BANNER_PATH = Path(__file__).resolve().parent.parent / "assets" / "start_banner.mp4"
_START_BANNER_FILE_ID: str | None = None
_CACHED_BOT_USERNAME: str | None = None

# Lightweight per-group message buffer for /summary (keeps last 200 messages in RAM)
SUMMARY_BUFFERS: dict[int, deque[SummaryEntry]] = defaultdict(lambda: deque(maxlen=200))
USER_LAST_SEEN: dict[tuple[int, int], float] = {}
_summary_svc = ChatSummaryService()


def record_summary_message(group_id: int, user_id: int, sender_name: str, text: str) -> None:
    now = time.time()
    SUMMARY_BUFFERS[group_id].append(SummaryEntry(sender_name=sender_name, text=text, timestamp=now))
    USER_LAST_SEEN[(group_id, user_id)] = now


async def _reply_cmd(message: Message, text: str, is_admin: bool = False) -> Message:
    sent = await message.reply(text)
    if is_admin and message.chat.type in {"group", "supergroup"}:
        schedule_auto_delete(message.bot, message.chat.id, message.message_id, sent.message_id)
    return sent


def _is_bot_owner(user_id: int | None) -> bool:
    if user_id is None:
        return False
    return user_id in get_settings().super_admin_ids


async def _get_bot_username(bot) -> str | None:
    global _CACHED_BOT_USERNAME
    if _CACHED_BOT_USERNAME:
        return _CACHED_BOT_USERNAME
    try:
        me = await bot.get_me()
        if me.username:
            _CACHED_BOT_USERNAME = me.username
    except TelegramAPIError:
        pass
    return _CACHED_BOT_USERNAME


def _build_start_caption() -> str:
    return (
        "<b>Welcome to Elite Moderation</b>\n"
        "Everything in one place for your group chat\n\n"
        "<blockquote>⭐ <b>Star Gifts</b> · 🎁 <b>Giveaways</b> · 🛡 <b>Moderation</b>\n"
        "Sponsored by @comworldwide</blockquote>\n\n"
        "<i>Please choose an option below</i>"
    )


def _build_start_keyboard(
    user_id: int | None, bot_username: str | None = None
) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = [
        [
            InlineKeyboardButton(text="🎁 Send Gifts", callback_data="start:sendgifts"),
            InlineKeyboardButton(text="📢 Airdrop Link", callback_data="start:airdrop"),
        ],
        [
            InlineKeyboardButton(text="🚀 Live Giveaway", callback_data="start:giveaway"),
            InlineKeyboardButton(text="⭐ Daily Giveaway", callback_data="start:daily"),
        ],
        [
            InlineKeyboardButton(text="📌 Pick Group", callback_data="start:pickgc"),
            InlineKeyboardButton(text="💬 Commands", callback_data="start:help"),
        ],
    ]
    if bot_username:
        rows.append(
            [
                InlineKeyboardButton(
                    text="🛡 Add to a Group",
                    url=f"https://t.me/{bot_username}?startgroup=true",
                )
            ]
        )
    if _is_bot_owner(user_id):
        rows.append(
            [
                InlineKeyboardButton(
                    text="👑 Owner Dashboard",
                    callback_data="owner:open",
                )
            ]
        )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _dm_help_text() -> str:
    return (
        "<b>@elitemoderationbot Commands</b>\n\n"
        "<b>Star Gifts (Anyone — DM)</b>\n"
        "/sendgifts — Send Telegram Star gifts (up to 100⭐ per gift)\n\n"
        "<b>Giveaways (DM)</b>\n"
        "/pickgc — Select connected group/channel\n"
        "/giveaway — Live Staying Still or Chat Race event\n"
        "/daily — Daily top-chatter giveaway &amp; balance\n"
        "/airdrop — Timed raffle airdrop (2–15 min) with Join gate\n"
        "/endgiveaway — Stop active live event\n\n"
        "<b>Bot Owner</b>\n"
        "/dashboard — Groups, Live Giveaways, People, Logs &amp; Payments\n\n"
        "<b>General</b>\n"
        "/start /help /cancel /id"
    )


async def _send_start_card(message: Message, user_id: int | None) -> None:
    global _START_BANNER_FILE_ID
    bot_username = await _get_bot_username(message.bot)
    caption = _build_start_caption()
    markup = _build_start_keyboard(user_id, bot_username)

    if _START_BANNER_FILE_ID:
        try:
            await message.answer_animation(
                animation=_START_BANNER_FILE_ID,
                caption=caption,
                reply_markup=markup,
            )
            return
        except TelegramAPIError:
            _START_BANNER_FILE_ID = None

    if START_BANNER_PATH.is_file():
        try:
            sent = await message.answer_animation(
                animation=FSInputFile(START_BANNER_PATH),
                caption=caption,
                reply_markup=markup,
            )
            if sent.animation and sent.animation.file_id:
                _START_BANNER_FILE_ID = sent.animation.file_id
            return
        except TelegramAPIError:
            pass

    await message.answer(caption, reply_markup=markup)


@router.message(Command("start"))
async def cmd_start(
    message: Message, session: AsyncSession, is_admin: bool = False
) -> None:
    if message.chat.type == "private":
        if message.from_user and not message.from_user.is_bot:
            u = message.from_user
            await GuardianRepository(session).upsert_user(
                user_id=u.id,
                first_name=u.first_name or f"User {u.id}",
                username=u.username,
                last_name=u.last_name,
                is_bot=False,
            )
        parts = (message.text or "").split(maxsplit=1)
        raw_payload = parts[1].strip() if len(parts) > 1 else ""
        payload = raw_payload.lower()
        if payload.startswith("drop_"):
            from handlers.giveaway import claim_airdrop_deep_link

            code = raw_payload[5:].strip()
            await claim_airdrop_deep_link(message, session, code)
            return
        if payload == "sendgifts":
            from handlers.giveaway import start_sendgifts_flow

            await start_sendgifts_flow(message)
            return
        if payload == "airdrop":
            from handlers.giveaway import start_airdrop_flow

            await start_airdrop_flow(message)
            return
        if payload == "giveaway":
            from handlers.giveaway import start_pickgc_flow

            await start_pickgc_flow(message, session)
            return
        await _send_start_card(message, message.from_user.id if message.from_user else None)
        return

    await _reply_cmd(
        message,
        "<b>Elite Moderation (@elitemoderationbot)</b>\n"
        "Deterministic group moderation bot. Admins and owners are exempt from all restrictions.\n\n"
        "Run /help for commands or /settings (admins) to configure protection.",
        is_admin=is_admin,
    )


@router.callback_query(F.data.startswith("start:"))
async def cb_start_menu(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to use this menu.", show_alert=True)
        return
    if callback.from_user and not callback.from_user.is_bot:
        u = callback.from_user
        await GuardianRepository(session).upsert_user(
            user_id=u.id,
            first_name=u.first_name or f"User {u.id}",
            username=u.username,
            last_name=u.last_name,
            is_bot=False,
        )
    action = (callback.data or "").split(":", 1)[1]
    if action == "close":
        try:
            await callback.message.delete()
        except TelegramAPIError:
            pass
        await callback.answer()
        return
    if action == "help":
        await callback.message.answer(
            _dm_help_text(),
            reply_markup=InlineKeyboardMarkup(
                inline_keyboard=[
                    [InlineKeyboardButton(text="« Close", callback_data="start:close")]
                ]
            ),
        )
        await callback.answer()
        return
    if action in {"sendgifts", "airdrop", "giveaway", "daily", "pickgc"}:
        from handlers.giveaway import launch_start_action

        await launch_start_action(callback, session, action)
        return
    await callback.answer()


@router.message(Command("help"))
async def cmd_help(message: Message, is_admin: bool = False) -> None:
    if message.chat.type == "private":
        await message.reply(_dm_help_text())
        return
    await _reply_cmd(
        message,
        "<b>@elitemoderationbot Group Commands</b>\n\n"
        "<b>General</b>\n"
        "/start /help /id /info /admins /rules /summary /report\n\n"
        "<b>Moderation (Admins)</b>\n"
        "/ban /dban /unban /mute /dmute /unmute /kick /promote /demote /warn /dwarn /warns /resetwarns /purge /pin /unpin\n\n"
        "<b>Protection (Admins)</b>\n"
        "/settings /setflood /antilink /antiflood /antispam /antiraid /captcha /setwarns /lock /unlock /locks /filters",
        is_admin=is_admin,
    )


@router.message(Command("summary"))
async def cmd_summary(
    message: Message, session: AsyncSession, redis: Redis | None = None
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /summary inside a Telegram group.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    _summary_svc.redis = redis
    existing_msg_id = await _summary_svc.acquire_cooldown(
        message.chat.id, message.message_id, cfg.summary_cooldown_sec
    )
    if existing_msg_id is not None:
        await message.reply(
            f"A summary was already posted recently. Check above to avoid flooding ({cfg.summary_cooldown_sec}s cooldown).",
            reply_to_message_id=existing_msg_id,
        )
        return
    entries = list(SUMMARY_BUFFERS.get(message.chat.id, ()))
    since_ts = USER_LAST_SEEN.get((message.chat.id, message.from_user.id), time.time() - 3600)
    app_settings = get_settings()
    try:
        await message.bot.send_chat_action(chat_id=message.chat.id, action="typing")
    except TelegramAPIError:
        pass
    async def _safe_send(reply_text: str) -> None:
        try:
            await message.reply(reply_text)
        except TelegramAPIError as reply_exc:
            if "not found" in str(reply_exc).lower():
                await message.answer(reply_text)
            else:
                raise

    try:
        text = await _summary_svc.summarize_with_ai(
            entries,
            since_ts=since_ts,
            api_key=app_settings.gemini_api_key.get_secret_value(),
            model=app_settings.gemini_model,
            until_ts=time.time(),
            groq_api_key=app_settings.groq_api_key.get_secret_value(),
            groq_model=app_settings.groq_model,
            openrouter_api_key=app_settings.openrouter_api_key.get_secret_value(),
            openrouter_model=app_settings.openrouter_model,
        )
    except SummaryAIError as exc:
        await _summary_svc.release_cooldown(message.chat.id)
        await _safe_send(str(exc))
        return
    await _safe_send(text)
    USER_LAST_SEEN[(message.chat.id, message.from_user.id)] = time.time()


async def _resolve_lookup_user(
    message: Message, session: AsyncSession
) -> tuple[int, str, str | None] | None:
    reply_msg = message.reply_to_message
    if (
        reply_msg
        and reply_msg.from_user
        and getattr(reply_msg, "forum_topic_created", None) is None
    ):
        u = reply_msg.from_user
        return u.id, u.first_name, u.username
    for ent in message.entities or ():
        if ent.type == "text_mention" and ent.user:
            return ent.user.id, ent.user.first_name, ent.user.username
    parts = (message.text or "").split(maxsplit=2)
    if len(parts) > 1:
        tok = parts[1].strip()
        repo = GuardianRepository(session)
        if tok.startswith("@") and len(tok) > 1:
            uname = tok[1:]
            db_user = await repo.find_user_by_username(uname)
            if db_user:
                return db_user.user_id, db_user.first_name, db_user.username
            try:
                chat = await message.bot.get_chat(tok)
                if chat.id > 0:
                    return chat.id, chat.first_name or uname, chat.username
            except TelegramAPIError:
                pass
            if message.chat.type in {"group", "supergroup"}:
                try:
                    admins = await message.bot.get_chat_administrators(message.chat.id)
                    for m in admins:
                        if m.user.username and m.user.username.lower() == uname.lower():
                            return m.user.id, m.user.first_name, m.user.username
                except TelegramAPIError:
                    pass
            return None
        if tok.lstrip("-").isdigit():
            uid = int(tok)
            if message.chat.type in {"group", "supergroup"}:
                try:
                    member = await message.bot.get_chat_member(message.chat.id, uid)
                    return member.user.id, member.user.first_name, member.user.username
                except TelegramAPIError:
                    pass
            db_user = await repo.get_user_by_id(uid)
            if db_user:
                return db_user.user_id, db_user.first_name, db_user.username
            return uid, f"User {uid}", None
    if message.from_user:
        return message.from_user.id, message.from_user.first_name, message.from_user.username
    return None


@router.message(Command("id"))
async def cmd_id(
    message: Message, session: AsyncSession, is_admin: bool = False
) -> None:
    resolved = await _resolve_lookup_user(message, session)
    if not resolved:
        await _reply_cmd(
            message,
            f"<b>Chat ID:</b> <code>{message.chat.id}</code>\nCould not resolve that user.",
            is_admin=is_admin,
        )
        return
    await _reply_cmd(
        message,
        f"<b>Chat ID:</b> <code>{message.chat.id}</code>\n"
        f"<b>User ID:</b> <code>{resolved[0]}</code>",
        is_admin=is_admin,
    )


@router.message(Command("info"))
async def cmd_info(
    message: Message, session: AsyncSession, is_admin: bool = False
) -> None:
    resolved = await _resolve_lookup_user(message, session)
    if not resolved:
        await _reply_cmd(
            message,
            "Could not find that user. Reply to their message or pass their numeric user ID.",
            is_admin=is_admin,
        )
        return
    uid, fname, uname = resolved
    repo = GuardianRepository(session)
    warn_count = await repo.count_active_warnings(message.chat.id, uid)
    mention = (
        f"@{html.escape(uname)}"
        if uname
        else f'<a href="tg://user?id={uid}">{html.escape(fname)}</a>'
    )
    handle = f"@{html.escape(uname)}" if uname else "None"
    await _reply_cmd(
        message,
        f"<b>User Information</b>\n"
        f"<b>User:</b> {mention}\n"
        f"<b>Username:</b> {handle}\n"
        f"<b>ID:</b> <code>{uid}</code>\n"
        f"<b>Active Warnings:</b> {warn_count}",
        is_admin=is_admin,
    )


@router.message(Command("admins"))
async def cmd_admins(message: Message, is_admin: bool = False) -> None:
    if message.chat.type == "private":
        await message.reply("Use /admins inside a Telegram group.")
        return
    try:
        admins = await message.bot.get_chat_administrators(message.chat.id)
    except TelegramAPIError as exc:
        await _reply_cmd(message, f"Could not fetch administrators: {html.escape(str(exc))}", is_admin=is_admin)
        return
    lines = ["<b>Group Administrators</b>"]
    for member in admins:
        user = member.user
        role = "Owner" if member.status == "creator" else "Admin"
        label = (
            f"@{html.escape(user.username)}"
            if user.username
            else f'<a href="tg://user?id={user.id}">{html.escape(user.first_name)}</a>'
        )
        lines.append(f"• {label} — {role}")
    await _reply_cmd(message, "\n".join(lines), is_admin=is_admin)


@router.message(Command("rules"))
async def cmd_rules(
    message: Message, session: AsyncSession, is_admin: bool = False
) -> None:
    if message.chat.type == "private":
        await message.reply("Use /rules inside a Telegram group.")
        return
    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    await _reply_cmd(
        message,
        f"<b>Group Rules</b>\n\n{html.escape(settings.rules_text)}",
        is_admin=is_admin,
    )
