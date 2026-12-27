import { RepoFile } from '../types/guardian';

export const repoHandlerFiles: RepoFile[] = [
  {
    path: 'tg_guardian/handlers/commands.py',
    language: 'python',
    category: 'Handlers',
    summary: 'Core informational commands: /start, /help, /id, /info, /admins, /rules.',
    content: `from __future__ import annotations

import html
import time
from collections import defaultdict, deque
from aiogram import Router
from aiogram.filters import Command
from aiogram.types import Message
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from database.repositories import GuardianRepository
from modules.summary.service import ChatSummaryService, SummaryEntry

router = Router(name="commands")

# Lightweight per-group message buffer for /summary (keeps last 200 messages in RAM)
SUMMARY_BUFFERS: dict[int, deque[SummaryEntry]] = defaultdict(lambda: deque(maxlen=200))
USER_LAST_SEEN: dict[tuple[int, int], float] = {}
_summary_svc = ChatSummaryService()


def record_summary_message(group_id: int, user_id: int, sender_name: str, text: str) -> None:
    now = time.time()
    SUMMARY_BUFFERS[group_id].append(SummaryEntry(sender_name=sender_name, text=text, timestamp=now))
    USER_LAST_SEEN[(group_id, user_id)] = now


@router.message(Command("start"))
async def cmd_start(message: Message) -> None:
    await message.reply(
        "<b>Elite Moderation (@elitemoderationbot)</b>\\n"
        "Deterministic multi-group moderation bot. Admins and owners are exempt from all restrictions.\\n\\n"
        "Add me to a group as an administrator with delete, restrict, ban, and invite permissions, "
        "then run /help for commands or /dashboard (bot owner only)."
    )


@router.message(Command("help"))
async def cmd_help(message: Message) -> None:
    if message.chat.type == "private":
        await message.reply(
            "<b>@elitemoderationbot Command Index</b>\\n\\n"
            "<b>General</b>\\n"
            "/start /help /id /info /admins /rules /summary /report\\n\\n"
            "<b>Bot Owner Only</b>\\n"
            "/dashboard /groups\\n\\n"
            "<b>Group Owner Giveaways (DM Only)</b>\\n"
            "/pickgc — Select which group you own first\\n"
            "/startdaily — Guided 1-day giveaway (winners → gift → comment → deposit)\\n"
            "/dailygiveaway &lt;1-20&gt; &lt;gift&gt; [msg|none] — Quick 1-day setup\\n"
            "/fundstars &lt;amount&gt; /starvault /setgiftmsg /enddaily /canceldaily\\n"
            "/giveaway &lt;duration&gt; &lt;prize&gt; /endgiveaway\\n\\n"
            "<b>Moderation (Admins)</b>\\n"
            "/ban /unban /mute /unmute /kick /warn /warnings /resetwarns /purge\\n\\n"
            "<b>Protection (Admins)</b>\\n"
            "/settings /setflood /antilink /antiflood /antispam /antiraid /captcha /englishonly /setwarns /lock /unlock /filters"
        )
        return
    await message.reply(
        "<b>@elitemoderationbot Command Index</b>\\n\\n"
        "<b>General</b>\\n"
        "/start /help /id /info /admins /rules /summary /report\\n\\n"
        "<b>Moderation (Admins)</b>\\n"
        "/ban /unban /mute /unmute /kick /warn /warnings /resetwarns /purge\\n\\n"
        "<b>Protection (Admins)</b>\\n"
        "/settings /setflood /antilink /antiflood /antispam /antiraid /captcha /englishonly /setwarns /lock /unlock /filters"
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
        message.chat.id, message.chat.title or "Group", message.chat.username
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
    text = _summary_svc.summarize(entries, since_ts=since_ts, until_ts=time.time())
    await message.reply(text)
    USER_LAST_SEEN[(message.chat.id, message.from_user.id)] = time.time()


@router.message(Command("id"))
async def cmd_id(message: Message) -> None:
    target = message.reply_to_message.from_user if message.reply_to_message else message.from_user
    user_id = target.id if target else 0
    await message.reply(
        f"<b>Chat ID:</b> <code>{message.chat.id}</code>\\n"
        f"<b>User ID:</b> <code>{user_id}</code>"
    )


@router.message(Command("info"))
async def cmd_info(message: Message, session: AsyncSession) -> None:
    target = message.reply_to_message.from_user if message.reply_to_message else message.from_user
    if not target:
        return
    repo = GuardianRepository(session)
    warn_count = await repo.count_active_warnings(message.chat.id, target.id)
    handle = f"@{html.escape(target.username)}" if target.username else "None"
    await message.reply(
        f"<b>User Information</b>\\n"
        f"<b>Name:</b> {html.escape(target.first_name)}\\n"
        f"<b>Username:</b> {handle}\\n"
        f"<b>ID:</b> <code>{target.id}</code>\\n"
        f"<b>Active Warnings:</b> {warn_count}"
    )


@router.message(Command("admins"))
async def cmd_admins(message: Message) -> None:
    if message.chat.type == "private":
        await message.reply("Use /admins inside a Telegram group.")
        return
    admins = await message.bot.get_chat_administrators(message.chat.id)
    lines = ["<b>Group Administrators</b>"]
    for member in admins:
        user = member.user
        role = "Owner" if member.status == "creator" else "Admin"
        label = f"@{user.username}" if user.username else user.first_name
        lines.append(f"• {html.escape(label)} — {role}")
    await message.reply("\\n".join(lines))


@router.message(Command("rules"))
async def cmd_rules(message: Message, session: AsyncSession) -> None:
    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await message.reply(f"<b>Group Rules</b>\\n\\n{html.escape(settings.rules_text)}")
`,
  },
  {
    path: 'tg_guardian/handlers/moderation.py',
    language: 'python',
    category: 'Handlers',
    summary: 'Admin enforcement commands (/ban, /unban, /mute, /unmute, /kick, /warn, /warnings, /resetwarns, /purge) and automated message inspection pipeline.',
    content: `from __future__ import annotations

import asyncio
import html
from datetime import datetime, timedelta, timezone
from aiogram import Bot, F, Router
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command
from aiogram.types import CallbackQuery, ChatMemberUpdated, ChatPermissions, Message
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

import time
from database.repositories import GuardianRepository
from handlers.commands import record_summary_message
from keyboards.inline import captcha_keyboard
from modules.antiflood.service import AntiFloodService
from modules.antilink.service import AntiLinkService
from modules.antiraid.service import AntiRaidService
from modules.antispam.service import AntiSpamService
from modules.captcha.service import CaptchaService
from modules.englishonly.service import EnglishOnlyService
from modules.filters.service import WordFilterService
from modules.giveaway.service import giveaway_service
from modules.logging.service import ModLogService
from modules.warnings.service import WarningService
from modules.welcome.service import WelcomeService
from services.duration_parser import parse_duration
from services.moderation_service import PunishmentExecutor
from utils.ephemeral import delete_ephemeral_or_normal, send_ephemeral_message
from utils.permissions import is_user_admin

router = Router(name="moderation")
modlog = ModLogService()
welcome_svc = WelcomeService()
antilink_svc = AntiLinkService()
english_svc = EnglishOnlyService()
filter_svc = WordFilterService()
warning_svc = WarningService()
_english_notice_ts: dict[int, float] = {}


def _parse_reason(text: str | None) -> str:
    if not text:
        return "No reason provided"
    parts = text.split(maxsplit=1)
    return parts[1].strip() if len(parts) > 1 else "No reason provided"


@router.message(Command("warn"))
async def cmd_warn(
    message: Message, session: AsyncSession, redis: Redis, is_admin: bool
) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not message.reply_to_message or not message.reply_to_message.from_user:
        await message.reply("Reply to a member's message to issue a warning.")
        return

    target = message.reply_to_message.from_user
    if await is_user_admin(message.bot, message.chat.id, target.id):
        await message.reply("Cannot warn a group administrator.")
        return

    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    reason = _parse_reason(message.text)
    outcome = await warning_svc.issue_warning(
        session, settings, target.id, message.from_user.id, reason
    )
    executor = PunishmentExecutor(message.bot, redis)
    await executor.apply(
        chat_id=message.chat.id,
        user_id=target.id,
        action=outcome.escalation_action,
        duration_sec=outcome.duration_sec,
    )
    await modlog.emit(
        message.bot,
        settings.log_channel_id,
        group_id=message.chat.id,
        action=outcome.escalation_action,
        target_user_id=target.id,
        target_username=target.username,
        admin_id=message.from_user.id,
        admin_label=message.from_user.username or message.from_user.first_name,
        reason=f"{reason} ({outcome.active_count}/{outcome.limit})",
    )
    await message.reply(
        f"Warning issued to {target.first_name} ({outcome.active_count}/{outcome.limit}). "
        f"Action: <b>{outcome.escalation_action}</b>."
    )


@router.message(Command("warnings"))
async def cmd_warnings(message: Message, session: AsyncSession) -> None:
    target = message.reply_to_message.from_user if message.reply_to_message else message.from_user
    if not target:
        return
    repo = GuardianRepository(session)
    warns = await repo.list_active_warnings(message.chat.id, target.id)
    if not warns:
        await message.reply(f"{target.first_name} has 0 active warnings.")
        return
    lines = [f"<b>Active Warnings for {target.first_name} ({len(warns)})</b>"]
    for idx, warn in enumerate(warns, start=1):
        lines.append(f"{idx}. {warn.reason}")
    await message.reply("\\n".join(lines))


@router.message(Command("resetwarns"))
async def cmd_resetwarns(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not message.reply_to_message or not message.reply_to_message.from_user:
        await message.reply("Reply to a member to reset warnings.")
        return
    target = message.reply_to_message.from_user
    repo = GuardianRepository(session)
    cleared = await repo.reset_warnings(message.chat.id, target.id)
    await message.reply(f"Cleared {cleared} active warning(s) for {target.first_name}.")


@router.message(Command("mute"))
async def cmd_mute(
    message: Message, session: AsyncSession, redis: Redis, is_admin: bool
) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not message.reply_to_message or not message.reply_to_message.from_user:
        await message.reply("Reply to a member to mute them.")
        return
    target = message.reply_to_message.from_user
    if await is_user_admin(message.bot, message.chat.id, target.id):
        await message.reply("Cannot mute an administrator.")
        return

    args = (message.text or "").split(maxsplit=2)
    duration_sec = parse_duration(args[1]) if len(args) > 1 else None
    reason = args[2] if len(args) > 2 else _parse_reason(message.text)

    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    effective_sec = duration_sec or settings.default_mute_minutes * 60
    await PunishmentExecutor(message.bot, redis).apply(
        message.chat.id, target.id, "mute", effective_sec
    )
    await repo.record_moderation_action(
        message.chat.id, target.id, message.from_user.id, "mute", reason, "manual", effective_sec
    )
    await modlog.emit(
        message.bot,
        settings.log_channel_id,
        group_id=message.chat.id,
        action="mute",
        target_user_id=target.id,
        target_username=target.username,
        admin_id=message.from_user.id,
        admin_label=message.from_user.username or message.from_user.first_name,
        reason=reason,
    )
    await message.reply(f"Muted {target.first_name} for {effective_sec // 60}m.")


@router.message(Command("unmute"))
async def cmd_unmute(message: Message, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not message.reply_to_message or not message.reply_to_message.from_user:
        await message.reply("Reply to a member to unmute them.")
        return
    target = message.reply_to_message.from_user
    await message.bot.restrict_chat_member(
        chat_id=message.chat.id,
        user_id=target.id,
        permissions=ChatPermissions(can_send_messages=True, can_send_other_messages=True),
    )
    await message.reply(f"Unmuted {target.first_name}.")


@router.message(Command("ban"))
async def cmd_ban(
    message: Message, session: AsyncSession, redis: Redis, is_admin: bool
) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not message.reply_to_message or not message.reply_to_message.from_user:
        await message.reply("Reply to a member to ban them.")
        return
    target = message.reply_to_message.from_user
    if await is_user_admin(message.bot, message.chat.id, target.id):
        await message.reply("Cannot ban an administrator.")
        return
    reason = _parse_reason(message.text)
    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await PunishmentExecutor(message.bot, redis).apply(message.chat.id, target.id, "ban")
    await repo.record_moderation_action(
        message.chat.id, target.id, message.from_user.id, "ban", reason, "manual"
    )
    await modlog.emit(
        message.bot,
        settings.log_channel_id,
        group_id=message.chat.id,
        action="ban",
        target_user_id=target.id,
        target_username=target.username,
        admin_id=message.from_user.id,
        admin_label=message.from_user.username or message.from_user.first_name,
        reason=reason,
    )
    await message.reply(f"Banned {target.first_name}.")


@router.message(Command("unban"))
async def cmd_unban(message: Message, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    parts = (message.text or "").split()
    if len(parts) < 2 or not parts[1].isdigit():
        await message.reply("Usage: /unban <user_id>")
        return
    user_id = int(parts[1])
    await message.bot.unban_chat_member(
        chat_id=message.chat.id, user_id=user_id, only_if_banned=True
    )
    await message.reply(f"Unbanned user ID <code>{user_id}</code>.")


@router.message(Command("kick"))
async def cmd_kick(
    message: Message, session: AsyncSession, redis: Redis, is_admin: bool
) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not message.reply_to_message or not message.reply_to_message.from_user:
        await message.reply("Reply to a member to kick them.")
        return
    target = message.reply_to_message.from_user
    if await is_user_admin(message.bot, message.chat.id, target.id):
        await message.reply("Cannot kick an administrator.")
        return
    await PunishmentExecutor(message.bot, redis).apply(message.chat.id, target.id, "kick")
    await message.reply(f"Kicked {target.first_name}.")


@router.message(Command("purge"))
async def cmd_purge(message: Message, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    if not message.reply_to_message:
        await message.reply("Reply to the oldest message to purge.")
        return
    start_id = message.reply_to_message.message_id
    end_id = message.message_id
    if end_id - start_id > 100:
        await message.reply("Maximum purge batch is 100 messages.")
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
    if await is_user_admin(bot, chat_id, user_id):
        return
    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(chat_id, chat_title, chat_username)
    if not settings.captcha_enabled:
        return

    # Mute new member until they verify via their private ephemeral button
    try:
        await bot.restrict_chat_member(
            chat_id=chat_id,
            user_id=user_id,
            permissions=ChatPermissions(can_send_messages=False),
        )
    except TelegramAPIError:
        pass

    svc = CaptchaService(redis=redis)  # type: ignore[arg-type]
    challenge = await svc.create_challenge(
        session=session,
        group_id=chat_id,
        user_id=user_id,
        timeout_sec=settings.captcha_timeout_sec,
    )
    welcome_text = welcome_svc.render(
        settings.welcome_message,
        first_name=first_name,
        username=username or first_name,
        user_id=user_id,
        group_title=chat_title,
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
    if msg_id is not None:
        challenge.prompt_message_id = msg_id
        await session.flush()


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
            event.chat.id, event.chat.title or "Group", event.chat.username
        )
    elif new_status in {"left", "kicked"}:
        await repo.set_group_active(event.chat.id, False)


@router.chat_member()
async def on_chat_member_join(
    event: ChatMemberUpdated, session: AsyncSession, redis: Redis | None = None
) -> None:
    old_status = event.old_chat_member.status
    new_status = event.new_chat_member.status
    user = event.new_chat_member.user
    if user.is_bot:
        return
    if old_status in {"left", "kicked"} and new_status in {"member", "restricted"}:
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

    svc = CaptchaService(redis=None)  # type: ignore[arg-type]
    ok = await svc.verify_token(
        session, group_id, callback.from_user.id, token
    )
    if not ok:
        await callback.answer("Invalid or expired verification challenge.", show_alert=True)
        return
    try:
        await callback.bot.restrict_chat_member(
            chat_id=group_id,
            user_id=callback.from_user.id,
            permissions=ChatPermissions(can_send_messages=True, can_send_other_messages=True),
        )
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

    text = message.text or message.caption or ""
    username = message.from_user.username or message.from_user.first_name

    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    from modules.giveaway.daily_stars import utc_day_key

    # ALL moderation restrictions are strictly bypassed for admins and owners
    if is_admin:
        if text:
            await repo.increment_daily_chat(
                message.chat.id, utc_day_key(), message.from_user.id, message.from_user.username, message.from_user.first_name
            )
            record_summary_message(
                message.chat.id, message.from_user.id, message.from_user.first_name, text
            )
            await giveaway_service.handle_message_lead(
                message.bot, message.chat.id, message.from_user.id, username
            )
        return

    if settings.chat_locked:
        await message.delete()
        return

    # English-only enforcement: delete silently, warn without mention, ban at /setwarns limit
    if settings.english_only_enabled and text:
        lang = english_svc.inspect(text)
        if lang.is_non_english:
            try:
                await message.delete()
            except TelegramAPIError:
                pass
            outcome = await warning_svc.issue_warning(
                session, settings, message.from_user.id, message.bot.id, "Speak english only"
            )
            if outcome.escalation_action != "warn":
                await PunishmentExecutor(message.bot, redis).apply(
                    chat_id=message.chat.id,
                    user_id=message.from_user.id,
                    action=outcome.escalation_action,
                    duration_sec=outcome.duration_sec,
                )
            now = time.time()
            if now - _english_notice_ts.get(message.chat.id, 0.0) > 4.0:
                _english_notice_ts[message.chat.id] = now
                await message.bot.send_message(message.chat.id, "⚠️ Warn: Speak english only.")
            return

    executor = PunishmentExecutor(message.bot, redis)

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
                    f"🔇 <b>{html.escape(message.from_user.first_name)}</b> "
                    f"{'muted for ' + str(settings.default_mute_minutes) + 'm' if settings.antiflood_action == 'mute' else settings.antiflood_action} "
                    f"(flooding: {verdict.count}/{verdict.limit} messages).",
                )
            return

    if settings.antilink_enabled:
        allowed = await repo.list_allowed_domains(message.chat.id)
        link_verdict = antilink_svc.inspect(text, allowed)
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
                    f"🔇 <b>{html.escape(message.from_user.first_name)}</b> muted for {settings.default_mute_minutes}m ({html.escape(spam.reason)}).",
                )
            return

    if text:
        await repo.increment_daily_chat(
            message.chat.id, utc_day_key(), message.from_user.id, message.from_user.username, message.from_user.first_name
        )
        record_summary_message(
            message.chat.id, message.from_user.id, message.from_user.first_name, text
        )
        await giveaway_service.handle_message_lead(
            message.bot, message.chat.id, message.from_user.id, username
        )
`,
  },
  {
    path: 'tg_guardian/handlers/settings.py',
    language: 'python',
    category: 'Handlers',
    summary: 'Per-group configuration commands (/settings, /antilink, /antiflood, /antispam, /antiraid, /lock, /unlock, /filters).',
    content: `from __future__ import annotations

from aiogram import F, Router
from aiogram.filters import Command
from aiogram.types import CallbackQuery, Message
from sqlalchemy.ext.asyncio import AsyncSession

from database.repositories import GuardianRepository
from keyboards.inline import settings_keyboard

router = Router(name="settings")

ALLOWED_TOGGLE_FIELDS = {
    "antilink_enabled",
    "antiflood_enabled",
    "antispam_enabled",
    "antiraid_enabled",
    "captcha_enabled",
    "english_only_enabled",
    "chat_locked",
}


def _render_settings(title: str, cfg) -> str:
    return (
        f"<b>@elitemoderationbot Settings — {title}</b>\\n"
        f"Anti-Link: {'ON' if cfg.antilink_enabled else 'OFF'} ({cfg.antilink_action})\\n"
        f"Anti-Flood: {'ON' if cfg.antiflood_enabled else 'OFF'} ({cfg.antiflood_limit}/{cfg.antiflood_window_sec}s)\\n"
        f"Anti-Spam: {'ON' if cfg.antispam_enabled else 'OFF'} (repeat={cfg.antispam_repeat_threshold})\\n"
        f"Anti-Raid: {'ON' if cfg.antiraid_enabled else 'OFF'} ({cfg.antiraid_join_threshold}/{cfg.antiraid_window_sec}s)\\n"
        f"CAPTCHA: {'ON' if cfg.captcha_enabled else 'OFF'} ({cfg.captcha_timeout_sec}s)\\n"
        f"English-Only: {'ON' if cfg.english_only_enabled else 'OFF'}\\n"
        f"Chat Lock: {'ON' if cfg.chat_locked else 'OFF'}\\n"
        f"Warnings: {cfg.warn_limit} → {cfg.warn_overflow_action}"
    )


@router.message(Command("settings"))
async def cmd_settings(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await message.reply(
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
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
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
        await message.reply(
            f"{label} is currently <b>{'ACTIVE (ON)' if active else 'OFF'}</b>{extra}.\\n"
            f"Use <code>/{cmd_name} on</code> or <code>/{cmd_name} off</code>."
        )
        return
    enabled = parts[1].lower() == "on"
    await repo.update_setting(message.chat.id, message.from_user.id, field, enabled)
    await message.reply(f"✅ {label} is now <b>{'ACTIVE (ON)' if enabled else 'OFF'}</b>.")


@router.message(Command("antilink"))
async def cmd_antilink(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antilink_enabled", "Anti-Link")


@router.message(Command("antiflood"))
async def cmd_antiflood(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antiflood_enabled", "Anti-Flood")


@router.message(Command("setflood"))
async def cmd_setflood(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    parts = (message.text or "").split()
    if len(parts) < 2:
        status = f"ACTIVE ({cfg.antiflood_limit} msgs / {cfg.antiflood_window_sec}s → {cfg.antiflood_action})" if cfg.antiflood_enabled else "OFF"
        await message.reply(
            f"Anti-Flood is currently <b>{status}</b>.\\n"
            "Usage: <code>/setflood 10</code> (mute after 10 rapid messages) or <code>/setflood off</code>."
        )
        return
    arg = parts[1].lower()
    if arg in {"off", "0", "disable"}:
        await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_enabled", False)
        await message.reply("✅ Anti-Flood is now <b>OFF</b>.")
        return
    if not arg.isdigit() or int(arg) < 2 or int(arg) > 100:
        await message.reply("Usage: <code>/setflood &lt;2-100&gt;</code> or <code>/setflood off</code>")
        return
    limit = int(arg)
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_limit", limit)
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_action", "mute")
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_enabled", True)
    await message.reply(
        f"✅ <b>Anti-Flood ACTIVE:</b> users sending more than <b>{limit}</b> messages "
        f"within <b>{cfg.antiflood_window_sec}s</b> will be <b>muted</b> for <b>{cfg.default_mute_minutes}m</b>."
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


@router.message(Command("englishonly"))
async def cmd_englishonly(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "english_only_enabled", "English-Only")


@router.message(Command("setwarns"))
async def cmd_setwarns(
    message: Message, session: AsyncSession, is_group_owner: bool
) -> None:
    if message.chat.type == "private":
        await message.reply("Run /setwarns inside a group chat.")
        return
    if not is_group_owner:
        await message.reply("Only the <b>group owner</b> can change the warning limit.")
        return
    parts = (message.text or "").split()
    if len(parts) < 2 or not parts[1].isdigit():
        await message.reply("Usage: /setwarns &lt;1-20&gt; (e.g. /setwarns 3 or /setwarns 6)")
        return
    limit = int(parts[1])
    if limit < 1 or limit > 20:
        await message.reply("Warning limit must be between 1 and 20.")
        return
    repo = GuardianRepository(session)
    await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await repo.update_setting(message.chat.id, message.from_user.id, "warn_limit", limit)
    await repo.update_setting(
        message.chat.id, message.from_user.id, "warn_overflow_action", "ban"
    )
    await message.reply(
        f"Warning limit set to <b>{limit}</b>. Users will be <b>banned</b> on warning <b>{limit}/{limit}</b>."
    )


@router.message(Command("lock"))
async def cmd_lock(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    await repo.update_setting(message.chat.id, message.from_user.id, "chat_locked", True)
    await message.reply("Group chat locked. Only administrators may send messages.")


@router.message(Command("unlock"))
async def cmd_unlock(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    await repo.update_setting(message.chat.id, message.from_user.id, "chat_locked", False)
    await message.reply("Group chat unlocked.")


@router.message(Command("filters"))
async def cmd_filters(message: Message, session: AsyncSession, is_admin: bool) -> None:
    parts = (message.text or "").split(maxsplit=3)
    repo = GuardianRepository(session)
    if len(parts) == 1 or parts[1].lower() == "list":
        entries = await repo.list_word_filters(message.chat.id)
        if not entries:
            await message.reply("No word filters configured for this group.")
            return
        body = "\\n".join(f"• <code>{e.pattern}</code> → {e.action}" for e in entries)
        await message.reply(f"<b>Active Word Filters ({len(entries)})</b>\\n{body}")
        return
    if not is_admin:
        await message.reply("Administrator permissions required to modify filters.")
        return
    sub = parts[1].lower()
    if sub == "add" and len(parts) >= 3:
        action = parts[3].lower() if len(parts) == 4 else "delete"
        await repo.add_word_filter(message.chat.id, parts[2], action, message.from_user.id)
        await message.reply(f"Added filter <code>{parts[2].lower()}</code> ({action}).")
    elif sub == "remove" and len(parts) >= 3:
        ok = await repo.remove_word_filter(message.chat.id, parts[2])
        await message.reply("Filter removed." if ok else "Filter not found.")
    else:
        await message.reply("Usage: /filters list | add <word> [action] | remove <word>")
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
    if not message.reply_to_message or not message.reply_to_message.from_user:
        await message.reply("Reply to the message you want to report using /report [reason].")
        return
    reported = message.reply_to_message.from_user
    parts = (message.text or "").split(maxsplit=1)
    reason = parts[1].strip() if len(parts) > 1 else "Reported by group member"

    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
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
            data["is_admin"] = await is_user_admin(event.bot, chat.id, user.id)
            data["is_group_owner"] = await is_group_owner(event.bot, chat.id, user.id)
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
    summary: 'Idempotent Telegram punishment executor preventing duplicate actions via Redis locks and handling RetryAfter.',
    content: `from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from aiogram import Bot
from aiogram.exceptions import TelegramRetryAfter
from aiogram.types import ChatPermissions
from redis.asyncio import Redis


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
    ) -> bool:
        if action in {"warn", "delete"}:
            return True

        lock_key = f"{self.prefix}:punish:{chat_id}:{user_id}:{action}"
        if self.redis is not None:
            acquired = await self.redis.set(lock_key, "1", nx=True, ex=5)
            if not acquired:
                return False
        else:
            now = datetime.now(timezone.utc).timestamp()
            if self._mem_locks.get(lock_key, 0.0) > now:
                return False
            self._mem_locks[lock_key] = now + 5.0

        try:
            if action == "mute":
                until = datetime.now(timezone.utc) + timedelta(seconds=duration_sec or 3600)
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
            await asyncio.sleep(exc.retry_after)
            return await self.apply(chat_id, user_id, action, duration_sec)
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
                    text=f"English-Only: {state(cfg.english_only_enabled)}",
                    callback_data="cfg:toggle:english_only_enabled",
                ),
            ],
            [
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

    try:
        async with aiohttp.ClientSession() as http:
            async with http.post(_api_url(bot, "sendMessage"), json=payload_v103, timeout=10) as resp:
                data = await resp.json()
                if data.get("ok") and isinstance(data.get("result"), dict):
                    res = data["result"]
                    return int(res.get("ephemeral_message_id") or res.get("message_id") or 0) or None, True

            # Bot API 10.2 fallback (top-level receiver_user_id)
            payload_v102 = {
                "chat_id": chat_id,
                "text": text,
                "parse_mode": parse_mode,
                "receiver_user_id": receiver_user_id,
            }
            if markup_dict:
                payload_v102["reply_markup"] = markup_dict
            async with http.post(_api_url(bot, "sendMessage"), json=payload_v102, timeout=10) as resp2:
                data2 = await resp2.json()
                if data2.get("ok") and isinstance(data2.get("result"), dict):
                    res2 = data2["result"]
                    return int(res2.get("ephemeral_message_id") or res2.get("message_id") or 0) or None, True
                logger.debug("Ephemeral sendMessage fallback: %s", data2)
    except Exception as exc:
        logger.debug("Ephemeral HTTP call failed, falling back: %s", exc)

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
            async with aiohttp.ClientSession() as http:
                async with http.post(
                    _api_url(bot, "deleteEphemeralMessage"),
                    json={
                        "chat_id": chat_id,
                        "receiver_user_id": receiver_user_id,
                        "ephemeral_message_id": message_id,
                    },
                    timeout=10,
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
from aiogram import F, Router
from aiogram.filters import Command
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message
from sqlalchemy.ext.asyncio import AsyncSession

from config import get_settings
from database.repositories import GuardianRepository
from modules.giveaway.service import giveaway_service

router = Router(name="owner")


def _is_bot_owner(user_id: int | None) -> bool:
    if user_id is None:
        return False
    return user_id in get_settings().super_admin_ids


def _render_dashboard(rows) -> tuple[str, InlineKeyboardMarkup | None]:
    if not rows:
        return (
            "🛡 <b>Owner Dashboard — @elitemoderationbot</b>\\n\\n"
            "No groups connected yet.\\n"
            "Add me as admin in a group (or send any message or /settings inside a group where I'm already added) to register it.",
            None,
        )
    lines = [
        f"🛡 <b>Owner Dashboard — @elitemoderationbot</b>",
        f"Total Groups: <b>{len(rows)}</b>\\n",
    ]
    keyboard: list[list[InlineKeyboardButton]] = []
    for idx, (group, cfg) in enumerate(rows, start=1):
        live = giveaway_service.get_active(group.group_id) is not None
        flags = [
            "Link" if cfg.antilink_enabled else None,
            "EN" if cfg.english_only_enabled else None,
            "CAPTCHA" if cfg.captcha_enabled else None,
            "Raid" if cfg.antiraid_enabled else None,
            "LOCKED" if cfg.chat_locked else None,
            "EVENT LIVE" if live else None,
        ]
        summary = " · ".join(f for f in flags if f) or "Default"
        lines.append(
            f"{idx}. <b>{html.escape(group.title)}</b> (<code>{group.group_id}</code>)\\n"
            f"   Active: {summary}"
        )
        keyboard.append(
            [
                InlineKeyboardButton(
                    text=f"{'Unlock' if cfg.chat_locked else 'Lock'} {group.title[:16]}",
                    callback_data=f"owner:lock:{group.group_id}",
                )
            ]
        )
    return "\\n".join(lines), InlineKeyboardMarkup(inline_keyboard=keyboard)


@router.message(Command("dashboard", "groups"))
async def cmd_owner_dashboard(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not _is_bot_owner(message.from_user.id):
        await message.reply("Access denied. Bot owner only.")
        return
    repo = GuardianRepository(session)
    rows = await repo.list_groups_with_settings()
    text, markup = _render_dashboard(rows)
    await message.reply(text, reply_markup=markup)


@router.callback_query(F.data.startswith("owner:lock:"))
async def cb_owner_toggle_lock(callback: CallbackQuery, session: AsyncSession) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    group_id = int(callback.data.split(":", 2)[2])
    repo = GuardianRepository(session)
    rows = await repo.list_groups_with_settings()
    target = next((cfg for g, cfg in rows if g.group_id == group_id), None)
    if target is None:
        await callback.answer("Group not found.", show_alert=True)
        return
    await repo.update_setting(group_id, callback.from_user.id, "chat_locked", not target.chat_locked)
    updated_rows = await repo.list_groups_with_settings()
    text, markup = _render_dashboard(updated_rows)
    if callback.message:
        await callback.message.edit_text(text, reply_markup=markup)
    await callback.answer("Updated lock status.")
`,
  },
  {
    path: 'tg_guardian/handlers/giveaway.py',
    language: 'python',
    category: 'Handlers',
    summary: 'DM-only group-owner giveaway & Star Vault commands with group selector first (hidden from group chats).',
    content: `from __future__ import annotations

import html
from aiogram import Bot, F, Router
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command
from aiogram.types import (
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    LabeledPrice,
    Message,
    PreCheckoutQuery,
)
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import Group, GroupSettings
from database.repositories import GuardianRepository
from modules.giveaway.daily_stars import (
    GIFT_PRESETS,
    MAX_DAILY_WINNERS,
    MAX_GIFT_STARS,
    deliver_daily_payout,
    resolve_gift_spec,
    utc_day_key,
)
from modules.giveaway.service import (
    giveaway_service,
    owner_end_keyboard,
    render_banner,
)
from services.duration_parser import parse_duration
from utils.ephemeral import send_ephemeral_message
from utils.permissions import is_group_owner

router = Router(name="giveaway")

# Tracks which group chat each owner selected in bot DM: {owner_user_id: group_id}
OWNER_SELECTED_GROUP: dict[int, int] = {}
# Tracks active /startdaily wizard per owner: {owner_user_id: state_dict}
DAILY_WIZARD: dict[int, dict[str, object]] = {}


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
    rows = [
        [
            InlineKeyboardButton(
                text=f"📢 {group.title[:36]}",
                callback_data=f"gvpick:{group.group_id}",
            )
        ]
        for group, _ in owned
    ]
    return InlineKeyboardMarkup(inline_keyboard=rows)


async def _notify_dm_only(message: Message) -> None:
    """In group chats: ignore non-owners silently; send an ephemeral DM link only to the owner."""
    if not message.from_user:
        return
    if not await is_group_owner(message.bot, message.chat.id, message.from_user.id):
        return
    # Remove the owner's command from public group history when possible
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
            "🔒 Giveaway &amp; Star Vault commands work <b>only in my DM</b> so nobody else can see them.\\n"
            "Open our private chat and select your group first."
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
                return group, settings
    await message.reply(
        "<b>Select a group first</b> for your giveaway &amp; Star Vault commands:",
        reply_markup=_group_picker_keyboard(owned),
    )
    return None


def _vault_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="🚀 Start 1-Day Giveaway", callback_data=f"sd:begin:{group_id}"),
            ],
            [
                InlineKeyboardButton(text="+100 ⭐ Deposit", callback_data=f"vault:fund:{group_id}:100"),
                InlineKeyboardButton(text="Run Payout Now", callback_data=f"vault:payout:{group_id}"),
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


def _gifts_keyboard(group_id: int) -> InlineKeyboardMarkup:
    items = list(GIFT_PRESETS.items())
    rows: list[list[InlineKeyboardButton]] = []
    for i in range(0, len(items), 2):
        row = [
            InlineKeyboardButton(text=label, callback_data=f"sd:gift:{group_id}:{key}")
            for key, (label, _) in items[i : i + 2]
        ]
        rows.append(row)
    rows.append([
        InlineKeyboardButton(text="« Back", callback_data=f"sd:begin:{group_id}"),
        InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
    ])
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
    title: str, state: dict[str, object], star_balance: int
) -> tuple[str, InlineKeyboardMarkup]:
    group_id = int(state["group_id"])  # type: ignore[arg-type]
    top_n = int(state["top_n"])  # type: ignore[arg-type]
    gift_label = str(state["gift_label"])
    gift_cost = int(state["gift_cost"])  # type: ignore[arg-type]
    comment = str(state.get("comment") or "").strip()
    required = top_n * gift_cost
    shortfall = max(0, required - star_balance)
    comment_display = f"<code>{html.escape(comment)}</code>" if comment else "<i>(none — normal gift)</i>"

    if shortfall > 0:
        status_line = f"⚠️ <b>Deposit needed:</b> <b>{shortfall} Stars</b> to launch this 1-day giveaway."
        primary_row = [
            InlineKeyboardButton(text=f"💳 Deposit {shortfall} ⭐", callback_data=f"vault:fund:{group_id}:{shortfall}"),
            InlineKeyboardButton(text="🔄 Refresh", callback_data=f"sd:review:{group_id}"),
        ]
    else:
        status_line = "✅ <b>Vault balance covers this giveaway!</b> Ready to launch for today."
        primary_row = [
            InlineKeyboardButton(text="🚀 Start 1-Day Giveaway", callback_data=f"sd:confirm:{group_id}"),
        ]

    text = (
        f"⭐ <b>Step 4/4 — Star Balance Deposit</b>\\n"
        f"<b>Group:</b> {html.escape(title)}\\n"
        f"<b>Winners:</b> Top <b>{top_n}</b> chatters\\n"
        f"<b>Gift:</b> {html.escape(gift_label)} <i>(max {MAX_GIFT_STARS}⭐)</i>\\n"
        f"<b>Comment:</b> {comment_display}\\n"
        f"<b>Duration:</b> <b>1 day only</b> <i>(stops automatically after payout)</i>\\n\\n"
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


async def _send_stars_invoice(message: Message, group_id: int, amount: int) -> None:
    await message.bot.send_invoice(
        chat_id=message.chat.id,
        title=f"Giveaway Star Vault (+{amount} Stars)",
        description=f"Deposit {amount} Telegram Stars into @elitemoderationbot vault for group {group_id}.",
        payload=f"starvault:{group_id}:{amount}",
        provider_token="",
        currency="XTR",
        prices=[LabeledPrice(label=f"{amount} Stars Vault Deposit", amount=amount)],
    )


async def _format_vault_text(session: AsyncSession, group_id: int, title: str) -> str:
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(group_id, title, None)
    leaders = await repo.get_top_chatters(group_id, utc_day_key(), limit=5)
    if leaders:
        board = "\\n".join(
            f"{idx}. @{html.escape(r.username) if r.username else html.escape(r.first_name)} — <b>{r.message_count}</b> msgs"
            for idx, r in enumerate(leaders, start=1)
        )
    else:
        board = "No clean chat messages recorded today yet."
    if cfg.daily_giveaway_enabled:
        comment_display = (
            f"<code>{html.escape(cfg.daily_gift_comment)}</code>"
            if (cfg.daily_gift_comment or "").strip()
            else "<i>(none — normal gift)</i>"
        )
        daily = (
            f"<b>Status:</b> Active today <i>(1-day run — auto-stops after payout)</i>\\n"
            f"<b>Prize:</b> Top <b>{cfg.daily_top_n}</b> (1–20) · {html.escape(cfg.daily_gift_label)}\\n"
            f"<b>Comment:</b> {comment_display}\\n"
            f"<b>Required:</b> <b>{cfg.daily_top_n * cfg.daily_gift_cost} Stars</b>"
        )
    else:
        daily = "<b>Status:</b> Inactive <i>(run /startdaily to launch a 1-day giveaway)</i>"
    return (
        f"⭐ <b>Star Vault &amp; Daily Gifts</b> — <b>{html.escape(title)}</b>\\n"
        f"💰 <b>Stored Balance:</b> <b>{cfg.star_balance} Stars</b>\\n"
        f"{daily}\\n\\n"
        f"<b>Today's Top Chatters:</b>\\n{board}"
    )


@router.message(Command("pickgc", "selectgc", "mygroups"))
async def cmd_pick_gc(message: Message, session: AsyncSession) -> None:
    if message.chat.type != "private":
        await _notify_dm_only(message)
        return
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
        "<b>Choose a group</b> to manage giveaways &amp; Stars privately:",
        reply_markup=_group_picker_keyboard(owned),
    )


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
        "<b>Choose a group</b> to manage giveaways &amp; Stars privately:",
        reply_markup=_group_picker_keyboard(owned),
    )
    await callback.answer()


