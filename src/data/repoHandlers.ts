import { RepoFile } from '../types/guardian';

export const repoHandlerFiles: RepoFile[] = [
  {
    path: 'tg_guardian/handlers/commands.py',
    language: 'python',
    category: 'Handlers',
    summary: 'Core informational commands: /start, /help, /id, /info, /admins, /rules with mention formatting and 2-minute auto-delete.',
    content: `from __future__ import annotations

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
        "<b>Welcome to Elite Moderation</b>\\n"
        "Everything in one place for your group chat\\n\\n"
        "<blockquote>⭐ <b>Star Gifts</b> · 🎁 <b>Giveaways</b> · 🛡 <b>Moderation</b>\\n"
        "Sponsored by @comworldwide</blockquote>\\n\\n"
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
        "<b>@elitemoderationbot Commands</b>\\n\\n"
        "<b>Star Gifts (Anyone — DM)</b>\\n"
        "/sendgifts — Send Telegram Star gifts (up to 100⭐ per gift)\\n\\n"
        "<b>Giveaways (DM)</b>\\n"
        "/pickgc — Select connected group/channel\\n"
        "/giveaway — Live Staying Still or Chat Race event\\n"
        "/daily — Daily top-chatter giveaway &amp; balance\\n"
        "/airdrop — Timed raffle airdrop (2–15 min) with Join gate\\n"
        "/endgiveaway — Stop active live event\\n\\n"
        "<b>Bot Owner</b>\\n"
        "/dashboard — Groups, Live Giveaways, People, Logs &amp; Payments\\n\\n"
        "<b>General</b>\\n"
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
        "<b>Elite Moderation (@elitemoderationbot)</b>\\n"
        "Deterministic group moderation bot. Admins and owners are exempt from all restrictions.\\n\\n"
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
        "<b>@elitemoderationbot Group Commands</b>\\n\\n"
        "<b>General</b>\\n"
        "/start /help /id /info /admins /rules /summary /report\\n\\n"
        "<b>Moderation (Admins)</b>\\n"
        "/ban /dban /unban /mute /dmute /unmute /kick /promote /demote /warn /dwarn /warns /resetwarns /purge /pin /unpin\\n\\n"
        "<b>Protection (Admins)</b>\\n"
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
            f"<b>Chat ID:</b> <code>{message.chat.id}</code>\\nCould not resolve that user.",
            is_admin=is_admin,
        )
        return
    await _reply_cmd(
        message,
        f"<b>Chat ID:</b> <code>{message.chat.id}</code>\\n"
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
        f"<b>User Information</b>\\n"
        f"<b>User:</b> {mention}\\n"
        f"<b>Username:</b> {handle}\\n"
        f"<b>ID:</b> <code>{uid}</code>\\n"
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
    await _reply_cmd(message, "\\n".join(lines), is_admin=is_admin)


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
        f"<b>Group Rules</b>\\n\\n{html.escape(settings.rules_text)}",
        is_admin=is_admin,
    )
`,
  },
  {
    path: 'tg_guardian/handlers/moderation.py',
    language: 'python',
    category: 'Handlers',
    summary: 'Admin enforcement commands (/ban, /unban, /mute, /dmute, /unmute, /kick, /warn, /dwarn, /warnings, /resetwarns, /purge), target resolution by reply/@user/ID, and 2m auto-deletion.',
    content: `from __future__ import annotations

import asyncio
import html
import logging
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from aiogram import Bot, F, Router
from aiogram.enums import ChatMemberStatus
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command
from aiogram.types import CallbackQuery, ChatMemberUpdated, ChatPermissions, InlineKeyboardMarkup, Message
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from database.repositories import GuardianRepository
from handlers.commands import record_summary_message
from keyboards.inline import captcha_keyboard, remove_warn_keyboard
from modules.antiflood.service import AntiFloodService
from modules.antilink.service import AntiLinkService
from modules.antiraid.service import AntiRaidService
from modules.antispam.service import AntiSpamService
from modules.captcha.service import CaptchaService
from modules.filters.service import WordFilterService
from modules.giveaway.service import giveaway_service
from modules.logging.service import ModLogService
from modules.warnings.service import WarningService
from modules.welcome.service import WelcomeService
from services.duration_parser import parse_duration
from services.moderation_service import PunishmentExecutor
from utils.auto_delete import schedule_auto_delete
from utils.ephemeral import delete_ephemeral_or_normal, send_ephemeral_message
from utils.permissions import can_promote_members, is_user_admin

logger = logging.getLogger("tg_guardian.moderation")
router = Router(name="moderation")
modlog = ModLogService()
welcome_svc = WelcomeService()
antilink_svc = AntiLinkService()
filter_svc = WordFilterService()
warning_svc = WarningService()
_recent_captcha_joins: dict[tuple[int, int], float] = {}


@dataclass(frozen=True)
class ResolvedTarget:
    user_id: int
    first_name: str
    username: str | None
    from_reply: bool = False


def format_user_mention(user_id: int, first_name: str, username: str | None) -> str:
    if username:
        return f"@{html.escape(username)}"
    label = html.escape(first_name or f"User {user_id}")
    return f'<a href="tg://user?id={user_id}">{label}</a>'


async def _reply_admin_auto_delete(
    message: Message,
    text: str,
    reply_markup: InlineKeyboardMarkup | None = None,
) -> Message:
    sent = await message.reply(text, reply_markup=reply_markup)
    if message.chat.type in {"group", "supergroup"}:
        schedule_auto_delete(message.bot, message.chat.id, message.message_id, sent.message_id)
    return sent


async def _resolve_target_and_args(
    message: Message, session: AsyncSession
) -> tuple[ResolvedTarget | None, str, str | None]:
    """
    Resolves target user from reply, text_mention, @username, or numeric user_id.
    Returns (target, remaining_args_text, error_hint).
    """
    raw_text = message.text or ""
    cmd_split = raw_text.split(maxsplit=1)
    cmd_len = len(cmd_split[0]) if cmd_split else 0
    rest = cmd_split[1].strip() if len(cmd_split) > 1 else ""
    repo = GuardianRepository(session)

    reply_msg = message.reply_to_message
    if (
        reply_msg
        and reply_msg.from_user
        and getattr(reply_msg, "forum_topic_created", None) is None
    ):
        u = reply_msg.from_user
        await repo.upsert_user(
            user_id=u.id,
            first_name=u.first_name,
            username=u.username,
            last_name=u.last_name,
            is_bot=u.is_bot,
        )
        return (
            ResolvedTarget(
                user_id=u.id,
                first_name=u.first_name,
                username=u.username,
                from_reply=True,
            ),
            rest,
            None,
        )

    for ent in message.entities or ():
        if ent.type == "text_mention" and ent.user and ent.offset >= cmd_len and not raw_text[cmd_len:ent.offset].strip():
            u = ent.user
            await repo.upsert_user(
                user_id=u.id,
                first_name=u.first_name,
                username=u.username,
                last_name=u.last_name,
                is_bot=u.is_bot,
            )
            tail = raw_text[ent.offset + ent.length :].strip()
            return (
                ResolvedTarget(
                    user_id=u.id,
                    first_name=u.first_name,
                    username=u.username,
                    from_reply=False,
                ),
                tail,
                None,
            )

    if not rest:
        return None, "", None

    arg_parts = rest.split(maxsplit=1)
    tok = arg_parts[0].strip()
    tail = arg_parts[1].strip() if len(arg_parts) > 1 else ""

    if tok.startswith("@") and len(tok) > 1:
        uname = tok[1:]
        db_user = await repo.find_user_by_username(uname)
        if db_user:
            return (
                ResolvedTarget(
                    user_id=db_user.user_id,
                    first_name=db_user.first_name,
                    username=db_user.username,
                ),
                tail,
                None,
            )
        try:
            chat = await message.bot.get_chat(tok)
            if chat.id > 0:
                await repo.upsert_user(
                    user_id=chat.id,
                    first_name=chat.first_name or uname,
                    username=chat.username,
                    last_name=chat.last_name,
                )
                return (
                    ResolvedTarget(
                        user_id=chat.id,
                        first_name=chat.first_name or uname,
                        username=chat.username,
                    ),
                    tail,
                    None,
                )
        except TelegramAPIError:
            pass
        try:
            admins = await message.bot.get_chat_administrators(message.chat.id)
            for m in admins:
                if m.user.username and m.user.username.lower() == uname.lower():
                    return (
                        ResolvedTarget(
                            user_id=m.user.id,
                            first_name=m.user.first_name,
                            username=m.user.username,
                        ),
                        tail,
                        None,
                    )
        except TelegramAPIError:
            pass
        return (
            None,
            tail,
            f"Could not resolve @{html.escape(uname)} yet. Reply to a message from them or pass their numeric user ID.",
        )

    if tok.isdigit() and int(tok) > 0:
        uid = int(tok)
        try:
            member = await message.bot.get_chat_member(message.chat.id, uid)
            u = member.user
            await repo.upsert_user(
                user_id=u.id,
                first_name=u.first_name,
                username=u.username,
                last_name=u.last_name,
                is_bot=u.is_bot,
            )
            return (
                ResolvedTarget(
                    user_id=u.id,
                    first_name=u.first_name,
                    username=u.username,
                ),
                tail,
                None,
            )
        except TelegramAPIError:
            db_user = await repo.get_user_by_id(uid)
            if db_user:
                return (
                    ResolvedTarget(
                        user_id=db_user.user_id,
                        first_name=db_user.first_name,
                        username=db_user.username,
                    ),
                    tail,
                    None,
                )
            return (
                ResolvedTarget(
                    user_id=uid,
                    first_name=f"User {uid}",
                    username=None,
                ),
                tail,
                None,
            )

    return None, rest, None


def _is_lockdown_active(lockdown_until: datetime | None) -> bool:
    if lockdown_until is None:
        return False
    aware = (
        lockdown_until
        if lockdown_until.tzinfo is not None
        else lockdown_until.replace(tzinfo=timezone.utc)
    )
    return aware > datetime.now(timezone.utc)


async def _restore_member_permissions(bot: Bot, chat_id: int, user_id: int) -> None:
    perms: ChatPermissions | None = None
    try:
        chat = await bot.get_chat(chat_id)
        perms = chat.permissions
    except TelegramAPIError:
        perms = None
    if perms is None:
        perms = ChatPermissions(
            can_send_messages=True,
            can_send_audios=True,
            can_send_documents=True,
            can_send_photos=True,
            can_send_videos=True,
            can_send_video_notes=True,
            can_send_voice_notes=True,
            can_send_polls=True,
            can_send_other_messages=True,
            can_add_web_page_previews=True,
        )
    await bot.restrict_chat_member(
        chat_id=chat_id,
        user_id=user_id,
        permissions=perms,
    )


async def _delete_replied_message_if_requested(message: Message, delete_target: bool) -> None:
    if delete_target and message.reply_to_message:
        try:
            await message.reply_to_message.delete()
        except TelegramAPIError:
            pass


async def _execute_warn(
    message: Message,
    session: AsyncSession,
    redis: Redis | None,
    is_admin: bool,
    delete_replied: bool = False,
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /warn inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return

    target, tail, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        await _reply_admin_auto_delete(
            message,
            err_hint or "Reply to a member or specify @username / user ID (e.g. /warn @user reason).",
        )
        return
    if target.user_id == message.bot.id:
        await _reply_admin_auto_delete(message, "Cannot warn myself.")
        return
    if await is_user_admin(message.bot, message.chat.id, target.user_id):
        await _reply_admin_auto_delete(message, "Cannot warn a group administrator.")
        return

    await _delete_replied_message_if_requested(message, delete_replied)

    mention = format_user_mention(target.user_id, target.first_name, target.username)
    try:
        member = await message.bot.get_chat_member(message.chat.id, target.user_id)
        if member.status == ChatMemberStatus.KICKED:
            await _reply_admin_auto_delete(
                message, f"🚫 {mention} is already banned from this group."
            )
            return
    except TelegramAPIError:
        pass

    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    reason = tail or "No reason provided"
    outcome = await warning_svc.issue_warning(
        session, settings, target.user_id, message.from_user.id, reason
    )
    executor = PunishmentExecutor(message.bot, redis)
    applied = True
    if outcome.escalation_action != "warn":
        applied = await executor.apply(
            chat_id=message.chat.id,
            user_id=target.user_id,
            action=outcome.escalation_action,
            duration_sec=outcome.duration_sec,
            bypass_lock=True,
        )

    await modlog.emit(
        message.bot,
        settings.log_channel_id,
        group_id=message.chat.id,
        action=outcome.escalation_action if applied else "warn_escalation_failed",
        target_user_id=target.user_id,
        target_username=target.username,
        admin_id=message.from_user.id,
        admin_label=message.from_user.username or message.from_user.first_name,
        reason=f"{reason} ({outcome.active_count}/{outcome.limit})",
    )

    reason_block = f"\\n<b>Reason:</b>\\n{html.escape(tail)}" if tail else ""

    if outcome.escalation_action == "ban":
        if applied:
            await repo.reset_warnings(message.chat.id, target.user_id)
            await _reply_admin_auto_delete(
                message,
                f"🚫 User {mention} reached <b>{outcome.active_count}/{outcome.limit}</b> warnings and has been <b>banned</b>.{reason_block}",
            )
        else:
            await _reply_admin_auto_delete(
                message,
                f"⚠️ User {mention} has <b>{outcome.active_count}/{outcome.limit}</b> warnings, "
                f"but <b>ban failed</b> — ensure @elitemoderationbot has the <b>Ban Users</b> permission.{reason_block}",
            )
        return

    if outcome.escalation_action == "mute":
        if applied:
            await _reply_admin_auto_delete(
                message,
                f"🔇 User {mention} reached <b>{outcome.active_count}/{outcome.limit}</b> warnings and has been <b>muted</b>.{reason_block}",
            )
        else:
            await _reply_admin_auto_delete(
                message,
                f"⚠️ User {mention} has <b>{outcome.active_count}/{outcome.limit}</b> warnings, "
                f"but mute failed — check bot permissions.{reason_block}",
            )
        return

    markup = (
        remove_warn_keyboard(outcome.warning_id, target.user_id)
        if outcome.warning_id
        else None
    )
    await _reply_admin_auto_delete(
        message,
        f"User {mention} has <b>{outcome.active_count}/{outcome.limit}</b> warnings; be careful!{reason_block}",
        reply_markup=markup,
    )


@router.callback_query(F.data.startswith("rmwarn:"))
async def cb_remove_warn(
    callback: CallbackQuery, session: AsyncSession, is_admin: bool
) -> None:
    if not callback.message or not is_admin:
        await callback.answer("Administrator permissions required.", show_alert=True)
        return
    parts = callback.data.split(":")
    if len(parts) < 3 or not parts[1].isdigit() or not parts[2].lstrip("-").isdigit():
        await callback.answer("Invalid warning reference.", show_alert=True)
        return
    warning_id = int(parts[1])
    target_user_id = int(parts[2])
    repo = GuardianRepository(session)
    removed = await repo.deactivate_warning(callback.message.chat.id, warning_id)
    if not removed:
        await callback.answer("Warning already removed or expired.", show_alert=True)
        return
    remaining = await repo.count_active_warnings(callback.message.chat.id, target_user_id)
    cfg = await repo.get_or_create_group_settings(
        callback.message.chat.id,
        callback.message.chat.title or "Group",
        callback.message.chat.username,
        sync_username=True,
    )
    admin_label = format_user_mention(
        callback.from_user.id, callback.from_user.first_name, callback.from_user.username
    )
    await callback.message.edit_text(
        f"✅ Warning removed by {admin_label} (active warnings: <b>{remaining}/{cfg.warn_limit}</b>).",
        reply_markup=None,
    )
    await callback.answer("Warning removed.")


@router.message(Command("warn"))
async def cmd_warn(
    message: Message, session: AsyncSession, redis: Redis | None, is_admin: bool
) -> None:
    await _execute_warn(message, session, redis, is_admin, delete_replied=False)


@router.message(Command("dwarn"))
async def cmd_dwarn(
    message: Message, session: AsyncSession, redis: Redis | None, is_admin: bool
) -> None:
    await _execute_warn(message, session, redis, is_admin, delete_replied=True)


@router.message(Command("warns"))
async def cmd_warns(
    message: Message, session: AsyncSession, is_admin: bool = False
) -> None:
    if message.chat.type == "private":
        await message.reply("Use /warns inside a Telegram group.")
        return
    target, _, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        if err_hint:
            sent = await message.reply(err_hint)
            if is_admin:
                schedule_auto_delete(message.bot, message.chat.id, message.message_id, sent.message_id)
            return
        if not message.from_user:
            return
        target = ResolvedTarget(
            user_id=message.from_user.id,
            first_name=message.from_user.first_name,
            username=message.from_user.username,
        )
    mention = format_user_mention(target.user_id, target.first_name, target.username)
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    warns = await repo.list_active_warnings(message.chat.id, target.user_id)
    if not warns:
        text = f"{mention} has <b>0/{cfg.warn_limit}</b> active warnings."
    else:
        lines = [f"<b>Active Warnings for {mention}: {len(warns)}/{cfg.warn_limit}</b>"]
        for idx, warn in enumerate(warns, start=1):
            lines.append(f"{idx}. {html.escape(warn.reason)}")
        text = "\\n".join(lines)
    sent = await message.reply(text)
    if is_admin:
        schedule_auto_delete(message.bot, message.chat.id, message.message_id, sent.message_id)


@router.message(Command("resetwarns"))
async def cmd_resetwarns(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /resetwarns inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    target, _, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        await _reply_admin_auto_delete(
            message,
            err_hint or "Reply to a member or specify @username / user ID to reset warnings.",
        )
        return
    repo = GuardianRepository(session)
    cleared = await repo.reset_warnings(message.chat.id, target.user_id)
    mention = format_user_mention(target.user_id, target.first_name, target.username)
    await _reply_admin_auto_delete(
        message, f"Cleared {cleared} active warning(s) for {mention}."
    )


async def _execute_mute(
    message: Message,
    session: AsyncSession,
    redis: Redis | None,
    is_admin: bool,
    delete_replied: bool = False,
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /mute inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    target, tail, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        await _reply_admin_auto_delete(
            message,
            err_hint or "Reply to a member or specify @username / user ID (e.g. /mute @user 30m reason).",
        )
        return
    if target.user_id == message.bot.id:
        await _reply_admin_auto_delete(message, "Cannot mute myself.")
        return
    if await is_user_admin(message.bot, message.chat.id, target.user_id):
        await _reply_admin_auto_delete(message, "Cannot mute an administrator.")
        return

    await _delete_replied_message_if_requested(message, delete_replied)

    tail_parts = tail.split(maxsplit=1) if tail else []
    parsed_dur = parse_duration(tail_parts[0]) if tail_parts else None
    if parsed_dur is not None:
        reason = tail_parts[1].strip() if len(tail_parts) > 1 else "No reason provided"
    else:
        reason = tail or "No reason provided"

    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    effective_sec = max(35, parsed_dur or settings.default_mute_minutes * 60)
    applied = await PunishmentExecutor(message.bot, redis).apply(
        message.chat.id, target.user_id, "mute", effective_sec, bypass_lock=True
    )
    mention = format_user_mention(target.user_id, target.first_name, target.username)
    if not applied:
        await _reply_admin_auto_delete(
            message,
            f"⚠️ Could not mute {mention}. Verify @elitemoderationbot has the <b>Restrict Members</b> permission.",
        )
        return

    await repo.record_moderation_action(
        message.chat.id, target.user_id, message.from_user.id, "mute", reason, "manual", effective_sec
    )
    await modlog.emit(
        message.bot,
        settings.log_channel_id,
        group_id=message.chat.id,
        action="mute",
        target_user_id=target.user_id,
        target_username=target.username,
        admin_id=message.from_user.id,
        admin_label=message.from_user.username or message.from_user.first_name,
        reason=reason,
    )
    dur_label = f"{effective_sec}s" if effective_sec < 60 else f"{effective_sec // 60}m"
    reason_block = (
        f"\\n<b>Reason:</b>\\n{html.escape(reason)}"
        if reason != "No reason provided"
        else ""
    )
    await _reply_admin_auto_delete(
        message, f"🔇 Muted {mention} for <b>{dur_label}</b>.{reason_block}"
    )


@router.message(Command("mute"))
async def cmd_mute(
    message: Message, session: AsyncSession, redis: Redis | None, is_admin: bool
) -> None:
    await _execute_mute(message, session, redis, is_admin, delete_replied=False)


@router.message(Command("dmute"))
async def cmd_dmute(
    message: Message, session: AsyncSession, redis: Redis | None, is_admin: bool
) -> None:
    await _execute_mute(message, session, redis, is_admin, delete_replied=True)


@router.message(Command("unmute"))
async def cmd_unmute(
    message: Message, session: AsyncSession, is_admin: bool
) -> None:
    if message.chat.type == "private":
        await message.reply("Use /unmute inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    target, _, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        await _reply_admin_auto_delete(
            message,
            err_hint or "Reply to a member or specify @username / user ID to unmute.",
        )
        return
    mention = format_user_mention(target.user_id, target.first_name, target.username)
    try:
        await _restore_member_permissions(message.bot, message.chat.id, target.user_id)
    except TelegramAPIError as exc:
        await _reply_admin_auto_delete(
            message, f"⚠️ Could not unmute {mention}: {html.escape(str(exc))}"
        )
        return
    await _reply_admin_auto_delete(message, f"🔊 Unmuted {mention}.")


async def _execute_ban(
    message: Message,
    session: AsyncSession,
    redis: Redis | None,
    is_admin: bool,
    *,
    delete_replied: bool = False,
) -> None:
    cmd_name = "/dban" if delete_replied else "/ban"
    if message.chat.type == "private" or not message.from_user:
        await message.reply(f"Use {cmd_name} inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    target, tail, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        await _reply_admin_auto_delete(
            message,
            err_hint or f"Reply to a member or specify @username / user ID to ban.",
        )
        return
    if target.user_id == message.bot.id:
        await _reply_admin_auto_delete(message, "Cannot ban myself.")
        return
    if await is_user_admin(message.bot, message.chat.id, target.user_id):
        await _reply_admin_auto_delete(message, "Cannot ban an administrator.")
        return

    if delete_replied and message.reply_to_message:
        try:
            await message.reply_to_message.delete()
        except TelegramAPIError:
            pass

    reason = tail or "No reason provided"
    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    applied = await PunishmentExecutor(message.bot, redis).apply(
        message.chat.id, target.user_id, "ban", bypass_lock=True
    )
    mention = format_user_mention(target.user_id, target.first_name, target.username)
    if not applied:
        await _reply_admin_auto_delete(
            message,
            f"⚠️ Could not ban {mention}. Verify @elitemoderationbot has the <b>Ban Users</b> permission.",
        )
        return

    await repo.reset_warnings(message.chat.id, target.user_id)
    await repo.record_moderation_action(
        message.chat.id, target.user_id, message.from_user.id, "ban", reason, "manual"
    )
    await modlog.emit(
        message.bot,
        settings.log_channel_id,
        group_id=message.chat.id,
        action="ban",
        target_user_id=target.user_id,
        target_username=target.username,
        admin_id=message.from_user.id,
        admin_label=message.from_user.username or message.from_user.first_name,
        reason=reason,
    )
    reason_block = f"\\n<b>Reason:</b>\\n{html.escape(tail)}" if tail else ""
    await _reply_admin_auto_delete(message, f"🚫 Banned {mention}.{reason_block}")


@router.message(Command("ban"))
async def cmd_ban(
    message: Message, session: AsyncSession, redis: Redis | None, is_admin: bool
) -> None:
    await _execute_ban(message, session, redis, is_admin, delete_replied=False)


@router.message(Command("dban"))
async def cmd_dban(
    message: Message, session: AsyncSession, redis: Redis | None, is_admin: bool
) -> None:
    await _execute_ban(message, session, redis, is_admin, delete_replied=True)


@router.message(Command("unban"))
async def cmd_unban(
    message: Message, session: AsyncSession, is_admin: bool
) -> None:
    if message.chat.type == "private":
        await message.reply("Use /unban inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    target, _, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        await _reply_admin_auto_delete(
            message, err_hint or "Usage: /unban &lt;@username or user_id&gt;"
        )
        return
    mention = format_user_mention(target.user_id, target.first_name, target.username)
    try:
        await message.bot.unban_chat_member(
            chat_id=message.chat.id, user_id=target.user_id, only_if_banned=True
        )
    except TelegramAPIError as exc:
        await _reply_admin_auto_delete(
            message, f"⚠️ Could not unban {mention}: {html.escape(str(exc))}"
        )
        return
    await _reply_admin_auto_delete(message, f"✅ Unbanned {mention}.")


@router.message(Command("kick"))
async def cmd_kick(
    message: Message, session: AsyncSession, redis: Redis | None, is_admin: bool
) -> None:
    if message.chat.type == "private":
        await message.reply("Use /kick inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    target, tail, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        await _reply_admin_auto_delete(
            message,
            err_hint or "Reply to a member or specify @username / user ID to kick.",
        )
        return
    if target.user_id == message.bot.id:
        await _reply_admin_auto_delete(message, "Cannot kick myself.")
        return
    if await is_user_admin(message.bot, message.chat.id, target.user_id):
        await _reply_admin_auto_delete(message, "Cannot kick an administrator.")
        return
    applied = await PunishmentExecutor(message.bot, redis).apply(
        message.chat.id, target.user_id, "kick", bypass_lock=True
    )
    mention = format_user_mention(target.user_id, target.first_name, target.username)
    if not applied:
        await _reply_admin_auto_delete(
            message,
            f"⚠️ Could not kick {mention}. Verify @elitemoderationbot has the <b>Ban Users</b> permission.",
        )
        return
    reason = tail or "No reason provided"
    if message.from_user:
        repo = GuardianRepository(session)
        settings = await repo.get_or_create_group_settings(
            message.chat.id,
            message.chat.title or "Group",
            message.chat.username,
            sync_username=True,
        )
        await repo.record_moderation_action(
            message.chat.id, target.user_id, message.from_user.id, "kick", reason, "manual"
        )
        await modlog.emit(
            message.bot,
            settings.log_channel_id,
            group_id=message.chat.id,
            action="kick",
            target_user_id=target.user_id,
            target_username=target.username,
            admin_id=message.from_user.id,
            admin_label=message.from_user.username or message.from_user.first_name,
            reason=reason,
        )
    reason_block = f"\\n<b>Reason:</b>\\n{html.escape(tail)}" if tail else ""
    await _reply_admin_auto_delete(message, f"👢 Kicked {mention}.{reason_block}")


@router.message(Command("promote"))
async def cmd_promote(
    message: Message, session: AsyncSession, is_admin: bool
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /promote inside a Telegram group.")
        return

    is_anon_group_admin = (
        message.sender_chat is not None
        and message.sender_chat.id == message.chat.id
        and message.from_user.id == 1087968824
    )
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not is_anon_group_admin and not await can_promote_members(
        message.bot, message.chat.id, message.from_user.id
    ):
        await _reply_admin_auto_delete(
            message,
            "You need the <b>Add New Admins</b> permission to promote members.",
        )
        return

    target, tail, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        await _reply_admin_auto_delete(
            message,
            err_hint
            or "Reply to a member or specify @username / user ID (e.g. /promote @user Moderator).",
        )
        return
    if target.user_id == message.bot.id:
        await _reply_admin_auto_delete(message, "I am already an administrator.")
        return

    mention = format_user_mention(target.user_id, target.first_name, target.username)
    admin_mention = (
        "Anonymous Admin"
        if is_anon_group_admin
        else format_user_mention(
            message.from_user.id, message.from_user.first_name, message.from_user.username
        )
    )
    custom_title = tail.strip()[:16] if tail else ""

    try:
        bot_member = await message.bot.get_chat_member(message.chat.id, message.bot.id)
    except TelegramAPIError as exc:
        await _reply_admin_auto_delete(
            message, f"⚠️ Could not verify my permissions: {html.escape(str(exc))}"
        )
        return
    if bot_member.status != ChatMemberStatus.ADMINISTRATOR or not bool(
        getattr(bot_member, "can_promote_members", False)
    ):
        await _reply_admin_auto_delete(
            message,
            "⚠️ I need the <b>Add New Admins</b> permission to promote members.",
        )
        return

    target_status = None
    try:
        target_member = await message.bot.get_chat_member(message.chat.id, target.user_id)
        target_status = target_member.status
    except TelegramAPIError:
        pass

    if target_status == ChatMemberStatus.CREATOR:
        await _reply_admin_auto_delete(message, "Cannot promote the group owner.")
        return
    if target_status == ChatMemberStatus.KICKED:
        await _reply_admin_auto_delete(
            message, f"{mention} is banned. Unban them first before promoting."
        )
        return
    if target_status == ChatMemberStatus.ADMINISTRATOR:
        if custom_title:
            try:
                await message.bot.set_chat_administrator_custom_title(
                    chat_id=message.chat.id,
                    user_id=target.user_id,
                    custom_title=custom_title,
                )
                await message.reply(
                    f"👑 Updated {mention}'s admin title to <b>{html.escape(custom_title)}</b>."
                )
            except TelegramAPIError as exc:
                await _reply_admin_auto_delete(
                    message,
                    f"⚠️ {mention} is already an admin, and I couldn't update their title: {html.escape(str(exc))}",
                )
        else:
            await _reply_admin_auto_delete(message, f"{mention} is already an administrator.")
        return

    promote_kwargs: dict[str, bool] = {
        "is_anonymous": False,
        "can_manage_chat": True,
        "can_delete_messages": bool(getattr(bot_member, "can_delete_messages", False)),
        "can_restrict_members": bool(getattr(bot_member, "can_restrict_members", False)),
        "can_invite_users": bool(getattr(bot_member, "can_invite_users", False)),
        "can_pin_messages": bool(getattr(bot_member, "can_pin_messages", False)),
        "can_manage_video_chats": bool(getattr(bot_member, "can_manage_video_chats", False)),
        "can_promote_members": False,
    }
    if bool(getattr(message.chat, "is_forum", False)):
        promote_kwargs["can_manage_topics"] = bool(getattr(bot_member, "can_manage_topics", False))

    try:
        await message.bot.promote_chat_member(
            chat_id=message.chat.id,
            user_id=target.user_id,
            **promote_kwargs,
        )
    except TelegramAPIError as exc:
        await _reply_admin_auto_delete(
            message, f"⚠️ Could not promote {mention}: {html.escape(str(exc))}"
        )
        return

    title_note = ""
    if custom_title:
        try:
            await message.bot.set_chat_administrator_custom_title(
                chat_id=message.chat.id,
                user_id=target.user_id,
                custom_title=custom_title,
            )
            title_note = f"\\n<b>Title:</b> {html.escape(custom_title)}"
        except TelegramAPIError:
            title_note = "\\n<i>(Promoted, but Telegram didn't allow setting that custom title.)</i>"

    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    reason = f"Title: {custom_title}" if custom_title else "Promoted to admin"
    await repo.record_moderation_action(
        message.chat.id, target.user_id, message.from_user.id, "promote", reason, "manual"
    )
    await modlog.emit(
        message.bot,
        settings.log_channel_id,
        group_id=message.chat.id,
        action="promote",
        target_user_id=target.user_id,
        target_username=target.username,
        admin_id=message.from_user.id,
        admin_label="Anonymous Admin" if is_anon_group_admin else (message.from_user.username or message.from_user.first_name),
        reason=reason,
    )
    await message.reply(f"👑 {mention} has been promoted by {admin_mention}!{title_note}")


@router.message(Command("demote"))
async def cmd_demote(
    message: Message, session: AsyncSession, is_admin: bool
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /demote inside a Telegram group.")
        return

    is_anon_group_admin = (
        message.sender_chat is not None
        and message.sender_chat.id == message.chat.id
        and message.from_user.id == 1087968824
    )
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not is_anon_group_admin and not await can_promote_members(
        message.bot, message.chat.id, message.from_user.id
    ):
        await _reply_admin_auto_delete(
            message,
            "You need the <b>Add New Admins</b> permission to demote admins.",
        )
        return

    target, tail, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        await _reply_admin_auto_delete(
            message,
            err_hint
            or "Reply to an admin or specify @username / user ID (e.g. /demote @user).",
        )
        return
    if target.user_id == message.bot.id:
        await _reply_admin_auto_delete(message, "I cannot demote myself.")
        return

    mention = format_user_mention(target.user_id, target.first_name, target.username)
    admin_mention = (
        "Anonymous Admin"
        if is_anon_group_admin
        else format_user_mention(
            message.from_user.id, message.from_user.first_name, message.from_user.username
        )
    )

    try:
        bot_member = await message.bot.get_chat_member(message.chat.id, message.bot.id)
    except TelegramAPIError as exc:
        await _reply_admin_auto_delete(
            message, f"⚠️ Could not verify my permissions: {html.escape(str(exc))}"
        )
        return
    if bot_member.status != ChatMemberStatus.ADMINISTRATOR or not bool(
        getattr(bot_member, "can_promote_members", False)
    ):
        await _reply_admin_auto_delete(
            message,
            "⚠️ I need the <b>Add New Admins</b> permission to demote admins.",
        )
        return

    target_status = None
    try:
        target_member = await message.bot.get_chat_member(message.chat.id, target.user_id)
        target_status = target_member.status
    except TelegramAPIError:
        pass

    if target_status == ChatMemberStatus.CREATOR:
        await _reply_admin_auto_delete(message, "Cannot demote the group owner.")
        return
    if target_status == ChatMemberStatus.KICKED:
        await _reply_admin_auto_delete(
            message, f"{mention} is banned, not an administrator."
        )
        return
    if target_status != ChatMemberStatus.ADMINISTRATOR:
        await _reply_admin_auto_delete(message, f"{mention} is not an administrator.")
        return

    demote_kwargs: dict[str, bool] = {
        "is_anonymous": False,
        "can_manage_chat": False,
        "can_delete_messages": False,
        "can_restrict_members": False,
        "can_invite_users": False,
        "can_pin_messages": False,
        "can_manage_video_chats": False,
        "can_promote_members": False,
        "can_change_info": False,
    }
    if bool(getattr(message.chat, "is_forum", False)):
        demote_kwargs["can_manage_topics"] = False

    try:
        await message.bot.promote_chat_member(
            chat_id=message.chat.id,
            user_id=target.user_id,
            **demote_kwargs,
        )
    except TelegramAPIError as exc:
        err_text = str(exc)
        if "CHAT_ADMIN_REQUIRED" in err_text or "not enough rights" in err_text.lower():
            await _reply_admin_auto_delete(
                message,
                f"⚠️ Could not demote {mention}. Telegram only lets a bot demote admins that it promoted.",
            )
        else:
            await _reply_admin_auto_delete(
                message, f"⚠️ Could not demote {mention}: {html.escape(err_text)}"
            )
        return

    reason_text = tail.strip() if tail else ""
    reason_log = reason_text or "Demoted from admin"
    reason_block = f"\\n<b>Reason:</b>\\n{html.escape(reason_text)}" if reason_text else ""

    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    await repo.record_moderation_action(
        message.chat.id, target.user_id, message.from_user.id, "demote", reason_log, "manual"
    )
    await modlog.emit(
        message.bot,
        settings.log_channel_id,
        group_id=message.chat.id,
        action="demote",
        target_user_id=target.user_id,
        target_username=target.username,
        admin_id=message.from_user.id,
        admin_label="Anonymous Admin" if is_anon_group_admin else (message.from_user.username or message.from_user.first_name),
        reason=reason_log,
    )
    await message.reply(f"👤 {mention} has been demoted by {admin_mention}!{reason_block}")


@router.message(Command("purge"))
async def cmd_purge(message: Message, is_admin: bool) -> None:
    if message.chat.type == "private":
        await message.reply("Use /purge inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not message.reply_to_message:
        await _reply_admin_auto_delete(message, "Reply to the oldest message to purge.")
        return
    start_id = message.reply_to_message.message_id
    end_id = message.message_id
    if end_id - start_id > 100:
        await _reply_admin_auto_delete(message, "Maximum purge batch is 100 messages.")
        return
    deleted = 0
    for msg_id in range(start_id, end_id + 1):
        try:
            await message.bot.delete_message(message.chat.id, msg_id)
            deleted += 1
        except TelegramAPIError:
            continue
    note = await message.answer(f"Purged {deleted} message(s).")
    await asyncio.sleep(3)
    try:
        await note.delete()
    except TelegramAPIError:
        pass


@router.message(Command("pin"))
async def cmd_pin(message: Message, is_admin: bool) -> None:
    if message.chat.type == "private":
        await message.reply("Use /pin inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not message.reply_to_message:
        await _reply_admin_auto_delete(
            message,
            "Reply to the message you want to pin.\\n"
            "Usage: <code>/pin</code> (silent) or <code>/pin loud</code> (notify everyone).",
        )
        return
    parts = (message.text or "").split(maxsplit=1)
    arg = parts[1].strip().lower() if len(parts) > 1 else ""
    notify = arg in {"loud", "notify", "ping"}
    try:
        await message.bot.pin_chat_message(
            chat_id=message.chat.id,
            message_id=message.reply_to_message.message_id,
            disable_notification=not notify,
        )
    except TelegramAPIError as exc:
        await _reply_admin_auto_delete(
            message,
            f"⚠️ Could not pin message: {html.escape(str(exc)[:120])}\\n"
            "Verify @elitemoderationbot has the <b>Pin Messages</b> permission.",
        )
        return
    suffix = " (notified everyone)" if notify else " (silently)"
    await _reply_admin_auto_delete(message, f"📌 Pinned that message{suffix}.")


@router.message(Command("unpin"))
async def cmd_unpin(message: Message, is_admin: bool) -> None:
    if message.chat.type == "private":
        await message.reply("Use /unpin inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    parts = (message.text or "").split(maxsplit=1)
    arg = parts[1].strip().lower() if len(parts) > 1 else ""

    if arg == "all":
        try:
            await message.bot.unpin_all_chat_messages(chat_id=message.chat.id)
        except TelegramAPIError as exc:
            await _reply_admin_auto_delete(
                message,
                f"⚠️ Could not unpin all messages: {html.escape(str(exc)[:120])}\\n"
                "Verify @elitemoderationbot has the <b>Pin Messages</b> permission.",
            )
            return
        await _reply_admin_auto_delete(message, "📌 Unpinned all messages.")
        return

    target_msg_id = (
        message.reply_to_message.message_id if message.reply_to_message else None
    )
    try:
        if target_msg_id is not None:
            await message.bot.unpin_chat_message(
                chat_id=message.chat.id,
                message_id=target_msg_id,
            )
        else:
            await message.bot.unpin_chat_message(chat_id=message.chat.id)
    except TelegramAPIError as exc:
        await _reply_admin_auto_delete(
            message,
            f"⚠️ Could not unpin message: {html.escape(str(exc)[:120])}\\n"
            "Verify @elitemoderationbot has the <b>Pin Messages</b> permission.",
        )
        return
    label = "that message" if target_msg_id is not None else "the latest pinned message"
    await _reply_admin_auto_delete(message, f"📌 Unpinned {label}.")


async def _challenge_new_member(
    bot: Bot,
    chat_id: int,
    chat_title: str,
    chat_username: str | None,
    user_id: int,
    first_name: str,
    username: str | None,
    session: AsyncSession,
    redis: Redis | None,
) -> None:
    repo = GuardianRepository(session)
    await repo.upsert_user(user_id=user_id, first_name=first_name, username=username)

    if await is_user_admin(bot, chat_id, user_id):
        return

    now = time.time()
    join_key = (chat_id, user_id)
    if len(_recent_captcha_joins) > 2000:
        cutoff_ts = now - 60.0
        for k in [k for k, v in _recent_captcha_joins.items() if v < cutoff_ts]:
            _recent_captcha_joins.pop(k, None)
    if now - _recent_captcha_joins.get(join_key, 0.0) < 15.0:
        return
    _recent_captcha_joins[join_key] = now

    settings = await repo.get_or_create_group_settings(
        chat_id, chat_title, chat_username, sync_username=True
    )

    if settings.antiraid_enabled:
        raid_verdict = await AntiRaidService(redis).register_join(session, settings)
        if raid_verdict.triggered:
            try:
                await bot.send_message(
                    chat_id,
                    f"🚨 <b>Anti-Raid Lockdown Activated</b> for {settings.antiraid_lockdown_minutes}m "
                    f"({raid_verdict.join_count} joins in {raid_verdict.window_sec}s).",
                )
            except TelegramAPIError:
                pass

    if not settings.captcha_enabled:
        return

    svc = CaptchaService(redis=redis)
    challenge = await svc.create_challenge(
        session=session,
        group_id=chat_id,
        user_id=user_id,
        timeout_sec=settings.captcha_timeout_sec,
    )
    welcome_text = welcome_svc.render_template(
        settings.welcome_message,
        username=username,
        first_name=first_name,
        user_id=user_id,
        group_name=chat_title,
    )
    prompt_text = (
        f"{welcome_text}\\n"
        f"Click below within <b>{settings.captcha_timeout_sec}s</b> to verify and unlock messaging."
    )
    msg_id, _ = await send_ephemeral_message(
        bot=bot,
        chat_id=chat_id,
        receiver_user_id=user_id,
        text=prompt_text,
        reply_markup=captcha_keyboard(challenge.token, group_id=chat_id),
    )
    if msg_id is None:
        challenge.status = "failed"
        await session.flush()
        logger.warning("Skipping CAPTCHA mute for user %s in %s because prompt could not be sent", user_id, chat_id)
        return
    challenge.prompt_message_id = msg_id
    await session.flush()

    # Mute new member only after the CAPTCHA prompt is confirmed sent
    try:
        await bot.restrict_chat_member(
            chat_id=chat_id,
            user_id=user_id,
            permissions=ChatPermissions(can_send_messages=False),
        )
    except TelegramAPIError as exc:
        logger.warning("Failed to restrict unverified member %s in %s: %s", user_id, chat_id, exc)


@router.message(F.chat.type.in_({"group", "supergroup"}), F.new_chat_members)
async def on_new_chat_members(
    message: Message, session: AsyncSession, redis: Redis | None = None
) -> None:
    for member in message.new_chat_members or []:
        if member.is_bot:
            continue
        await _challenge_new_member(
            bot=message.bot,
            chat_id=message.chat.id,
            chat_title=message.chat.title or "Group",
            chat_username=message.chat.username,
            user_id=member.id,
            first_name=member.first_name,
            username=member.username,
            session=session,
            redis=redis,
        )


@router.my_chat_member()
async def on_my_chat_member(
    event: ChatMemberUpdated, session: AsyncSession
) -> None:
    if event.chat.type not in {"group", "supergroup"}:
        return
    repo = GuardianRepository(session)
    new_status = event.new_chat_member.status
    if new_status in {"member", "administrator"}:
        await repo.get_or_create_group_settings(
            event.chat.id,
            event.chat.title or "Group",
            event.chat.username,
            sync_username=True,
        )
        from config import get_settings
        cfg = get_settings()
        handle_link = (
            f"@{html.escape(event.chat.username)} (https://t.me/{html.escape(event.chat.username)})"
            if event.chat.username
            else "Private Group"
        )
        notice = (
            f"🛡 <b>Group Connected!</b>\\n"
            f"• <b>Title:</b> {html.escape(event.chat.title or 'Group')}\\n"
            f"• <b>Handle/Link:</b> {handle_link}\\n"
            f"• <b>Chat ID:</b> <code>{event.chat.id}</code>\\n"
            f"• <b>Status:</b> Connected"
        )
        for admin_id in cfg.super_admin_ids:
            try:
                await event.bot.send_message(admin_id, notice)
            except TelegramAPIError:
                pass
    elif new_status in {"left", "kicked"}:
        await repo.set_group_active(event.chat.id, False)


@router.chat_member()
async def on_chat_member_join(
    event: ChatMemberUpdated, session: AsyncSession, redis: Redis | None = None
) -> None:
    if event.chat.type not in {"group", "supergroup"}:
        return
    old_status = event.old_chat_member.status
    new_status = event.new_chat_member.status
    user = event.new_chat_member.user
    if user.is_bot:
        return
    joined_from_outside = old_status in {"left", "kicked"} or (
        old_status == "restricted"
        and not getattr(event.old_chat_member, "is_member", True)
    )
    if joined_from_outside and new_status in {"member", "restricted"}:
        await _challenge_new_member(
            bot=event.bot,
            chat_id=event.chat.id,
            chat_title=event.chat.title or "Group",
            chat_username=event.chat.username,
            user_id=user.id,
            first_name=user.first_name,
            username=user.username,
            session=session,
            redis=redis,
        )


@router.callback_query(F.data.startswith("captcha:"))
async def cb_verify_captcha(
    callback: CallbackQuery, session: AsyncSession
) -> None:
    parts = callback.data.split(":")
    if len(parts) >= 3 and parts[1].lstrip("-").isdigit():
        group_id = int(parts[1])
        token = parts[2]
    elif callback.message:
        group_id = callback.message.chat.id
        token = parts[1]
    else:
        await callback.answer("Invalid verification challenge.", show_alert=True)
        return

    svc = CaptchaService(redis=None)
    ok = await svc.verify_token(
        session, group_id, callback.from_user.id, token
    )
    if not ok:
        await callback.answer("Invalid or expired verification challenge.", show_alert=True)
        return
    try:
        await _restore_member_permissions(callback.bot, group_id, callback.from_user.id)
    except TelegramAPIError:
        pass
    await callback.answer("Verification complete!", show_alert=False)
    if callback.message:
        await delete_ephemeral_or_normal(
            bot=callback.bot,
            chat_id=group_id,
            message_id=callback.message.message_id,
            receiver_user_id=callback.from_user.id,
        )
    await send_ephemeral_message(
        bot=callback.bot,
        chat_id=group_id,
        receiver_user_id=callback.from_user.id,
        text="✅ <b>Verified!</b> You can now chat in this group.",
    )


@router.message(F.chat.type.in_({"group", "supergroup"}))
async def inspect_group_message(
    message: Message, session: AsyncSession, redis: Redis | None, is_admin: bool
) -> None:
    if not message.from_user:
        return
    if message.is_automatic_forward or message.from_user.id in {777000, message.bot.id}:
        return
    has_user_content = any(
        (
            message.text,
            message.caption,
            message.sticker,
            message.animation,
            message.photo,
            message.video,
            message.document,
            message.audio,
            message.voice,
            message.video_note,
            message.poll,
            message.forward_origin,
        )
    )
    if not has_user_content:
        return

    text = message.text or message.caption or ""

    repo = GuardianRepository(session)
    if not message.from_user.is_bot:
        await repo.upsert_user(
            user_id=message.from_user.id,
            first_name=message.from_user.first_name,
            username=message.from_user.username,
            last_name=message.from_user.last_name,
            is_bot=False,
        )
    settings = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    from modules.giveaway.daily_stars import utc_day_key

    # ALL moderation restrictions are strictly bypassed for admins and owners
    # Admins and owners are strictly EXCLUDED from giveaway races and hold-the-lead contests
    if is_admin:
        if text:
            record_summary_message(
                message.chat.id, message.from_user.id, message.from_user.first_name, text
            )
        return

    if settings.chat_locked or _is_lockdown_active(settings.lockdown_until):
        logger.info("Deleting message in %s from %s: reason=chat_locked", message.chat.id, message.from_user.id)
        try:
            await message.delete()
        except TelegramAPIError:
            pass
        return

    from handlers.settings import match_locked_type, parse_locked_types

    locked_hit = match_locked_type(
        message, parse_locked_types(getattr(settings, "locked_types", ""))
    )
    if locked_hit:
        logger.info(
            "Deleting message in %s from %s: reason=lock:%s",
            message.chat.id,
            message.from_user.id,
            locked_hit,
        )
        try:
            await message.delete()
        except TelegramAPIError:
            pass
        return

    executor = PunishmentExecutor(message.bot, redis)
    mention = format_user_mention(
        message.from_user.id, message.from_user.first_name, message.from_user.username
    )

    if settings.antiflood_enabled:
        flood_svc = AntiFloodService(redis)
        verdict = await flood_svc.check_and_record(
            message.chat.id,
            message.from_user.id,
            settings.antiflood_limit,
            settings.antiflood_window_sec,
        )
        if verdict.exceeded:
            try:
                await message.delete()
            except TelegramAPIError:
                pass
            punished = await executor.apply(
                message.chat.id,
                message.from_user.id,
                settings.antiflood_action,
                settings.default_mute_minutes * 60,
            )
            await flood_svc.reset(message.chat.id, message.from_user.id)
            if punished:
                await message.bot.send_message(
                    message.chat.id,
                    f"🔇 {mention} "
                    f"{'muted for ' + str(settings.default_mute_minutes) + 'm' if settings.antiflood_action == 'mute' else settings.antiflood_action} "
                    f"(flooding: {verdict.count}/{verdict.limit} messages).",
                )
            return

    if settings.antilink_enabled:
        allowed = await repo.list_allowed_domains(message.chat.id)
        entity_urls = [
            e.url
            for e in (*(message.entities or ()), *(message.caption_entities or ()))
            if getattr(e, "type", None) == "text_link" and getattr(e, "url", None)
        ]
        link_payload = "\\n".join([text, *entity_urls]) if entity_urls else text
        link_verdict = antilink_svc.inspect(link_payload, allowed)
        if link_verdict.blocked:
            try:
                await message.delete()
            except TelegramAPIError:
                pass
            await executor.apply(
                message.chat.id,
                message.from_user.id,
                settings.antilink_action,
                settings.default_mute_minutes * 60,
            )
            return

    filters = await repo.list_word_filters(message.chat.id)
    match = filter_svc.match(text, filters)
    if match.matched:
        try:
            await message.delete()
        except TelegramAPIError:
            pass
        await executor.apply(
            message.chat.id,
            message.from_user.id,
            match.action,
            settings.default_mute_minutes * 60,
        )
        return

    if settings.antispam_enabled:
        spam = await AntiSpamService(redis).inspect(
            message.chat.id,
            message.from_user.id,
            text,
            settings.antispam_repeat_threshold,
            settings.antispam_max_mentions,
        )
        if spam.flagged:
            try:
                await message.delete()
            except TelegramAPIError:
                pass
            punished = await executor.apply(
                message.chat.id,
                message.from_user.id,
                settings.antispam_action,
                settings.default_mute_minutes * 60,
            )
            if punished and settings.antispam_action == "mute":
                await message.bot.send_message(
                    message.chat.id,
                    f"🔇 {mention} muted for {settings.default_mute_minutes}m ({html.escape(spam.reason)}).",
                )
            return

    if text and not text.startswith("/"):
        await repo.increment_daily_chat(
            message.chat.id, utc_day_key(), message.from_user.id, message.from_user.username, message.from_user.first_name
        )
        if settings.daily_giveaway_enabled and (settings.daily_last_payout_day or "").startswith("t:"):
            await repo.increment_daily_chat(
                message.chat.id,
                settings.daily_last_payout_day,
                message.from_user.id,
                message.from_user.username,
                message.from_user.first_name,
            )
        record_summary_message(
            message.chat.id, message.from_user.id, message.from_user.first_name, text
        )
        await giveaway_service.handle_message_event(
            message.bot,
            message.chat.id,
            message.from_user.id,
            message.from_user.username,
            message.from_user.first_name,
        )
`,
  },
  {
    path: 'tg_guardian/handlers/settings.py',
    language: 'python',
    category: 'Handlers',
    summary: 'Per-group configuration commands (/settings, /antilink, /antiflood, /antispam, /antiraid, /captcha, /lock, /unlock, /filters) with 2m auto-delete.',
    content: `from __future__ import annotations

import html
from aiogram import F, Router
from aiogram.filters import Command
from aiogram.types import CallbackQuery, Message
from sqlalchemy.ext.asyncio import AsyncSession

from database.repositories import GuardianRepository
from keyboards.inline import settings_keyboard
from utils.auto_delete import schedule_auto_delete

router = Router(name="settings")

ALLOWED_TOGGLE_FIELDS = {
    "antilink_enabled",
    "antiflood_enabled",
    "antispam_enabled",
    "antiraid_enabled",
    "captcha_enabled",
    "chat_locked",
}
VALID_FILTER_ACTIONS = {"delete", "warn", "mute", "kick", "ban"}


def _render_settings(title: str, cfg) -> str:
    return (
        f"<b>@elitemoderationbot Settings — {html.escape(title)}</b>\\n"
        f"Anti-Link: {'ON' if cfg.antilink_enabled else 'OFF'} ({cfg.antilink_action})\\n"
        f"Anti-Flood: {'ON' if cfg.antiflood_enabled else 'OFF'} ({cfg.antiflood_limit}/{cfg.antiflood_window_sec}s)\\n"
        f"Anti-Spam: {'ON' if cfg.antispam_enabled else 'OFF'} (repeat={cfg.antispam_repeat_threshold})\\n"
        f"Anti-Raid: {'ON' if cfg.antiraid_enabled else 'OFF'} ({cfg.antiraid_join_threshold}/{cfg.antiraid_window_sec}s)\\n"
        f"CAPTCHA: {'ON' if cfg.captcha_enabled else 'OFF'} ({cfg.captcha_timeout_sec}s)\\n"
        f"Chat Lock: {'ON' if cfg.chat_locked else 'OFF'}\\n"
        f"Warnings: {cfg.warn_limit} → {cfg.warn_overflow_action}"
    )


async def _reply_auto_delete(message: Message, text: str, **kwargs) -> Message:
    sent = await message.reply(text, **kwargs)
    if message.chat.type in {"group", "supergroup"}:
        schedule_auto_delete(message.bot, message.chat.id, message.message_id, sent.message_id)
    return sent


@router.message(Command("settings"))
async def cmd_settings(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private":
        await message.reply("Use /settings inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    await _reply_auto_delete(
        message,
        _render_settings(message.chat.title or "Group", cfg),
        reply_markup=settings_keyboard(cfg),
    )


@router.callback_query(F.data.startswith("cfg:toggle:"))
async def cb_toggle_setting(
    callback: CallbackQuery, session: AsyncSession, is_admin: bool
) -> None:
    if not is_admin or not callback.message:
        await callback.answer("Administrator permissions required.", show_alert=True)
        return
    field = callback.data.split(":", 2)[2]
    if field not in ALLOWED_TOGGLE_FIELDS:
        await callback.answer("Invalid setting.", show_alert=True)
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        callback.message.chat.id,
        callback.message.chat.title or "Group",
        callback.message.chat.username,
        sync_username=True,
    )
    next_val = not bool(getattr(cfg, field))
    cfg = await repo.update_setting(
        callback.message.chat.id, callback.from_user.id, field, next_val
    )
    await callback.message.edit_text(
        _render_settings(callback.message.chat.title or "Group", cfg),
        reply_markup=settings_keyboard(cfg),
    )
    await callback.answer(f"Updated: {'ON' if next_val else 'OFF'}")


async def _toggle_module(
    message: Message, session: AsyncSession, is_admin: bool, field: str, label: str
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use protection commands inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    cmd_name = label.lower().replace("-", "")
    parts = (message.text or "").split()
    if len(parts) < 2 or parts[1].lower() not in {"on", "off"}:
        active = bool(getattr(cfg, field))
        extra = ""
        if field == "antiflood_enabled":
            extra = f" ({cfg.antiflood_limit} msgs / {cfg.antiflood_window_sec}s → {cfg.antiflood_action})"
        elif field == "captcha_enabled":
            extra = f" (timeout: {cfg.captcha_timeout_sec}s)"
        await _reply_auto_delete(
            message,
            f"{label} is currently <b>{'ACTIVE (ON)' if active else 'OFF'}</b>{extra}.\\n"
            f"Use <code>/{cmd_name} on</code> or <code>/{cmd_name} off</code>.",
        )
        return
    enabled = parts[1].lower() == "on"
    await repo.update_setting(message.chat.id, message.from_user.id, field, enabled)
    await _reply_auto_delete(
        message, f"✅ {label} is now <b>{'ACTIVE (ON)' if enabled else 'OFF'}</b>."
    )


@router.message(Command("antilink"))
async def cmd_antilink(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antilink_enabled", "Anti-Link")


@router.message(Command("antiflood"))
async def cmd_antiflood(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antiflood_enabled", "Anti-Flood")


@router.message(Command("setflood"))
async def cmd_setflood(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /setflood inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    parts = (message.text or "").split()
    if len(parts) < 2:
        status = f"ACTIVE ({cfg.antiflood_limit} msgs / {cfg.antiflood_window_sec}s → {cfg.antiflood_action})" if cfg.antiflood_enabled else "OFF"
        await _reply_auto_delete(
            message,
            f"Anti-Flood is currently <b>{status}</b>.\\n"
            "Usage: <code>/setflood 10</code> (mute after 10 rapid messages) or <code>/setflood off</code>.",
        )
        return
    arg = parts[1].lower()
    if arg in {"off", "0", "disable"}:
        await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_enabled", False)
        await _reply_auto_delete(message, "✅ Anti-Flood is now <b>OFF</b>.")
        return
    if not arg.isdigit() or int(arg) < 2 or int(arg) > 100:
        await _reply_auto_delete(
            message, "Usage: <code>/setflood &lt;2-100&gt;</code> or <code>/setflood off</code>"
        )
        return
    limit = int(arg)
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_limit", limit)
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_action", "mute")
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_enabled", True)
    await _reply_auto_delete(
        message,
        f"✅ <b>Anti-Flood ACTIVE:</b> users sending more than <b>{limit}</b> messages "
        f"within <b>{cfg.antiflood_window_sec}s</b> will be <b>muted</b> for <b>{cfg.default_mute_minutes}m</b>.",
    )


@router.message(Command("antispam"))
async def cmd_antispam(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antispam_enabled", "Anti-Spam")


@router.message(Command("antiraid"))
async def cmd_antiraid(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antiraid_enabled", "Anti-Raid")


@router.message(Command("captcha"))
async def cmd_captcha(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "captcha_enabled", "CAPTCHA")


@router.message(Command("setwarns"))
async def cmd_setwarns(
    message: Message, session: AsyncSession, is_group_owner: bool
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Run /setwarns inside a group chat.")
        return
    if not is_group_owner:
        await message.reply("Only the <b>group owner</b> can change the warning limit.")
        return
    parts = (message.text or "").split()
    if len(parts) < 2 or not parts[1].isdigit():
        await _reply_auto_delete(
            message, "Usage: /setwarns &lt;1-20&gt; (e.g. /setwarns 3 or /setwarns 6)"
        )
        return
    limit = int(parts[1])
    if limit < 1 or limit > 20:
        await _reply_auto_delete(message, "Warning limit must be between 1 and 20.")
        return
    repo = GuardianRepository(session)
    await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    await repo.update_setting(message.chat.id, message.from_user.id, "warn_limit", limit)
    await repo.update_setting(
        message.chat.id, message.from_user.id, "warn_overflow_action", "ban"
    )
    await _reply_auto_delete(
        message,
        f"Warning limit set to <b>{limit}</b>. Users will be <b>banned</b> on warning <b>{limit}/{limit}</b>.",
    )


LOCK_TYPE_ORDER: tuple[str, ...] = (
    "sticker",
    "gif",
    "photo",
    "video",
    "voice",
    "audio",
    "document",
    "videonote",
    "poll",
    "media",
    "forward",
    "url",
)

LOCK_TYPE_ALIASES: dict[str, str] = {
    "sticker": "sticker",
    "stickers": "sticker",
    "gif": "gif",
    "gifs": "gif",
    "animation": "gif",
    "animations": "gif",
    "photo": "photo",
    "photos": "photo",
    "pic": "photo",
    "pics": "photo",
    "image": "photo",
    "images": "photo",
    "video": "video",
    "videos": "video",
    "voice": "voice",
    "voices": "voice",
    "audio": "audio",
    "audios": "audio",
    "document": "document",
    "documents": "document",
    "doc": "document",
    "docs": "document",
    "file": "document",
    "files": "document",
    "videonote": "videonote",
    "videonotes": "videonote",
    "poll": "poll",
    "polls": "poll",
    "media": "media",
    "forward": "forward",
    "forwards": "forward",
    "fwd": "forward",
    "url": "url",
    "urls": "url",
    "link": "url",
    "links": "url",
}

_LOCK_LABELS: dict[str, str] = {
    "sticker": "stickers",
    "gif": "GIFs",
    "photo": "photos",
    "video": "videos",
    "voice": "voice notes",
    "audio": "audio files",
    "document": "documents",
    "videonote": "video notes",
    "poll": "polls",
    "media": "media",
    "forward": "forwarded messages",
    "url": "links/URLs",
}


def parse_locked_types(raw: str | None) -> set[str]:
    if not raw:
        return set()
    out: set[str] = set()
    for part in str(raw).split(","):
        canonical = LOCK_TYPE_ALIASES.get(part.strip().lower())
        if canonical and canonical != "url":
            out.add(canonical)
    return out


def serialize_locked_types(locked: set[str]) -> str:
    return ",".join(t for t in LOCK_TYPE_ORDER if t in locked and t != "url")


def match_locked_type(message: Message, locked: set[str]) -> str | None:
    """Return the canonical lock type violated by message, or None."""
    if not locked:
        return None
    if "forward" in locked and (
        getattr(message, "forward_origin", None) is not None
        or getattr(message, "forward_date", None) is not None
    ):
        return "forward"
    if "sticker" in locked and getattr(message, "sticker", None) is not None:
        return "sticker"
    if "gif" in locked and getattr(message, "animation", None) is not None:
        return "gif"
    if "photo" in locked and getattr(message, "photo", None):
        return "photo"
    if "video" in locked and getattr(message, "video", None) is not None:
        return "video"
    if "voice" in locked and getattr(message, "voice", None) is not None:
        return "voice"
    if "audio" in locked and getattr(message, "audio", None) is not None:
        return "audio"
    if "document" in locked and getattr(message, "document", None) is not None:
        return "document"
    if "videonote" in locked and getattr(message, "video_note", None) is not None:
        return "videonote"
    if "poll" in locked and getattr(message, "poll", None) is not None:
        return "poll"
    if "media" in locked and any(
        (
            getattr(message, "photo", None),
            getattr(message, "video", None),
            getattr(message, "animation", None),
            getattr(message, "document", None),
            getattr(message, "audio", None),
            getattr(message, "voice", None),
            getattr(message, "video_note", None),
        )
    ):
        return "media"
    return None


@router.message(Command("lock"))
async def cmd_lock(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /lock inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    parts = (message.text or "").split()[1:]
    if not parts:
        types_str = ", ".join(f"<code>{t}</code>" for t in LOCK_TYPE_ORDER)
        await _reply_auto_delete(
            message,
            "<b>Lock Usage</b>\\n"
            "• <code>/lock all</code> — lock entire chat (admins only)\\n"
            "• <code>/lock sticker</code> — lock a specific type (or multiple)\\n\\n"
            f"<b>Types:</b> <code>all</code>, {types_str}",
        )
        return

    lower_parts = [p.strip().lower() for p in parts]
    if "all" in lower_parts:
        await repo.update_setting(message.chat.id, message.from_user.id, "chat_locked", True)
        await _reply_auto_delete(
            message, "🔒 Group chat locked. Only administrators may send messages."
        )
        return

    requested: list[str] = []
    unknown: list[str] = []
    for raw_tok in parts:
        tok = raw_tok.strip().lower()
        canonical = LOCK_TYPE_ALIASES.get(tok)
        if canonical:
            if canonical not in requested:
                requested.append(canonical)
        else:
            unknown.append(raw_tok)

    if not requested:
        types_str = ", ".join(f"<code>{t}</code>" for t in LOCK_TYPE_ORDER)
        await _reply_auto_delete(
            message,
            f"Unknown lock type. Supported types:\\n<code>all</code>, {types_str}\\n\\n"
            "Example: <code>/lock sticker</code> or <code>/lock all</code>",
        )
        return

    locked = parse_locked_types(getattr(cfg, "locked_types", ""))
    lock_url = False
    for item in requested:
        if item == "url":
            lock_url = True
        else:
            locked.add(item)

    if lock_url:
        await repo.update_setting(message.chat.id, message.from_user.id, "antilink_enabled", True)
    if any(item != "url" for item in requested):
        await repo.update_setting(
            message.chat.id, message.from_user.id, "locked_types", serialize_locked_types(locked)
        )

    labels = ", ".join(f"<b>{_LOCK_LABELS[t]}</b>" for t in requested)
    extra = f"\\n<i>Ignored unknown: {html.escape(', '.join(unknown))}</i>" if unknown else ""
    await _reply_auto_delete(
        message,
        f"🔒 Locked {labels}. Non-admin messages matching this will be deleted.{extra}",
    )


@router.message(Command("unlock"))
async def cmd_unlock(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /unlock inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    parts = (message.text or "").split()[1:]
    if not parts:
        types_str = ", ".join(f"<code>{t}</code>" for t in LOCK_TYPE_ORDER)
        await _reply_auto_delete(
            message,
            "<b>Unlock Usage</b>\\n"
            "• <code>/unlock all</code> — unlock entire chat\\n"
            "• <code>/unlock sticker</code> — unlock a specific type\\n\\n"
            f"<b>Types:</b> <code>all</code>, {types_str}",
        )
        return

    lower_parts = [p.strip().lower() for p in parts]
    if "all" in lower_parts:
        await repo.update_setting(message.chat.id, message.from_user.id, "chat_locked", False)
        if cfg.lockdown_until is not None:
            await repo.update_setting(message.chat.id, message.from_user.id, "lockdown_until", None)
        await _reply_auto_delete(message, "Group chat unlocked.")
        return

    requested: list[str] = []
    for raw_tok in parts:
        canonical = LOCK_TYPE_ALIASES.get(raw_tok.strip().lower())
        if canonical and canonical not in requested:
            requested.append(canonical)

    if not requested:
        types_str = ", ".join(f"<code>{t}</code>" for t in LOCK_TYPE_ORDER)
        await _reply_auto_delete(
            message,
            f"Unknown lock type. Supported types:\\n<code>all</code>, {types_str}",
        )
        return

    locked = parse_locked_types(getattr(cfg, "locked_types", ""))
    unlock_url = False
    for item in requested:
        if item == "url":
            unlock_url = True
        else:
            locked.discard(item)

    if unlock_url:
        await repo.update_setting(message.chat.id, message.from_user.id, "antilink_enabled", False)
    if any(item != "url" for item in requested):
        await repo.update_setting(
            message.chat.id, message.from_user.id, "locked_types", serialize_locked_types(locked)
        )

    labels = ", ".join(f"<b>{_LOCK_LABELS[t]}</b>" for t in requested)
    await _reply_auto_delete(message, f"Unlocked {labels}.")


@router.message(Command("locks"))
async def cmd_locks(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /locks inside a Telegram group.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    locked = parse_locked_types(getattr(cfg, "locked_types", ""))
    active: list[str] = []
    if cfg.chat_locked:
        active.append("entire chat (all)")
    for t in LOCK_TYPE_ORDER:
        if t == "url" and cfg.antilink_enabled:
            active.append(_LOCK_LABELS["url"])
        elif t in locked:
            active.append(_LOCK_LABELS[t])

    active_text = ", ".join(f"<b>{a}</b>" for a in active) if active else "None"
    types_str = ", ".join(f"<code>{t}</code>" for t in LOCK_TYPE_ORDER)
    await _reply_auto_delete(
        message,
        f"🔒 <b>Active Locks</b>\\n"
        f"• Locked: {active_text}\\n\\n"
        f"<b>Usage:</b> <code>/lock all</code> · <code>/lock sticker</code> · <code>/unlock all</code>\\n"
        f"<b>Types:</b> <code>all</code>, {types_str}",
    )


@router.message(Command("filters"))
async def cmd_filters(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /filters inside a Telegram group.")
        return
    repo = GuardianRepository(session)
    await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    parts = (message.text or "").split(maxsplit=3)
    if len(parts) == 1 or parts[1].lower() == "list":
        entries = await repo.list_word_filters(message.chat.id)
        if not entries:
            msg = "No word filters configured for this group."
        else:
            body = "\\n".join(
                f"• <code>{html.escape(e.pattern)}</code> → {html.escape(e.action)}"
                for e in entries
            )
            msg = f"<b>Active Word Filters ({len(entries)})</b>\\n{body}"
        if is_admin:
            await _reply_auto_delete(message, msg)
        else:
            await message.reply(msg)
        return
    if not is_admin:
        await message.reply("Administrator permissions required to modify filters.")
        return
    sub = parts[1].lower()
    if sub == "add" and len(parts) >= 3:
        action = parts[3].lower() if len(parts) == 4 else "delete"
        if action not in VALID_FILTER_ACTIONS:
            await _reply_auto_delete(
                message, "Action must be one of: delete, warn, mute, kick, ban."
            )
            return
        await repo.add_word_filter(message.chat.id, parts[2], action, message.from_user.id)
        await _reply_auto_delete(
            message,
            f"Added filter <code>{html.escape(parts[2].lower())}</code> ({html.escape(action)}).",
        )
    elif sub == "remove" and len(parts) >= 3:
        ok = await repo.remove_word_filter(message.chat.id, parts[2])
        await _reply_auto_delete(message, "Filter removed." if ok else "Filter not found.")
    else:
        await _reply_auto_delete(
            message, "Usage: /filters list | add &lt;word&gt; [action] | remove &lt;word&gt;"
        )
`,
  },
  {
    path: 'tg_guardian/handlers/reports.py',
    language: 'python',
    category: 'Handlers',
    summary: 'Member /report handler alerting the configured moderation log channel without exposing sensitive data.',
    content: `from __future__ import annotations

from aiogram import Router
from aiogram.filters import Command
from aiogram.types import Message
from sqlalchemy.ext.asyncio import AsyncSession

from database.repositories import GuardianRepository
from modules.logging.service import ModLogService

router = Router(name="reports")
modlog = ModLogService()


@router.message(Command("report"))
async def cmd_report(message: Message, session: AsyncSession) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /report inside a Telegram group.")
        return
    if not message.reply_to_message or not message.reply_to_message.from_user:
        await message.reply("Reply to the message you want to report using /report [reason].")
        return
    reported = message.reply_to_message.from_user
    parts = (message.text or "").split(maxsplit=1)
    reason = parts[1].strip() if len(parts) > 1 else "Reported by group member"

    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    await modlog.emit(
        message.bot,
        settings.log_channel_id,
        group_id=message.chat.id,
        action="report",
        target_user_id=reported.id,
        target_username=reported.username,
        admin_id=message.from_user.id,
        admin_label=message.from_user.username or message.from_user.first_name,
        reason=reason,
    )
    await message.reply("Report forwarded to group administrators.")
`,
  },
  {
    path: 'tg_guardian/middlewares/db.py',
    language: 'python',
    category: 'Middlewares',
    summary: 'Provides one scoped AsyncSession and Redis handle per update with automatic commit/rollback.',
    content: `from __future__ import annotations

from typing import Any, Awaitable, Callable
from aiogram import BaseMiddleware
from aiogram.types import TelegramObject
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker


class DatabaseSessionMiddleware(BaseMiddleware):
    def __init__(
        self, session_factory: async_sessionmaker[AsyncSession], redis: Redis | None
    ) -> None:
        self.session_factory = session_factory
        self.redis = redis

    async def __call__(
        self,
        handler: Callable[[TelegramObject, dict[str, Any]], Awaitable[Any]],
        event: TelegramObject,
        data: dict[str, Any],
    ) -> Any:
        async with self.session_factory() as session:
            data["session"] = session
            data["redis"] = self.redis
            try:
                result = await handler(event, data)
                await session.commit()
                return result
            except Exception:
                await session.rollback()
                raise
`,
  },
  {
    path: 'tg_guardian/middlewares/permissions.py',
    language: 'python',
    category: 'Middlewares',
    summary: 'Resolves native Telegram administrator status for every group event.',
    content: `from __future__ import annotations

from typing import Any, Awaitable, Callable
from aiogram import BaseMiddleware
from aiogram.types import CallbackQuery, Message, TelegramObject
from utils.permissions import is_group_owner, is_user_admin


class PermissionContextMiddleware(BaseMiddleware):
    async def __call__(
        self,
        handler: Callable[[TelegramObject, dict[str, Any]], Awaitable[Any]],
        event: TelegramObject,
        data: dict[str, Any],
    ) -> Any:
        chat = None
        user = None
        if isinstance(event, Message):
            chat, user = event.chat, event.from_user
        elif isinstance(event, CallbackQuery) and event.message:
            chat, user = event.message.chat, event.from_user

        if chat and user and chat.type in {"group", "supergroup"}:
            is_anon_group_admin = (
                isinstance(event, Message)
                and event.sender_chat is not None
                and event.sender_chat.id == chat.id
                and user.id == 1087968824
            )
            data["is_admin"] = (
                True
                if is_anon_group_admin
                else await is_user_admin(event.bot, chat.id, user.id)
            )
            data["is_group_owner"] = (
                False
                if is_anon_group_admin
                else await is_group_owner(event.bot, chat.id, user.id)
            )
        else:
            data["is_admin"] = False
            data["is_group_owner"] = False

        return await handler(event, data)
`,
  },
  {
    path: 'tg_guardian/middlewares/error_handler.py',
    language: 'python',
    category: 'Middlewares',
    summary: 'Catches exceptions, logs structured details internally, and never leaks stack traces to Telegram users.',
    content: `from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable
from aiogram import BaseMiddleware
from aiogram.exceptions import TelegramAPIError
from aiogram.types import TelegramObject

logger = logging.getLogger("tg_guardian.errors")


class StructuredErrorMiddleware(BaseMiddleware):
    async def __call__(
        self,
        handler: Callable[[TelegramObject, dict[str, Any]], Awaitable[Any]],
        event: TelegramObject,
        data: dict[str, Any],
    ) -> Any:
        try:
            return await handler(event, data)
        except TelegramAPIError as exc:
            logger.warning("Telegram API error handled: %s", exc)
            return None
        except Exception:
            logger.exception("Unhandled update processing exception")
            return None
`,
  },
  {
    path: 'tg_guardian/services/moderation_service.py',
    language: 'python',
    category: 'Services & Utils',
    summary: 'Idempotent Telegram punishment executor with bypass_lock, failure release, and RetryAfter handling.',
    content: `from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import logging
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError, TelegramRetryAfter
from aiogram.types import ChatPermissions
from redis.asyncio import Redis

logger = logging.getLogger("tg_guardian.punishment")


class PunishmentExecutor:
    _mem_locks: dict[str, float] = {}

    def __init__(self, bot: Bot, redis: Redis | None = None, prefix: str = "tgg") -> None:
        self.bot = bot
        self.redis = redis
        self.prefix = prefix

    async def apply(
        self,
        chat_id: int,
        user_id: int,
        action: str,
        duration_sec: int | None = None,
        bypass_lock: bool = False,
        _retries: int = 0,
    ) -> bool:
        if action in {"warn", "delete"}:
            return True

        lock_key = f"{self.prefix}:punish:{chat_id}:{user_id}:{action}"
        if not bypass_lock:
            if self.redis is not None:
                acquired = await self.redis.set(lock_key, "1", nx=True, ex=5)
                if not acquired:
                    return False
            else:
                now = datetime.now(timezone.utc).timestamp()
                if len(self._mem_locks) > 2000:
                    stale = [k for k, exp in self._mem_locks.items() if exp <= now]
                    for k in stale:
                        self._mem_locks.pop(k, None)
                if self._mem_locks.get(lock_key, 0.0) > now:
                    return False
                self._mem_locks[lock_key] = now + 5.0

        async def _release_lock() -> None:
            if bypass_lock:
                return
            if self.redis is not None:
                try:
                    await self.redis.delete(lock_key)
                except Exception:
                    pass
            else:
                self._mem_locks.pop(lock_key, None)

        try:
            if action == "mute":
                effective_dur = max(35, int(duration_sec or 3600))
                until = datetime.now(timezone.utc) + timedelta(seconds=effective_dur)
                await self.bot.restrict_chat_member(
                    chat_id=chat_id,
                    user_id=user_id,
                    permissions=ChatPermissions(can_send_messages=False),
                    until_date=until,
                )
            elif action == "kick":
                await self.bot.ban_chat_member(chat_id=chat_id, user_id=user_id)
                await self.bot.unban_chat_member(
                    chat_id=chat_id, user_id=user_id, only_if_banned=True
                )
            elif action == "ban":
                await self.bot.ban_chat_member(chat_id=chat_id, user_id=user_id)
            return True
        except TelegramRetryAfter as exc:
            await _release_lock()
            if _retries >= 2:
                logger.warning("RetryAfter cap reached for %s on %s in %s", action, user_id, chat_id)
                return False
            await asyncio.sleep(exc.retry_after)
            return await self.apply(
                chat_id, user_id, action, duration_sec, bypass_lock=bypass_lock, _retries=_retries + 1
            )
        except TelegramAPIError as exc:
            await _release_lock()
            logger.warning("Failed punishment %s for %s in %s: %s", action, user_id, chat_id, exc)
            return False
`,
  },
  {
    path: 'tg_guardian/services/duration_parser.py',
    language: 'python',
    category: 'Services & Utils',
    summary: 'Strict duration parser for commands like /mute 30m, 2h, 3d.',
    content: `from __future__ import annotations

import re

DURATION_RE = re.compile(r"^(\\d{1,4})([smhdw])$", re.IGNORECASE)
MULTIPLIERS = {
    "s": 1,
    "m": 60,
    "h": 3600,
    "d": 86400,
    "w": 604800,
}


def parse_duration(token: str) -> int | None:
    match = DURATION_RE.match(token.strip())
    if not match:
        return None
    amount = int(match.group(1))
    unit = match.group(2).lower()
    if amount <= 0:
        return None
    return amount * MULTIPLIERS[unit]
`,
  },
  {
    path: 'tg_guardian/keyboards/inline.py',
    language: 'python',
    category: 'Services & Utils',
    summary: 'Inline keyboards for CAPTCHA verification and per-group settings controls.',
    content: `from __future__ import annotations

from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup
from database.models import GroupSettings


def captcha_keyboard(token: str, group_id: int | None = None) -> InlineKeyboardMarkup:
    cb_data = f"captcha:{group_id}:{token}" if group_id is not None else f"captcha:{token}"
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="Click to Verify", callback_data=cb_data
                )
            ]
        ]
    )


def remove_warn_keyboard(warning_id: int, user_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="Remove warn (admin only)",
                    callback_data=f"rmwarn:{warning_id}:{user_id}",
                )
            ]
        ]
    )


def settings_keyboard(cfg: GroupSettings) -> InlineKeyboardMarkup:
    def state(flag: bool) -> str:
        return "ON" if flag else "OFF"

    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text=f"Anti-Link: {state(cfg.antilink_enabled)}",
                    callback_data="cfg:toggle:antilink_enabled",
                ),
                InlineKeyboardButton(
                    text=f"Anti-Flood: {state(cfg.antiflood_enabled)}",
                    callback_data="cfg:toggle:antiflood_enabled",
                ),
            ],
            [
                InlineKeyboardButton(
                    text=f"Anti-Spam: {state(cfg.antispam_enabled)}",
                    callback_data="cfg:toggle:antispam_enabled",
                ),
                InlineKeyboardButton(
                    text=f"Anti-Raid: {state(cfg.antiraid_enabled)}",
                    callback_data="cfg:toggle:antiraid_enabled",
                ),
            ],
            [
                InlineKeyboardButton(
                    text=f"CAPTCHA: {state(cfg.captcha_enabled)}",
                    callback_data="cfg:toggle:captcha_enabled",
                ),
                InlineKeyboardButton(
                    text=f"Chat Lock: {state(cfg.chat_locked)}",
                    callback_data="cfg:toggle:chat_locked",
                ),
            ],
        ]
    )
`,
  },
  {
    path: 'tg_guardian/utils/permissions.py',
    language: 'python',
    category: 'Services & Utils',
    summary: 'Safe Telegram administrator check preventing ordinary members from executing privileged commands.',
    content: `from __future__ import annotations

from aiogram import Bot
from aiogram.enums import ChatMemberStatus
from aiogram.exceptions import TelegramAPIError


async def is_user_admin(bot: Bot, chat_id: int, user_id: int) -> bool:
    try:
        member = await bot.get_chat_member(chat_id=chat_id, user_id=user_id)
        return member.status in {
            ChatMemberStatus.CREATOR,
            ChatMemberStatus.ADMINISTRATOR,
        }
    except TelegramAPIError:
        return False


async def is_group_owner(bot: Bot, chat_id: int, user_id: int) -> bool:
    try:
        member = await bot.get_chat_member(chat_id=chat_id, user_id=user_id)
        return member.status == ChatMemberStatus.CREATOR
    except TelegramAPIError:
        return False


async def can_promote_members(bot: Bot, chat_id: int, user_id: int) -> bool:
    try:
        member = await bot.get_chat_member(chat_id=chat_id, user_id=user_id)
        if member.status == ChatMemberStatus.CREATOR:
            return True
        if member.status == ChatMemberStatus.ADMINISTRATOR:
            return bool(getattr(member, "can_promote_members", False))
        return False
    except TelegramAPIError:
        return False
`,
  },
  {
    path: 'tg_guardian/utils/ephemeral.py',
    language: 'python',
    category: 'Services & Utils',
    summary: 'Telegram Bot API 10.2+/10.3+ Ephemeral Messages helper ("Only visible to you") with safe fallback.',
    content: `from __future__ import annotations

import logging
from typing import Any
import aiohttp
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from aiogram.types import InlineKeyboardMarkup

logger = logging.getLogger("tg_guardian.ephemeral")


def _api_url(bot: Bot, method: str) -> str:
    return f"https://api.telegram.org/bot{bot.token}/{method}"


async def send_ephemeral_message(
    bot: Bot,
    chat_id: int,
    receiver_user_id: int,
    text: str,
    reply_markup: InlineKeyboardMarkup | None = None,
    parse_mode: str = "HTML",
) -> tuple[int | None, bool]:
    """
    Sends an ephemeral message ("Only visible to you") in a group chat using
    Telegram Bot API 10.3+ ephemeral_message_parameters (with 10.2 fallback).
    Returns (message_id, is_ephemeral).
    """
    markup_dict: dict[str, Any] | None = (
        reply_markup.model_dump(exclude_none=True) if reply_markup else None
    )
    payload_v103: dict[str, Any] = {
        "chat_id": chat_id,
        "text": text,
        "parse_mode": parse_mode,
        "ephemeral_message_parameters": {"receiver_user_id": receiver_user_id},
    }
    if markup_dict:
        payload_v103["reply_markup"] = markup_dict

    timeout = aiohttp.ClientTimeout(total=10)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as http:
            async with http.post(_api_url(bot, "sendMessage"), json=payload_v103) as resp:
                data = await resp.json()
                if data.get("ok") and isinstance(data.get("result"), dict):
                    res = data["result"]
                    return int(res.get("ephemeral_message_id") or res.get("message_id") or 0) or None, True
                logger.warning("Ephemeral v10.3 sendMessage rejected: %s", data)

            # Bot API 10.2 fallback (top-level receiver_user_id)
            payload_v102 = {
                "chat_id": chat_id,
                "text": text,
                "parse_mode": parse_mode,
                "receiver_user_id": receiver_user_id,
            }
            if markup_dict:
                payload_v102["reply_markup"] = markup_dict
            async with http.post(_api_url(bot, "sendMessage"), json=payload_v102) as resp2:
                data2 = await resp2.json()
                if data2.get("ok") and isinstance(data2.get("result"), dict):
                    res2 = data2["result"]
                    return int(res2.get("ephemeral_message_id") or res2.get("message_id") or 0) or None, True
                logger.warning("Ephemeral v10.2 fallback rejected, using standard message: %s", data2)
    except Exception as exc:
        logger.warning("Ephemeral HTTP call failed, falling back to standard message: %s", exc)

    # Last-resort fallback for older Telegram clients/servers
    try:
        sent = await bot.send_message(
            chat_id=chat_id,
            text=text,
            parse_mode=parse_mode,
            reply_markup=reply_markup,
        )
        return sent.message_id, False
    except TelegramAPIError as exc:
        logger.warning("Failed to send CAPTCHA prompt: %s", exc)
        return None, False


async def delete_ephemeral_or_normal(
    bot: Bot,
    chat_id: int,
    message_id: int,
    receiver_user_id: int | None = None,
) -> None:
    if receiver_user_id is not None:
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as http:
                async with http.post(
                    _api_url(bot, "deleteEphemeralMessage"),
                    json={
                        "chat_id": chat_id,
                        "message_id": message_id,
                        "receiver_user_id": receiver_user_id,
                    },
                ) as resp:
                    data = await resp.json()
                    if data.get("ok"):
                        return
        except Exception:
            pass
    try:
        await bot.delete_message(chat_id=chat_id, message_id=message_id)
    except TelegramAPIError:
        pass
`,
  },
  {
    path: 'tg_guardian/handlers/owner.py',
    language: 'python',
    category: 'Handlers',
    summary: 'Bot-owner-only /dashboard and /groups showing connected groups and inline Lock/Unlock controls.',
    content: `from __future__ import annotations

import html
import time
from datetime import datetime, timezone
from aiogram import F, Router
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message
from sqlalchemy.ext.asyncio import AsyncSession

from config import get_settings
from database.repositories import GuardianRepository
from modules.giveaway.daily_stars import format_race_remaining
from modules.giveaway.service import giveaway_service

router = Router(name="owner")


def _is_bot_owner(user_id: int | None) -> bool:
    if user_id is None:
        return False
    return user_id in get_settings().super_admin_ids


def _fmt_ts(dt: datetime | None) -> str:
    if dt is None:
        return "—"
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%m-%d %H:%M UTC")


def _fmt_remaining(ends_at: datetime | None) -> str:
    if ends_at is None:
        return "—"
    target = ends_at if ends_at.tzinfo is not None else ends_at.replace(tzinfo=timezone.utc)
    rem = int((target.astimezone(timezone.utc) - datetime.now(timezone.utc)).total_seconds())
    if rem <= 0:
        return "Drawing..."
    mins, secs = divmod(rem, 60)
    if mins >= 60:
        hrs, mins = divmod(mins, 60)
        return f"{hrs}h {mins}m"
    if mins > 0:
        return f"{mins}m {secs}s"
    return f"{secs}s"


def _dashboard_nav_keyboard(active_tab: str = "groups", groups_rows=None) -> InlineKeyboardMarkup:
    def _lbl(key: str, text: str) -> str:
        return f"• {text} •" if active_tab == key else text

    rows: list[list[InlineKeyboardButton]] = [
        [
            InlineKeyboardButton(text=_lbl("groups", "🛡 Groups"), callback_data="owner:tab:groups"),
            InlineKeyboardButton(text=_lbl("giveaways", "🎁 Live"), callback_data="owner:tab:giveaways"),
        ],
        [
            InlineKeyboardButton(text=_lbl("people", "👤 People"), callback_data="owner:tab:people"),
            InlineKeyboardButton(text=_lbl("logs", "📋 Logs"), callback_data="owner:tab:logs"),
        ],
        [
            InlineKeyboardButton(text=_lbl("payments", "💰 Payments"), callback_data="owner:tab:payments"),
        ],
    ]
    if active_tab == "groups" and groups_rows:
        for group, cfg in groups_rows[:6]:
            short_title = (group.title or "Group")[:18]
            lock_label = f"🔓 Unlock {short_title}" if cfg.chat_locked else f"🔒 Lock {short_title}"
            rows.append(
                [InlineKeyboardButton(text=lock_label, callback_data=f"owner:lock:{group.group_id}")]
            )
    rows.append([InlineKeyboardButton(text="🔄 Refresh", callback_data=f"owner:tab:{active_tab}")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _render_groups_tab(rows) -> tuple[str, InlineKeyboardMarkup]:
    if not rows:
        text = (
            "🛡 <b>Owner Dashboard — @elitemoderationbot</b>\\n\\n"
            "No groups connected yet.\\n"
            "Add me as admin in a group to register it."
        )
        return text, _dashboard_nav_keyboard("groups", rows)

    lines = [
        "🛡 <b>Owner Dashboard — Groups</b>",
        f"Total Groups: <b>{len(rows)}</b>\\n",
    ]
    for idx, (group, cfg) in enumerate(rows, start=1):
        if group.username:
            handle_link = f"@{html.escape(group.username)}"
        else:
            handle_link = "Private Group"
        live = giveaway_service.get_active(group.group_id) is not None
        status_parts = ["Locked" if cfg.chat_locked else "Open"]
        if live:
            status_parts.append("🎁 Live Event")
        if cfg.daily_giveaway_enabled:
            status_parts.append("📅 Daily Active")
        lines.append(
            f"{idx}. <b>{html.escape(group.title)}</b> ({handle_link})\\n"
            f"   • <b>ID:</b> <code>{group.group_id}</code> · <b>Vault:</b> {cfg.star_balance}⭐\\n"
            f"   • <b>Status:</b> {' · '.join(status_parts)}"
        )
    return "\\n".join(lines), _dashboard_nav_keyboard("groups", rows)


async def _render_people_tab(repo: GuardianRepository) -> tuple[str, InlineKeyboardMarkup]:
    total = await repo.count_users()
    users = await repo.list_recent_users(limit=15)
    if not users:
        text = (
            "👤 <b>Owner Dashboard — People</b>\\n\\n"
            f"Total Users: <b>{total}</b>\\n"
            "No users recorded yet."
        )
        return text, _dashboard_nav_keyboard("people")

    lines = [
        "👤 <b>Owner Dashboard — People</b>",
        f"Total Seen: <b>{total}</b> · Showing latest {len(users)}\\n",
    ]
    for idx, u in enumerate(users, start=1):
        handle = f"@{html.escape(u.username)}" if u.username else "no username"
        name = html.escape((u.first_name or "Member")[:28])
        lines.append(
            f"{idx}. <b>{name}</b> ({handle})\\n"
            f"   • ID: <code>{u.user_id}</code> · Seen: {_fmt_ts(u.last_seen_at)}"
        )
    return "\\n".join(lines), _dashboard_nav_keyboard("people")


async def _render_logs_tab(repo: GuardianRepository) -> tuple[str, InlineKeyboardMarkup]:
    rows = await repo.list_recent_moderation_logs(limit=12)
    if not rows:
        text = (
            "📋 <b>Owner Dashboard — Logs</b>\\n\\n"
            "No moderation actions logged yet."
        )
        return text, _dashboard_nav_keyboard("logs")

    lines = [
        "📋 <b>Owner Dashboard — Logs</b>",
        f"Latest <b>{len(rows)}</b> moderation action(s)\\n",
    ]
    for idx, (entry, group_title) in enumerate(rows, start=1):
        gname = html.escape((group_title or str(entry.group_id))[:24])
        reason = html.escape((entry.reason or "—")[:64])
        lines.append(
            f"{idx}. <b>{html.escape(entry.action.upper())}</b> in <b>{gname}</b>\\n"
            f"   • Target: <code>{entry.target_user_id}</code> · By: <code>{entry.admin_user_id}</code>\\n"
            f"   • {reason} <i>({_fmt_ts(entry.created_at)})</i>"
        )
    return "\\n".join(lines), _dashboard_nav_keyboard("logs")


async def _render_payments_tab(repo: GuardianRepository) -> tuple[str, InlineKeyboardMarkup]:
    paid_count, total_stars, total_fees, refunded_count = await repo.get_payment_totals()
    payments = await repo.list_recent_payments(limit=10)
    airdrops = await repo.list_recent_airdrops(limit=5)

    lines = [
        "💰 <b>Owner Dashboard — Payments</b>",
        f"Paid: <b>{paid_count}</b> · Volume: <b>{total_stars}⭐</b> · Fees: <b>{total_fees}⭐</b> · Refunded: <b>{refunded_count}</b>",
    ]

    if airdrops:
        lines.append("\\n<b>Recent Airdrops:</b>")
        for d in airdrops:
            state = "Active" if d.is_active else "Ended"
            lines.append(
                f"• <code>{html.escape(d.code)}</code> — {html.escape(d.gift_label)} "
                f"({d.claimed_slots}/{d.total_slots} claimed · {state})"
            )

    if not payments:
        lines.append("\\nNo Star payments recorded yet.")
    else:
        lines.append("\\n<b>Latest Transactions:</b>")
        for idx, p in enumerate(payments, start=1):
            who = f"@{html.escape(p.username)}" if p.username else f"<code>{p.user_id}</code>"
            fee_txt = f" (+{p.fee_stars}⭐ fee)" if p.fee_stars > 0 else ""
            lines.append(
                f"{idx}. <b>{html.escape(p.payment_type)}</b> · <b>{p.total_stars}⭐</b>{fee_txt} [{html.escape(p.status)}]\\n"
                f"   • {who} · {html.escape((p.details or '—')[:56])} <i>({_fmt_ts(p.created_at)})</i>"
            )
    return "\\n".join(lines), _dashboard_nav_keyboard("payments")


async def _render_giveaways_tab(repo: GuardianRepository) -> tuple[str, InlineKeyboardMarkup]:
    active_airdrops = await repo.list_active_airdrops()
    active_daily = await repo.list_active_daily_giveaways()
    active_events = [ev for ev in giveaway_service._events.values() if ev.active]

    total_active = len(active_airdrops) + len(active_events) + len(active_daily)
    lines = [
        "🎁 <b>Owner Dashboard — Live Giveaways</b>",
        f"Active Now: <b>{total_active}</b> "
        f"(<b>{len(active_airdrops)}</b> Raffles · <b>{len(active_events)}</b> Live Events · <b>{len(active_daily)}</b> Daily)",
    ]

    lines.append("\\n<b>🎟 Active Timed Raffle Airdrops:</b>")
    if not active_airdrops:
        lines.append("<i>None active right now.</i>")
    else:
        for idx, d in enumerate(active_airdrops, start=1):
            req = (
                html.escape(d.required_chat_title or str(d.required_chat_id))
                if d.required_chat_id
                else "Open"
            )
            lines.append(
                f"{idx}. <code>{html.escape(d.code)}</code> — {html.escape(d.gift_label)}\\n"
                f"   • Entries: <b>{d.claimed_slots}</b> · Winners: <b>{d.total_slots}</b> · Left: <b>{_fmt_remaining(d.ends_at)}</b>\\n"
                f"   • Gate: {req}"
            )

    lines.append("\\n<b>🏁 Active Live Group Events:</b>")
    if not active_events:
        lines.append("<i>None active right now.</i>")
    else:
        now_ts = time.time()
        for idx, ev in enumerate(active_events, start=1):
            mode_label = "Staying Still" if ev.mode == "still" else "Chat Race"
            rem = max(0, int(ev.ends_at - now_ts)) if ev.ends_at else 0
            mins, secs = divmod(rem, 60)
            left_txt = f"{mins}m {secs}s" if mins else f"{secs}s"
            lines.append(
                f"{idx}. <b>{mode_label}</b> (<code>{ev.group_id}</code>)\\n"
                f"   • Prize: {html.escape(str(ev.prize))} · Left: <b>{left_txt}</b>"
            )

    lines.append("\\n<b>📅 Active Daily Giveaways:</b>")
    if not active_daily:
        lines.append("<i>None active right now.</i>")
    else:
        for idx, (grp, cfg) in enumerate(active_daily, start=1):
            gname = html.escape((grp.title or str(grp.group_id))[:28])
            sched = html.escape(format_race_remaining(cfg.daily_last_payout_day))
            lines.append(
                f"{idx}. <b>{gname}</b> (<code>{grp.group_id}</code>)\\n"
                f"   • {html.escape(cfg.daily_gift_label)} × Top {cfg.daily_top_n} · Vault: {cfg.star_balance}⭐ · Ends: {sched}"
            )

    return "\\n".join(lines), _dashboard_nav_keyboard("giveaways")


async def _render_tab(repo: GuardianRepository, tab: str) -> tuple[str, InlineKeyboardMarkup]:
    if tab == "giveaways":
        return await _render_giveaways_tab(repo)
    if tab == "people":
        return await _render_people_tab(repo)
    if tab == "logs":
        return await _render_logs_tab(repo)
    if tab == "payments":
        return await _render_payments_tab(repo)
    rows = await repo.list_groups_with_settings()
    return _render_groups_tab(rows)


@router.message(Command("dashboard"))
async def cmd_owner_dashboard(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not _is_bot_owner(message.from_user.id):
        await message.reply("Access denied. Bot owner only.")
        return
    repo = GuardianRepository(session)
    text, markup = await _render_tab(repo, "groups")
    await message.reply(text, reply_markup=markup)


async def _deliver_dashboard(callback: CallbackQuery, text: str, markup: InlineKeyboardMarkup) -> None:
    if not callback.message:
        return
    if getattr(callback.message, "text", None) is not None:
        try:
            await callback.message.edit_text(text, reply_markup=markup)
            return
        except TelegramAPIError as exc:
            if "message is not modified" in str(exc).lower():
                return
    await callback.message.answer(text, reply_markup=markup)


@router.callback_query(F.data == "owner:open")
async def cb_owner_open(callback: CallbackQuery, session: AsyncSession) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    repo = GuardianRepository(session)
    text, markup = await _render_tab(repo, "groups")
    if callback.message:
        await callback.message.answer(text, reply_markup=markup)
    await callback.answer()


@router.callback_query(F.data.startswith("owner:tab:"))
async def cb_owner_tab(callback: CallbackQuery, session: AsyncSession) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    tab = (callback.data or "").split(":", 2)[2]
    if tab not in {"groups", "giveaways", "people", "logs", "payments"}:
        tab = "groups"
    repo = GuardianRepository(session)
    text, markup = await _render_tab(repo, tab)
    await _deliver_dashboard(callback, text, markup)
    await callback.answer()


@router.callback_query(F.data.startswith("owner:lock:"))
async def cb_owner_toggle_lock(callback: CallbackQuery, session: AsyncSession) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    try:
        group_id = int((callback.data or "").split(":", 2)[2])
    except (IndexError, ValueError):
        await callback.answer("Invalid group ID.", show_alert=True)
        return
    repo = GuardianRepository(session)
    rows = await repo.list_groups_with_settings()
    target = next((cfg for g, cfg in rows if g.group_id == group_id), None)
    if target is None:
        await callback.answer("Group not found.", show_alert=True)
        return
    await repo.update_setting(group_id, callback.from_user.id, "chat_locked", not target.chat_locked)
    updated_rows = await repo.list_groups_with_settings()
    text, markup = _render_groups_tab(updated_rows)
    await _deliver_dashboard(callback, text, markup)
    await callback.answer("Updated lock status.")
`,
  },
  {
    path: 'tg_guardian/handlers/giveaway.py',
    language: 'python',
    category: 'Handlers',
    summary: 'DM-only group-owner giveaway & Star Vault commands with group selector first (hidden from group chats).',
    content: `from __future__ import annotations

import asyncio
import html
import logging
import re
import secrets
import time
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from urllib.parse import quote
from aiogram import Bot, F, Router
from aiogram.exceptions import TelegramAPIError, TelegramRetryAfter
from aiogram.filters import Command
from aiogram.types import (
    CallbackQuery,
    ChosenInlineResult,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    InlineQuery,
    InlineQueryResultArticle,
    InputTextMessageContent,
    KeyboardButton,
    KeyboardButtonRequestUsers,
    LabeledPrice,
    Message,
    MessageOriginChannel,
    MessageOriginChat,
    MessageOriginHiddenUser,
    MessageOriginUser,
    PreCheckoutQuery,
    ReplyKeyboardMarkup,
    ReplyKeyboardRemove,
)
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import GiftAirdrop, GiftAirdropClaim, Group, GroupSettings
from database.repositories import GuardianRepository
from modules.giveaway.daily_stars import (
    DAILY_RACE_DURATION_SEC,
    GIFT_PRESETS,
    MAX_DAILY_WINNERS,
    MAX_GIFT_COMMENT_LEN,
    MAX_GIFT_STARS,
    deliver_daily_payout,
    format_race_remaining,
    get_gift_menu_items,
    make_race_marker,
    pick_available_gift_id,
    preferred_emoji_from_label,
    resolve_gift_choice,
    resolve_gift_spec,
    send_gift_with_retry,
    utc_day_key,
)
from modules.giveaway.service import (
    format_short,
    giveaway_service,
    owner_end_keyboard,
    render_banner,
)
from services.duration_parser import parse_duration
from utils.ephemeral import send_ephemeral_message
from utils.permissions import is_group_owner

logger = logging.getLogger("elitemoderationbot.giveaway")
router = Router(name="giveaway")

MAX_SENDGIFT_RECIPIENTS = 100
MAX_SENDGIFT_PER_USER = 20
SENDGIFT_FEE_THRESHOLD_STARS = 100
SENDGIFT_FEE_PERCENT = 10
PENDING_ORDER_TTL_SEC = 86400


def _is_bot_owner(user_id: int | None) -> bool:
    if user_id is None:
        return False
    from config import get_settings

    return user_id in get_settings().super_admin_ids


def _calculate_sendgifts_pricing(
    subtotal_stars: int, user_id: int | None = None
) -> tuple[int, int]:
    """Returns (fee_stars, total_stars). 10% fee when subtotal >= 100⭐; 0 fee below or for bot owner."""
    subtotal = max(0, int(subtotal_stars))
    if _is_bot_owner(user_id):
        return 0, subtotal
    fee = (subtotal * SENDGIFT_FEE_PERCENT) // 100 if subtotal >= SENDGIFT_FEE_THRESHOLD_STARS else 0
    return fee, subtotal + fee

# {owner_user_id: group_id}
OWNER_SELECTED_GROUP: dict[int, int] = {}
# {owner_user_id: state_dict}
DAILY_WIZARD: dict[int, dict[str, object]] = {}
# {owner_user_id: state_dict}
GIVEAWAY_WIZARD: dict[int, dict[str, object]] = {}
# {user_id: state_dict}
SEND_GIFTS_WIZARD: dict[int, dict[str, object]] = {}
# {user_id: state_dict}
AIRDROP_WIZARD: dict[int, dict[str, object]] = {}
AIRDROP_POST_WIZARD: dict[int, str] = {}
# {payload: order_dict}
PENDING_SEND_GIFTS: dict[str, dict[str, object]] = {}
# {payload: order_dict}
PENDING_AIRDROPS: dict[str, dict[str, object]] = {}
# {payload: order_dict}
PENDING_VAULT_DEPOSITS: dict[str, dict[str, object]] = {}
# {user_id: [message_id, ...]} — tracks active wizard/invoice messages for /cancel cleanup
USER_FLOW_MESSAGES: dict[int, list[int]] = {}
# Airdrop flood-safety & concurrency state
_BOT_USERNAME_CACHE: str | None = None
_AIRDROP_LOCKS: dict[str, asyncio.Lock] = {}
_AIRDROP_CLOSED_CODES: set[str] = set()
_AIRDROP_FINALIZED_CODES: set[str] = set()
_AIRDROP_PAUSED_UNTIL: dict[str, float] = {}
_AIRDROP_LOW_BAL_ALERT_TS: dict[str, float] = {}
_AIRDROP_GIFT_ID_CACHE: dict[str, str] = {}
_AIRDROP_INFLIGHT: dict[str, int] = {}
_AIRDROP_SEND_SEMAPHORES: dict[int, asyncio.Semaphore] = {}
_AIRDROP_MAX_CONCURRENT_SENDS = 8
_AIRDROP_LOW_BAL_PAUSE_SEC = 20.0
_AIRDROP_ALERT_COOLDOWN_SEC = 300.0
_AIRDROP_BROADCAST_HOLD_SEC = 60.0
_DRAW_RUNNING_CODES: set[str] = set()
_AIRDROP_BROADCAST_MSGS: dict[str, list[tuple[int, int]]] = {}
_BACKGROUND_TASKS: set[asyncio.Task[object]] = set()
AIRDROP_DURATIONS: tuple[int, ...] = (120, 300, 600, 900)


def _track_bg_task(coro) -> asyncio.Task[object] | None:
    try:
        task = asyncio.create_task(coro)
    except RuntimeError:
        return None
    _BACKGROUND_TASKS.add(task)
    task.add_done_callback(_BACKGROUND_TASKS.discard)
    return task


async def cancel_background_tasks() -> None:
    tasks = list(_BACKGROUND_TASKS)
    for task in tasks:
        task.cancel()
    for task in tasks:
        with suppress(asyncio.CancelledError):
            await task
    _BACKGROUND_TASKS.clear()


async def _ensure_dm_user(session: AsyncSession | None, user) -> None:
    if session is None or user is None or getattr(user, "is_bot", False):
        return
    repo = GuardianRepository(session)
    await repo.upsert_user(
        user_id=user.id,
        first_name=getattr(user, "first_name", None) or f"User {user.id}",
        username=getattr(user, "username", None),
        last_name=getattr(user, "last_name", None),
    )


def _normalize_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _format_duration_label(seconds: int) -> str:
    sec = max(0, int(seconds))
    if sec >= 60 and sec % 60 == 0:
        mins = sec // 60
        return f"{mins} min"
    if sec >= 60:
        mins, rem = divmod(sec, 60)
        return f"{mins}m {rem}s"
    return f"{sec}s"


def _format_time_remaining(ends_at: datetime | None, now: datetime | None = None) -> str:
    target = _normalize_utc(ends_at)
    if target is None:
        return "—"
    cur = _normalize_utc(now) or datetime.now(timezone.utc)
    rem = int((target - cur).total_seconds())
    if rem <= 0:
        return "Ending now"
    return _format_duration_label(rem)


def _get_airdrop_send_sem() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    key = id(loop)
    sem = _AIRDROP_SEND_SEMAPHORES.get(key)
    if sem is None:
        sem = asyncio.Semaphore(_AIRDROP_MAX_CONCURRENT_SENDS)
        _AIRDROP_SEND_SEMAPHORES[key] = sem
        if len(_AIRDROP_SEND_SEMAPHORES) > 8:
            for old_key in list(_AIRDROP_SEND_SEMAPHORES.keys())[:-4]:
                _AIRDROP_SEND_SEMAPHORES.pop(old_key, None)
    return sem


def _get_airdrop_lock(code: str) -> asyncio.Lock:
    lock = _AIRDROP_LOCKS.get(code)
    if lock is None:
        lock = asyncio.Lock()
        _AIRDROP_LOCKS[code] = lock
        if len(_AIRDROP_LOCKS) > 500:
            for k in list(_AIRDROP_LOCKS.keys())[:250]:
                if (
                    k in _AIRDROP_CLOSED_CODES
                    and _AIRDROP_INFLIGHT.get(k, 0) == 0
                    and not _AIRDROP_LOCKS[k].locked()
                ):
                    _AIRDROP_LOCKS.pop(k, None)
                    _AIRDROP_GIFT_ID_CACHE.pop(k, None)
    return lock


async def _get_bot_username(bot: Bot) -> str | None:
    global _BOT_USERNAME_CACHE
    if _BOT_USERNAME_CACHE:
        return _BOT_USERNAME_CACHE
    try:
        me = await bot.get_me()
        if getattr(me, "username", None):
            _BOT_USERNAME_CACHE = me.username
    except TelegramAPIError:
        pass
    return _BOT_USERNAME_CACHE


def _is_balance_low_error(exc: Exception) -> bool:
    err_l = str(exc).lower()
    return (
        "balance_too_low" in err_l
        or "not enough stars" in err_l
        or "insufficient balance" in err_l
    )


def _is_start_required_error(exc: Exception) -> bool:
    err_l = str(exc).lower()
    return (
        "user not found" in err_l
        or "can't initiate" in err_l
        or "bot was blocked" in err_l
        or "user is deactivated" in err_l
    )


async def _retry_telegram_call(factory, *, retries: int = 3):
    last_exc: Exception | None = None
    for attempt in range(retries):
        try:
            return await factory()
        except TelegramRetryAfter as exc:
            last_exc = exc
            if attempt + 1 >= retries:
                break
            await asyncio.sleep(min(float(exc.retry_after) + 0.3, 12.0))
        except TelegramAPIError as exc:
            if "message is not modified" in str(exc).lower():
                return None
            raise
    if last_exc:
        raise last_exc
    return None


def _track_msg(user_id: int, *msg_ids: int | None) -> None:
    bucket = USER_FLOW_MESSAGES.setdefault(user_id, [])
    for mid in msg_ids:
        if isinstance(mid, int) and mid not in bucket:
            bucket.append(mid)
    if len(bucket) > 100:
        del bucket[:-100]


async def _reply_tracked(message: Message, text: str, **kwargs) -> Message:
    sent = await message.reply(text, **kwargs)
    if message.from_user and message.chat.type == "private":
        _track_msg(message.from_user.id, message.message_id, sent.message_id)
    return sent


async def _delete_messages_safe(bot: Bot, chat_id: int, msg_ids: list[int]) -> int:
    deleted = 0
    seen: set[int] = set()
    for mid in msg_ids:
        if mid in seen:
            continue
        seen.add(mid)
        try:
            await bot.delete_message(chat_id=chat_id, message_id=mid)
            deleted += 1
        except TelegramAPIError:
            try:
                await bot.edit_message_reply_markup(
                    chat_id=chat_id, message_id=mid, reply_markup=None
                )
            except TelegramAPIError:
                pass
    return deleted


def _schedule_delete_after(bot: Bot, chat_id: int, msg_id: int, delay_sec: float = 4.0) -> None:
    async def _worker() -> None:
        await asyncio.sleep(delay_sec)
        try:
            await bot.delete_message(chat_id=chat_id, message_id=msg_id)
        except TelegramAPIError:
            pass

    asyncio.create_task(_worker())


def _cancel_user_pending_orders(user_id: int) -> tuple[int, list[int]]:
    removed = 0
    invoice_msg_ids: list[int] = []
    for store in (PENDING_SEND_GIFTS, PENDING_AIRDROPS, PENDING_VAULT_DEPOSITS):
        for payload, order in list(store.items()):
            if int(order.get("sender_id", 0)) == user_id:
                store.pop(payload, None)
                removed += 1
                inv_mid = order.get("invoice_msg_id")
                if isinstance(inv_mid, int):
                    invoice_msg_ids.append(inv_mid)
    return removed, invoice_msg_ids


async def _cancel_all_for_user(
    bot: Bot,
    user_id: int,
    dm_chat_id: int | None = None,
    extra_msg_ids: list[int] | None = None,
) -> tuple[bool, int]:
    had_wizard = False
    to_delete: list[int] = list(USER_FLOW_MESSAGES.pop(user_id, ()))
    if extra_msg_ids:
        to_delete.extend(extra_msg_ids)

    sg = SEND_GIFTS_WIZARD.pop(user_id, None)
    if sg is not None:
        had_wizard = True
        picker_id = sg.pop("picker_msg_id", None)
        if isinstance(picker_id, int):
            to_delete.append(picker_id)
    if DAILY_WIZARD.pop(user_id, None) is not None:
        had_wizard = True
    if GIVEAWAY_WIZARD.pop(user_id, None) is not None:
        had_wizard = True
    if AIRDROP_WIZARD.pop(user_id, None) is not None:
        had_wizard = True
    if AIRDROP_POST_WIZARD.pop(user_id, None) is not None:
        had_wizard = True

    cancelled_orders, inv_msg_ids = _cancel_user_pending_orders(user_id)
    to_delete.extend(inv_msg_ids)
    deleted = 0
    if dm_chat_id is not None and to_delete:
        deleted = await _delete_messages_safe(bot, dm_chat_id, to_delete)
    return (had_wizard or cancelled_orders > 0 or deleted > 0), deleted


def _clear_other_wizards(user_id: int, keep: str | None = None) -> None:
    if keep != "daily":
        DAILY_WIZARD.pop(user_id, None)
    if keep != "giveaway":
        GIVEAWAY_WIZARD.pop(user_id, None)
    if keep != "sendgifts":
        SEND_GIFTS_WIZARD.pop(user_id, None)
    if keep != "airdrop":
        AIRDROP_WIZARD.pop(user_id, None)
    if keep != "airdrop_post":
        AIRDROP_POST_WIZARD.pop(user_id, None)


def _prune_stale_orders() -> None:
    now = time.time()
    for store in (PENDING_SEND_GIFTS, PENDING_AIRDROPS, PENDING_VAULT_DEPOSITS):
        stale = [
            k
            for k, v in store.items()
            if now - float(v.get("created_at", 0.0)) > PENDING_ORDER_TTL_SEC
        ]
        for k in stale:
            store.pop(k, None)


def _format_group_display(group: Group | None, fallback_title: str = "Group") -> str:
    if group is None:
        return f"<b>{html.escape(fallback_title)}</b>"
    safe_title = html.escape(group.title or fallback_title)
    if group.username:
        return f"@{html.escape(group.username)} (<b>{safe_title}</b>)"
    return f"<b>{safe_title}</b> (<code>{group.group_id}</code>)"


def _format_group_short(group: Group | None, fallback_title: str = "Group") -> str:
    if group is None:
        return html.escape(fallback_title)
    if group.username:
        return f"@{html.escape(group.username)}"
    return f"<b>{html.escape(group.title or fallback_title)}</b>"


async def _refresh_group_record(
    bot: Bot, session: AsyncSession, group_id: int
) -> tuple[Group, GroupSettings] | None:
    repo = GuardianRepository(session)
    pair = await repo.get_group_with_settings(group_id)
    if not pair:
        return None
    group, cfg = pair
    if not group.username:
        try:
            chat = await bot.get_chat(group_id)
            if chat.username or (chat.title and chat.title != group.title):
                await repo.get_or_create_group_settings(
                    group_id,
                    chat.title or group.title,
                    chat.username,
                    sync_username=True,
                )
                refreshed = await repo.get_group_with_settings(group_id)
                if refreshed:
                    return refreshed
        except TelegramAPIError:
            pass
    return group, cfg


async def _get_owned_groups(
    bot: Bot, session: AsyncSession, user_id: int
) -> list[tuple[Group, GroupSettings]]:
    repo = GuardianRepository(session)
    all_groups = await repo.list_groups_with_settings()
    owned: list[tuple[Group, GroupSettings]] = []
    for group, settings in all_groups:
        if await is_group_owner(bot, group.group_id, user_id):
            owned.append((group, settings))
    return owned


def _group_picker_keyboard(
    owned: list[tuple[Group, GroupSettings]]
) -> InlineKeyboardMarkup:
    rows = []
    for group, _ in owned:
        label = (
            f"📢 @{group.username} · {group.title}"[:42]
            if group.username
            else f"📢 {group.title}"[:42]
        )
        rows.append(
            [InlineKeyboardButton(text=label, callback_data=f"gvpick:{group.group_id}")]
        )
    return InlineKeyboardMarkup(inline_keyboard=rows)


async def _notify_dm_only(message: Message) -> None:
    """In group chats: delete owner's command and show an ephemeral DM button."""
    if not message.from_user:
        return
    if not await is_group_owner(message.bot, message.chat.id, message.from_user.id):
        return
    try:
        await message.delete()
    except TelegramAPIError:
        pass
    me = await message.bot.get_me()
    dm_url = f"https://t.me/{me.username}?start=giveaway" if me.username else None
    markup = (
        InlineKeyboardMarkup(
            inline_keyboard=[[InlineKeyboardButton(text="Open Bot DM", url=dm_url)]]
        )
        if dm_url
        else None
    )
    await send_ephemeral_message(
        bot=message.bot,
        chat_id=message.chat.id,
        receiver_user_id=message.from_user.id,
        text=(
            "🔒 Giveaway &amp; Star Vault commands work <b>only in my DM</b>.\\n"
            "Open our private chat to manage your group."
        ),
        reply_markup=markup,
    )


async def _resolve_dm_group(
    message: Message, session: AsyncSession
) -> tuple[Group, GroupSettings] | None:
    if message.chat.type != "private":
        await _notify_dm_only(message)
        return None
    if not message.from_user:
        return None
    owned = await _get_owned_groups(message.bot, session, message.from_user.id)
    if not owned:
        await message.reply(
            "You don't own any connected groups yet.\\n"
            "Add me as an admin in a group you own, then run /pickgc here."
        )
        return None
    selected_id = OWNER_SELECTED_GROUP.get(message.from_user.id)
    if selected_id is not None:
        for group, settings in owned:
            if group.group_id == selected_id:
                refreshed = await _refresh_group_record(message.bot, session, group.group_id)
                return refreshed or (group, settings)
    await message.reply(
        "<b>Select a connected group/channel first:</b>",
        reply_markup=_group_picker_keyboard(owned),
    )
    return None


def _vault_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="🚀 Start 1-Day Giveaway", callback_data=f"sd:begin:{group_id}"
                ),
            ],
            [
                InlineKeyboardButton(
                    text="+100 ⭐ Deposit", callback_data=f"vault:fund:{group_id}:100"
                ),
                InlineKeyboardButton(
                    text="🏁 End This Giveaway", callback_data=f"vault:payout:{group_id}"
                ),
            ],
            [
                InlineKeyboardButton(text="🔄 Switch Group", callback_data="gvswitch"),
            ],
        ]
    )


def _winners_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="Top 1", callback_data=f"sd:win:{group_id}:1"),
                InlineKeyboardButton(text="Top 2", callback_data=f"sd:win:{group_id}:2"),
                InlineKeyboardButton(text="Top 3", callback_data=f"sd:win:{group_id}:3"),
                InlineKeyboardButton(text="Top 5", callback_data=f"sd:win:{group_id}:5"),
            ],
            [
                InlineKeyboardButton(text="Top 10", callback_data=f"sd:win:{group_id}:10"),
                InlineKeyboardButton(text="Top 15", callback_data=f"sd:win:{group_id}:15"),
                InlineKeyboardButton(text="Top 20", callback_data=f"sd:win:{group_id}:20"),
            ],
            [InlineKeyboardButton(text="Cancel", callback_data="sd:cancel")],
        ]
    )


async def _gifts_keyboard(bot: Bot, group_id: int) -> InlineKeyboardMarkup:
    items = await get_gift_menu_items(bot)
    rows: list[list[InlineKeyboardButton]] = []
    for i in range(0, len(items), 2):
        row = [
            InlineKeyboardButton(text=label, callback_data=f"sd:gift:{group_id}:{key}")
            for key, label in items[i : i + 2]
        ]
        rows.append(row)
    rows.append(
        [
            InlineKeyboardButton(text="« Back", callback_data=f"sd:begin:{group_id}"),
            InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _comment_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="💬 Comment", callback_data=f"sd:cmt:{group_id}:yes"),
                InlineKeyboardButton(text="Not Required", callback_data=f"sd:cmt:{group_id}:no"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data=f"sd:step_gift:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
            ],
        ]
    )


def _format_deposit_step(
    group_display: str, state: dict[str, object], star_balance: int
) -> tuple[str, InlineKeyboardMarkup]:
    group_id = int(state["group_id"])  # type: ignore[arg-type]
    top_n = int(state["top_n"])  # type: ignore[arg-type]
    gift_label = str(state["gift_label"])
    gift_cost = int(state["gift_cost"])  # type: ignore[arg-type]
    comment = str(state.get("comment") or "").strip()
    required = top_n * gift_cost
    shortfall = max(0, required - star_balance)
    comment_display = (
        f"<code>{html.escape(comment)}</code>"
        if comment
        else "<i>(none — normal gift)</i>"
    )

    if shortfall > 0:
        status_line = f"⚠️ <b>Deposit needed:</b> <b>{shortfall} Stars</b> to launch this 1-day giveaway."
        primary_row = [
            InlineKeyboardButton(
                text=f"💳 Deposit {shortfall} ⭐",
                callback_data=f"vault:fund:{group_id}:{shortfall}",
            ),
            InlineKeyboardButton(text="🔄 Refresh", callback_data=f"sd:review:{group_id}"),
        ]
    else:
        status_line = "✅ <b>Vault balance covers this giveaway!</b> Ready to launch."
        primary_row = [
            InlineKeyboardButton(
                text="🚀 Start 1-Day Giveaway", callback_data=f"sd:confirm:{group_id}"
            ),
        ]

    text = (
        f"⭐ <b>Step 4/4 — Star Balance Deposit</b>\\n"
        f"<b>Connected:</b> {group_display}\\n"
        f"<b>Winners:</b> Top <b>{top_n}</b> chatters\\n"
        f"<b>Gift:</b> {html.escape(gift_label)} <i>(max {MAX_GIFT_STARS}⭐)</i>\\n"
        f"<b>Comment:</b> {comment_display}\\n"
        f"<b>Duration:</b> <b>1 day only</b> <i>(auto-stops after payout)</i>\\n\\n"
        f"<b>Required Balance:</b> <b>{required} Stars</b> ({top_n} × {gift_cost}⭐)\\n"
        f"<b>Current Vault:</b> <b>{star_balance} Stars</b>\\n"
        f"{status_line}"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            primary_row,
            [
                InlineKeyboardButton(text="« Back", callback_data=f"sd:step_cmt:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
            ],
        ]
    )
    return text, markup


async def _send_stars_invoice(
    bot: Bot,
    chat_id: int,
    user_id: int,
    group_display_plain: str,
    group_id: int,
    amount: int,
) -> None:
    _prune_stale_orders()
    payload = f"starvault:{group_id}:{amount}:{secrets.token_hex(3)}"
    PENDING_VAULT_DEPOSITS[payload] = {
        "sender_id": user_id,
        "group_id": group_id,
        "amount": amount,
        "created_at": time.time(),
    }
    try:
        invoice_msg = await bot.send_invoice(
            chat_id=chat_id,
            title=f"Daily Giveaway Balance (+{amount} Stars)",
            description=f"Deposit {amount} Telegram Stars for {group_display_plain}.",
            payload=payload,
            provider_token="",
            currency="XTR",
            prices=[LabeledPrice(label=f"{amount} Stars Deposit", amount=amount)],
        )
        PENDING_VAULT_DEPOSITS[payload]["invoice_msg_id"] = invoice_msg.message_id
        _track_msg(user_id, invoice_msg.message_id)
    except TelegramAPIError:
        PENDING_VAULT_DEPOSITS.pop(payload, None)
        raise


async def _format_vault_text(
    bot: Bot, session: AsyncSession, group_id: int, fallback_title: str = "Group"
) -> str:
    pair = await _refresh_group_record(bot, session, group_id)
    if pair:
        group, cfg = pair
        group_display = _format_group_display(group, fallback_title)
    else:
        repo = GuardianRepository(session)
        cfg = await repo.get_or_create_group_settings(group_id, fallback_title)
        group_display = html.escape(fallback_title)

    repo = GuardianRepository(session)
    is_24h_race = cfg.daily_giveaway_enabled and (cfg.daily_last_payout_day or "").startswith("t:")
    board_key = cfg.daily_last_payout_day if is_24h_race else utc_day_key()
    leaders = await repo.get_top_chatters(group_id, board_key or utc_day_key(), limit=5)
    if leaders:
        board = "\\n".join(
            f"{idx}. @{html.escape(r.username) if r.username else html.escape(r.first_name)} — <b>{r.message_count}</b> msgs"
            for idx, r in enumerate(leaders, start=1)
        )
    else:
        board = "No clean chat messages recorded in this race yet." if is_24h_race else "No clean chat messages recorded today yet."

    if cfg.daily_giveaway_enabled:
        comment_display = (
            f"<code>{html.escape(cfg.daily_gift_comment)}</code>"
            if (cfg.daily_gift_comment or "").strip()
            else "<i>(none — normal gift)</i>"
        )
        ends_txt = html.escape(format_race_remaining(cfg.daily_last_payout_day))
        daily = (
            f"<b>Status:</b> Active <i>(24-hour race · {ends_txt})</i>\\n"
            f"<b>Prize:</b> Top <b>{cfg.daily_top_n}</b> (1–20) · {html.escape(cfg.daily_gift_label)}\\n"
            f"<b>Comment:</b> {comment_display}\\n"
            f"<b>Required:</b> <b>{cfg.daily_top_n * cfg.daily_gift_cost} Stars</b>"
        )
    else:
        daily = "<b>Status:</b> Inactive <i>(tap Start 1-Day Giveaway below)</i>"

    board_title = "24-Hour Race Leaderboard:" if is_24h_race else "Today's Top Chatters:"
    return (
        f"⭐ <b>Daily Top-Chatter Giveaway</b>\\n"
        f"<b>Connected:</b> {group_display}\\n"
        f"💰 <b>Stored Balance:</b> <b>{cfg.star_balance} Stars</b>\\n"
        f"{daily}\\n\\n"
        f"<b>{board_title}</b>\\n{board}"
    )


async def start_pickgc_flow(message: Message, session: AsyncSession) -> None:
    if not message.from_user:
        return
    owned = await _get_owned_groups(message.bot, session, message.from_user.id)
    if not owned:
        await message.reply(
            "You don't own any connected groups yet.\\n"
            "Add me as an admin in a group you own first."
        )
        return
    await message.reply(
        "<b>Choose a connected group/channel</b> to manage giveaways &amp; Stars:",
        reply_markup=_group_picker_keyboard(owned),
    )


@router.message(Command("pickgc"))
async def cmd_pick_gc(message: Message, session: AsyncSession) -> None:
    if message.chat.type != "private":
        await _notify_dm_only(message)
        return
    await start_pickgc_flow(message, session)


@router.callback_query(F.data == "gvswitch")
async def cb_switch_group(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to switch groups.", show_alert=True)
        return
    owned = await _get_owned_groups(callback.bot, session, callback.from_user.id)
    if not owned:
        await callback.answer("No owned groups found.", show_alert=True)
        return
    await callback.message.edit_text(
        "<b>Choose a connected group/channel</b> to manage giveaways &amp; Stars:",
        reply_markup=_group_picker_keyboard(owned),
    )
    await callback.answer()


@router.callback_query(F.data.startswith("gvpick:"))
async def cb_pick_group(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to select a group.", show_alert=True)
        return
    try:
        group_id = int(callback.data.split(":", 1)[1])
    except ValueError:
        await callback.answer("Invalid group selection.", show_alert=True)
        return
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can manage this group.", show_alert=True)
        return
    OWNER_SELECTED_GROUP[callback.from_user.id] = group_id
    pair = await _refresh_group_record(callback.bot, session, group_id)
    group = pair[0] if pair else None
    text = await _format_vault_text(callback.bot, session, group_id)
    await callback.message.edit_text(
        f"Selected {_format_group_display(group)} for giveaways.\\n\\n{text}",
        reply_markup=_vault_keyboard(group_id),
    )
    await callback.answer(
        f"Selected @{group.username}" if group and group.username else f"Selected {group.title if group else 'Group'}"
    )


def _giveaway_mode_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="⏳ Staying Still (Hold Lead)",
                    callback_data=f"gw:mode:{group_id}:still",
                )
            ],
            [
                InlineKeyboardButton(
                    text="🏁 Chat Race (Most Messages)",
                    callback_data=f"gw:mode:{group_id}:race",
                )
            ],
            [
                InlineKeyboardButton(
                    text="⭐ Daily Giveaway",
                    callback_data=f"sd:begin:{group_id}",
                ),
                InlineKeyboardButton(
                    text="🎁 Gift Airdrop",
                    callback_data="ad:start",
                ),
            ],
            [InlineKeyboardButton(text="Cancel", callback_data="gw:cancel")],
        ]
    )


def _giveaway_duration_keyboard(group_id: int, mode: str) -> InlineKeyboardMarkup:
    if mode == "still":
        return InlineKeyboardMarkup(
            inline_keyboard=[
                [
                    InlineKeyboardButton(text="30s", callback_data=f"gw:dur:{group_id}:30"),
                    InlineKeyboardButton(text="1m", callback_data=f"gw:dur:{group_id}:60"),
                    InlineKeyboardButton(text="2m", callback_data=f"gw:dur:{group_id}:120"),
                ],
                [
                    InlineKeyboardButton(text="3m", callback_data=f"gw:dur:{group_id}:180"),
                    InlineKeyboardButton(text="5m", callback_data=f"gw:dur:{group_id}:300"),
                    InlineKeyboardButton(text="10m", callback_data=f"gw:dur:{group_id}:600"),
                ],
                [
                    InlineKeyboardButton(text="« Back", callback_data=f"gw:step_mode:{group_id}"),
                    InlineKeyboardButton(text="Cancel", callback_data="gw:cancel"),
                ],
            ]
        )
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="30m", callback_data=f"gw:dur:{group_id}:1800"),
                InlineKeyboardButton(text="1h", callback_data=f"gw:dur:{group_id}:3600"),
                InlineKeyboardButton(text="2h", callback_data=f"gw:dur:{group_id}:7200"),
            ],
            [
                InlineKeyboardButton(text="4h", callback_data=f"gw:dur:{group_id}:14400"),
                InlineKeyboardButton(text="6h", callback_data=f"gw:dur:{group_id}:21600"),
                InlineKeyboardButton(text="12h", callback_data=f"gw:dur:{group_id}:43200"),
                InlineKeyboardButton(text="24h", callback_data=f"gw:dur:{group_id}:86400"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data=f"gw:step_mode:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="gw:cancel"),
            ],
        ]
    )


def _giveaway_prize_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="100⭐", callback_data=f"gw:prz:{group_id}:100 stars"),
                InlineKeyboardButton(text="250⭐", callback_data=f"gw:prz:{group_id}:250 stars"),
                InlineKeyboardButton(text="300⭐", callback_data=f"gw:prz:{group_id}:300 stars"),
            ],
            [
                InlineKeyboardButton(text="500⭐", callback_data=f"gw:prz:{group_id}:500 stars"),
                InlineKeyboardButton(text="1000⭐", callback_data=f"gw:prz:{group_id}:1000 stars"),
                InlineKeyboardButton(text="✍️ Custom Prize", callback_data=f"gw:prz:{group_id}:custom"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data=f"gw:step_dur:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="gw:cancel"),
            ],
        ]
    )


def _giveaway_confirm_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="🚀 Launch Giveaway", callback_data=f"gw:launch:{group_id}"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data=f"gw:step_prize:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="gw:cancel"),
            ],
        ]
    )


async def _launch_giveaway_event(
    bot: Bot,
    group: Group,
    mode: str,
    duration_sec: int,
    prize: str,
    started_by: int,
) -> tuple[bool, str, object]:
    group_display = _format_group_display(group)
    if giveaway_service.get_active(group.group_id):
        return False, f"An event is already live in {group_display}. Use /endgiveaway first.", None

    ev = giveaway_service.start_event(
        group_id=group.group_id,
        prize=prize,
        duration_sec=duration_sec,
        started_by=started_by,
        mode=mode,
    )
    try:
        banner_msg = await bot.send_message(
            chat_id=group.group_id,
            text=render_banner(ev),
            reply_markup=owner_end_keyboard(ev.event_id),
        )
    except TelegramAPIError as exc:
        giveaway_service.cancel_event(group.group_id)
        return False, f"Could not post giveaway banner in {group_display}: {html.escape(str(exc))}", None

    ev.banner_message_id = banner_msg.message_id

    try:
        await bot.pin_chat_message(
            chat_id=group.group_id,
            message_id=banner_msg.message_id,
            disable_notification=False,
        )
        ev.pinned = True
    except TelegramAPIError as exc:
        logger.warning("Could not pin giveaway banner in %s: %s", group.group_id, exc)

    mode_label = "⏳ Staying Still" if mode == "still" else "🏁 Chat Race"
    confirm_text = (
        f"🚀 <b>Live Giveaway Started in {group_display}!</b>\\n\\n"
        f"• <b>Mode:</b> {mode_label}\\n"
        f"• <b>Prize:</b> {html.escape(ev.prize)}\\n"
        f"• <b>Duration:</b> {format_short(duration_sec)}\\n"
        f"📌 <i>Banner broadcasted and pinned in group chat.</i>\\n"
        f"<i>Admins and owners are excluded from winning.</i>"
    )
    return True, confirm_text, ev


@router.message(Command("giveaway"))
async def cmd_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target or not message.from_user:
        return
    group, _ = target
    group_display = _format_group_display(group)

    parts = (message.text or "").split()[1:]
    if not parts:
        _clear_other_wizards(message.from_user.id, keep="giveaway")
        GIVEAWAY_WIZARD[message.from_user.id] = {
            "group_id": group.group_id,
            "group_display": group_display,
            "step": "mode",
            "mode": "still",
            "duration_sec": 120,
            "prize": "300 stars",
        }
        await _reply_tracked(
            message,
            f"🎁 <b>Launch a Live Giveaway</b> — {group_display}\\n\\n"
            f"Choose the giveaway competition mode:\\n\\n"
            f"• ⏳ <b>Staying Still:</b> Members message to take the lead. Hold without interruption to win!\\n"
            f"• 🏁 <b>Chat Race:</b> Members race to send the most messages before timer expires!\\n\\n"
            f"<i>Admins and owners are automatically excluded from participating.</i>",
            reply_markup=_giveaway_mode_keyboard(group.group_id),
        )
        return

    mode = "still"
    dur_token = parts[0]
    prize_tokens = parts[1:]

    if parts[0].lower() in {"still", "hold", "stay", "staying"}:
        mode = "still"
        dur_token = parts[1] if len(parts) > 1 else "2m"
        prize_tokens = parts[2:] if len(parts) > 2 else []
    elif parts[0].lower() in {"race", "msgs", "activity"}:
        mode = "race"
        dur_token = parts[1] if len(parts) > 1 else "2h"
        prize_tokens = parts[2:] if len(parts) > 2 else []

    parsed_dur = parse_duration(dur_token)
    if mode == "still":
        duration_sec = parsed_dur if parsed_dur and 10 <= parsed_dur <= 86400 else 120
    else:
        duration_sec = parsed_dur if parsed_dur and 60 <= parsed_dur <= 604800 else 7200

    prize = " ".join(prize_tokens).strip()[:128] or "300 stars"
    ok, text, ev = await _launch_giveaway_event(
        bot=message.bot,
        group=group,
        mode=mode,
        duration_sec=duration_sec,
        prize=prize,
        started_by=message.from_user.id,
    )
    if not ok:
        await message.reply(text)
        return

    markup = owner_end_keyboard(ev.event_id) if ev else None
    await message.reply(text, reply_markup=markup)


@router.callback_query(F.data.startswith("gw:"))
async def cb_giveaway_wizard(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use giveaway commands in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    parts = callback.data.split(":", 3)
    action = parts[1]
    _clear_other_wizards(user_id, keep="giveaway")

    if action == "cancel":
        await _cancel_all_for_user(
            callback.bot,
            user_id,
            dm_chat_id=callback.message.chat.id,
            extra_msg_ids=[callback.message.message_id],
        )
        note = await callback.bot.send_message(
            chat_id=callback.message.chat.id,
            text="✅ Giveaway setup cancelled.",
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(callback.bot, callback.message.chat.id, note.message_id)
        await callback.answer("Cancelled.")
        return

    try:
        group_id = int(parts[2])
    except (IndexError, ValueError):
        await callback.answer("Invalid giveaway request.", show_alert=True)
        return

    if not await is_group_owner(callback.bot, group_id, user_id):
        await callback.answer("Only the group owner can manage giveaways.", show_alert=True)
        return

    pair = await _refresh_group_record(callback.bot, session, group_id)
    target_group = pair[0] if pair else None
    group_display = _format_group_display(target_group)

    wiz = GIVEAWAY_WIZARD.setdefault(
        user_id,
        {
            "group_id": group_id,
            "group_display": group_display,
            "step": "mode",
            "mode": "still",
            "duration_sec": 120,
            "prize": "300 stars",
        },
    )
    wiz["group_id"] = group_id
    wiz["group_display"] = group_display

    if action == "step_mode":
        wiz["step"] = "mode"
        await callback.message.edit_text(
            f"🎁 <b>Launch a Live Giveaway</b> — {group_display}\\n\\n"
            f"Choose the giveaway competition mode:\\n\\n"
            f"• ⏳ <b>Staying Still:</b> Members message to take the lead. Hold without interruption to win!\\n"
            f"• 🏁 <b>Chat Race:</b> Members race to send the most messages before timer expires!\\n\\n"
            f"<i>Admins and owners are automatically excluded from participating.</i>",
            reply_markup=_giveaway_mode_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "mode":
        mode = parts[3] if len(parts) > 3 and parts[3] in {"still", "race"} else "still"
        wiz["mode"] = mode
        wiz["step"] = "dur"
        if mode == "still":
            wiz["duration_sec"] = 120
            prompt = (
                f"⏱ <b>Step 2/3 — Hold Timer</b> ({group_display})\\n"
                f"<b>Mode:</b> ⏳ Staying Still\\n\\n"
                f"How long must a member hold the lead without interruption to win?\\n"
                f"<i>Tap a button below or type a custom duration (e.g. 45s, 90s, 4m):</i>"
            )
        else:
            wiz["duration_sec"] = 7200
            prompt = (
                f"⏱ <b>Step 2/3 — Race Duration</b> ({group_display})\\n"
                f"<b>Mode:</b> 🏁 Chat Race\\n\\n"
                f"How long should the race run? (Hours or minutes)\\n"
                f"<i>Tap a duration below or type hours (e.g. 3h, 5h, 8h, 24h):</i>"
            )
        await callback.message.edit_text(prompt, reply_markup=_giveaway_duration_keyboard(group_id, mode))
        await callback.answer()
        return

    if action == "step_dur":
        wiz["step"] = "dur"
        mode = str(wiz.get("mode", "still"))
        prompt = (
            f"⏱ <b>Step 2/3 — Hold Timer</b> ({group_display})\\nTap a button or type duration:"
            if mode == "still"
            else f"⏱ <b>Step 2/3 — Race Duration</b> ({group_display})\\nTap a button or type duration:"
        )
        await callback.message.edit_text(prompt, reply_markup=_giveaway_duration_keyboard(group_id, mode))
        await callback.answer()
        return

    if action == "dur":
        dur_sec = max(10, int(parts[3]))
        wiz["duration_sec"] = dur_sec
        wiz["step"] = "prize"
        mode_label = "⏳ Staying Still" if wiz.get("mode") == "still" else "🏁 Chat Race"
        await callback.message.edit_text(
            f"🎁 <b>Step 3/3 — Choose Prize</b> ({group_display})\\n"
            f"<b>Mode:</b> {mode_label}\\n"
            f"<b>Duration:</b> {format_short(dur_sec)}\\n\\n"
            f"Select a Star prize below, or tap <b>Custom Prize</b> / type your prize text:",
            reply_markup=_giveaway_prize_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "step_prize":
        wiz["step"] = "prize"
        mode_label = "⏳ Staying Still" if wiz.get("mode") == "still" else "🏁 Chat Race"
        await callback.message.edit_text(
            f"🎁 <b>Step 3/3 — Choose Prize</b> ({group_display})\\n"
            f"<b>Mode:</b> {mode_label}\\n"
            f"<b>Duration:</b> {format_short(int(wiz.get('duration_sec', 120)))}\\n\\n"
            f"Select a Star prize below, or tap <b>Custom Prize</b> / type your prize text:",
            reply_markup=_giveaway_prize_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "prz":
        prize_choice = parts[3]
        if prize_choice == "custom":
            wiz["step"] = "prize_custom"
            await callback.message.edit_text(
                f"✍️ <b>Custom Prize Text</b> ({group_display})\\n\\n"
                f"Send your custom prize text now (e.g. <code>500 stars</code>, "
                f"<code>Telegram Premium 3 Months</code>, <code>5 TON</code>):",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="« Back", callback_data=f"gw:step_prize:{group_id}")],
                        [InlineKeyboardButton(text="Cancel", callback_data="gw:cancel")],
                    ]
                ),
            )
            await callback.answer()
            return

        wiz["prize"] = prize_choice
        wiz["step"] = "confirm"
        mode_label = "⏳ Staying Still (Hold the Lead)" if wiz.get("mode") == "still" else "🏁 Chat Race (Most Messages)"
        dur_label = format_short(int(wiz.get("duration_sec", 120)))
        await callback.message.edit_text(
            f"🚀 <b>Confirm &amp; Launch Giveaway</b>\\n\\n"
            f"• <b>Connected:</b> {group_display}\\n"
            f"• <b>Mode:</b> {mode_label}\\n"
            f"• <b>Duration:</b> {dur_label}\\n"
            f"• <b>Prize:</b> {html.escape(str(wiz.get('prize')))}\\n\\n"
            f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {group_display}.</i>\\n"
            f"<i>Admins and owners will not be counted.</i>",
            reply_markup=_giveaway_confirm_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "launch":
        if not target_group:
            await callback.answer("Group not found.", show_alert=True)
            return
        mode = str(wiz.get("mode", "still"))
        dur_sec = int(wiz.get("duration_sec", 120))
        prize = str(wiz.get("prize", "300 stars"))

        ok, text, ev = await _launch_giveaway_event(
            bot=callback.bot,
            group=target_group,
            mode=mode,
            duration_sec=dur_sec,
            prize=prize,
            started_by=user_id,
        )
        if not ok:
            await callback.answer(re.sub(r"<[^>]+>", "", text)[:190], show_alert=True)
            return
        GIVEAWAY_WIZARD.pop(user_id, None)
        USER_FLOW_MESSAGES.pop(user_id, None)
        markup = owner_end_keyboard(ev.event_id) if ev else None
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer("Giveaway launched!")


@router.message(Command("endgiveaway"))
async def cmd_end_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, _ = target
    group_display = _format_group_display(group)
    ev = giveaway_service.cancel_event(group.group_id)
    if not ev:
        await message.reply(f"No active live giveaway event in {group_display}.")
        return
    if ev.banner_message_id:
        try:
            await message.bot.unpin_chat_message(
                chat_id=group.group_id, message_id=ev.banner_message_id
            )
        except Exception:
            pass
        try:
            await message.bot.edit_message_text(
                chat_id=group.group_id,
                message_id=ev.banner_message_id,
                text=(
                    f"🏁 <b>Event Ended</b> by group owner.\\n"
                    f"🎁 <b>Prize:</b> {html.escape(ev.prize)}"
                ),
                reply_markup=None,
            )
        except Exception:
            pass
    await message.reply(f"🏁 Ended active live giveaway in {group_display}.")


@router.callback_query(F.data.startswith("evend:"))
async def cb_end_giveaway(callback: CallbackQuery) -> None:
    if not callback.message:
        return
    ev_id = callback.data.split(":", 1)[1]
    group_id = callback.message.chat.id
    if callback.message.chat.type == "private":
        selected = OWNER_SELECTED_GROUP.get(callback.from_user.id)
        if selected is None:
            await callback.answer("Select a group with /pickgc first.", show_alert=True)
            return
        group_id = selected
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can end this event.", show_alert=True)
        return
    ev = giveaway_service.cancel_event(group_id)
    if not ev or (ev_id and ev.event_id != ev_id):
        await callback.answer("Event already ended.", show_alert=True)
        return
    if ev.banner_message_id:
        try:
            await callback.bot.unpin_chat_message(
                chat_id=group_id, message_id=ev.banner_message_id
            )
        except Exception:
            pass
        try:
            await callback.bot.edit_message_text(
                chat_id=group_id,
                message_id=ev.banner_message_id,
                text=f"🏁 <b>Event Ended</b> by group owner.\\n🎁 <b>Prize:</b> {html.escape(ev.prize)}",
                reply_markup=None,
            )
        except Exception:
            pass
    await callback.answer("Event ended.")


@router.pre_checkout_query()
async def handle_star_pre_checkout(query: PreCheckoutQuery) -> None:
    _prune_stale_orders()
    payload = query.invoice_payload or ""
    if payload.startswith("starvault:"):
        order = PENDING_VAULT_DEPOSITS.get(payload)
        if not order or int(order.get("sender_id", 0)) != query.from_user.id:
            await query.answer(
                ok=False,
                error_message="This deposit was cancelled or expired. Run /daily again.",
            )
            return
        group_id = int(order["group_id"])  # type: ignore[arg-type]
        if query.total_amount != int(order["amount"]):  # type: ignore[arg-type]
            await query.answer(ok=False, error_message="Invoice amount mismatch.")
            return
        if not await is_group_owner(query.bot, group_id, query.from_user.id):
            await query.answer(ok=False, error_message="Only the group owner can fund this vault.")
            return
        await query.answer(ok=True)
        return

    if payload.startswith("sendgifts:"):
        order = PENDING_SEND_GIFTS.get(payload)
        if not order or int(order.get("sender_id", 0)) != query.from_user.id:
            await query.answer(
                ok=False,
                error_message="Gift order cancelled or expired. Run /sendgifts again.",
            )
            return
        expected_total = order.get("total_stars")
        if isinstance(expected_total, int) and query.total_amount != expected_total:
            await query.answer(ok=False, error_message="Invoice amount mismatch. Run /sendgifts again.")
            return
        await query.answer(ok=True)
        return

    if payload.startswith("airdrop:"):
        order = PENDING_AIRDROPS.get(payload)
        if not order or int(order.get("sender_id", 0)) != query.from_user.id:
            await query.answer(
                ok=False,
                error_message="Airdrop cancelled or expired. Run /airdrop again.",
            )
            return
        expected_total = order.get("total_stars")
        if isinstance(expected_total, int) and query.total_amount != expected_total:
            await query.answer(ok=False, error_message="Invoice amount mismatch. Run /airdrop again.")
            return
        await query.answer(ok=True)
        return

    await query.answer(ok=False, error_message="Unknown invoice payload.")


@router.message(F.successful_payment)
async def handle_star_payment(message: Message, session: AsyncSession) -> None:
    payment = message.successful_payment
    if not payment:
        return
    payload = payment.invoice_payload or ""
    repo = GuardianRepository(session)
    payer_id = message.from_user.id if message.from_user else 0
    payer_uname = message.from_user.username if message.from_user else None

    if payload.startswith("airdrop:"):
        order = PENDING_AIRDROPS.pop(payload, None)
        if payer_id:
            USER_FLOW_MESSAGES.pop(payer_id, None)
        if not order:
            await message.reply(
                "⭐ Payment received, but this /airdrop session expired or was cancelled. Contact the bot owner."
            )
            return
        total_slots = max(1, int(order.get("total_slots", 1)))
        cost = max(1, min(int(order.get("gift_cost", 15)), MAX_GIFT_STARS))
        gift_label = str(order.get("gift_label", "🧸 Teddy (15⭐)"))
        explicit_gift_id = order.get("gift_id")
        subtotal_stars = int(order.get("subtotal_stars", total_slots * cost))
        fee_stars = int(order.get("fee_stars", 0))
        total_stars = int(order.get("total_stars", payment.total_amount))
        comment = str(order.get("comment") or "").strip()[:MAX_GIFT_COMMENT_LEN]

        gift_id = await pick_available_gift_id(
            message.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
            preferred_emoji=preferred_emoji_from_label(gift_label),
        )
        if not gift_id:
            refunded = False
            if payer_id and payment.telegram_payment_charge_id:
                try:
                    await message.bot.refund_star_payment(
                        user_id=payer_id,
                        telegram_payment_charge_id=payment.telegram_payment_charge_id,
                    )
                    refunded = True
                except TelegramAPIError as exc:
                    logger.warning("Airdrop auto-refund failed: %s", exc)
            await repo.record_star_payment(
                user_id=payer_id,
                username=payer_uname,
                payment_type="airdrop",
                subtotal_stars=subtotal_stars,
                fee_stars=fee_stars,
                total_stars=total_stars,
                details=f"{total_slots}× {gift_label} (no gift found)",
                status="refunded" if refunded else "paid",
                charge_id=payment.telegram_payment_charge_id,
            )
            refund_note = " Your Stars were automatically refunded." if refunded else " Contact the bot owner for a refund."
            await message.reply(
                f"⚠️ Could not find a matching Telegram Star gift for <b>{cost}⭐</b> right now.{refund_note}"
            )
            return

        duration_sec = int(order.get("duration_sec", 300))
        if duration_sec not in AIRDROP_DURATIONS:
            duration_sec = 300
        ends_at = datetime.now(timezone.utc) + timedelta(seconds=duration_sec)
        raw_req_id = order.get("required_chat_id")
        required_chat_id = int(raw_req_id) if raw_req_id is not None else None
        required_chat_title = str(order.get("required_chat_title") or "").strip() or None
        required_chat_url = str(order.get("required_chat_url") or "").strip() or None

        code = secrets.token_urlsafe(6).replace("-", "").replace("_", "")[:10]
        drop = await repo.create_gift_airdrop(
            code=code,
            creator_id=payer_id,
            creator_username=payer_uname,
            gift_id=gift_id,
            gift_label=gift_label,
            gift_cost=cost,
            comment=comment,
            total_slots=total_slots,
            subtotal_stars=subtotal_stars,
            fee_stars=fee_stars,
            total_stars=total_stars,
            duration_sec=duration_sec,
            ends_at=ends_at,
            required_chat_id=required_chat_id,
            required_chat_title=required_chat_title,
            required_chat_url=required_chat_url,
            charge_id=payment.telegram_payment_charge_id,
        )
        await repo.record_star_payment(
            user_id=payer_id,
            username=payer_uname,
            payment_type="airdrop",
            subtotal_stars=subtotal_stars,
            fee_stars=fee_stars,
            total_stars=total_stars,
            details=f"Airdrop {code}: {total_slots}× {gift_label} ({_format_duration_label(duration_sec)})",
            status="paid",
            charge_id=payment.telegram_payment_charge_id,
        )
        await session.commit()

        # Send the clean static raffle airdrop card with a DM URL button
        bot_username = await _get_bot_username(message.bot)
        card_text, claim_markup = _build_airdrop_card(drop, [], bot_username=bot_username)
        sent_card = await message.answer(card_text, reply_markup=claim_markup)
        await repo.set_airdrop_card_target(
            drop.id,
            card_chat_id=sent_card.chat.id,
            card_message_id=sent_card.message_id,
        )
        await session.commit()

        broadcast_note = ""
        if required_chat_id is not None:
            _spawn_airdrop_broadcast(message.bot, drop.id)
            req_name = html.escape(required_chat_title or str(required_chat_id))
            broadcast_note = (
                f"\\n📢 <b>Auto-Broadcast Started:</b> Sharing this raffle inside the bot so users can join <b>{req_name}</b> and enter!"
            )

        # Offer one-tap posting into any group or channel so the button closes & winners post there
        owned_groups = await _get_owned_groups(message.bot, session, payer_id) if payer_id else []
        post_rows: list[list[InlineKeyboardButton]] = []
        for grp, _ in owned_groups[:4]:
            short_name = (grp.title or "Group")[:24]
            post_rows.append(
                [
                    InlineKeyboardButton(
                        text=f"📢 Post to {short_name}",
                        callback_data=f"adpost:{code}:{grp.group_id}",
                    )
                ]
            )
        post_rows.append(
            [
                InlineKeyboardButton(
                    text="📢 Post to Channel",
                    callback_data=f"adchan:{code}",
                )
            ]
        )
        post_rows.append(
            [
                InlineKeyboardButton(
                    text="📢 Post Anywhere (Inline)",
                    switch_inline_query=f"drop_{code}",
                )
            ]
        )
        link_line = (
            f"\\n<b>Direct Entry Link:</b> https://t.me/{html.escape(bot_username)}?start=drop_{code}\\n"
            if bot_username
            else ""
        )
        dur_label = _format_duration_label(duration_sec)
        win_word = "winner" if total_slots == 1 else "winners"
        await message.reply(
            f"✅ <b>Timed Raffle Airdrop Created!</b> ({dur_label}){link_line}{broadcast_note}\\n\\n"
            f"Tap a button below to post it to a channel or group.\\n"
            f"<i>Everyone joins via my DM (1 entry per account). When the <b>{dur_label}</b> timer ends, "
            f"I'll pick <b>{total_slots}</b> random lucky {win_word}, send their gifts, close the button, "
            f"and DM the winners list to every entrant!</i>",
            reply_markup=InlineKeyboardMarkup(inline_keyboard=post_rows),
        )
        return

    if payload.startswith("sendgifts:"):
        order = PENDING_SEND_GIFTS.pop(payload, None)
        if payer_id:
            USER_FLOW_MESSAGES.pop(payer_id, None)
        if not order:
            await message.reply(
                "⭐ Payment received, but this /sendgifts session expired. Contact the bot owner."
            )
            return
        targets: list[tuple[int | str, str]] = list(order.get("targets", []))  # type: ignore[arg-type]
        gifts_each = max(1, int(order.get("gifts_each", 1)))
        cost = max(1, min(int(order.get("gift_cost", 15)), MAX_GIFT_STARS))
        gift_label = str(order.get("gift_label", "🧸 Teddy (15⭐)"))
        explicit_gift_id = order.get("gift_id")
        subtotal_stars = int(order.get("subtotal_stars", len(targets) * gifts_each * cost))
        fee_stars = int(order.get("fee_stars", 0))
        total_stars = int(order.get("total_stars", payment.total_amount))
        comment = str(order.get("comment") or "").strip()[:MAX_GIFT_COMMENT_LEN]

        gift_id = await pick_available_gift_id(
            message.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
            preferred_emoji=preferred_emoji_from_label(gift_label),
        )
        if not gift_id:
            refunded = False
            if payer_id and payment.telegram_payment_charge_id:
                try:
                    await message.bot.refund_star_payment(
                        user_id=payer_id,
                        telegram_payment_charge_id=payment.telegram_payment_charge_id,
                    )
                    refunded = True
                except TelegramAPIError as exc:
                    logger.warning("Auto-refund failed after missing gift_id: %s", exc)
            await repo.record_star_payment(
                user_id=payer_id,
                username=payer_uname,
                payment_type="sendgifts",
                subtotal_stars=subtotal_stars,
                fee_stars=fee_stars,
                total_stars=total_stars,
                details=f"{len(targets) * gifts_each}× {gift_label} (no gift found)",
                status="refunded" if refunded else "paid",
                charge_id=payment.telegram_payment_charge_id,
            )
            refund_note = (
                " Your Stars were automatically refunded."
                if refunded
                else " Contact the bot owner for a refund."
            )
            await message.reply(
                f"⚠️ Could not locate a matching Telegram Star gift for <b>{cost}⭐</b> right now.{refund_note}"
            )
            return

        sent_lines: list[str] = []
        failed_lines: list[str] = []
        total_sent = 0
        balance_exhausted = False
        for uid, display in targets:
            if balance_exhausted:
                failed_lines.append(f"• {html.escape(display)} (paused — bot Star balance too low)")
                continue
            user_sent = 0
            last_err = ""
            for _ in range(gifts_each):
                try:
                    await send_gift_with_retry(
                        message.bot,
                        user_id=uid,
                        gift_id=gift_id,
                        comment=comment,
                    )
                    user_sent += 1
                    total_sent += 1
                except TelegramAPIError as exc:
                    last_err = str(exc)
                    logger.warning("send_gift failed for user %s: %s", uid, exc)
                    if _is_balance_low_error(exc):
                        balance_exhausted = True
                        last_err = "bot Star balance too low — contact owner"
                    break
            if user_sent > 0:
                sent_lines.append(f"• {html.escape(display)} × {user_sent}")
            if user_sent < gifts_each:
                failed_lines.append(
                    f"• {html.escape(display)} ({html.escape(last_err or 'delivery failed')})"
                )

        refunded = False
        if total_sent == 0 and payer_id and payment.telegram_payment_charge_id:
            try:
                await message.bot.refund_star_payment(
                    user_id=payer_id,
                    telegram_payment_charge_id=payment.telegram_payment_charge_id,
                )
                refunded = True
            except TelegramAPIError as exc:
                logger.warning("Auto-refund failed after 0 delivered gifts: %s", exc)
            if refunded:
                failed_lines.append("• <i>0 gifts delivered — your Stars have been refunded.</i>")

        total_planned = len(targets) * gifts_each
        pay_status = "refunded" if refunded else ("paid" if total_sent == total_planned else "partial")
        await repo.record_star_payment(
            user_id=payer_id,
            username=payer_uname,
            payment_type="sendgifts",
            subtotal_stars=subtotal_stars,
            fee_stars=fee_stars,
            total_stars=total_stars,
            details=f"{total_sent}/{total_planned}× {gift_label}",
            status=pay_status,
            charge_id=payment.telegram_payment_charge_id,
        )

        summary_parts = [
            "🎉 <b>Star Gift Delivery Complete</b>",
            f"<b>Gift:</b> {html.escape(gift_label)} · <b>Delivered:</b> {total_sent}/{total_planned}",
        ]
        if sent_lines:
            summary_parts.append("<b>Delivered to:</b>\\n" + "\\n".join(sent_lines))
        if failed_lines:
            summary_parts.append("<b>Failed:</b>\\n" + "\\n".join(failed_lines))
        await message.reply("\\n\\n".join(summary_parts))
        return

    if not payload.startswith("starvault:"):
        return
    PENDING_VAULT_DEPOSITS.pop(payload, None)
    if payer_id:
        USER_FLOW_MESSAGES.pop(payer_id, None)
    parts = payload.split(":", 3)
    if len(parts) < 3 or not parts[1].lstrip("-").isdigit():
        return
    group_id = int(parts[1])
    stars = int(payment.total_amount)
    pair = await _refresh_group_record(message.bot, session, group_id)
    group = pair[0] if pair else None
    group_display = _format_group_display(group)

    new_balance = await repo.add_stars(group_id, stars)
    await repo.record_star_payment(
        user_id=payer_id,
        username=payer_uname,
        payment_type="daily_deposit",
        group_id=group_id,
        subtotal_stars=stars,
        fee_stars=0,
        total_stars=stars,
        details=f"Deposit for {group.title if group else group_id}",
        status="paid",
        charge_id=payment.telegram_payment_charge_id,
    )
    wiz = DAILY_WIZARD.get(payer_id)
    if wiz and int(wiz.get("group_id", 0)) == group_id and wiz.get("step") == "deposit":
        text, markup = _format_deposit_step(group_display, wiz, new_balance)
        await message.reply(
            f"⭐ <b>Deposited {stars} Stars!</b>\\n\\n{text}",
            reply_markup=markup,
        )
        return

    await message.reply(
        f"⭐ <b>Stars Stored!</b>\\n"
        f"Added <b>{stars} Stars</b> for {group_display}.\\n"
        f"💰 <b>Total Balance:</b> <b>{new_balance} Stars</b>",
        reply_markup=_vault_keyboard(group_id),
    )


@router.message(Command("daily"))
async def cmd_daily(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target or not message.from_user:
        return
    group, _ = target
    text = await _format_vault_text(message.bot, session, group.group_id, group.title)
    await message.reply(text, reply_markup=_vault_keyboard(group.group_id))


@router.callback_query(F.data.startswith("sd:"))
async def cb_start_daily_wizard(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use /daily in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    _clear_other_wizards(user_id, keep="daily")
    parts = callback.data.split(":", 3)
    action = parts[1]

    if action == "cancel":
        await _cancel_all_for_user(
            callback.bot,
            user_id,
            dm_chat_id=callback.message.chat.id,
            extra_msg_ids=[callback.message.message_id],
        )
        note = await callback.bot.send_message(
            chat_id=callback.message.chat.id,
            text="✅ Daily giveaway setup cancelled.",
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(callback.bot, callback.message.chat.id, note.message_id)
        await callback.answer("Cancelled.")
        return

    try:
        group_id = int(parts[2])
    except (IndexError, ValueError):
        await callback.answer("Invalid giveaway request.", show_alert=True)
        return

    if not await is_group_owner(callback.bot, group_id, user_id):
        await callback.answer("Only the group owner can configure this giveaway.", show_alert=True)
        return

    pair = await _refresh_group_record(callback.bot, session, group_id)
    repo = GuardianRepository(session)
    if pair:
        group, cfg = pair
    else:
        cfg = await repo.get_or_create_group_settings(group_id, "Group")
        group = None
    group_display = _format_group_display(group)

    wiz = DAILY_WIZARD.setdefault(
        user_id,
        {
            "group_id": group_id,
            "group_display": group_display,
            "step": "winners",
            "top_n": 5,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
        },
    )
    wiz["group_id"] = group_id
    wiz["group_display"] = group_display

    if action == "begin":
        wiz["step"] = "winners"
        await callback.message.edit_text(
            f"🎁 <b>Step 1/4 — Winners</b> ({group_display})\\n"
            f"How many <b>top chatters</b> should win today's 1-day giveaway?\\n"
            f"<i>Tap a button below or type any number from 1 to {MAX_DAILY_WINNERS}.</i>",
            reply_markup=_winners_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "win":
        top_n = max(1, min(MAX_DAILY_WINNERS, int(parts[3])))
        wiz["top_n"] = top_n
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/4 — Select Gift</b> ({group_display})\\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\\n\\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _gifts_keyboard(callback.bot, group_id),
        )
        await callback.answer()
        return

    if action == "step_gift":
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/4 — Select Gift</b> ({group_display})\\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> chatters\\n\\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _gifts_keyboard(callback.bot, group_id),
        )
        await callback.answer()
        return

    if action == "gift":
        key = parts[3]
        label, cost, gift_id, err = await resolve_gift_choice(callback.bot, key)
        if err or not label:
            await callback.answer(err or "Invalid gift.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({group_display})\\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(label)}\\n\\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "step_cmt":
        wiz["step"] = "comment"
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({group_display})\\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(str(wiz['gift_label']))}\\n\\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "cmt":
        mode = parts[3]
        if mode == "yes":
            wiz["step"] = "comment_text"
            await callback.message.edit_text(
                f"✍️ Send your <b>custom gift comment</b> now (max {MAX_GIFT_COMMENT_LEN} chars, attached to each gift):",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="Not Required", callback_data=f"sd:cmt:{group_id}:no")],
                        [InlineKeyboardButton(text="Cancel", callback_data="sd:cancel")],
                    ]
                ),
            )
            await callback.answer()
            return
        wiz["comment"] = ""
        wiz["step"] = "deposit"
        text, markup = _format_deposit_step(group_display, wiz, cfg.star_balance)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "review":
        wiz["step"] = "deposit"
        text, markup = _format_deposit_step(group_display, wiz, cfg.star_balance)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer("Balance refreshed.")
        return

    if action == "confirm":
        top_n = int(wiz["top_n"])  # type: ignore[arg-type]
        cost = int(wiz["gift_cost"])  # type: ignore[arg-type]
        required = top_n * cost
        if cfg.star_balance < required:
            shortfall = required - cfg.star_balance
            await callback.answer(f"Deposit {shortfall} more Stars first.", show_alert=True)
            return
        now_utc = datetime.now(timezone.utc)
        end_dt = now_utc + timedelta(seconds=DAILY_RACE_DURATION_SEC)
        cfg.daily_giveaway_enabled = True
        cfg.daily_top_n = top_n
        cfg.daily_gift_label = str(wiz["gift_label"])
        cfg.daily_gift_cost = cost
        cfg.daily_gift_id = wiz.get("gift_id")  # type: ignore[assignment]
        cfg.daily_gift_comment = str(wiz.get("comment") or "")[:MAX_GIFT_COMMENT_LEN]
        cfg.daily_last_payout_day = make_race_marker(now_utc)
        await session.flush()
        DAILY_WIZARD.pop(user_id, None)
        USER_FLOW_MESSAGES.pop(user_id, None)

        # Announce & silently pin the daily race start inside the target group
        pin_note = ""
        try:
            prize_txt = f"{html.escape(cfg.daily_gift_label)} × Top {cfg.daily_top_n} Chatter" + (
                "s" if cfg.daily_top_n != 1 else ""
            )
            announce = await callback.bot.send_message(
                chat_id=group_id,
                text=(
                    f"🏁 <b>Daily Race Started! (24 Hours)</b>\\n\\n"
                    f"🎁 <b>Prize:</b> {prize_txt}\\n"
                    f"⏳ <b>Ends:</b> In 24 hours ({end_dt.strftime('%b %d at %H:%M UTC')})\\n\\n"
                    f"<i>Keep chatting to climb the leaderboard! Admins and owners are excluded.</i>"
                ),
            )
            try:
                await callback.bot.pin_chat_message(
                    chat_id=group_id,
                    message_id=announce.message_id,
                    disable_notification=True,
                )
                pin_note = "\\n📌 <i>Announcement posted and pinned in the group.</i>"
            except TelegramAPIError as pin_exc:
                logger.warning("Could not pin daily race announcement in %s: %s", group_id, pin_exc)
                pin_note = "\\nℹ️ <i>Announcement posted in the group (grant Pin Messages permission to auto-pin).</i>"
        except TelegramAPIError as send_exc:
            logger.warning("Could not post daily race announcement in %s: %s", group_id, send_exc)

        text = await _format_vault_text(callback.bot, session, group_id)
        await callback.message.edit_text(
            f"🚀 <b>24-Hour Daily Race Launched!</b>\\n"
            f"It will run for <b>24 hours</b> from now (ends {end_dt.strftime('%b %d at %H:%M UTC')}), pay out automatically, and <b>stop</b> until you run /daily again.{pin_note}\\n\\n{text}",
            reply_markup=_vault_keyboard(group_id),
        )
        await callback.answer("24-hour daily race active!")


@router.callback_query(F.data.startswith("vault:"))
async def cb_vault_action(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Manage daily giveaway in bot DM.", show_alert=True)
        return
    parts = callback.data.split(":")
    if len(parts) < 3 or not parts[2].lstrip("-").isdigit():
        await callback.answer("Invalid daily giveaway action.", show_alert=True)
        return
    action = parts[1]
    group_id = int(parts[2])
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can manage this balance.", show_alert=True)
        return
    OWNER_SELECTED_GROUP[callback.from_user.id] = group_id
    pair = await _refresh_group_record(callback.bot, session, group_id)
    group = pair[0] if pair else None
    group_display = _format_group_display(group)
    plain_group_name = f"@{group.username}" if group and group.username else (group.title if group else f"Group {group_id}")

    if action == "fund":
        amount = max(1, int(parts[3]) if len(parts) > 3 and parts[3].isdigit() else 100)
        try:
            await _send_stars_invoice(
                callback.bot,
                callback.message.chat.id,
                callback.from_user.id,
                plain_group_name,
                group_id,
                amount,
            )
            await callback.answer("Invoice sent.")
        except TelegramAPIError as exc:
            await callback.answer(f"Could not create invoice: {str(exc)[:120]}", show_alert=True)
        return

    repo = GuardianRepository(session)
    cfg = pair[1] if pair else await repo.get_or_create_group_settings(group_id, "Group")

    if action == "payout":
        if not cfg.daily_giveaway_enabled:
            await callback.answer(
                f"No active 1-day giveaway for {plain_group_name}.",
                show_alert=True,
            )
            return
        marker = cfg.daily_last_payout_day or ""
        if marker.startswith("t:"):
            payout_key = marker
        elif marker.startswith("r:") and len(marker) > 2:
            payout_key = marker[2:]
        else:
            payout_key = utc_day_key()
        result = await deliver_daily_payout(
            callback.bot,
            session,
            cfg,
            payout_key,
            group_display=group_display,
        )
        updated_vault = await _format_vault_text(callback.bot, session, group_id)
        try:
            await callback.message.edit_text(
                f"{result}\\n\\n{updated_vault}",
                reply_markup=_vault_keyboard(group_id),
            )
        except TelegramAPIError:
            await callback.message.answer(result)
        try:
            await callback.bot.send_message(chat_id=group_id, text=result)
        except TelegramAPIError:
            pass
        await callback.answer("Giveaway ended.")
        return
    await callback.answer()


# ---------------------------------------------------------------------------
# /sendgifts — Open to ANYONE in Bot DM (up to 100⭐ per gift, 1-100 recipients)
# Exact flow:
#   1. /sendgifts -> Choose how many recipients (1-100)
#   2. Number of gifts for each recipient (1-20)
#   3. Choose Star gift (up to 100⭐)
#   4. Enter recipients (@username or user_id)
#   5. Comment (Add Comment or Not Required)
#   6. Stars required & Telegram Stars Payment (XTR)
# ---------------------------------------------------------------------------


def _sendgifts_recipients_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="1", callback_data="sg:rec:1"),
                InlineKeyboardButton(text="2", callback_data="sg:rec:2"),
                InlineKeyboardButton(text="3", callback_data="sg:rec:3"),
                InlineKeyboardButton(text="5", callback_data="sg:rec:5"),
                InlineKeyboardButton(text="10", callback_data="sg:rec:10"),
            ],
            [
                InlineKeyboardButton(text="25", callback_data="sg:rec:25"),
                InlineKeyboardButton(text="50", callback_data="sg:rec:50"),
                InlineKeyboardButton(text="100", callback_data="sg:rec:100"),
            ],
            [InlineKeyboardButton(text="Cancel", callback_data="sg:cancel")],
        ]
    )


def _sendgifts_count_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="1 Gift", callback_data="sg:cnt:1"),
                InlineKeyboardButton(text="2 Gifts", callback_data="sg:cnt:2"),
                InlineKeyboardButton(text="3 Gifts", callback_data="sg:cnt:3"),
                InlineKeyboardButton(text="5 Gifts", callback_data="sg:cnt:5"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="sg:step_rec"),
                InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
            ],
        ]
    )


async def _sendgifts_gift_keyboard(bot: Bot) -> InlineKeyboardMarkup:
    items = await get_gift_menu_items(bot)
    rows: list[list[InlineKeyboardButton]] = []
    for i in range(0, len(items), 2):
        row = [
            InlineKeyboardButton(text=label, callback_data=f"sg:gift:{key}")
            for key, label in items[i : i + 2]
        ]
        rows.append(row)
    rows.append(
        [
            InlineKeyboardButton(text="« Back", callback_data="sg:step_cnt"),
            InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _sendgifts_pick_users_keyboard(planned_count: int) -> ReplyKeyboardMarkup:
    qty = max(1, min(10, int(planned_count)))
    return ReplyKeyboardMarkup(
        keyboard=[
            [
                KeyboardButton(
                    text="👤 Pick Any Telegram User(s)",
                    request_users=KeyboardButtonRequestUsers(
                        request_id=7001,
                        user_is_bot=False,
                        max_quantity=qty,
                        request_name=True,
                        request_username=True,
                    ),
                )
            ]
        ],
        resize_keyboard=True,
        one_time_keyboard=False,
    )


async def _send_picker_helper(
    bot: Bot, chat_id: int, wiz: dict[str, object]
) -> None:
    old_id = wiz.get("picker_msg_id")
    if isinstance(old_id, int):
        try:
            await bot.delete_message(chat_id=chat_id, message_id=old_id)
        except TelegramAPIError:
            pass
        wiz.pop("picker_msg_id", None)
    rec_count = int(wiz.get("recipients_count", 1))
    try:
        helper = await bot.send_message(
            chat_id=chat_id,
            text=(
                "👇 Tap <b>👤 Pick Any Telegram User(s)</b> to choose anyone across Telegram "
                "(no shared group needed), or forward a message / send numeric IDs."
            ),
            reply_markup=_sendgifts_pick_users_keyboard(rec_count),
        )
        wiz["picker_msg_id"] = helper.message_id
        _track_msg(chat_id, helper.message_id)
    except TelegramAPIError:
        pass


async def _clear_picker_helper(
    bot: Bot, chat_id: int, wiz: dict[str, object]
) -> None:
    old_id = wiz.pop("picker_msg_id", None)
    if isinstance(old_id, int):
        try:
            await bot.delete_message(chat_id=chat_id, message_id=old_id)
        except TelegramAPIError:
            pass


def _sendgifts_targets_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    rec_count = int(wiz.get("recipients_count", 1))
    gifts_each = int(wiz.get("gifts_per_recipient", 1))
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    existing: list[tuple[int | str, str]] = list(wiz.get("resolved_targets") or [])  # type: ignore[arg-type]
    selected_line = ""
    rows: list[list[InlineKeyboardButton]] = []
    if existing:
        preview = ", ".join(html.escape(lbl) for _, lbl in existing[:8])
        if len(existing) > 8:
            preview += f" (+{len(existing) - 8} more)"
        selected_line = f"• <b>Selected ({len(existing)}/{rec_count}):</b> {preview}\\n\\n"
        rows.append(
            [
                InlineKeyboardButton(
                    text=f"➡️ Continue with {len(existing)} Recipient(s)",
                    callback_data="sg:step_cmt",
                ),
                InlineKeyboardButton(text="🗑 Clear", callback_data="sg:clear_targets"),
            ]
        )
    text = (
        f"👤 <b>Step 4/6 — Recipients (Anyone in Telegram)</b>\\n\\n"
        f"• <b>Gift:</b> {gift_label}\\n"
        f"• <b>Recipients Planned:</b> {rec_count} · <b>Gifts Each:</b> {gifts_each}\\n"
        f"{selected_line}\\n"
        f"You can add <b>anyone on Telegram</b> using any method:\\n"
        f"• Tap <b>👤 Pick Any Telegram User(s)</b> at the bottom to search globally\\n"
        f"• <b>Forward</b> any message or share a <b>Contact</b> from them\\n"
        f"• Send numeric <b>User ID(s)</b> (e.g. <code>123456789</code>) or public <code>@username</code> / <code>@channel</code>:"
    )
    rows.append([InlineKeyboardButton(text="« Back", callback_data="sg:step_gift")])
    rows.append([InlineKeyboardButton(text="Cancel", callback_data="sg:cancel")])
    return text, InlineKeyboardMarkup(inline_keyboard=rows)


def _sendgifts_comment_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    resolved = list(wiz.get("resolved_targets") or [])  # type: ignore[arg-type]
    rec_count = len(resolved)
    gifts_each = int(wiz.get("gifts_per_recipient", 1))
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    cost = int(wiz.get("gift_cost", 15))
    preview = ", ".join(html.escape(lbl) for _, lbl in resolved[:6])
    if rec_count > 6:
        preview += f" (+{rec_count - 6} more)"
    text = (
        f"💬 <b>Step 5/6 — Gift Comment</b>\\n\\n"
        f"• <b>Recipients ({rec_count}):</b> {preview}\\n"
        f"• <b>Gift:</b> {gift_label} × {gifts_each} each ({cost}⭐/gift)\\n\\n"
        f"Would you like to include a comment with each gift?"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="💬 Add Comment", callback_data="sg:cmt:yes"),
                InlineKeyboardButton(text="Not Required", callback_data="sg:cmt:no"),
            ],
            [
                InlineKeyboardButton(text="« Edit Recipients", callback_data="sg:step_targets"),
                InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
            ],
        ]
    )
    return text, markup


def _sendgifts_payment_prompt(
    wiz: dict[str, object], user_id: int | None = None
) -> tuple[str, InlineKeyboardMarkup]:
    resolved: list[tuple[int | str, str]] = list(wiz.get("resolved_targets") or [])  # type: ignore[arg-type]
    rec_count = len(resolved)
    gifts_each = int(wiz.get("gifts_per_recipient", 1))
    cost = int(wiz.get("gift_cost", 15))
    subtotal_stars = rec_count * gifts_each * cost
    fee_stars, total_stars = _calculate_sendgifts_pricing(subtotal_stars, user_id=user_id)
    gift_label = str(wiz.get("gift_label", "🧸 Teddy (15⭐)"))
    comment = str(wiz.get("comment") or "").strip()

    recipients_preview = ", ".join(html.escape(lbl) for _, lbl in resolved[:10])
    if rec_count > 10:
        recipients_preview += f" (+{rec_count - 10} more)"
    comment_display = (
        f"<code>{html.escape(comment)}</code>"
        if comment
        else "<i>Not required (no comment)</i>"
    )
    if fee_stars > 0:
        fee_line = f"• <b>Service Fee ({SENDGIFT_FEE_PERCENT}%):</b> +{fee_stars} ⭐\\n"
    elif _is_bot_owner(user_id):
        fee_line = "• <b>Service Fee:</b> 0 ⭐ (owner exempt)\\n"
    else:
        fee_line = f"• <b>Service Fee:</b> 0 ⭐ (free under {SENDGIFT_FEE_THRESHOLD_STARS}⭐)\\n"
    text = (
        f"⭐ <b>Step 6/6 — Stars Required &amp; Payment</b>\\n\\n"
        f"• <b>Gift:</b> {html.escape(gift_label)} ({cost}⭐ each)\\n"
        f"• <b>Recipients ({rec_count}):</b> {recipients_preview}\\n"
        f"• <b>Gifts Each:</b> {gifts_each} (Total gifts: {rec_count * gifts_each})\\n"
        f"• <b>Comment:</b> {comment_display}\\n"
        f"• <b>Gifts Cost:</b> {subtotal_stars} ⭐\\n"
        f"{fee_line}"
        f"• <b>Total Required:</b> <b>{total_stars} Telegram Stars</b>\\n\\n"
        f"<i>Tap below to pay {total_stars}⭐ via Telegram Stars and deliver your gifts automatically.</i>"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text=f"💳 Pay {total_stars} ⭐ & Send Gifts",
                    callback_data="sg:dispatch",
                )
            ],
            [
                InlineKeyboardButton(text="« Edit Comment", callback_data="sg:step_cmt"),
                InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
            ],
        ]
    )
    return text, markup


def _merge_gift_targets(
    existing: list[tuple[int | str, str]],
    incoming: list[tuple[int | str, str]],
) -> list[tuple[int | str, str]]:
    merged: list[tuple[int | str, str]] = list(existing)
    seen = {
        str(item[0]).lower() if isinstance(item[0], str) else str(item[0])
        for item in existing
    }
    for target_id, label in incoming:
        key = str(target_id).lower() if isinstance(target_id, str) else str(target_id)
        if key not in seen:
            seen.add(key)
            merged.append((target_id, label))
    return merged


def _normalize_handle_token(raw_tok: str) -> str:
    tok = raw_tok.strip()
    m = re.match(r"^(?:https?://)?(?:t\\.me|telegram\\.me)/([a-zA-Z0-9_]{3,64})/?$", tok, re.IGNORECASE)
    if m:
        return f"@{m.group(1)}"
    return tok


async def _resolve_gift_targets(
    bot: Bot,
    session: AsyncSession,
    raw: str,
    entities: list[object] | None = None,
) -> tuple[list[tuple[int | str, str]], list[str]]:
    repo = GuardianRepository(session)
    resolved: list[tuple[int | str, str]] = []
    seen_keys: set[str] = set()
    unresolved: list[str] = []

    mention_ranges: list[tuple[int, int]] = []
    for ent in entities or ():
        if getattr(ent, "type", None) == "text_mention" and getattr(ent, "user", None):
            u = ent.user
            if getattr(u, "is_bot", False):
                continue
            await repo.upsert_user(
                user_id=u.id,
                first_name=u.first_name or f"User {u.id}",
                username=u.username,
                last_name=u.last_name,
            )
            key = str(u.id)
            if key not in seen_keys:
                lbl = f"@{u.username}" if u.username else (u.first_name or f"ID {u.id}")
                resolved.append((u.id, lbl))
                seen_keys.add(key)
            mention_ranges.append((int(ent.offset), int(ent.offset) + int(ent.length)))

    if mention_ranges:
        chars = list(raw)
        for start, end in sorted(mention_ranges, reverse=True):
            del chars[start:end]
        raw = "".join(chars)

    tokens = [
        _normalize_handle_token(t)
        for t in re.split(r"[\\s,]+", raw.strip())
        if t.strip()
    ]

    for tok in tokens:
        if tok.lstrip("-").isdigit():
            uid = int(tok)
            if uid == 0:
                unresolved.append(tok)
                continue
            key = str(uid)
            if key not in seen_keys:
                db_user = await repo.get_user_by_id(uid) if uid > 0 else None
                if db_user:
                    if db_user.is_bot:
                        unresolved.append(tok)
                        continue
                    label = (
                        f"@{db_user.username}"
                        if db_user.username
                        else (db_user.first_name or f"ID {uid}")
                    )
                else:
                    label = f"ID {uid}"
                    try:
                        chat = await bot.get_chat(uid)
                        if getattr(chat, "type", None) == "private":
                            label = f"@{chat.username}" if chat.username else (chat.first_name or label)
                            await repo.upsert_user(
                                user_id=chat.id,
                                first_name=chat.first_name or f"User {uid}",
                                username=chat.username,
                                last_name=chat.last_name,
                            )
                        elif getattr(chat, "type", None) == "channel":
                            label = f"@{chat.username}" if chat.username else (chat.title or label)
                    except TelegramAPIError:
                        pass
                resolved.append((uid, label))
                seen_keys.add(key)
            continue

        uname = tok.lstrip("@")
        if not uname or not re.match(r"^[a-zA-Z0-9_]{3,64}$", uname):
            unresolved.append(tok)
            continue

        db_user = await repo.find_user_by_username(uname)
        if db_user:
            if db_user.is_bot:
                unresolved.append(f"@{uname}")
                continue
            key = str(db_user.user_id)
            if key not in seen_keys:
                resolved.append((db_user.user_id, f"@{db_user.username or uname}"))
                seen_keys.add(key)
            continue

        try:
            chat = await bot.get_chat(f"@{uname}")
            chat_type = getattr(chat, "type", None)
            if chat.id > 0 and chat_type == "private":
                await repo.upsert_user(
                    user_id=chat.id,
                    first_name=chat.first_name or uname,
                    username=chat.username or uname,
                    last_name=chat.last_name,
                )
                key = str(chat.id)
                if key not in seen_keys:
                    resolved.append((chat.id, f"@{chat.username or uname}"))
                    seen_keys.add(key)
                continue
            if chat_type == "channel":
                handle = f"@{chat.username or uname}"
                key = handle.lower()
                if key not in seen_keys:
                    resolved.append((handle, handle))
                    seen_keys.add(key)
                continue
        except TelegramAPIError:
            pass
        unresolved.append(f"@{uname}")

    return resolved, unresolved


async def start_sendgifts_flow(message: Message) -> None:
    if not message.from_user:
        return
    _clear_other_wizards(message.from_user.id, keep="sendgifts")
    SEND_GIFTS_WIZARD[message.from_user.id] = {
        "step": "recipients",
        "recipients_count": 1,
        "gifts_per_recipient": 1,
        "gift_label": "🧸 Teddy (15⭐)",
        "gift_cost": 15,
        "gift_id": None,
        "comment": "",
        "resolved_targets": [],
    }
    await _reply_tracked(
        message,
        f"🎁 <b>Send Telegram Star Gifts</b> (Up to {MAX_GIFT_STARS}⭐ per gift)\\n\\n"
        f"<b>Step 1/6 — How Many Recipients?</b> (1 to {MAX_SENDGIFT_RECIPIENTS})\\n"
        f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
        reply_markup=_sendgifts_recipients_keyboard(),
    )


@router.message(Command("cancel"))
async def cmd_cancel(message: Message) -> None:
    if not message.from_user:
        return
    user_id = message.from_user.id
    if message.chat.type == "private":
        had_active, _ = await _cancel_all_for_user(
            message.bot,
            user_id,
            dm_chat_id=message.chat.id,
            extra_msg_ids=[message.message_id],
        )
        text = (
            "✅ Cancelled and cleared all messages."
            if had_active
            else "Nothing active to cancel."
        )
        note = await message.bot.send_message(
            chat_id=message.chat.id,
            text=text,
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(message.bot, message.chat.id, note.message_id, 4.0)
        return

    had_dm_wizard, _ = await _cancel_all_for_user(
        message.bot,
        user_id,
        dm_chat_id=user_id,
    )
    try:
        await message.delete()
    except TelegramAPIError:
        pass
    note = await message.answer(
        "✅ Cancelled your active bot DM setup."
        if had_dm_wizard
        else "Nothing active to cancel."
    )
    _schedule_delete_after(message.bot, message.chat.id, note.message_id, 4.0)


@router.message(Command("sendgifts"))
async def cmd_send_gifts(
    message: Message, session: AsyncSession | None = None
) -> None:
    if message.chat.type != "private":
        try:
            await message.delete()
        except TelegramAPIError:
            pass
        me = await message.bot.get_me()
        dm_url = f"https://t.me/{me.username}?start=sendgifts" if me.username else None
        markup = (
            InlineKeyboardMarkup(
                inline_keyboard=[[InlineKeyboardButton(text="Open Bot DM to Send Gifts", url=dm_url)]]
            )
            if dm_url
            else None
        )
        await send_ephemeral_message(
            bot=message.bot,
            chat_id=message.chat.id,
            receiver_user_id=message.from_user.id if message.from_user else 0,
            text="🔒 /sendgifts works in <b>my DM</b> so your payment stays private.\\nTap below to continue.",
            reply_markup=markup,
        )
        return
    await _ensure_dm_user(session, message.from_user)
    await start_sendgifts_flow(message)


@router.callback_query(F.data.startswith("sg:"))
async def cb_sendgifts_wizard(callback: CallbackQuery) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use /sendgifts in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    _clear_other_wizards(user_id, keep="sendgifts")
    parts = (callback.data or "").split(":", 3)
    if len(parts) < 2:
        await callback.answer("Invalid action.", show_alert=True)
        return
    action = parts[1]
    arg = parts[2] if len(parts) >= 3 else ""

    if action == "cancel":
        await _cancel_all_for_user(
            callback.bot,
            user_id,
            dm_chat_id=callback.message.chat.id,
            extra_msg_ids=[callback.message.message_id],
        )
        note = await callback.bot.send_message(
            chat_id=callback.message.chat.id,
            text="✅ Gift sending cancelled.",
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(callback.bot, callback.message.chat.id, note.message_id)
        await callback.answer("Cancelled.")
        return

    wiz = SEND_GIFTS_WIZARD.setdefault(
        user_id,
        {
            "step": "recipients",
            "recipients_count": 1,
            "gifts_per_recipient": 1,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
            "resolved_targets": [],
        },
    )

    if action == "step_rec":
        wiz["step"] = "recipients"
        await callback.message.edit_text(
            f"🎁 <b>Send Telegram Star Gifts</b> (Up to {MAX_GIFT_STARS}⭐ per gift)\\n\\n"
            f"<b>Step 1/6 — How Many Recipients?</b> (1 to {MAX_SENDGIFT_RECIPIENTS})\\n"
            f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
            reply_markup=_sendgifts_recipients_keyboard(),
        )
        await callback.answer()
        return

    if action == "rec":
        try:
            count = max(1, min(MAX_SENDGIFT_RECIPIENTS, int(arg)))
        except ValueError:
            await callback.answer("Invalid recipient count.", show_alert=True)
            return
        wiz["recipients_count"] = count
        wiz["step"] = "count"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/6 — Gifts per Recipient</b>\\n\\n"
            f"• <b>Recipients:</b> {count}\\n"
            f"How many gifts should each recipient get? (Tap or type 1–{MAX_SENDGIFT_PER_USER})",
            reply_markup=_sendgifts_count_keyboard(),
        )
        await callback.answer()
        return

    if action == "step_cnt":
        wiz["step"] = "count"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/6 — Gifts per Recipient</b>\\n\\n"
            f"• <b>Recipients:</b> {wiz.get('recipients_count', 1)}\\n"
            f"How many gifts should each recipient get? (Tap or type 1–{MAX_SENDGIFT_PER_USER})",
            reply_markup=_sendgifts_count_keyboard(),
        )
        await callback.answer()
        return

    if action in {"cnt", "step_gift"}:
        if action == "cnt":
            try:
                cnt = max(1, min(MAX_SENDGIFT_PER_USER, int(arg)))
            except ValueError:
                await callback.answer("Invalid gift count.", show_alert=True)
                return
            wiz["gifts_per_recipient"] = cnt
        else:
            cnt = int(wiz.get("gifts_per_recipient", 1))
            await _clear_picker_helper(callback.bot, callback.message.chat.id, wiz)
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Step 3/6 — Choose Star Gift</b>\\n\\n"
            f"• <b>Recipients:</b> {wiz.get('recipients_count', 1)} · <b>Gifts Each:</b> {cnt}\\n\\n"
            f"Select a gift below (up to <b>{MAX_GIFT_STARS}⭐</b>) or type a custom Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _sendgifts_gift_keyboard(callback.bot),
        )
        await callback.answer()
        return

    if action == "gift":
        if not arg:
            await callback.answer("Invalid gift.", show_alert=True)
            return
        label, cost, gift_id, err = await resolve_gift_choice(callback.bot, arg)
        if err or not label:
            await callback.answer(err or "Invalid gift.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "targets"
        text, markup = _sendgifts_targets_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await _send_picker_helper(callback.bot, callback.message.chat.id, wiz)
        await callback.answer()
        return

    if action == "clear_targets":
        wiz["resolved_targets"] = []
        wiz["step"] = "targets"
        text, markup = _sendgifts_targets_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer("Cleared recipient list.")
        return

    if action == "step_targets":
        wiz["step"] = "targets"
        text, markup = _sendgifts_targets_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await _send_picker_helper(callback.bot, callback.message.chat.id, wiz)
        await callback.answer()
        return

    if action == "step_cmt":
        existing = list(wiz.get("resolved_targets") or [])  # type: ignore[arg-type]
        if not existing:
            wiz["step"] = "targets"
            text, markup = _sendgifts_targets_prompt(wiz)
            await callback.message.edit_text(text, reply_markup=markup)
            await _send_picker_helper(callback.bot, callback.message.chat.id, wiz)
            await callback.answer()
            return
        await _clear_picker_helper(callback.bot, callback.message.chat.id, wiz)
        wiz["recipients_count"] = len(existing)
        wiz["step"] = "comment"
        text, markup = _sendgifts_comment_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "cmt":
        if not list(wiz.get("resolved_targets") or []):  # type: ignore[arg-type]
            wiz["step"] = "targets"
            text, markup = _sendgifts_targets_prompt(wiz)
            await callback.message.edit_text(text, reply_markup=markup)
            await _send_picker_helper(callback.bot, callback.message.chat.id, wiz)
            await callback.answer("Enter recipients first.")
            return
        mode = arg
        if mode == "yes":
            wiz["step"] = "comment_text"
            await callback.message.edit_text(
                f"✍️ Send your <b>gift comment</b> now (max {MAX_GIFT_COMMENT_LEN} chars, attached to each gift):",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="Not Required", callback_data="sg:cmt:no")],
                        [InlineKeyboardButton(text="Cancel", callback_data="sg:cancel")],
                    ]
                ),
            )
            await callback.answer()
            return
        wiz["comment"] = ""
        wiz["step"] = "ready"
        text, markup = _sendgifts_payment_prompt(wiz, user_id=user_id)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "dispatch":
        resolved_targets = list(wiz.get("resolved_targets") or [])  # type: ignore[arg-type]
        if not resolved_targets:
            await callback.answer("Please enter recipient @usernames or user IDs first.", show_alert=True)
            return
        rec_count = len(resolved_targets)
        gifts_each = int(wiz.get("gifts_per_recipient", 1))
        cost = int(wiz.get("gift_cost", 15))
        subtotal_stars = rec_count * gifts_each * cost
        fee_stars, total_stars = _calculate_sendgifts_pricing(subtotal_stars, user_id=user_id)
        gift_label = str(wiz.get("gift_label", "🧸 Teddy (15⭐)"))
        explicit_gift_id = wiz.get("gift_id")

        available_id = await pick_available_gift_id(
            callback.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
            preferred_emoji=preferred_emoji_from_label(gift_label),
        )
        if available_id is None:
            await callback.answer(
                f"No Telegram gift found in catalog for {cost}⭐ right now.",
                show_alert=True,
            )
            return

        _prune_stale_orders()
        payload = f"sendgifts:{user_id}:{secrets.token_hex(4)}"
        PENDING_SEND_GIFTS[payload] = {
            "sender_id": user_id,
            "targets": resolved_targets,
            "gifts_each": gifts_each,
            "gift_cost": cost,
            "gift_label": gift_label,
            "gift_id": available_id,
            "subtotal_stars": subtotal_stars,
            "fee_stars": fee_stars,
            "total_stars": total_stars,
            "comment": str(wiz.get("comment") or "")[:MAX_GIFT_COMMENT_LEN],
            "created_at": time.time(),
        }
        fee_desc = f" (incl. {fee_stars}⭐ fee)" if fee_stars > 0 else " (no fee)"
        try:
            invoice_msg = await callback.bot.send_invoice(
                chat_id=callback.message.chat.id,
                title=f"Send {rec_count * gifts_each}× {gift_label}",
                description=f"Send {gifts_each}× {gift_label} to {rec_count} recipient(s){fee_desc} via @elitemoderationbot.",
                payload=payload,
                provider_token="",
                currency="XTR",
                prices=[
                    LabeledPrice(
                        label=f"{rec_count * gifts_each}× {gift_label}{fee_desc}",
                        amount=total_stars,
                    )
                ],
            )
            _track_msg(user_id, invoice_msg.message_id)
            PENDING_SEND_GIFTS[payload]["invoice_msg_id"] = invoice_msg.message_id
        except TelegramAPIError as exc:
            PENDING_SEND_GIFTS.pop(payload, None)
            await callback.answer(f"Invoice failed: {str(exc)[:120]}", show_alert=True)
            return

        SEND_GIFTS_WIZARD.pop(user_id, None)
        await callback.answer("Telegram Stars invoice sent!")
        return

    await callback.answer()


async def _accept_sendgifts_batch(
    message: Message,
    wiz_sg: dict[str, object],
    batch: list[tuple[int | str, str]],
    *,
    single_shot_text: bool = False,
) -> None:
    planned = max(1, int(wiz_sg.get("recipients_count", 1)))
    existing: list[tuple[int | str, str]] = list(wiz_sg.get("resolved_targets") or [])  # type: ignore[arg-type]
    merged = _merge_gift_targets(existing, batch) if not single_shot_text else (
        _merge_gift_targets(existing, batch) if existing else batch
    )
    if len(merged) > MAX_SENDGIFT_RECIPIENTS:
        await _reply_tracked(message, f"Maximum {MAX_SENDGIFT_RECIPIENTS} recipients per batch.")
        return

    wiz_sg["resolved_targets"] = merged
    if len(merged) >= planned or (single_shot_text and not existing):
        wiz_sg["recipients_count"] = len(merged)
        wiz_sg["step"] = "comment"
        await _clear_picker_helper(message.bot, message.chat.id, wiz_sg)
        text, markup = _sendgifts_comment_prompt(wiz_sg)
        await _reply_tracked(message, text, reply_markup=markup)
        return

    text, markup = _sendgifts_targets_prompt(wiz_sg)
    await _reply_tracked(message, text, reply_markup=markup)


@router.message(F.chat.type == "private", F.users_shared)
async def handle_sendgifts_users_shared(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.users_shared:
        return
    wiz_sg = SEND_GIFTS_WIZARD.get(message.from_user.id)
    if not wiz_sg or wiz_sg.get("step") != "targets":
        return
    repo = GuardianRepository(session)
    batch: list[tuple[int | str, str]] = []
    for u in message.users_shared.users:
        if u.user_id <= 0:
            continue
        uname = getattr(u, "username", None)
        fname = getattr(u, "first_name", None) or getattr(u, "last_name", None) or f"User {u.user_id}"
        await repo.upsert_user(
            user_id=u.user_id,
            first_name=fname,
            username=uname,
            last_name=getattr(u, "last_name", None),
        )
        label = f"@{uname}" if uname else (fname or f"ID {u.user_id}")
        batch.append((u.user_id, label))
    if not batch:
        await _reply_tracked(message, "Select at least one Telegram user.")
        return
    await _accept_sendgifts_batch(message, wiz_sg, batch)


@router.message(F.chat.type == "private", F.forward_origin)
async def handle_sendgifts_forwarded(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.forward_origin:
        return
    if AIRDROP_POST_WIZARD.get(message.from_user.id):
        await handle_private_wizard_text(message, session)
        return
    wiz_ad_fwd = AIRDROP_WIZARD.get(message.from_user.id)
    if wiz_ad_fwd and wiz_ad_fwd.get("step") == "required_chat":
        await handle_private_wizard_text(message, session)
        return
    wiz_sg = SEND_GIFTS_WIZARD.get(message.from_user.id)
    if not wiz_sg or wiz_sg.get("step") != "targets":
        return
    _track_msg(message.from_user.id, message.message_id)
    repo = GuardianRepository(session)
    origin = message.forward_origin
    if isinstance(origin, MessageOriginUser):
        u = origin.sender_user
        if u.is_bot:
            await _reply_tracked(message, "Bots cannot receive Telegram Star gifts. Pick a regular user.")
            return
        await repo.upsert_user(
            user_id=u.id,
            first_name=u.first_name or f"User {u.id}",
            username=u.username,
            last_name=u.last_name,
        )
        label = f"@{u.username}" if u.username else (u.first_name or f"ID {u.id}")
        await _accept_sendgifts_batch(message, wiz_sg, [(u.id, label)])
        return
    if isinstance(origin, MessageOriginChannel):
        c = origin.chat
        target_id: int | str = f"@{c.username}" if c.username else c.id
        label = f"@{c.username}" if c.username else (c.title or f"Channel {c.id}")
        await _accept_sendgifts_batch(message, wiz_sg, [(target_id, label)])
        return
    if isinstance(origin, MessageOriginHiddenUser):
        await _reply_tracked(
            message,
            "That user hides forwarded profile links in Privacy Settings.\\n"
            "Tap <b>👤 Pick Any Telegram User(s)</b> below or paste their numeric user ID."
        )
        return
    await _reply_tracked(message, "Forward a message from a Telegram user or channel to add them as a recipient.")


@router.message(F.chat.type == "private", F.contact)
async def handle_sendgifts_contact(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.contact:
        return
    wiz_sg = SEND_GIFTS_WIZARD.get(message.from_user.id)
    if not wiz_sg or wiz_sg.get("step") != "targets":
        return
    _track_msg(message.from_user.id, message.message_id)
    c = message.contact
    if not c.user_id:
        await _reply_tracked(
            message,
            "That contact does not include a Telegram user ID.\\n"
            "Tap <b>👤 Pick Any Telegram User(s)</b> below to select them."
        )
        return
    repo = GuardianRepository(session)
    await repo.upsert_user(
        user_id=c.user_id,
        first_name=c.first_name or f"User {c.user_id}",
        last_name=c.last_name,
    )
    label = c.first_name or f"ID {c.user_id}"
    await _accept_sendgifts_batch(message, wiz_sg, [(c.user_id, label)])


@router.message(F.chat.type == "private", F.text, ~F.text.startswith("/"))
async def handle_private_wizard_text(message: Message, session: AsyncSession) -> None:
    if not message.from_user:
        return
    user_id = message.from_user.id

    # 0. /airdrop Post to Channel target input (accepts forwarded channel post, @username, or -100... ID)
    pending_drop_code = AIRDROP_POST_WIZARD.get(user_id)
    if pending_drop_code:
        target_ref: int | str | None = None
        origin = getattr(message, "forward_origin", None)
        if isinstance(origin, MessageOriginChannel) and origin.chat:
            target_ref = origin.chat.id
        elif message.text:
            cand = message.text.strip()
            if cand.startswith("https://t.me/") or cand.startswith("http://t.me/") or cand.startswith("t.me/"):
                slug = cand.split("t.me/", 1)[1].split("?", 1)[0].strip("/")
                if slug and not slug.startswith("+") and not slug.startswith("joinchat") and "/" not in slug:
                    target_ref = f"@{slug}"
            elif cand.startswith("@") and len(cand) > 1:
                target_ref = cand.split()[0]
            elif cand.lstrip("-").isdigit():
                target_ref = int(cand)

        if target_ref is None:
            await _reply_tracked(
                message,
                "Please send the channel's <code>@username</code>, channel ID (like <code>-100...</code>), "
                "or <b>forward</b> any post from that channel. (Or type /cancel)",
            )
            return

        repo = GuardianRepository(session)
        drop = await repo.get_gift_airdrop_by_code(pending_drop_code)
        if drop is None or drop.creator_id != user_id:
            AIRDROP_POST_WIZARD.pop(user_id, None)
            await message.reply("⚠️ That airdrop could not be found.")
            return
        if not drop.is_active:
            AIRDROP_POST_WIZARD.pop(user_id, None)
            await message.reply("🏁 That airdrop has already ended and can no longer be posted.")
            return

        try:
            chat = await message.bot.get_chat(target_ref)
        except TelegramAPIError as exc:
            await _reply_tracked(
                message,
                f"⚠️ Could not find that channel ({html.escape(str(exc)[:100])}). "
                "Make sure I'm added as an admin in the channel first!",
            )
            return

        try:
            member = await message.bot.get_chat_member(chat.id, user_id)
            if member.status not in {"creator", "administrator"}:
                await _reply_tracked(
                    message,
                    "⚠️ You must be an admin or owner of that channel to post there.",
                )
                return
        except TelegramAPIError as exc:
            await _reply_tracked(
                message,
                f"⚠️ Could not verify your admin status ({html.escape(str(exc)[:100])}). "
                "Add me as an admin in that channel first.",
            )
            return

        claims = await repo.list_airdrop_claims(drop.id)
        bot_username = await _get_bot_username(message.bot)
        text, markup = _build_airdrop_card(drop, claims, bot_username=bot_username)
        try:
            posted = await message.bot.send_message(
                chat_id=chat.id,
                text=text,
                reply_markup=markup,
            )
        except TelegramAPIError as exc:
            await _reply_tracked(
                message,
                f"⚠️ Could not post in <b>{html.escape(chat.title or str(target_ref))}</b> "
                f"({html.escape(str(exc)[:120])}). Make sure I have <b>Post Messages</b> permission!",
            )
            return

        await repo.set_airdrop_card_target(
            drop.id,
            card_chat_id=posted.chat.id,
            card_message_id=posted.message_id,
        )
        auto_locked_note = ""
        should_broadcast = False
        if drop.required_chat_id is None:
            req_id, req_title, req_url = await _chat_info_to_required_meta(message.bot, chat)
            await repo.set_airdrop_required_chat(
                drop.id,
                required_chat_id=req_id,
                required_chat_title=req_title,
                required_chat_url=req_url,
            )
            should_broadcast = True
            auto_locked_note = (
                f"\\n🔒 <b>Member Gate Locked:</b> Only members of <b>{html.escape(req_title)}</b> can win "
                f"(users joining from broadcast must join first)."
            )
        await session.commit()
        if should_broadcast or not drop.broadcast_sent:
            _spawn_airdrop_broadcast(message.bot, drop.id)

        AIRDROP_POST_WIZARD.pop(user_id, None)
        ch_name = f"@{html.escape(chat.username)}" if getattr(chat, "username", None) else html.escape(chat.title or "your channel")
        dur_label = _format_duration_label(drop.duration_sec)
        await message.reply(
            f"✅ Posted the <b>Timed Raffle Airdrop</b> card for <b>{html.escape(drop.gift_label)}</b> in <b>{ch_name}</b>!{auto_locked_note}\\n"
            f"<i>Everyone joins via my DM (1 entry per account). When the <b>{dur_label}</b> timer ends, "
            f"I'll pick <b>{drop.total_slots}</b> random lucky winner(s), close the button automatically, post the winners list in {ch_name}, "
            f"and DM results to every entrant.</i>"
        )
        return

    # 0b. /airdrop required_chat step accepts forwarded channel/group post with or without text
    wiz_ad_pre = AIRDROP_WIZARD.get(user_id)
    if wiz_ad_pre and str(wiz_ad_pre.get("step")) == "required_chat":
        req_ref: int | str | None = None
        origin = getattr(message, "forward_origin", None)
        if isinstance(origin, MessageOriginChannel) and origin.chat:
            req_ref = origin.chat.id
        elif isinstance(origin, MessageOriginChat) and origin.sender_chat:
            req_ref = origin.sender_chat.id
        elif message.text:
            cand = message.text.strip()
            if cand.lower() in {"skip", "none", "no"}:
                wiz_ad_pre["required_chat_id"] = None
                wiz_ad_pre["required_chat_title"] = None
                wiz_ad_pre["required_chat_url"] = None
                wiz_ad_pre["step"] = "ready"
                text, markup = _airdrop_payment_prompt(wiz_ad_pre, user_id=user_id)
                await _reply_tracked(message, text, reply_markup=markup)
                return
            if cand.startswith("https://t.me/") or cand.startswith("http://t.me/") or cand.startswith("t.me/"):
                slug = cand.split("t.me/", 1)[1].split("?", 1)[0].strip("/")
                if slug and not slug.startswith("+") and not slug.startswith("joinchat") and "/" not in slug:
                    req_ref = f"@{slug}"
            elif cand.startswith("@") and len(cand) > 1:
                req_ref = cand.split()[0]
            elif cand.lstrip("-").isdigit():
                req_ref = int(cand)

        if req_ref is None:
            await _reply_tracked(
                message,
                "Please send a channel/group <code>@username</code>, public <code>t.me/</code> link, "
                "chat ID (like <code>-100...</code>), or <b>forward</b> a message from that channel/group — "
                "or tap <b>Skip (Open to Everyone)</b>.",
            )
            return

        req_id, req_title, req_url, err_html = await _resolve_required_chat(message.bot, req_ref)
        if err_html or req_id is None:
            await _reply_tracked(message, err_html or "⚠️ Could not access that channel/group.")
            return
        wiz_ad_pre["required_chat_id"] = req_id
        wiz_ad_pre["required_chat_title"] = req_title
        wiz_ad_pre["required_chat_url"] = req_url
        wiz_ad_pre["step"] = "ready"
        text, markup = _airdrop_payment_prompt(wiz_ad_pre, user_id=user_id)
        await _reply_tracked(message, text, reply_markup=markup)
        return

    if not message.text:
        return
    raw = message.text.strip()

    # 1. /sendgifts wizard
    wiz_sg = SEND_GIFTS_WIZARD.get(user_id)
    if wiz_sg:
        sg_step = str(wiz_sg.get("step"))
        if sg_step == "recipients":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_SENDGIFT_RECIPIENTS:
                await _reply_tracked(
                    message,
                    f"Enter a valid number of recipients between 1 and {MAX_SENDGIFT_RECIPIENTS}."
                )
                return
            count = int(raw)
            wiz_sg["recipients_count"] = count
            wiz_sg["step"] = "count"
            await _reply_tracked(
                message,
                f"🎁 <b>Step 2/6 — Gifts per Recipient</b>\\n\\n"
                f"• <b>Recipients:</b> {count}\\n"
                f"How many gifts should each recipient get? (Tap or type 1–{MAX_SENDGIFT_PER_USER})",
                reply_markup=_sendgifts_count_keyboard(),
            )
            return

        if sg_step == "count":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_SENDGIFT_PER_USER:
                await _reply_tracked(
                    message,
                    f"Enter a valid number of gifts per recipient between 1 and {MAX_SENDGIFT_PER_USER}."
                )
                return
            cnt = int(raw)
            wiz_sg["gifts_per_recipient"] = cnt
            wiz_sg["step"] = "gift"
            await _reply_tracked(
                message,
                f"🎁 <b>Step 3/6 — Choose Star Gift</b>\\n\\n"
                f"• <b>Recipients:</b> {wiz_sg.get('recipients_count')} · <b>Gifts Each:</b> {cnt}\\n\\n"
                f"Select a gift below (up to <b>{MAX_GIFT_STARS}⭐</b>) or type a custom Star amount (1–{MAX_GIFT_STARS}):",
                reply_markup=await _sendgifts_gift_keyboard(message.bot),
            )
            return

        if sg_step == "gift":
            label, cost, gift_id, err = resolve_gift_spec(raw)
            if err or not label:
                await _reply_tracked(message, err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
                return
            wiz_sg["gift_label"] = label
            wiz_sg["gift_cost"] = cost
            wiz_sg["gift_id"] = gift_id
            wiz_sg["step"] = "targets"
            text, markup = _sendgifts_targets_prompt(wiz_sg)
            await _reply_tracked(message, text, reply_markup=markup)
            await _send_picker_helper(message.bot, message.chat.id, wiz_sg)
            return

        if sg_step == "targets":
            resolved, unresolved = await _resolve_gift_targets(
                message.bot, session, raw, entities=list(message.entities or ())
            )
            if unresolved:
                bad = ", ".join(html.escape(u) for u in unresolved)
                if resolved:
                    wiz_sg["resolved_targets"] = _merge_gift_targets(
                        list(wiz_sg.get("resolved_targets") or []), resolved  # type: ignore[arg-type]
                    )
                await _reply_tracked(
                    message,
                    f"⚠️ Telegram didn't expose user ID for: {bad}\\n\\n"
                    "Tap <b>👤 Pick Any Telegram User(s)</b> at the bottom to pick them directly from anywhere on Telegram, "
                    "forward any message from them, share their contact, or paste their numeric user ID.",
                )
                await _send_picker_helper(message.bot, message.chat.id, wiz_sg)
                return
            if not resolved:
                await _reply_tracked(
                    message,
                    "Send at least one numeric user ID / @username, forward a message, "
                    "or tap <b>👤 Pick Any Telegram User(s)</b> below."
                )
                return
            await _accept_sendgifts_batch(message, wiz_sg, resolved, single_shot_text=True)
            return

        if sg_step == "comment_text":
            wiz_sg["comment"] = (
                "" if raw.lower() in {"none", "no", "-"} else raw[:MAX_GIFT_COMMENT_LEN]
            )
            wiz_sg["step"] = "ready"
            text, markup = _sendgifts_payment_prompt(wiz_sg, user_id=user_id)
            await _reply_tracked(message, text, reply_markup=markup)
            return
        return

    # 1b. /airdrop wizard (Timed Raffle Airdrop)
    wiz_ad = AIRDROP_WIZARD.get(user_id)
    if wiz_ad:
        ad_step = str(wiz_ad.get("step"))
        if ad_step == "slots":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_SENDGIFT_RECIPIENTS:
                await _reply_tracked(message, f"Enter a number between 1 and {MAX_SENDGIFT_RECIPIENTS}.")
                return
            wiz_ad["total_slots"] = int(raw)
            wiz_ad["step"] = "duration"
            await _reply_tracked(
                message,
                f"⏳ <b>Raffle Airdrop — Step 2/5: Duration</b>\\n"
                f"• <b>Winners:</b> <b>{wiz_ad['total_slots']}</b> random lucky winner(s)\\n\\n"
                f"How long should entries stay open?",
                reply_markup=_airdrop_duration_keyboard(),
            )
            return

        if ad_step == "gift":
            label, cost, gift_id, err = resolve_gift_spec(raw)
            if err or not label:
                await _reply_tracked(message, err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
                return
            wiz_ad["gift_label"] = label
            wiz_ad["gift_cost"] = cost
            wiz_ad["gift_id"] = gift_id
            wiz_ad["step"] = "comment"
            text, markup = _airdrop_comment_prompt(wiz_ad)
            await _reply_tracked(message, text, reply_markup=markup)
            return

        if ad_step == "comment_text":
            wiz_ad["comment"] = (
                "" if raw.lower() in {"none", "no", "-"} else raw[:MAX_GIFT_COMMENT_LEN]
            )
            wiz_ad["step"] = "required_chat"
            text, markup = _airdrop_required_chat_prompt(wiz_ad)
            await _reply_tracked(message, text, reply_markup=markup)
            return
        return

    # 2. /giveaway wizard
    wiz_gw = GIVEAWAY_WIZARD.get(user_id)
    if wiz_gw:
        gw_step = str(wiz_gw.get("step"))
        group_id = int(wiz_gw["group_id"])  # type: ignore[arg-type]
        group_display = str(wiz_gw.get("group_display") or "Group")

        if gw_step == "dur":
            parsed = parse_duration(raw)
            if not parsed or parsed < 10:
                await _reply_tracked(message, "Enter a valid duration (e.g. 45s, 90s, 2m, 1h, 3h).")
                return
            wiz_gw["duration_sec"] = parsed
            wiz_gw["step"] = "prize"
            mode_label = "⏳ Staying Still" if wiz_gw.get("mode") == "still" else "🏁 Chat Race"
            await _reply_tracked(
                message,
                f"🎁 <b>Step 3/3 — Choose Prize</b> ({group_display})\\n"
                f"<b>Mode:</b> {mode_label}\\n"
                f"<b>Duration:</b> {format_short(parsed)}\\n\\n"
                f"Select a Star prize below, or tap <b>Custom Prize</b> / type your prize text:",
                reply_markup=_giveaway_prize_keyboard(group_id),
            )
            return

        if gw_step in {"prize", "prize_custom"}:
            prize_text = raw[:128]
            wiz_gw["prize"] = prize_text
            wiz_gw["step"] = "confirm"
            mode_label = (
                "⏳ Staying Still (Hold the Lead)"
                if wiz_gw.get("mode") == "still"
                else "🏁 Chat Race (Most Messages)"
            )
            dur_label = format_short(int(wiz_gw.get("duration_sec", 120)))
            await _reply_tracked(
                message,
                f"🚀 <b>Confirm &amp; Launch Giveaway</b>\\n\\n"
                f"• <b>Connected:</b> {group_display}\\n"
                f"• <b>Mode:</b> {mode_label}\\n"
                f"• <b>Duration:</b> {dur_label}\\n"
                f"• <b>Prize:</b> {html.escape(prize_text)}\\n\\n"
                f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {group_display}.</i>\\n"
                f"<i>Admins and owners will not be counted.</i>",
                reply_markup=_giveaway_confirm_keyboard(group_id),
            )
            return
        return

    # 3. /daily wizard
    wiz = DAILY_WIZARD.get(user_id)
    if not wiz:
        return
    step = str(wiz.get("step"))
    group_id = int(wiz["group_id"])  # type: ignore[arg-type]
    group_display = str(wiz.get("group_display") or "Group")

    if step == "winners":
        if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_DAILY_WINNERS:
            await _reply_tracked(message, f"Enter a number between 1 and {MAX_DAILY_WINNERS}.")
            return
        top_n = int(raw)
        wiz["top_n"] = top_n
        wiz["step"] = "gift"
        await _reply_tracked(
            message,
            f"🎁 <b>Step 2/4 — Select Gift</b> ({group_display})\\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\\n\\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _gifts_keyboard(message.bot, group_id),
        )
        return

    if step == "gift":
        label, cost, gift_id, err = resolve_gift_spec(raw)
        if err or not label:
            await _reply_tracked(message, err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        await _reply_tracked(
            message,
            f"💬 <b>Step 3/4 — Gift Comment</b> ({group_display})\\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(label)}\\n\\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        return

    if step == "comment_text":
        wiz["comment"] = (
            "" if raw.lower() in {"none", "no", "-"} else raw[:MAX_GIFT_COMMENT_LEN]
        )
        wiz["step"] = "deposit"
        repo = GuardianRepository(session)
        pair = await repo.get_group_with_settings(group_id)
        bal = pair[1].star_balance if pair else 0
        text, markup = _format_deposit_step(group_display, wiz, bal)
        await _reply_tracked(message, text, reply_markup=markup)


# ---------------------------------------------------------------------------
# /airdrop — Timed Raffle Star Gift Airdrops (2, 5, 10, 15 min)
# Users enter via DM (1 entry per account) with optional Must-Join channel/group
# verification. When the timer expires, pure cryptographic randomness picks N
# winners, delivers gifts (auto-rerolling delivery failures), posts results, and
# DMs every entrant (winners + "try again next time" for non-winners).
# ---------------------------------------------------------------------------


def _airdrop_default_state() -> dict[str, object]:
    return {
        "step": "slots",
        "total_slots": 10,
        "duration_sec": 300,
        "gift_label": "🧸 Teddy (15⭐)",
        "gift_cost": 15,
        "gift_id": None,
        "comment": "",
        "required_chat_id": None,
        "required_chat_title": None,
        "required_chat_url": None,
    }


def _airdrop_slots_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="5", callback_data="ad:slots:5"),
                InlineKeyboardButton(text="10", callback_data="ad:slots:10"),
                InlineKeyboardButton(text="25", callback_data="ad:slots:25"),
                InlineKeyboardButton(text="50", callback_data="ad:slots:50"),
            ],
            [
                InlineKeyboardButton(text="100", callback_data="ad:slots:100"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )


def _airdrop_duration_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="2 min", callback_data="ad:dur:120"),
                InlineKeyboardButton(text="5 min", callback_data="ad:dur:300"),
            ],
            [
                InlineKeyboardButton(text="10 min", callback_data="ad:dur:600"),
                InlineKeyboardButton(text="15 min", callback_data="ad:dur:900"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="ad:step_slots"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )


async def _airdrop_gift_keyboard(bot: Bot) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = []
    items = await get_gift_menu_items(bot)
    for i in range(0, len(items), 2):
        rows.append(
            [
                InlineKeyboardButton(text=label, callback_data=f"ad:gift:{key}")
                for key, label in items[i : i + 2]
            ]
        )
    rows.append(
        [
            InlineKeyboardButton(text="« Back", callback_data="ad:step_dur"),
            InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _airdrop_comment_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    slots = int(wiz.get("total_slots", 5))
    dur_label = _format_duration_label(int(wiz.get("duration_sec", 300)))
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    text = (
        f"💬 <b>Raffle Airdrop — Step 4/5: Gift Comment</b>\\n"
        f"• <b>Winners:</b> {slots} random · <b>Duration:</b> {dur_label} · <b>Gift:</b> {gift_label}\\n\\n"
        f"Would you like to attach a short message to every winner's gift?"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="💬 Add Comment", callback_data="ad:cmt:yes"),
                InlineKeyboardButton(text="Not Required", callback_data="ad:cmt:no"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="ad:step_gift"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )
    return text, markup


def _airdrop_required_chat_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    slots = int(wiz.get("total_slots", 5))
    dur_label = _format_duration_label(int(wiz.get("duration_sec", 300)))
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    text = (
        f"📢 <b>Raffle Airdrop — Step 5/5: Required Channel / Group</b>\\n"
        f"• <b>Winners:</b> {slots} random · <b>Duration:</b> {dur_label} · <b>Gift:</b> {gift_label}\\n\\n"
        f"Want users to join your channel or group to enter (and automatically broadcast this raffle in the bot for traffic)?\\n\\n"
        f"Send the chat's <code>@username</code>, public <code>t.me/</code> link, chat ID (<code>-100...</code>), "
        f"or <b>forward</b> any message from that channel/group.\\n"
        f"<i>Make sure I'm added as an admin in that chat so I can verify membership!</i>"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="⏭ Skip (Open to Everyone)", callback_data="ad:req:skip"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="ad:step_cmt"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )
    return text, markup


def _airdrop_payment_prompt(
    wiz: dict[str, object], user_id: int | None = None
) -> tuple[str, InlineKeyboardMarkup]:
    slots = int(wiz.get("total_slots", 5))
    duration_sec = int(wiz.get("duration_sec", 300))
    dur_label = _format_duration_label(duration_sec)
    cost = int(wiz.get("gift_cost", 15))
    subtotal = slots * cost
    fee, total = _calculate_sendgifts_pricing(subtotal, user_id=user_id)
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    comment = str(wiz.get("comment") or "").strip()
    comment_line = f"<code>{html.escape(comment)}</code>" if comment else "<i>(none)</i>"
    req_title = str(wiz.get("required_chat_title") or "").strip()
    if wiz.get("required_chat_id"):
        req_line = f"🔒 <b>{html.escape(req_title or str(wiz['required_chat_id']))}</b> <i>(+ auto-broadcast)</i>"
    else:
        req_line = "<i>None (locks automatically if posted to a channel/group)</i>"
    if fee > 0:
        fee_line = f"• <b>Service Fee ({SENDGIFT_FEE_PERCENT}%):</b> <b>{fee}⭐</b>\\n"
    elif _is_bot_owner(user_id):
        fee_line = "• <b>Service Fee:</b> <b>0⭐</b> <i>(owner exempt)</i>\\n"
    else:
        fee_line = "• <b>Service Fee:</b> <b>0⭐</b> <i>(free under 100⭐)</i>\\n"
    win_word = "winner" if slots == 1 else "winners"
    text = (
        f"💳 <b>Raffle Airdrop — Review &amp; Pay</b>\\n\\n"
        f"• <b>Winners:</b> <b>{slots}</b> random lucky {win_word}\\n"
        f"• <b>Duration:</b> <b>{dur_label}</b>\\n"
        f"• <b>Gift Each:</b> {gift_label}\\n"
        f"• <b>Comment:</b> {comment_line}\\n"
        f"• <b>Must Join:</b> {req_line}\\n"
        f"• <b>Subtotal:</b> {subtotal}⭐\\n"
        f"{fee_line}"
        f"• <b>Total Required:</b> <b>{total}⭐</b>\\n\\n"
        f"<i>Entries stay open for {dur_label} (1 per account). When time runs out, I'll draw {slots} random {win_word} "
        f"(pure luck!), deliver their gifts, post the winners list, and DM every entrant the results.</i>"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text=f"💳 Pay {total}⭐ & Launch Raffle",
                    callback_data="ad:dispatch",
                )
            ],
            [
                InlineKeyboardButton(text="« Edit Required Chat", callback_data="ad:step_req"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )
    return text, markup


async def _chat_info_to_required_meta(bot: Bot, chat) -> tuple[int, str, str | None]:
    chat_id = int(chat.id)
    username = getattr(chat, "username", None)
    title = (getattr(chat, "title", None) or (f"@{username}" if username else f"Chat {chat_id}"))[:255]
    if username:
        return chat_id, title, f"https://t.me/{username}"
    invite_link = getattr(chat, "invite_link", None)
    if not invite_link:
        try:
            invite_link = await bot.export_chat_invite_link(chat_id)
        except TelegramAPIError:
            invite_link = None
    return chat_id, title, invite_link


async def _resolve_required_chat(
    bot: Bot, ref: int | str
) -> tuple[int | None, str | None, str | None, str | None]:
    try:
        chat = await bot.get_chat(ref)
    except TelegramAPIError as exc:
        return (
            None,
            None,
            None,
            f"⚠️ Could not find that channel or group ({html.escape(str(exc)[:100])}). "
            "Make sure I'm added there first!",
        )
    if getattr(chat, "type", None) not in {"channel", "supergroup", "group"}:
        return (
            None,
            None,
            None,
            "⚠️ Please pick a Telegram <b>channel</b> or <b>group</b> (not a private user chat).",
        )
    try:
        me = await bot.get_me()
        bot_member = await bot.get_chat_member(chat.id, me.id)
        if getattr(bot_member, "status", None) in {"left", "kicked"}:
            return (
                None,
                None,
                None,
                "⚠️ I need to be added as an admin in that channel/group so I can verify members!",
            )
    except TelegramAPIError as exc:
        return (
            None,
            None,
            None,
            f"⚠️ Please add me as an admin in <b>{html.escape(getattr(chat, 'title', None) or str(ref))}</b> "
            f"first so I can check membership ({html.escape(str(exc)[:90])}).",
        )
    chat_id, title, url = await _chat_info_to_required_meta(bot, chat)
    return chat_id, title, url, None


async def _check_user_joined_chat(
    bot: Bot, required_chat_id: int, user_id: int
) -> bool:
    try:
        member = await bot.get_chat_member(required_chat_id, user_id)
    except TelegramAPIError as exc:
        logger.warning(
            "Membership check failed for chat=%s user=%s: %s",
            required_chat_id,
            user_id,
            exc,
        )
        return False
    status = getattr(member, "status", None)
    if status in {"creator", "administrator", "member"}:
        return True
    if status == "restricted":
        return bool(getattr(member, "is_member", False))
    return False


def _spawn_airdrop_broadcast(bot: Bot, airdrop_id: int) -> None:
    if _track_bg_task(_broadcast_airdrop_task(bot, airdrop_id)) is None:
        logger.warning("Could not schedule airdrop broadcast task for id=%s", airdrop_id)


async def _flush_broadcast_targets(
    airdrop_id: int, batch: list[tuple[int, int]]
) -> None:
    if not batch:
        return
    from database.engine import get_session_factory

    session_factory = get_session_factory()
    try:
        async with session_factory() as session:
            repo = GuardianRepository(session)
            await repo.add_airdrop_broadcast_messages(airdrop_id, batch)
            await session.commit()
    except Exception:
        logger.exception("Failed persisting broadcast targets for airdrop %s", airdrop_id)


async def _broadcast_airdrop_task(bot: Bot, airdrop_id: int) -> None:
    from database.engine import get_session_factory

    session_factory = get_session_factory()
    async with session_factory() as session:
        repo = GuardianRepository(session)
        drop = await session.get(GiftAirdrop, airdrop_id)
        if drop is None or not drop.is_active or drop.broadcast_sent:
            return
        ends_utc = _normalize_utc(drop.ends_at)
        if ends_utc and ends_utc <= datetime.now(timezone.utc):
            return
        recent_broadcasts = await repo.count_recent_airdrop_broadcasts(
            datetime.now(timezone.utc) - timedelta(hours=1)
        )
        high_freq_burst = recent_broadcasts >= 3
        claimed = await repo.mark_airdrop_broadcast_sent(airdrop_id)
        await session.commit()
        if not claimed:
            return
        user_ids = await repo.list_broadcast_user_ids(
            exclude_user_id=drop.creator_id,
            limit=5000,
            respect_mute=high_freq_burst,
        )

    if not user_ids:
        return

    bot_username = await _get_bot_username(bot)
    dur_label = _format_time_remaining(drop.ends_at)
    gift_html = html.escape(drop.gift_label)
    win_word = "winner" if drop.total_slots == 1 else "winners"
    req_line = ""
    btn_rows: list[list[InlineKeyboardButton]] = []
    if drop.required_chat_id:
        req_name = html.escape(drop.required_chat_title or "Required Channel")
        req_line = f"📢 <b>Must Join:</b> {req_name}\\n"
        if drop.required_chat_url:
            btn_rows.append(
                [
                    InlineKeyboardButton(
                        text=f"📢 Join {(drop.required_chat_title or 'Channel')[:28]}",
                        url=drop.required_chat_url,
                    )
                ]
            )
    if bot_username:
        btn_rows.append(
            [
                InlineKeyboardButton(
                    text="🎟 Enter Airdrop",
                    url=f"https://t.me/{bot_username}?start=drop_{drop.code}",
                )
            ]
        )
    else:
        btn_rows.append(
            [
                InlineKeyboardButton(
                    text="🎟 Enter Airdrop",
                    callback_data=f"adclaim:{drop.code}",
                )
            ]
        )
    if high_freq_burst:
        btn_rows.append(
            [
                InlineKeyboardButton(
                    text="🔕 Mute Extra Alerts (>3/hr)",
                    callback_data="adalerts:mute",
                )
            ]
        )
    markup = InlineKeyboardMarkup(inline_keyboard=btn_rows)
    text = (
        f"🎉 <b>Live Gift Raffle Airdrop!</b>\\n\\n"
        f"🎁 <b>Prize:</b> {drop.total_slots}× {gift_html} ({drop.total_slots} random {win_word})\\n"
        f"⏳ <b>Time Left:</b> {dur_label}\\n"
        f"{req_line}\\n"
        f"<i>100% luck-based draw · 1 entry per account. Tap below to enter before the timer ends!</i>"
    )

    ends_utc = _normalize_utc(drop.ends_at)
    sent_batch: list[tuple[int, int]] = []
    mem_bucket = _AIRDROP_BROADCAST_MSGS.setdefault(drop.code, [])
    for uid in user_ids:
        if drop.code in _AIRDROP_CLOSED_CODES or (
            ends_utc is not None and datetime.now(timezone.utc) >= ends_utc
        ):
            break
        for attempt in range(2):
            try:
                sent_msg = await bot.send_message(
                    chat_id=uid,
                    text=text,
                    reply_markup=markup,
                    disable_web_page_preview=True,
                )
                mid = getattr(sent_msg, "message_id", None)
                chat_obj = getattr(sent_msg, "chat", None)
                cid = getattr(chat_obj, "id", uid)
                if isinstance(mid, int) and mid > 0:
                    pair = (int(cid), int(mid))
                    mem_bucket.append(pair)
                    sent_batch.append(pair)
                    if len(sent_batch) >= 100:
                        await _flush_broadcast_targets(drop.id, sent_batch)
                        sent_batch.clear()
                break
            except TelegramRetryAfter as exc:
                if attempt == 0:
                    await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                else:
                    break
            except TelegramAPIError:
                break
        await asyncio.sleep(0.05)

    if sent_batch:
        await _flush_broadcast_targets(drop.id, sent_batch)


async def _cleanup_airdrop_broadcast_messages(
    bot: Bot,
    airdrop_id: int,
    drop_code: str,
    winners_html: str,
    targets: list[tuple[int, int]],
    *,
    hold_sec: float = _AIRDROP_BROADCAST_HOLD_SEC,
) -> None:
    """Shows the winners list on each auto-broadcast message, waits 1 minute, then deletes them."""
    unique_targets = list(dict.fromkeys(targets))
    if not unique_targets:
        return

    live_targets: list[tuple[int, int]] = []
    try:
        for cid, mid in unique_targets:
            edited_or_alive = False
            for attempt in range(2):
                try:
                    await bot.edit_message_text(
                        chat_id=cid,
                        message_id=mid,
                        text=winners_html,
                        reply_markup=None,
                        disable_web_page_preview=True,
                    )
                    edited_or_alive = True
                    break
                except TelegramRetryAfter as exc:
                    if attempt == 0:
                        await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                    else:
                        edited_or_alive = True
                        break
                except TelegramAPIError as exc:
                    err_l = str(exc).lower()
                    if "message is not modified" in err_l:
                        edited_or_alive = True
                    break
            if edited_or_alive:
                live_targets.append((cid, mid))
            await asyncio.sleep(0.05)

        if hold_sec > 0 and live_targets:
            await asyncio.sleep(hold_sec)

        for cid, mid in live_targets:
            for attempt in range(2):
                try:
                    await bot.delete_message(chat_id=cid, message_id=mid)
                    break
                except TelegramRetryAfter as exc:
                    if attempt == 0:
                        await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                    else:
                        break
                except TelegramAPIError:
                    break
            await asyncio.sleep(0.05)
    except asyncio.CancelledError:
        raise

    from database.engine import get_session_factory

    _AIRDROP_BROADCAST_MSGS.pop(drop_code, None)
    session_factory = get_session_factory()
    try:
        async with session_factory() as session:
            repo = GuardianRepository(session)
            await repo.clear_airdrop_broadcast_messages(airdrop_id)
            await session.commit()
    except Exception:
        logger.exception("Failed clearing broadcast targets for airdrop %s", airdrop_id)


async def _cleanup_stale_broadcasts_task(bot: Bot) -> None:
    """Deletes any ended airdrop broadcast alerts orphaned across an unexpected restart."""
    from database.engine import get_session_factory

    session_factory = get_session_factory()
    try:
        async with session_factory() as session:
            repo = GuardianRepository(session)
            cutoff = datetime.now(timezone.utc) - timedelta(
                seconds=_AIRDROP_BROADCAST_HOLD_SEC + 30.0
            )
            stale = await repo.list_stale_ended_airdrop_broadcasts(cutoff)
    except Exception:
        logger.exception("Failed querying stale ended airdrop broadcasts")
        return

    if not stale:
        return

    for airdrop_id, targets in stale.items():
        for cid, mid in targets:
            for attempt in range(2):
                try:
                    await bot.delete_message(chat_id=cid, message_id=mid)
                    break
                except TelegramRetryAfter as exc:
                    if attempt == 0:
                        await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                    else:
                        break
                except TelegramAPIError:
                    break
            await asyncio.sleep(0.05)

        try:
            async with session_factory() as session:
                repo = GuardianRepository(session)
                await repo.clear_airdrop_broadcast_messages(airdrop_id)
                await session.commit()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Failed clearing stale broadcast rows for airdrop %s", airdrop_id)


def schedule_stale_broadcast_cleanup(bot: Bot) -> None:
    if _track_bg_task(_cleanup_stale_broadcasts_task(bot)) is None:
        logger.warning("Could not schedule stale airdrop broadcast cleanup task")


@router.callback_query(F.data.startswith("adalerts:"))
async def cb_airdrop_alerts(callback: CallbackQuery, session: AsyncSession) -> None:
    action = (callback.data or "").split(":", 1)[1].strip()
    muted = action == "mute"
    await _ensure_dm_user(session, callback.from_user)
    repo = GuardianRepository(session)
    await repo.set_user_airdrop_alerts_muted(callback.from_user.id, muted)
    if muted:
        markup = InlineKeyboardMarkup(
            inline_keyboard=[
                [InlineKeyboardButton(text="🔔 Unmute Extra Alerts", callback_data="adalerts:unmute")]
            ]
        )
        await callback.answer("Extra (>3/hr) airdrop alerts muted.", show_alert=True)
        if callback.message:
            try:
                await callback.message.answer(
                    "🔕 <b>Extra airdrop alerts muted.</b> You'll still receive normal drops (up to 3/hour), "
                    "but extra bursts over 3/hour are silenced.",
                    reply_markup=markup,
                )
            except TelegramAPIError:
                pass
    else:
        markup = InlineKeyboardMarkup(
            inline_keyboard=[
                [InlineKeyboardButton(text="🔕 Mute Extra Alerts (>3/hr)", callback_data="adalerts:mute")]
            ]
        )
        await callback.answer("Extra airdrop alerts re-enabled!", show_alert=True)
        if callback.message:
            try:
                await callback.message.edit_text(
                    "🔔 <b>All airdrop alerts enabled!</b> You'll be notified when gift raffles go live.",
                    reply_markup=markup,
                )
            except TelegramAPIError:
                pass


async def start_airdrop_flow(message: Message) -> None:
    if not message.from_user:
        return
    user_id = message.from_user.id
    _clear_other_wizards(user_id, keep="airdrop")
    AIRDROP_WIZARD[user_id] = _airdrop_default_state()
    await _reply_tracked(
        message,
        f"🎁 <b>Raffle Airdrop — Step 1/5: Number of Winners</b>\\n"
        f"Run a timed luck-based Star gift raffle (2–15 min)! Everyone enters via DM and random winners receive gifts automatically.\\n\\n"
        f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
        reply_markup=_airdrop_slots_keyboard(),
    )


@router.message(Command("airdrop"))
async def cmd_airdrop(
    message: Message, session: AsyncSession | None = None
) -> None:
    if message.chat.type != "private":
        try:
            await message.delete()
        except TelegramAPIError:
            pass
        me = await message.bot.get_me()
        dm_url = f"https://t.me/{me.username}?start=airdrop" if me.username else None
        markup = (
            InlineKeyboardMarkup(
                inline_keyboard=[[InlineKeyboardButton(text="Open Bot DM for Airdrop", url=dm_url)]]
            )
            if dm_url
            else None
        )
        note = await message.answer(
            "🎁 Create Timed Raffle Airdrops in my DM.",
            reply_markup=markup,
        )
        _schedule_delete_after(message.bot, message.chat.id, note.message_id, 15.0)
        return
    await _ensure_dm_user(session, message.from_user)
    await start_airdrop_flow(message)


@router.callback_query(F.data.startswith("ad:"))
async def cb_airdrop_wizard(callback: CallbackQuery) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use /airdrop in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    parts = (callback.data or "").split(":", 2)
    if len(parts) < 2:
        await callback.answer("Invalid action.", show_alert=True)
        return
    action = parts[1]
    arg = parts[2] if len(parts) >= 3 else ""

    if action == "cancel":
        await _cancel_all_for_user(
            callback.bot,
            user_id,
            dm_chat_id=callback.message.chat.id,
            extra_msg_ids=[callback.message.message_id],
        )
        note = await callback.bot.send_message(
            chat_id=callback.message.chat.id,
            text="✅ Airdrop setup cancelled.",
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(callback.bot, callback.message.chat.id, note.message_id)
        await callback.answer("Cancelled.")
        return

    _clear_other_wizards(user_id, keep="airdrop")
    if action == "start":
        AIRDROP_WIZARD[user_id] = _airdrop_default_state()
        _track_msg(user_id, callback.message.message_id)
        await callback.message.edit_text(
            f"🎁 <b>Raffle Airdrop — Step 1/5: Number of Winners</b>\\n"
            f"Run a timed luck-based Star gift raffle (2–15 min)! Everyone enters via DM and random winners receive gifts automatically.\\n\\n"
            f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
            reply_markup=_airdrop_slots_keyboard(),
        )
        await callback.answer()
        return

    wiz = AIRDROP_WIZARD.setdefault(user_id, _airdrop_default_state())
    _track_msg(user_id, callback.message.message_id)

    if action == "step_slots":
        wiz["step"] = "slots"
        await callback.message.edit_text(
            f"🎁 <b>Raffle Airdrop — Step 1/5: Number of Winners</b>\\n"
            f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
            reply_markup=_airdrop_slots_keyboard(),
        )
        await callback.answer()
        return

    if action == "slots":
        try:
            slots = max(1, min(MAX_SENDGIFT_RECIPIENTS, int(arg)))
        except ValueError:
            await callback.answer("Invalid winner count.", show_alert=True)
            return
        wiz["total_slots"] = slots
        wiz["step"] = "duration"
        await callback.message.edit_text(
            f"⏳ <b>Raffle Airdrop — Step 2/5: Duration</b>\\n"
            f"• <b>Winners:</b> <b>{slots}</b> random lucky winner(s)\\n\\n"
            f"How long should entries stay open?",
            reply_markup=_airdrop_duration_keyboard(),
        )
        await callback.answer()
        return

    if action == "step_dur":
        wiz["step"] = "duration"
        await callback.message.edit_text(
            f"⏳ <b>Raffle Airdrop — Step 2/5: Duration</b>\\n"
            f"• <b>Winners:</b> <b>{wiz['total_slots']}</b> random lucky winner(s)\\n\\n"
            f"How long should entries stay open?",
            reply_markup=_airdrop_duration_keyboard(),
        )
        await callback.answer()
        return

    if action == "dur":
        try:
            dur = int(arg)
        except ValueError:
            await callback.answer("Choose 2, 5, 10, or 15 minutes.", show_alert=True)
            return
        if dur not in AIRDROP_DURATIONS:
            await callback.answer("Choose 2, 5, 10, or 15 minutes.", show_alert=True)
            return
        wiz["duration_sec"] = dur
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Raffle Airdrop — Step 3/5: Choose Gift</b>\\n"
            f"• <b>Winners:</b> <b>{wiz['total_slots']}</b> · <b>Duration:</b> <b>{_format_duration_label(dur)}</b>\\n\\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS}⭐</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _airdrop_gift_keyboard(callback.bot),
        )
        await callback.answer()
        return

    if action == "step_gift":
        wiz["step"] = "gift"
        dur_label = _format_duration_label(int(wiz.get("duration_sec", 300)))
        await callback.message.edit_text(
            f"🎁 <b>Raffle Airdrop — Step 3/5: Choose Gift</b>\\n"
            f"• <b>Winners:</b> <b>{wiz['total_slots']}</b> · <b>Duration:</b> <b>{dur_label}</b>\\n\\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS}⭐</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _airdrop_gift_keyboard(callback.bot),
        )
        await callback.answer()
        return

    if action == "gift":
        if not arg:
            await callback.answer("Invalid gift.", show_alert=True)
            return
        label, cost, gift_id, err = await resolve_gift_choice(callback.bot, arg)
        if err or not label:
            await callback.answer(err or "Invalid gift.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        text, markup = _airdrop_comment_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "step_cmt":
        wiz["step"] = "comment"
        text, markup = _airdrop_comment_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "cmt":
        if arg == "yes":
            wiz["step"] = "comment_text"
            await callback.message.edit_text(
                f"✍️ Send your <b>airdrop gift comment</b> now (max {MAX_GIFT_COMMENT_LEN} chars):",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="Not Required", callback_data="ad:cmt:no")],
                        [InlineKeyboardButton(text="Cancel", callback_data="ad:cancel")],
                    ]
                ),
            )
            await callback.answer()
            return
        wiz["comment"] = ""
        wiz["step"] = "required_chat"
        text, markup = _airdrop_required_chat_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "step_req":
        wiz["step"] = "required_chat"
        text, markup = _airdrop_required_chat_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "req" and arg == "skip":
        wiz["required_chat_id"] = None
        wiz["required_chat_title"] = None
        wiz["required_chat_url"] = None
        wiz["step"] = "ready"
        text, markup = _airdrop_payment_prompt(wiz, user_id=user_id)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "dispatch":
        slots = max(1, min(MAX_SENDGIFT_RECIPIENTS, int(wiz.get("total_slots", 10))))
        duration_sec = int(wiz.get("duration_sec", 300))
        if duration_sec not in AIRDROP_DURATIONS:
            duration_sec = 300
        dur_label = _format_duration_label(duration_sec)
        cost = max(1, min(MAX_GIFT_STARS, int(wiz.get("gift_cost", 15))))
        subtotal = slots * cost
        fee, total = _calculate_sendgifts_pricing(subtotal, user_id=user_id)
        gift_label = str(wiz.get("gift_label", "🧸 Teddy (15⭐)"))
        explicit_gift_id = wiz.get("gift_id")

        available_id = await pick_available_gift_id(
            callback.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
            preferred_emoji=preferred_emoji_from_label(gift_label),
        )
        if available_id is None:
            await callback.answer(
                f"No Telegram gift found in catalog for {cost}⭐ right now.",
                show_alert=True,
            )
            return

        _prune_stale_orders()
        payload = f"airdrop:{user_id}:{secrets.token_hex(4)}"
        PENDING_AIRDROPS[payload] = {
            "sender_id": user_id,
            "total_slots": slots,
            "duration_sec": duration_sec,
            "gift_cost": cost,
            "gift_label": gift_label,
            "gift_id": available_id,
            "subtotal_stars": subtotal,
            "fee_stars": fee,
            "total_stars": total,
            "comment": str(wiz.get("comment") or "")[:MAX_GIFT_COMMENT_LEN],
            "required_chat_id": wiz.get("required_chat_id"),
            "required_chat_title": wiz.get("required_chat_title"),
            "required_chat_url": wiz.get("required_chat_url"),
            "created_at": time.time(),
        }
        fee_desc = f" (incl. {fee}⭐ fee)" if fee > 0 else " (no fee)"
        try:
            invoice_msg = await callback.bot.send_invoice(
                chat_id=callback.message.chat.id,
                title=f"Raffle Airdrop: {slots}× {gift_label}",
                description=f"{dur_label} random raffle for {slots} winner(s){fee_desc} via @elitemoderationbot.",
                payload=payload,
                provider_token="",
                currency="XTR",
                prices=[
                    LabeledPrice(
                        label=f"Raffle {slots}× {gift_label} ({dur_label}){fee_desc}",
                        amount=total,
                    )
                ],
            )
            _track_msg(user_id, invoice_msg.message_id)
            PENDING_AIRDROPS[payload]["invoice_msg_id"] = invoice_msg.message_id
        except TelegramAPIError as exc:
            PENDING_AIRDROPS.pop(payload, None)
            await callback.answer(f"Invoice failed: {str(exc)[:120]}", show_alert=True)
            return

        AIRDROP_WIZARD.pop(user_id, None)
        await callback.answer("Telegram Stars invoice sent!")
        return

    await callback.answer()


def _format_claimant(claim: GiftAirdropClaim) -> str:
    if claim.username:
        return f"@{html.escape(claim.username.strip())}"
    raw_name = (claim.first_name or "").strip() or f"User {claim.user_id}"
    return f'<a href="tg://user?id={claim.user_id}">{html.escape(raw_name[:40])}</a>'


def _format_airdrop_results_chunks(
    drop: GiftAirdrop,
    winners: list[GiftAirdropClaim],
    *,
    total_entries: int | None = None,
) -> list[str]:
    gift_html = html.escape(drop.gift_label)
    total_slots = int(drop.total_slots)
    entries_count = max(int(total_entries if total_entries is not None else drop.claimed_slots), len(winners))
    header = (
        f"🎉 <b>Airdrop Complete!</b>\\n\\n"
        f"🎁 <b>Gift:</b> {gift_html}\\n"
        f"🎟 <b>Total Entrants:</b> {entries_count}\\n"
        f"🏆 <b>Winners ({len(winners)}/{total_slots}):</b>"
    )
    if not winners:
        return [f"{header}\\n<i>No eligible winners for this raffle.</i>"]

    chunks: list[str] = []
    current_lines = [header]
    current_len = len(header)
    for idx, winner in enumerate(winners, start=1):
        line = f"{idx}. {_format_claimant(winner)}"
        if current_len + len(line) + 1 > 3800 and len(current_lines) > 1:
            chunks.append("\\n".join(current_lines))
            current_lines = ["<b>Winners (cont.):</b>", line]
            current_len = sum(len(x) + 1 for x in current_lines)
        else:
            current_lines.append(line)
            current_len += len(line) + 1
    chunks.append("\\n".join(current_lines))
    return chunks


def _build_airdrop_card(
    drop: GiftAirdrop,
    claims: list[GiftAirdropClaim],
    *,
    bot_username: str | None = None,
) -> tuple[str, InlineKeyboardMarkup | None]:
    gift_html = html.escape(drop.gift_label)
    total = int(drop.total_slots)
    completed = not drop.is_active

    if completed:
        winners = [c for c in claims if getattr(c, "is_winner", False)] or claims
        return _format_airdrop_results_chunks(drop, winners, total_entries=len(claims))[0], None

    win_word = "winner" if total == 1 else "winners"
    time_left = _format_time_remaining(drop.ends_at) if drop.ends_at else _format_duration_label(drop.duration_sec)
    req_line = ""
    rows: list[list[InlineKeyboardButton]] = []
    if drop.required_chat_id:
        req_name = html.escape(drop.required_chat_title or "Required Channel")
        req_line = f"📢 <b>Must Join:</b> {req_name}\\n"
        if drop.required_chat_url:
            rows.append(
                [
                    InlineKeyboardButton(
                        text=f"📢 Join {(drop.required_chat_title or 'Channel')[:28]}",
                        url=drop.required_chat_url,
                    )
                ]
            )

    text = (
        f"🎁 <b>Timed Gift Raffle Airdrop!</b>\\n\\n"
        f"• <b>Prize:</b> {total}× {gift_html} ({total} lucky {win_word})\\n"
        f"• <b>Duration:</b> {time_left}\\n"
        f"{req_line}\\n"
        f"<i>100% luck-based draw · 1 entry per account. Winners are picked automatically when the timer ends and results are DMed to everyone!</i>"
    )
    resolved_username = bot_username or _BOT_USERNAME_CACHE
    if resolved_username:
        entry_btn = InlineKeyboardButton(
            text="🎟 Join Airdrop",
            url=f"https://t.me/{resolved_username}?start=drop_{drop.code}",
        )
    else:
        entry_btn = InlineKeyboardButton(
            text="🎟 Join Airdrop",
            callback_data=f"adclaim:{drop.code}",
        )
    rows.append([entry_btn])
    return text, InlineKeyboardMarkup(inline_keyboard=rows)


async def _notify_low_balance(
    bot: Bot, drop: GiftAirdrop, remaining: int
) -> None:
    now = time.time()
    last = _AIRDROP_LOW_BAL_ALERT_TS.get(drop.code, 0.0)
    if now - last < _AIRDROP_ALERT_COOLDOWN_SEC:
        return
    _AIRDROP_LOW_BAL_ALERT_TS[drop.code] = now

    from config import get_settings

    recipients = {int(drop.creator_id)}
    for admin_id in get_settings().super_admin_ids:
        recipients.add(int(admin_id))

    alert_text = (
        f"⚠️ <b>Airdrop Draw Stopped — Bot Star Balance Too Low</b>\\n\\n"
        f"• <b>Airdrop Code:</b> <code>{html.escape(drop.code)}</code>\\n"
        f"• <b>Gift:</b> {html.escape(drop.gift_label)}\\n"
        f"• <b>Undelivered Winners:</b> {max(0, remaining)}/{drop.total_slots}\\n\\n"
        f"Telegram returned <code>BALANCE_TOO_LOW</code> while sending raffle prizes. "
        f"Top up the bot's Telegram Stars balance to cover pending payouts."
    )
    for uid in recipients:
        if uid <= 0:
            continue
        try:
            await bot.send_message(chat_id=uid, text=alert_text)
        except TelegramAPIError:
            pass


async def _finalize_airdrop_post(
    bot: Bot,
    drop: GiftAirdrop,
    winners: list[GiftAirdropClaim],
    *,
    total_entries: int = 0,
    fallback_chat_id: int | None = None,
    fallback_message_id: int | None = None,
    fallback_inline_id: str | None = None,
) -> None:
    """Closes the inline button on the raffle card, posts winners, and DMs the creator."""
    _AIRDROP_CLOSED_CODES.add(drop.code)
    if drop.code in _AIRDROP_FINALIZED_CODES:
        return
    _AIRDROP_FINALIZED_CODES.add(drop.code)

    chunks = _format_airdrop_results_chunks(drop, winners, total_entries=total_entries)

    primary_chat_id = drop.card_chat_id
    primary_msg_id = drop.card_message_id
    closed_targets: set[tuple[int, int]] = set()
    notified_creator_dm = False

    for cid, mid in (
        (primary_chat_id, primary_msg_id),
        (fallback_chat_id, fallback_message_id),
    ):
        if cid is None or mid is None or (cid, mid) in closed_targets:
            continue
        closed_targets.add((cid, mid))
        try:
            await _retry_telegram_call(
                lambda c=cid, m=mid: bot.edit_message_reply_markup(
                    chat_id=c,
                    message_id=m,
                    reply_markup=None,
                )
            )
        except TelegramAPIError as exc:
            logger.warning("Could not close airdrop button in %s/%s: %s", cid, mid, exc)

    if primary_chat_id is not None:
        if primary_chat_id == drop.creator_id:
            notified_creator_dm = True
        for i, chunk in enumerate(chunks):
            reply_to = primary_msg_id if (i == 0 and primary_msg_id is not None) else None
            try:
                await _retry_telegram_call(
                    lambda c=primary_chat_id, t=chunk, r=reply_to: bot.send_message(
                        chat_id=c,
                        text=t,
                        reply_to_message_id=r,
                        disable_web_page_preview=True,
                    )
                )
            except TelegramAPIError:
                if reply_to is not None:
                    try:
                        await _retry_telegram_call(
                            lambda c=primary_chat_id, t=chunk: bot.send_message(
                                chat_id=c,
                                text=t,
                                disable_web_page_preview=True,
                            )
                        )
                    except TelegramAPIError as exc2:
                        logger.warning("Could not post airdrop results to %s: %s", primary_chat_id, exc2)
    elif fallback_chat_id is not None:
        if fallback_chat_id == drop.creator_id:
            notified_creator_dm = True
        for chunk in chunks:
            try:
                await _retry_telegram_call(
                    lambda c=fallback_chat_id, t=chunk: bot.send_message(
                        chat_id=c,
                        text=t,
                        disable_web_page_preview=True,
                    )
                )
            except TelegramAPIError:
                pass

    edited_inline: set[str] = set()
    for inline_id in (drop.inline_message_id, fallback_inline_id):
        if not inline_id or inline_id in edited_inline:
            continue
        edited_inline.add(inline_id)
        try:
            await _retry_telegram_call(
                lambda iid=inline_id, t=chunks[0]: bot.edit_message_text(
                    text=t,
                    inline_message_id=iid,
                    reply_markup=None,
                    disable_web_page_preview=True,
                )
            )
        except TelegramAPIError as exc:
            logger.warning("Could not finalize inline airdrop card %s: %s", inline_id, exc)

    if drop.creator_id > 0 and not notified_creator_dm:
        for chunk in chunks:
            try:
                await _retry_telegram_call(
                    lambda t=chunk: bot.send_message(
                        chat_id=drop.creator_id,
                        text=t,
                        disable_web_page_preview=True,
                    )
                )
            except TelegramAPIError:
                break


def _build_join_gate_markup(drop: GiftAirdrop) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = []
    if drop.required_chat_url:
        rows.append(
            [
                InlineKeyboardButton(
                    text=f"📢 Join {(drop.required_chat_title or 'Channel')[:28]}",
                    url=drop.required_chat_url,
                )
            ]
        )
    rows.append(
        [
            InlineKeyboardButton(
                text="✅ Joined — Enter Now",
                callback_data=f"adcheck:{drop.code}",
            )
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


async def _process_airdrop_entry(
    bot: Bot,
    session: AsyncSession,
    code: str,
    user_id: int,
    username: str | None,
    first_name: str | None,
    *,
    fallback_chat_id: int | None = None,
    fallback_message_id: int | None = None,
    fallback_inline_id: str | None = None,
) -> tuple[str, str, InlineKeyboardMarkup | None]:
    """Enters a user into a timed raffle airdrop with Must-Join gate check."""
    clean_code = code.strip()
    if not clean_code:
        return "not_found", "⚠️ This airdrop link is invalid.", None

    repo = GuardianRepository(session)
    if user_id > 0:
        await repo.upsert_user(
            user_id=user_id,
            first_name=first_name or f"User {user_id}",
            username=username,
        )
    drop = await repo.get_gift_airdrop_by_code(clean_code)
    if drop is None:
        return "not_found", "⚠️ This airdrop is invalid or no longer exists.", None

    existing = await repo.get_airdrop_claim(drop.id, user_id)
    if not drop.is_active:
        if existing is not None:
            return (
                "ended",
                f"🏁 This airdrop for <b>{html.escape(drop.gift_label)}</b> has ended! Check your DM for the winners list.",
                None,
            )
        return (
            "ended",
            f"🏁 This airdrop for <b>{html.escape(drop.gift_label)}</b> has already ended!",
            None,
        )

    ends_utc = _normalize_utc(drop.ends_at)
    if ends_utc and ends_utc <= datetime.now(timezone.utc):
        return (
            "ended",
            "⏳ This airdrop just ended! Drawing winners now...",
            None,
        )

    time_left = _format_time_remaining(drop.ends_at)
    if existing is not None:
        return (
            "already_entered",
            f"✅ You already entered this airdrop! Good luck! 🍀\\n"
            f"<i>Time left: {time_left} · Winners will be DMed when the timer ends.</i>",
            None,
        )

    if drop.required_chat_id is not None:
        joined = await _check_user_joined_chat(bot, int(drop.required_chat_id), user_id)
        if not joined:
            chat_name = html.escape(drop.required_chat_title or "the channel/group")
            return (
                "join_required",
                f"⚠️ You must join <b>{chat_name}</b> first to enter this airdrop!\\n\\n"
                f"<i>Join using the button below, then tap <b>✅ Joined — Enter Now</b>.</i>",
                _build_join_gate_markup(drop),
            )

    lock = _get_airdrop_lock(clean_code)
    async with lock:
        status, total_entries = await repo.enter_airdrop_raffle(
            drop.id, user_id, username=username, first_name=first_name
        )
        await session.commit()

    if status == "already_entered":
        return (
            "already_entered",
            f"✅ You already entered this airdrop! Good luck! 🍀\\n"
            f"<i>Time left: {time_left} · Winners will be DMed when the timer ends.</i>",
            None,
        )
    if status != "ok":
        return (
            "ended",
            f"🏁 This airdrop for <b>{html.escape(drop.gift_label)}</b> has already ended!",
            None,
        )

    win_word = "winner" if drop.total_slots == 1 else "winners"
    return (
        "ok",
        f"✅ <b>You entered the airdrop! Good luck! 🍀</b>\\n\\n"
        f"• <b>Prize:</b> {drop.total_slots}× {html.escape(drop.gift_label)} ({drop.total_slots} random {win_word})\\n"
        f"• <b>Total Entries:</b> {total_entries}\\n"
        f"• <b>Time Left:</b> {time_left}\\n\\n"
        f"<i>Stay in the required channel/group (if any) until the draw finishes — I'll DM you the winners list as soon as the timer ends!</i>",
        None,
    )


async def _execute_airdrop_raffle_draw(
    bot: Bot, session: AsyncSession, drop: GiftAirdrop
) -> None:
    repo = GuardianRepository(session)
    entrants = await repo.list_airdrop_claims(drop.id)
    pool = list(entrants)
    secrets.SystemRandom().shuffle(pool)

    winners: list[GiftAirdropClaim] = []
    target_winners = max(1, int(drop.total_slots))

    if pool:
        gift_id = await pick_available_gift_id(
            bot,
            drop.gift_cost,
            drop.gift_id,
            preferred_emoji=preferred_emoji_from_label(drop.gift_label),
        )
        if not gift_id:
            logger.warning("Raffle %s could not resolve gift_id for %s⭐", drop.code, drop.gift_cost)
        else:
            for entrant in pool:
                if len(winners) >= target_winners:
                    break
                if drop.required_chat_id is not None:
                    still_member = await _check_user_joined_chat(
                        bot, int(drop.required_chat_id), entrant.user_id
                    )
                    if not still_member:
                        logger.info(
                            "Raffle %s skipping user %s (left required chat %s)",
                            drop.code,
                            entrant.user_id,
                            drop.required_chat_id,
                        )
                        continue
                try:
                    await send_gift_with_retry(
                        bot,
                        user_id=entrant.user_id,
                        gift_id=gift_id,
                        comment=drop.comment or "",
                    )
                    entrant.is_winner = True
                    winners.append(entrant)
                except TelegramAPIError as exc:
                    if _is_balance_low_error(exc):
                        remaining = max(0, target_winners - len(winners))
                        logger.warning(
                            "Raffle %s stopped early due to BALANCE_TOO_LOW (undelivered %d/%d)",
                            drop.code,
                            remaining,
                            target_winners,
                        )
                        await _notify_low_balance(bot, drop, remaining)
                        break
                    logger.warning(
                        "Raffle %s send_gift failed for %s (auto-rerolling): %s",
                        drop.code,
                        entrant.user_id,
                        exc,
                    )
                await asyncio.sleep(0.05)

    winner_ids = [w.user_id for w in winners]
    winner_id_set = set(winner_ids)
    await repo.mark_airdrop_winners(drop.id, winner_ids)
    await session.commit()

    await _finalize_airdrop_post(
        bot,
        drop,
        winners,
        total_entries=len(entrants),
    )

    # Send personalized DM results to EVERY entrant (~20 msgs/sec)
    result_chunks = _format_airdrop_results_chunks(drop, winners, total_entries=len(entrants))
    summary_text = result_chunks[0]
    gift_html = html.escape(drop.gift_label)
    for entrant in entrants:
        if entrant.user_id in winner_id_set:
            dm_text = (
                f"🎉 <b>Congratulations! You won the airdrop!</b>\\n"
                f"Your <b>{gift_html}</b> has been sent to your Telegram profile gifts!\\n\\n"
                f"{summary_text}"
            )
        else:
            dm_text = (
                f"😔 <b>Try again next time!</b>\\n"
                f"Better luck in the next airdrop.\\n\\n"
                f"{summary_text}"
            )
        for attempt in range(2):
            try:
                await bot.send_message(
                    chat_id=entrant.user_id,
                    text=dm_text,
                    disable_web_page_preview=True,
                )
                break
            except TelegramRetryAfter as exc:
                if attempt == 0:
                    await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                else:
                    break
            except TelegramAPIError:
                break
        await asyncio.sleep(0.05)

    # Update all auto-broadcast messages to show winners for 1 minute, then delete them
    db_bcast_targets = await repo.list_airdrop_broadcast_messages(drop.id)
    mem_bcast_targets = _AIRDROP_BROADCAST_MSGS.pop(drop.code, [])
    all_bcast_targets = list(dict.fromkeys([*db_bcast_targets, *mem_bcast_targets]))
    if all_bcast_targets:
        bcast_winners_text = (
            f"{summary_text}\\n\\n"
            f"<i>🗑 This broadcast alert will auto-delete in 1 minute.</i>"
        )
        _track_bg_task(
            _cleanup_airdrop_broadcast_messages(
                bot,
                drop.id,
                drop.code,
                bcast_winners_text,
                all_bcast_targets,
                hold_sec=_AIRDROP_BROADCAST_HOLD_SEC,
            )
        )


async def _run_airdrop_draw_job(bot: Bot, airdrop_id: int, drop_code: str) -> None:
    from database.engine import get_session_factory

    session_factory = get_session_factory()
    try:
        async with session_factory() as session:
            drop = await session.get(GiftAirdrop, airdrop_id)
            if drop is None:
                return
            await _execute_airdrop_raffle_draw(bot, session, drop)
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.exception("Failed drawing timed raffle airdrop %s", drop_code)
    finally:
        _DRAW_RUNNING_CODES.discard(drop_code)


async def process_due_airdrop_raffles(bot: Bot) -> None:
    """Ticker entry point: draws any timed raffle airdrops whose timer expired."""
    from database.engine import get_session_factory

    now = datetime.now(timezone.utc)
    session_factory = get_session_factory()
    async with session_factory() as session:
        repo = GuardianRepository(session)
        due_drops = await repo.list_due_airdrops(now)
        if not due_drops:
            return
        for drop in due_drops:
            if drop.code in _DRAW_RUNNING_CODES:
                continue
            closed = await repo.close_airdrop_for_draw(drop.id)
            await session.commit()
            if not closed:
                continue
            _AIRDROP_CLOSED_CODES.add(drop.code)
            _DRAW_RUNNING_CODES.add(drop.code)
            task = _track_bg_task(_run_airdrop_draw_job(bot, drop.id, drop.code))
            if task is None:
                try:
                    await _execute_airdrop_raffle_draw(bot, session, drop)
                except Exception:
                    logger.exception("Failed drawing timed raffle airdrop %s", drop.code)
                finally:
                    _DRAW_RUNNING_CODES.discard(drop.code)


@router.callback_query(F.data.startswith("adcheck:"))
async def cb_airdrop_check(callback: CallbackQuery, session: AsyncSession) -> None:
    code = (callback.data or "").split(":", 1)[1].strip()
    user = callback.from_user
    status, msg_html, markup = await _process_airdrop_entry(
        callback.bot,
        session,
        code,
        user.id,
        user.username,
        user.first_name,
    )
    if status == "join_required":
        plain = re.sub(r"<[^>]+>", "", html.unescape(msg_html))
        await callback.answer(plain[:195], show_alert=True)
        return
    if callback.message:
        try:
            await callback.message.edit_text(msg_html, reply_markup=markup)
        except TelegramAPIError:
            await callback.message.answer(msg_html, reply_markup=markup)
    await callback.answer("Entered! Good luck!" if status == "ok" else "")


@router.callback_query(F.data.startswith("adclaim:"))
async def cb_airdrop_claim(callback: CallbackQuery, session: AsyncSession) -> None:
    code = (callback.data or "").split(":", 1)[1].strip()
    user = callback.from_user
    status, msg_html, markup = await _process_airdrop_entry(
        callback.bot,
        session,
        code,
        user.id,
        user.username,
        user.first_name,
        fallback_chat_id=callback.message.chat.id if callback.message else None,
        fallback_message_id=callback.message.message_id if callback.message else None,
        fallback_inline_id=callback.inline_message_id,
    )
    plain = re.sub(r"<[^>]+>", "", html.unescape(msg_html))
    if status == "join_required" and callback.from_user:
        try:
            await callback.bot.send_message(
                chat_id=callback.from_user.id,
                text=msg_html,
                reply_markup=markup,
            )
        except TelegramAPIError:
            pass
    await callback.answer(plain[:195], show_alert=True)


@router.callback_query(F.data.startswith("adpost:"))
async def cb_airdrop_post_to_group(callback: CallbackQuery, session: AsyncSession) -> None:
    parts = (callback.data or "").split(":", 2)
    if len(parts) < 3:
        await callback.answer("Invalid group selection.", show_alert=True)
        return
    code = parts[1].strip()
    try:
        group_id = int(parts[2])
    except ValueError:
        await callback.answer("Invalid group ID.", show_alert=True)
        return

    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None:
        await callback.answer("Airdrop not found.", show_alert=True)
        return
    if not drop.is_active:
        await callback.answer("This airdrop has already ended.", show_alert=True)
        return
    if callback.from_user.id != drop.creator_id:
        await callback.answer("Only the creator can post this airdrop.", show_alert=True)
        return

    claims = await repo.list_airdrop_claims(drop.id)
    bot_username = await _get_bot_username(callback.bot)
    text, markup = _build_airdrop_card(drop, claims, bot_username=bot_username)
    try:
        posted = await callback.bot.send_message(
            chat_id=group_id,
            text=text,
            reply_markup=markup,
        )
    except TelegramAPIError as exc:
        await callback.answer(f"Could not post to group: {str(exc)[:120]}", show_alert=True)
        return

    await repo.set_airdrop_card_target(
        drop.id,
        card_chat_id=posted.chat.id,
        card_message_id=posted.message_id,
    )
    auto_locked_note = ""
    should_broadcast = False
    if drop.required_chat_id is None:
        req_id, req_title, req_url = await _chat_info_to_required_meta(callback.bot, posted.chat)
        await repo.set_airdrop_required_chat(
            drop.id,
            required_chat_id=req_id,
            required_chat_title=req_title,
            required_chat_url=req_url,
        )
        should_broadcast = True
        auto_locked_note = (
            f"\\n🔒 <b>Member Gate Locked:</b> Only members of <b>{html.escape(req_title)}</b> can win "
            f"(users joining from broadcast must join first)."
        )
    await session.commit()
    if should_broadcast or not drop.broadcast_sent:
        _spawn_airdrop_broadcast(callback.bot, drop.id)

    dur_label = _format_duration_label(drop.duration_sec)
    if callback.message:
        try:
            await callback.message.edit_text(
                f"✅ Posted the <b>Timed Raffle Airdrop</b> card for <b>{html.escape(drop.gift_label)}</b> "
                f"in <b>{html.escape(posted.chat.title or 'the group')}</b>!{auto_locked_note}\\n"
                f"<i>When the {dur_label} timer ends, I'll draw {drop.total_slots} random winner(s), close the button, "
                f"post the winners list, and DM results to every entrant.</i>"
            )
        except TelegramAPIError:
            pass
    await callback.answer("Raffle airdrop posted!")


@router.callback_query(F.data.startswith("adchan:"))
async def cb_airdrop_post_to_channel(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to post to a channel.", show_alert=True)
        return
    code = (callback.data or "").split(":", 1)[1].strip()
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None:
        await callback.answer("Airdrop not found.", show_alert=True)
        return
    if not drop.is_active:
        await callback.answer("This airdrop has already ended.", show_alert=True)
        return
    if callback.from_user.id != drop.creator_id:
        await callback.answer("Only the creator can post this airdrop.", show_alert=True)
        return

    _clear_other_wizards(callback.from_user.id, keep="airdrop_post")
    AIRDROP_POST_WIZARD[callback.from_user.id] = code
    sent = await callback.message.answer(
        f"📢 <b>Post Raffle Airdrop to Channel</b>\\n\\n"
        f"Send your channel's <code>@username</code> (or ID like <code>-100...</code>), "
        f"or <b>forward</b> any post from your channel here.\\n\\n"
        f"<i>Make sure I'm added as an admin in the channel with Post Messages permission.</i>\\n"
        f"<i>Type /cancel to stop.</i>"
    )
    _track_msg(callback.from_user.id, sent.message_id)
    await callback.answer()


@router.inline_query(F.query.startswith("drop_"))
async def inline_airdrop_query(inline_query: InlineQuery, session: AsyncSession) -> None:
    code = (inline_query.query or "")[5:].strip()
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None or drop.creator_id != inline_query.from_user.id:
        await inline_query.answer([], cache_time=1, is_personal=True)
        return
    claims = await repo.list_airdrop_claims(drop.id)
    bot_username = await _get_bot_username(inline_query.bot)
    card_text, markup = _build_airdrop_card(drop, claims, bot_username=bot_username)
    result = InlineQueryResultArticle(
        id=f"drop_{drop.code}",
        title=f"🎁 Raffle Airdrop: {drop.total_slots}× {drop.gift_label}",
        description=f"{_format_duration_label(drop.duration_sec)} random gift raffle — tap to post!",
        input_message_content=InputTextMessageContent(
            message_text=card_text,
            parse_mode="HTML",
        ),
        reply_markup=markup,
    )
    await inline_query.answer([result], cache_time=1, is_personal=True)


@router.chosen_inline_result(F.result_id.startswith("drop_"))
async def on_airdrop_inline_chosen(chosen: ChosenInlineResult, session: AsyncSession) -> None:
    if not chosen.inline_message_id:
        return
    code = (chosen.result_id or "")[5:].strip()
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None or drop.creator_id != chosen.from_user.id:
        return
    await repo.set_airdrop_card_target(
        drop.id, inline_message_id=chosen.inline_message_id
    )


async def claim_airdrop_deep_link(
    message: Message, session: AsyncSession, code: str
) -> None:
    if not message.from_user:
        return
    _, reply_html, markup = await _process_airdrop_entry(
        message.bot,
        session,
        code,
        message.from_user.id,
        message.from_user.username,
        message.from_user.first_name,
    )
    await message.reply(reply_html, reply_markup=markup)



async def launch_start_action(
    callback: CallbackQuery, session: AsyncSession, action: str
) -> None:
    """Launch DM workflows from the /start inline menu without tracking the banner message."""
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to continue.", show_alert=True)
        return
    await _ensure_dm_user(session, callback.from_user)
    user_id = callback.from_user.id
    chat_id = callback.message.chat.id
    bot = callback.bot

    if action == "sendgifts":
        _clear_other_wizards(user_id, keep="sendgifts")
        SEND_GIFTS_WIZARD[user_id] = {
            "step": "recipients",
            "recipients_count": 1,
            "gifts_per_recipient": 1,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
            "resolved_targets": [],
        }
        sent = await bot.send_message(
            chat_id=chat_id,
            text=(
                f"🎁 <b>Send Telegram Star Gifts</b> (Up to {MAX_GIFT_STARS}⭐ per gift)\\n\\n"
                f"<b>Step 1/6 — How Many Recipients?</b> (1 to {MAX_SENDGIFT_RECIPIENTS})\\n"
                f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>"
            ),
            reply_markup=_sendgifts_recipients_keyboard(),
        )
        _track_msg(user_id, sent.message_id)
        await callback.answer()
        return

    if action == "airdrop":
        _clear_other_wizards(user_id, keep="airdrop")
        AIRDROP_WIZARD[user_id] = _airdrop_default_state()
        sent = await bot.send_message(
            chat_id=chat_id,
            text=(
                f"🎁 <b>Raffle Airdrop — Step 1/5: Number of Winners</b>\\n"
                f"Run a timed luck-based Star gift raffle (2–15 min)! Everyone enters via DM and random winners receive gifts automatically.\\n\\n"
                f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>"
            ),
            reply_markup=_airdrop_slots_keyboard(),
        )
        _track_msg(user_id, sent.message_id)
        await callback.answer()
        return

    owned = await _get_owned_groups(bot, session, user_id)
    if not owned:
        await bot.send_message(
            chat_id=chat_id,
            text=(
                "You don't own any connected groups yet.\\n"
                "Add me as an admin in a group you own, then tap this button again."
            ),
        )
        await callback.answer()
        return

    if action == "pickgc":
        await bot.send_message(
            chat_id=chat_id,
            text="<b>Choose a connected group/channel</b> to manage giveaways &amp; Stars:",
            reply_markup=_group_picker_keyboard(owned),
        )
        await callback.answer()
        return

    selected_id = OWNER_SELECTED_GROUP.get(user_id)
    target = next((pair for pair in owned if pair[0].group_id == selected_id), None)
    if target is None:
        if len(owned) == 1:
            target = owned[0]
            OWNER_SELECTED_GROUP[user_id] = target[0].group_id
        else:
            await bot.send_message(
                chat_id=chat_id,
                text="<b>Choose a connected group/channel</b> first:",
                reply_markup=_group_picker_keyboard(owned),
            )
            await callback.answer()
            return

    refreshed = await _refresh_group_record(bot, session, target[0].group_id)
    group = refreshed[0] if refreshed else target[0]
    group_display = _format_group_display(group)

    if action == "daily":
        text = await _format_vault_text(bot, session, group.group_id, group.title)
        await bot.send_message(
            chat_id=chat_id,
            text=text,
            reply_markup=_vault_keyboard(group.group_id),
        )
        await callback.answer()
        return

    if action == "giveaway":
        _clear_other_wizards(user_id, keep="giveaway")
        GIVEAWAY_WIZARD[user_id] = {
            "group_id": group.group_id,
            "group_display": group_display,
            "step": "mode",
            "mode": "still",
            "duration_sec": 120,
            "prize": "300 stars",
        }
        sent = await bot.send_message(
            chat_id=chat_id,
            text=(
                f"🎁 <b>Launch a Live Giveaway</b> — {group_display}\\n\\n"
                f"Choose the giveaway competition mode:\\n\\n"
                f"• ⏳ <b>Staying Still:</b> Members message to take the lead. Hold without interruption to win!\\n"
                f"• 🏁 <b>Chat Race:</b> Members race to send the most messages before timer expires!\\n\\n"
                f"<i>Admins and owners are automatically excluded from participating.</i>"
            ),
            reply_markup=_giveaway_mode_keyboard(group.group_id),
        )
        _track_msg(user_id, sent.message_id)
        await callback.answer()
        return


`,
  },
  {
    path: 'tg_guardian/utils/logging_setup.py',
    language: 'python',
    category: 'Services & Utils',
    summary: 'Structured stdout logging compatible with journald/systemd.',
    content: `from __future__ import annotations

import logging
import sys


def configure_logging(level: str = "INFO") -> None:
    logging.basicConfig(
        level=getattr(logging, level.upper(), logging.INFO),
        stream=sys.stdout,
        format="%(asctime)s | %(levelname)-7s | %(name)s | %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%SZ",
    )
`,
  },
  {
    path: 'tg_guardian/utils/auto_delete.py',
    language: 'python',
    category: 'Services & Utils',
    summary: 'Strong-referenced asyncio timer deleting admin commands and bot replies after 120 seconds.',
    content: `from __future__ import annotations

import asyncio
import logging
from contextlib import suppress
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError

logger = logging.getLogger("tg_guardian.auto_delete")

AUTO_DELETE_DELAY_SEC = 120
_PENDING_TASKS: set[asyncio.Task[None]] = set()


async def _delayed_delete(
    bot: Bot,
    chat_id: int,
    message_ids: tuple[int, ...],
    delay_sec: int,
) -> None:
    try:
        await asyncio.sleep(delay_sec)
        for msg_id in message_ids:
            if not msg_id:
                continue
            try:
                await bot.delete_message(chat_id=chat_id, message_id=msg_id)
            except TelegramAPIError:
                pass
    except asyncio.CancelledError:
        return


def schedule_auto_delete(
    bot: Bot,
    chat_id: int,
    *message_ids: int | None,
    delay_sec: int = AUTO_DELETE_DELAY_SEC,
) -> None:
    """Schedule deletion of admin command & bot reply messages after 2 minutes."""
    targets = tuple(dict.fromkeys(mid for mid in message_ids if mid))
    if not targets:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    task = loop.create_task(_delayed_delete(bot, chat_id, targets, delay_sec))
    _PENDING_TASKS.add(task)
    task.add_done_callback(_PENDING_TASKS.discard)


async def cancel_pending_auto_deletes() -> None:
    tasks = list(_PENDING_TASKS)
    for task in tasks:
        task.cancel()
    for task in tasks:
        with suppress(asyncio.CancelledError):
            await task
    _PENDING_TASKS.clear()
`,
  },
  {
    path: 'tg_guardian/utils/custom_emoji.py',
    language: 'python',
    category: 'Services & Utils',
    summary: 'Telegram custom emoji ID mapping (all 44 emojis) and safe HTML request middleware with fallback.',
    content: `from __future__ import annotations

import logging
import os
import re
from typing import Any, Awaitable, Callable

from aiogram.client.default import Default
from aiogram.client.session.middlewares.base import BaseRequestMiddleware
from aiogram.exceptions import TelegramBadRequest
from aiogram.methods import (
    EditMessageCaption,
    EditMessageReplyMarkup,
    EditMessageText,
    SendAnimation,
    SendDocument,
    SendMessage,
    SendPhoto,
    SendVideo,
)
from aiogram.methods.base import TelegramMethod, TelegramType
from aiogram.types import InlineKeyboardMarkup, ReplyKeyboardMarkup

logger = logging.getLogger("elitemoderationbot.emoji")

# Exact mapping of all 44 bot emojis -> Telegram custom emoji IDs.
# Telegram renders <tg-emoji emoji-id="ID">emoji</tg-emoji> automatically
# when the bot owner has Telegram Premium (or a Fragment collectible username),
# and falls back to the standard emoji otherwise.
CUSTOM_EMOJI_MAP: dict[str, str] = {
    # General & Status (1–14)
    "✅": "5895514131896733546",
    "⚠️": "5420323339723881652",
    "🔒": "5197288647275071607",
    "🔄": "5264727218734524899",
    "⏳": "5382162868831552869",
    "⏱": "5382194935057372936",
    "➡️": "5416117059207572332",
    "👇": "5470177992950946662",
    "📌": "5397782960512444700",
    "📢": "5424818078833715060",
    "💬": "5465300082628763143",
    "✍️": "5470060791883374114",
    "🗑": "5445267414562389170",
    "✨": "5472164874886846699",
    # Moderation & Roles (15–22)
    "🛡": "5893365724830765382",
    "👑": "5467406098367521267",
    "👤": "5256143829672672750",
    "🚫": "5240241223632954241",
    "🔇": "5890838600433536921",
    "🔊": "5388632425314140043",
    "👢": "5210952531676504517",
    "🚨": "5395695537687123235",
    # Giveaways, Payments & Ranks (23–36)
    "⭐": "5463289097336405244",
    "🎁": "5199749070830197566",
    "💰": "5375296873982604963",
    "💳": "5445353829304387411",
    "🚀": "5445284980978621387",
    "🎉": "5436040291507247633",
    "🏁": "5411520005386806155",
    "🏴": "5411091492204716695",
    "🏆": "5409008750893734809",
    "🥇": "5280735858926822987",
    "🥈": "5283195573812340110",
    "🥉": "5282750778409233531",
    "4️⃣": "5793901252987330401",
    "5️⃣": "5794066823976592976",
    # Star Gift Presets (37–44)
    "🧸": "5397915559037785261",
    "❤️": "5449505950283078474",
    "🌹": "5440911110838425969",
    "💐": "5190661263629243818",
    "🎂": "5370999492914976897",
    "🍾": "5370900768796711127",
    "💍": "5402100905883488232",
    "💎": "5471952986970267163",
}

# Build variant lookup table so emojis match with or without VS16 (\\ufe0f).
_LOOKUP_MAP: dict[str, str] = {}
for _emoji, _eid in CUSTOM_EMOJI_MAP.items():
    _LOOKUP_MAP[_emoji] = _eid
    _stripped = _emoji.replace("\\ufe0f", "")
    _LOOKUP_MAP.setdefault(_stripped, _eid)
    if _emoji not in {"4️⃣", "5️⃣"} and "\\ufe0f" not in _emoji:
        _LOOKUP_MAP.setdefault(_emoji + "\\ufe0f", _eid)

# Longest-first alternation so multi-codepoint emojis (4️⃣, ⚠️, ❤️, ✍️) match cleanly.
_EMOJI_ALTS = "|".join(re.escape(k) for k in sorted(_LOOKUP_MAP.keys(), key=len, reverse=True))
_EMOJI_PATTERN = re.compile(_EMOJI_ALTS)
_LEADING_EMOJI_PATTERN = re.compile(rf"^\\s*({_EMOJI_ALTS})\\s*(.*)$", re.DOTALL)

# Tokenize HTML tags so we never rewrite inside tags, <code>, <pre>, or <tg-emoji>.
_HTML_TOKEN_PATTERN = re.compile(r"(<[^>]+>)")

_TEXT_METHODS = (SendMessage, EditMessageText)
_CAPTION_METHODS = (SendPhoto, SendAnimation, SendDocument, SendVideo, EditMessageCaption)
_MARKUP_METHODS = (EditMessageReplyMarkup,)


def custom_emojis_enabled() -> bool:
    raw = os.getenv("CUSTOM_EMOJIS_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def get_custom_emoji_id(emoji: str) -> str | None:
    return _LOOKUP_MAP.get(emoji) or _LOOKUP_MAP.get(emoji.replace("\\ufe0f", ""))


def apply_custom_emojis(html_text: str) -> str:
    """Wrap mapped emojis in Telegram HTML <tg-emoji> tags safely."""
    if not html_text or not custom_emojis_enabled():
        return html_text

    tokens = _HTML_TOKEN_PATTERN.split(html_text)
    out: list[str] = []
    skip_depth_code = 0
    skip_depth_pre = 0
    skip_depth_tg_emoji = 0

    for tok in tokens:
        if not tok:
            continue
        if tok.startswith("<") and tok.endswith(">"):
            lower = tok.lower()
            if lower.startswith("<code") and (len(lower) == 5 or lower[5] in " >"):
                skip_depth_code += 1
            elif lower.startswith("</code"):
                skip_depth_code = max(0, skip_depth_code - 1)
            elif lower.startswith("<pre") and (len(lower) == 4 or lower[4] in " >"):
                skip_depth_pre += 1
            elif lower.startswith("</pre"):
                skip_depth_pre = max(0, skip_depth_pre - 1)
            elif lower.startswith("<tg-emoji") and (len(lower) == 9 or lower[9] in " >"):
                skip_depth_tg_emoji += 1
            elif lower.startswith("</tg-emoji"):
                skip_depth_tg_emoji = max(0, skip_depth_tg_emoji - 1)
            out.append(tok)
            continue

        if skip_depth_code or skip_depth_pre or skip_depth_tg_emoji:
            out.append(tok)
        else:
            out.append(
                _EMOJI_PATTERN.sub(
                    lambda m: f'<tg-emoji emoji-id="{_LOOKUP_MAP[m.group(0)]}">{m.group(0)}</tg-emoji>',
                    tok,
                )
            )

    return "".join(out)


def _transform_button(btn: Any) -> tuple[Any, bool]:
    if not hasattr(btn, "text") or not isinstance(btn.text, str):
        return btn, False
    if getattr(btn, "icon_custom_emoji_id", None):
        return btn, False
    model_fields = getattr(btn.__class__, "model_fields", {})
    if "icon_custom_emoji_id" not in model_fields:
        return btn, False
    match = _LEADING_EMOJI_PATTERN.match(btn.text)
    if not match:
        return btn, False
    emoji_char, remainder = match.group(1), match.group(2).strip()
    emoji_id = _LOOKUP_MAP.get(emoji_char)
    if not emoji_id or not remainder:
        return btn, False
    return btn.model_copy(update={"text": remainder, "icon_custom_emoji_id": emoji_id}), True


def apply_custom_emojis_to_markup(reply_markup: Any) -> tuple[Any, bool]:
    """Attach icon_custom_emoji_id to InlineKeyboardButton / KeyboardButton starting with a mapped emoji."""
    if not reply_markup or not custom_emojis_enabled():
        return reply_markup, False

    if isinstance(reply_markup, InlineKeyboardMarkup):
        changed = False
        new_rows = []
        for row in reply_markup.inline_keyboard:
            new_row = []
            for btn in row:
                new_btn, btn_changed = _transform_button(btn)
                if btn_changed:
                    changed = True
                new_row.append(new_btn)
            new_rows.append(new_row)
        if changed:
            return reply_markup.model_copy(update={"inline_keyboard": new_rows}), True
        return reply_markup, False

    if isinstance(reply_markup, ReplyKeyboardMarkup):
        changed = False
        new_rows = []
        for row in reply_markup.keyboard:
            new_row = []
            for btn in row:
                new_btn, btn_changed = _transform_button(btn)
                if btn_changed:
                    changed = True
                new_row.append(new_btn)
            new_rows.append(new_row)
        if changed:
            return reply_markup.model_copy(update={"keyboard": new_rows}), True
        return reply_markup, False

    return reply_markup, False


def _is_html_parse_mode(parse_mode: Any) -> bool:
    if isinstance(parse_mode, Default):
        return True
    if parse_mode is None:
        return False
    return str(parse_mode).upper() == "HTML"


def _is_custom_emoji_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return (
        "custom_emoji" in msg
        or "icon_custom_emoji" in msg
        or "document_invalid" in msg
        or "emoji" in msg
        or "entity" in msg
    )


class CustomEmojiRequestMiddleware(BaseRequestMiddleware):
    """Automatically maps standard emojis in outgoing HTML messages, captions, and buttons to custom emojis.

    - Message/caption HTML text: wraps mapped emojis in <tg-emoji emoji-id="...">emoji</tg-emoji>.
    - Inline/reply buttons: sets icon_custom_emoji_id when the button starts with a mapped emoji
      (when running aiogram 3.25+ which declares the field).
    - Never touches invoice strings or callback toasts.
    - If Telegram rejects any custom emoji or icon ID, retries once with the original standard emojis.
    """

    async def __call__(
        self,
        make_request: Callable[[Any, TelegramMethod[TelegramType]], Awaitable[TelegramType]],
        bot: Any,
        method: TelegramMethod[TelegramType],
    ) -> TelegramType:
        if not custom_emojis_enabled():
            return await make_request(bot, method)

        field_name: str | None = None
        if isinstance(method, _TEXT_METHODS):
            field_name = "text"
        elif isinstance(method, _CAPTION_METHODS):
            field_name = "caption"
        elif not isinstance(method, _MARKUP_METHODS):
            return await make_request(bot, method)

        updates: dict[str, Any] = {}

        if field_name is not None and _is_html_parse_mode(getattr(method, "parse_mode", None)):
            original_val = getattr(method, field_name, None)
            if isinstance(original_val, str) and original_val:
                transformed = apply_custom_emojis(original_val)
                if transformed != original_val:
                    updates[field_name] = transformed

        orig_markup = getattr(method, "reply_markup", None)
        if orig_markup is not None:
            new_markup, markup_changed = apply_custom_emojis_to_markup(orig_markup)
            if markup_changed:
                updates["reply_markup"] = new_markup

        if not updates:
            return await make_request(bot, method)

        updated_method = method.model_copy(update=updates)
        try:
            return await make_request(bot, updated_method)
        except TelegramBadRequest as exc:
            if _is_custom_emoji_error(exc):
                logger.warning(
                    "Telegram rejected custom emoji markup/icon (%s); retrying with standard emojis",
                    exc,
                )
                return await make_request(bot, method)
            raise
`,
  },
];
