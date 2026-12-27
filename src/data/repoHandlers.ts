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
    await message.reply(
        "<b>@elitemoderationbot Command Index</b>\\n\\n"
        "<b>General</b>\\n"
        "/start /help /id /info /admins /rules /summary /report\\n\\n"
        "<b>Bot Owner Only</b>\\n"
        "/dashboard /groups\\n\\n"
        "<b>Group Owner Only</b>\\n"
        "/giveaway &lt;duration&gt; &lt;prize&gt; /endgiveaway /setwarns &lt;1-20&gt;\\n\\n"
        "<b>Moderation (Admins)</b>\\n"
        "/ban /unban /mute /unmute /kick /warn /warnings /resetwarns /purge\\n\\n"
        "<b>Protection (Admins)</b>\\n"
        "/settings /antilink /antiflood /antispam /antiraid /captcha /englishonly /lock /unlock /filters"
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


@router.callback_query(F.data.startswith("captcha:"))
async def cb_verify_captcha(
    callback: CallbackQuery, session: AsyncSession
) -> None:
    _, token = callback.data.split(":", 1)
    svc = CaptchaService(redis=None)  # type: ignore[arg-type]
    ok = await svc.verify_token(
        session, callback.message.chat.id, callback.from_user.id, token
    )
    if not ok:
        await callback.answer("Invalid or expired verification challenge.", show_alert=True)
        return
    await callback.bot.restrict_chat_member(
        chat_id=callback.message.chat.id,
        user_id=callback.from_user.id,
        permissions=ChatPermissions(can_send_messages=True, can_send_other_messages=True),
    )
    await callback.answer("Verification complete.")
    await callback.message.delete()


@router.message(F.chat.type.in_({"group", "supergroup"}))
async def inspect_group_message(
    message: Message, session: AsyncSession, redis: Redis | None, is_admin: bool
) -> None:
    if not message.from_user:
        return

    text = message.text or message.caption or ""
    username = message.from_user.username or message.from_user.first_name

    # ALL moderation restrictions are strictly bypassed for admins and owners
    if is_admin:
        if text:
            record_summary_message(
                message.chat.id, message.from_user.id, message.from_user.first_name, text
            )
            await giveaway_service.handle_message_lead(
                message.bot, message.chat.id, message.from_user.id, username
            )
        return

    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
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

    if settings.antiflood_enabled and redis is not None:
        verdict = await AntiFloodService(redis).check_and_record(
            message.chat.id,
            message.from_user.id,
            settings.antiflood_limit,
            settings.antiflood_window_sec,
        )
        if verdict.exceeded:
            await message.delete()
            await executor.apply(
                message.chat.id,
                message.from_user.id,
                settings.antiflood_action,
                settings.default_mute_minutes * 60,
            )
            return

    if settings.antilink_enabled:
        allowed = await repo.list_allowed_domains(message.chat.id)
        link_verdict = antilink_svc.inspect(text, allowed)
        if link_verdict.blocked:
            await message.delete()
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
        await message.delete()
        await executor.apply(
            message.chat.id,
            message.from_user.id,
            match.action,
            settings.default_mute_minutes * 60,
        )
        return

    if settings.antispam_enabled and redis is not None:
        spam = await AntiSpamService(redis).inspect(
            message.chat.id,
            message.from_user.id,
            text,
            settings.antispam_repeat_threshold,
            settings.antispam_max_mentions,
        )
        if spam.flagged:
            await message.delete()
            await executor.apply(
                message.chat.id,
                message.from_user.id,
                settings.antispam_action,
                settings.default_mute_minutes * 60,
            )
            return

    if text:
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
    parts = (message.text or "").split()
    if len(parts) < 2 or parts[1].lower() not in {"on", "off"}:
        await message.reply(f"Usage: /{label.lower().replace('-', '')} on|off")
        return
    enabled = parts[1].lower() == "on"
    repo = GuardianRepository(session)
    await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await repo.update_setting(message.chat.id, message.from_user.id, field, enabled)
    await message.reply(f"{label} set to <b>{'ON' if enabled else 'OFF'}</b>.")


@router.message(Command("antilink"))
async def cmd_antilink(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antilink_enabled", "Anti-Link")


@router.message(Command("antiflood"))
async def cmd_antiflood(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antiflood_enabled", "Anti-Flood")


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


def captcha_keyboard(token: str) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="Verify Human Access", callback_data=f"captcha:{token}"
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
            "🛡 <b>Owner Dashboard — @elitemoderationbot</b>\\n\\nNo groups connected yet.",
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
    summary: 'Group-owner-only /giveaway and /endgiveaway commands for King-of-the-Hill events.',
    content: `from __future__ import annotations

import html
from aiogram import F, Router
from aiogram.filters import Command
from aiogram.types import CallbackQuery, Message

from modules.giveaway.service import (
    giveaway_service,
    owner_end_keyboard,
    render_banner,
)
from services.duration_parser import parse_duration
from utils.permissions import is_group_owner

router = Router(name="giveaway")


@router.message(Command("giveaway", "event"))
async def cmd_giveaway(message: Message, is_group_owner: bool) -> None:
    if message.chat.type == "private":
        await message.reply("Run /giveaway inside a group chat.")
        return
    if not is_group_owner:
        await message.reply("Only the <b>group owner</b> can start a giveaway event.")
        return
    if giveaway_service.get_active(message.chat.id):
        await message.reply("An event is already live in this group. Use /endgiveaway first.")
        return

    parts = (message.text or "").split()[1:]
    parsed_dur = parse_duration(parts[0]) if parts else None
    hold_sec = parsed_dur if parsed_dur and 10 <= parsed_dur <= 3600 else 120
    prize_parts = parts[1:] if parsed_dur else parts
    prize = " ".join(prize_parts).strip() or "300 stars"

    ev = giveaway_service.start_event(
        group_id=message.chat.id,
        prize=prize,
        hold_duration_sec=hold_sec,
        started_by=message.from_user.id if message.from_user else 0,
    )
    banner_msg = await message.answer(
        render_banner(ev),
        reply_markup=owner_end_keyboard(ev.event_id),
    )
    ev.banner_message_id = banner_msg.message_id


@router.message(Command("endgiveaway"))
async def cmd_end_giveaway(message: Message, is_group_owner: bool) -> None:
    if message.chat.type == "private":
        await message.reply("Run /endgiveaway inside a group chat.")
        return
    if not is_group_owner:
        await message.reply("Only the <b>group owner</b> can end a giveaway event.")
        return
    ev = giveaway_service.cancel_event(message.chat.id)
    if not ev:
        await message.reply("No active giveaway event in this group.")
        return
    if ev.banner_message_id:
        try:
            await message.bot.edit_message_text(
                chat_id=message.chat.id,
                message_id=ev.banner_message_id,
                text=(
                    f"🏁 <b>Event Cancelled</b> by group owner.\\n"
                    f"🎁 <b>Prize:</b> {html.escape(ev.prize)}"
                ),
                reply_markup=None,
            )
        except Exception:
            pass


@router.callback_query(F.data.startswith("evend:"))
async def cb_end_giveaway(callback: CallbackQuery) -> None:
    if not callback.message:
        return
    group_id = callback.message.chat.id
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can end this event.", show_alert=True)
        return
    ev = giveaway_service.cancel_event(group_id)
    if not ev:
        await callback.answer("Event already ended.", show_alert=True)
        return
    await callback.message.edit_text(
        f"🏁 <b>Event Cancelled</b> by group owner.\\n🎁 <b>Prize:</b> {html.escape(ev.prize)}",
        reply_markup=None,
    )
    await callback.answer("Event cancelled.")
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