@router.callback_query(F.data.startswith("gvpick:"))
async def cb_pick_group(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to select a group.", show_alert=True)
        return
    group_id = int(callback.data.split(":", 1)[1])
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can manage this group.", show_alert=True)
        return
    OWNER_SELECTED_GROUP[callback.from_user.id] = group_id
    repo = GuardianRepository(session)
    title = "Group"
    for grp, _ in await repo.list_groups_with_settings():
        if grp.group_id == group_id:
            title = grp.title
            break
    text = await _format_vault_text(session, group_id, title)
    await callback.message.edit_text(
        f"Selected <b>{html.escape(title)}</b> for giveaways.\\n\\n{text}",
        reply_markup=_vault_keyboard(group_id),
    )
    await callback.answer(f"Selected {title}")


@router.message(Command("giveaway", "event"))
async def cmd_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, _ = target
    if giveaway_service.get_active(group.group_id):
        await message.reply(
            f"An event is already live in <b>{html.escape(group.title)}</b>. Use /endgiveaway first."
        )
        return

    parts = (message.text or "").split()[1:]
    parsed_dur = parse_duration(parts[0]) if parts else None
    hold_sec = parsed_dur if parsed_dur and 10 <= parsed_dur <= 3600 else 120
    prize_parts = parts[1:] if parsed_dur else parts
    prize = " ".join(prize_parts).strip() or "300 stars"

    ev = giveaway_service.start_event(
        group_id=group.group_id,
        prize=prize,
        hold_duration_sec=hold_sec,
        started_by=message.from_user.id if message.from_user else 0,
    )
    banner_msg = await message.bot.send_message(
        chat_id=group.group_id,
        text=render_banner(ev),
        reply_markup=owner_end_keyboard(ev.event_id),
    )
    ev.banner_message_id = banner_msg.message_id
    await message.reply(
        f"🚀 Live giveaway started in <b>{html.escape(group.title)}</b>!\\n"
        f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\\n"
        f"⏱ <b>Hold timer:</b> {hold_sec}s",
        reply_markup=owner_end_keyboard(ev.event_id),
    )


@router.message(Command("endgiveaway"))
async def cmd_end_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, _ = target
    ev = giveaway_service.cancel_event(group.group_id)
    if not ev:
        await message.reply(f"No active giveaway event in <b>{html.escape(group.title)}</b>.")
        return
    if ev.banner_message_id:
        try:
            await message.bot.edit_message_text(
                chat_id=group.group_id,
                message_id=ev.banner_message_id,
                text=(
                    f"🏁 <b>Event Cancelled</b> by group owner.\\n"
                    f"🎁 <b>Prize:</b> {html.escape(ev.prize)}"
                ),
                reply_markup=None,
            )
        except Exception:
            pass
    await message.reply(f"Cancelled giveaway in <b>{html.escape(group.title)}</b>.")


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
            await callback.bot.edit_message_text(
                chat_id=group_id,
                message_id=ev.banner_message_id,
                text=f"🏁 <b>Event Cancelled</b> by group owner.\\n🎁 <b>Prize:</b> {html.escape(ev.prize)}",
                reply_markup=None,
            )
        except Exception:
            pass
    await callback.answer("Event cancelled.")


@router.message(Command("fundstars"))
async def cmd_fund_stars(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, _ = target
    parts = (message.text or "").split()
    amount = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 100
    if amount < 1:
        await message.reply("Usage: /fundstars &lt;amount&gt; (minimum 1 Star)")
        return
    await _send_stars_invoice(message, group.group_id, amount)


@router.pre_checkout_query()
async def handle_star_pre_checkout(query: PreCheckoutQuery) -> None:
    if not query.invoice_payload.startswith("starvault:"):
        await query.answer(ok=False, error_message="Unknown invoice payload.")
        return
    _, gid_str, _ = query.invoice_payload.split(":", 2)
    group_id = int(gid_str)
    if not await is_group_owner(query.bot, group_id, query.from_user.id):
        await query.answer(ok=False, error_message="Only the group owner can fund this vault.")
        return
    await query.answer(ok=True)


@router.message(F.successful_payment)
async def handle_star_payment(message: Message, session: AsyncSession) -> None:
    payment = message.successful_payment
    if not payment or not payment.invoice_payload.startswith("starvault:"):
        return
    _, gid_str, _ = payment.invoice_payload.split(":", 2)
    group_id = int(gid_str)
    stars = int(payment.total_amount)
    repo = GuardianRepository(session)
    title = "Group"
    for grp, _ in await repo.list_groups_with_settings():
        if grp.group_id == group_id:
            title = grp.title
            break
    new_balance = await repo.add_stars(group_id, stars)
    user_id = message.from_user.id if message.from_user else 0
    wiz = DAILY_WIZARD.get(user_id)
    if wiz and int(wiz.get("group_id", 0)) == group_id and wiz.get("step") == "deposit":
        text, markup = _format_deposit_step(title, wiz, new_balance)
        await message.reply(
            f"⭐ <b>Deposited {stars} Stars!</b>\\n\\n{text}",
            reply_markup=markup,
        )
        return
    await message.reply(
        f"⭐ <b>Stars Stored!</b>\\n"
        f"Added <b>{stars} Stars</b> to <b>{html.escape(title)}</b>'s vault.\\n"
        f"💰 <b>Total Vault Balance:</b> <b>{new_balance} Stars</b>",
        reply_markup=_vault_keyboard(group_id),
    )


@router.message(Command("starvault", "balance"))
async def cmd_star_vault(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, _ = target
    text = await _format_vault_text(session, group.group_id, group.title)
    await message.reply(text, reply_markup=_vault_keyboard(group.group_id))


@router.message(Command("startdaily"))
async def cmd_start_daily(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target or not message.from_user:
        return
    group, _ = target
    DAILY_WIZARD[message.from_user.id] = {
        "group_id": group.group_id,
        "group_title": group.title,
        "step": "winners",
        "top_n": 5,
        "gift_label": "🧸 Teddy (15⭐)",
        "gift_cost": 15,
        "gift_id": None,
        "comment": "",
    }
    await message.reply(
        f"🎁 <b>Step 1/4 — Winners</b> ({html.escape(group.title)})\\n"
        f"How many <b>top chatters</b> should win today's 1-day giveaway?\\n"
        f"<i>Tap a button below or type any number from 1 to {MAX_DAILY_WINNERS}.</i>",
        reply_markup=_winners_keyboard(group.group_id),
    )


@router.callback_query(F.data.startswith("sd:"))
async def cb_start_daily_wizard(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use /startdaily in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    parts = callback.data.split(":")
    action = parts[1]

    if action == "cancel":
        DAILY_WIZARD.pop(user_id, None)
        await callback.message.edit_text("Daily giveaway setup cancelled.", reply_markup=None)
        await callback.answer()
        return

    group_id = int(parts[2])
    if not await is_group_owner(callback.bot, group_id, user_id):
        await callback.answer("Only the group owner can configure this giveaway.", show_alert=True)
        return

    repo = GuardianRepository(session)
    title = "Group"
    for grp, _ in await repo.list_groups_with_settings():
        if grp.group_id == group_id:
            title = grp.title
            break
    cfg = await repo.get_or_create_group_settings(group_id, title, None)
    wiz = DAILY_WIZARD.setdefault(
        user_id,
        {
            "group_id": group_id,
            "group_title": title,
            "step": "winners",
            "top_n": 5,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
        },
    )
    wiz["group_id"] = group_id
    wiz["group_title"] = title

    if action == "begin":
        wiz["step"] = "winners"
        await callback.message.edit_text(
            f"🎁 <b>Step 1/4 — Winners</b> ({html.escape(title)})\\n"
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
            f"🎁 <b>Step 2/4 — Select Gift</b> ({html.escape(title)})\\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\\n\\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=_gifts_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "step_gift":
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/4 — Select Gift</b> ({html.escape(title)})\\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> chatters\\n\\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=_gifts_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "gift":
        key = parts[3]
        label, cost, gift_id, err = resolve_gift_spec(key)
        if err or not label:
            await callback.answer(err or "Invalid gift.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({html.escape(title)})\\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(label)}\\n\\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "step_cmt":
        wiz["step"] = "comment"
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({html.escape(title)})\\n"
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
                "✍️ Send your <b>custom gift comment</b> message now (it will be attached to every delivered gift):",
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
        text, markup = _format_deposit_step(title, wiz, cfg.star_balance)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "review":
        wiz["step"] = "deposit"
        text, markup = _format_deposit_step(title, wiz, cfg.star_balance)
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
        cfg.daily_giveaway_enabled = True
        cfg.daily_top_n = top_n
        cfg.daily_gift_label = str(wiz["gift_label"])
        cfg.daily_gift_cost = cost
        cfg.daily_gift_id = wiz.get("gift_id")  # type: ignore[assignment]
        cfg.daily_gift_comment = str(wiz.get("comment") or "")[:256]
        cfg.daily_last_payout_day = f"r:{utc_day_key()}"
        await session.flush()
        DAILY_WIZARD.pop(user_id, None)
        text = await _format_vault_text(session, group_id, title)
        await callback.message.edit_text(
            f"🚀 <b>1-Day Giveaway Launched!</b>\\n"
            f"It will deliver at the end of today and <b>stop automatically</b> until you run /startdaily again.\\n\\n{text}",
            reply_markup=_vault_keyboard(group_id),
        )
        await callback.answer("1-day giveaway active!")


@router.message(F.chat.type == "private", F.text, ~F.text.startswith("/"))
async def handle_daily_wizard_text(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.text:
        return
    wiz = DAILY_WIZARD.get(message.from_user.id)
    if not wiz:
        return
    step = str(wiz.get("step"))
    group_id = int(wiz["group_id"])  # type: ignore[arg-type]
    title = str(wiz.get("group_title") or "Group")
    raw = message.text.strip()

    if step == "winners":
        if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_DAILY_WINNERS:
            await message.reply(f"Enter a number between 1 and {MAX_DAILY_WINNERS}.")
            return
        top_n = int(raw)
        wiz["top_n"] = top_n
        wiz["step"] = "gift"
        await message.reply(
            f"🎁 <b>Step 2/4 — Select Gift</b> ({html.escape(title)})\\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\\n\\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=_gifts_keyboard(group_id),
        )
        return

    if step == "gift":
        label, cost, gift_id, err = resolve_gift_spec(raw)
        if err or not label:
            await message.reply(err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        await message.reply(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({html.escape(title)})\\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(label)}\\n\\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        return

    if step == "comment_text":
        wiz["comment"] = "" if raw.lower() in {"none", "no", "-"} else raw[:256]
        wiz["step"] = "deposit"
        repo = GuardianRepository(session)
        cfg = await repo.get_or_create_group_settings(group_id, title, None)
        text, markup = _format_deposit_step(title, wiz, cfg.star_balance)
        await message.reply(text, reply_markup=markup)


@router.message(Command("dailygiveaway"))
async def cmd_daily_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, cfg = target
    parts = (message.text or "").split(maxsplit=3)[1:]
    if not parts or not parts[0].isdigit():
        await cmd_start_daily(message, session)
        return
    top_n = int(parts[0])
    if top_n < 1 or top_n > MAX_DAILY_WINNERS:
        await message.reply(f"Winners count must be between 1 and {MAX_DAILY_WINNERS}.")
        return
    gift_label, gift_cost, gift_id, err = resolve_gift_spec(parts[1] if len(parts) > 1 else "teddy")
    if err or gift_label is None:
        await message.reply(err or "Invalid gift selection.")
        return
    raw_comment = parts[2].strip() if len(parts) > 2 else ""
    comment = "" if raw_comment.lower() in {"none", "no", "-"} else raw_comment

    required = top_n * gift_cost
    if cfg.star_balance < required and message.from_user:
        DAILY_WIZARD[message.from_user.id] = {
            "group_id": group.group_id,
            "group_title": group.title,
            "step": "deposit",
            "top_n": top_n,
            "gift_label": gift_label,
            "gift_cost": gift_cost,
            "gift_id": gift_id,
            "comment": comment[:256],
        }
        text, markup = _format_deposit_step(group.title, DAILY_WIZARD[message.from_user.id], cfg.star_balance)
        await message.reply(text, reply_markup=markup)
        return

    cfg.daily_giveaway_enabled = True
    cfg.daily_top_n = top_n
    cfg.daily_gift_label = gift_label
    cfg.daily_gift_cost = gift_cost
    cfg.daily_gift_id = gift_id
    cfg.daily_gift_comment = comment[:256]
    cfg.daily_last_payout_day = f"r:{utc_day_key()}"
    await session.flush()

    text = await _format_vault_text(session, group.group_id, group.title)
    await message.reply(
        f"🚀 <b>1-Day Giveaway Active!</b> (stops automatically after payout)\\n\\n{text}",
        reply_markup=_vault_keyboard(group.group_id),
    )


@router.message(Command("setgiftmsg"))
async def cmd_set_gift_msg(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, cfg = target
    parts = (message.text or "").split(maxsplit=1)
    raw_comment = parts[1].strip() if len(parts) > 1 else ""
    next_comment = "" if raw_comment.lower() in {"", "none", "no", "-"} else raw_comment[:256]
    cfg.daily_gift_comment = next_comment
    await session.flush()
    if next_comment:
        await message.reply(f"Gift message for <b>{html.escape(group.title)}</b> set to: <code>{html.escape(next_comment)}</code>")
    else:
        await message.reply(f"Gift message cleared for <b>{html.escape(group.title)}</b> (gifts will be sent with no comment).")


@router.message(Command("enddaily"))
async def cmd_end_daily(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, cfg = target
    if not cfg.daily_giveaway_enabled:
        await message.reply(f"No active 1-day giveaway for <b>{html.escape(group.title)}</b>. Run /startdaily first.")
        return
    result = await deliver_daily_payout(message.bot, session, cfg, utc_day_key())
    await message.reply(result)


@router.message(Command("canceldaily"))
async def cmd_cancel_daily(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, cfg = target
    cfg.daily_giveaway_enabled = False
    await session.flush()
    await message.reply(f"1-day giveaway cancelled for <b>{html.escape(group.title)}</b>.")


@router.callback_query(F.data.startswith("vault:"))
async def cb_vault_action(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Manage Star Vault in bot DM.", show_alert=True)
        return
    parts = callback.data.split(":")
    action = parts[1]
    group_id = int(parts[2])
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can manage the star vault.", show_alert=True)
        return
    OWNER_SELECTED_GROUP[callback.from_user.id] = group_id
    if action == "fund":
        amount = max(1, int(parts[3]) if len(parts) > 3 else 100)
        await _send_stars_invoice(callback.message, group_id, amount)
        await callback.answer("Invoice sent.")
        return
    repo = GuardianRepository(session)
    title = "Group"
    for grp, _ in await repo.list_groups_with_settings():
        if grp.group_id == group_id:
            title = grp.title
            break
    cfg = await repo.get_or_create_group_settings(group_id, title, None)
    if action == "payout":
        result = await deliver_daily_payout(callback.bot, session, cfg, utc_day_key())
        await callback.message.answer(result)
        await callback.answer("Payout executed & giveaway stopped.")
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
];
