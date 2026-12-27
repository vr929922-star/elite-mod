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
from aiogram import Router
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command
from aiogram.types import Message
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from database.repositories import GuardianRepository
from modules.summary.service import ChatSummaryService, SummaryEntry
from utils.auto_delete import schedule_auto_delete

router = Router(name="commands")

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


@router.message(Command("start"))
async def cmd_start(message: Message, is_admin: bool = False) -> None:
    await _reply_cmd(
        message,
        "<b>Elite Moderation (@elitemoderationbot)</b>\\n"
        "Deterministic multi-group moderation bot. Admins and owners are exempt from all restrictions.\\n\\n"
        "Add me to a group as an administrator with delete, restrict, ban, and invite permissions, "
        "then run /help for commands or /dashboard (bot owner only).",
        is_admin=is_admin,
    )


@router.message(Command("help"))
async def cmd_help(message: Message, is_admin: bool = False) -> None:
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
            "/giveaway &lt;duration&gt; &lt;prize&gt; /endgiveaway\\n"
            "/sendgifts — Send Telegram Star gifts to users\\n\\n"
            "<b>Moderation (Admins — reply, @user, or user ID)</b>\\n"
            "/ban /unban /mute /dmute /unmute /kick /warn /dwarn /warnings /resetwarns /purge\\n\\n"
            "<b>Protection (Admins)</b>\\n"
            "/settings /setflood /antilink /antiflood /antispam /antiraid /captcha /setwarns /lock /unlock /filters"
        )
        return
    await _reply_cmd(
        message,
        "<b>@elitemoderationbot Command Index</b>\\n\\n"
        "<b>General</b>\\n"
        "/start /help /id /info /admins /rules /summary /report\\n\\n"
        "<b>Moderation (Admins — reply, @user, or user ID)</b>\\n"
        "/ban /unban /mute /dmute /unmute /kick /warn /dwarn /warnings /resetwarns /purge\\n\\n"
        "<b>Protection (Admins)</b>\\n"
        "/settings /setflood /antilink /antiflood /antispam /antiraid /captcha /setwarns /lock /unlock /filters",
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
            try:
                member = await message.bot.get_chat_member(message.chat.id, uid)
                return member.user.id, member.user.first_name, member.user.username
            except TelegramAPIError:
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
    user_id = resolved[0] if resolved else 0
    await _reply_cmd(
        message,
        f"<b>Chat ID:</b> <code>{message.chat.id}</code>\\n"
        f"<b>User ID:</b> <code>{user_id}</code>",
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
    admins = await message.bot.get_chat_administrators(message.chat.id)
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
        message.chat.id, message.chat.title or "Group", message.chat.username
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
from aiogram.types import CallbackQuery, ChatMemberUpdated, ChatPermissions, Message
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from database.repositories import GuardianRepository
from handlers.commands import record_summary_message
from keyboards.inline import captcha_keyboard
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
from utils.permissions import is_user_admin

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


async def _reply_admin_auto_delete(message: Message, text: str) -> Message:
    sent = await message.reply(text)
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
        if ent.type == "text_mention" and ent.user and ent.offset <= cmd_len + 2:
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
        message.chat.id, message.chat.title or "Group", message.chat.username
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

    if outcome.escalation_action == "ban":
        if applied:
            await repo.reset_warnings(message.chat.id, target.user_id)
            await _reply_admin_auto_delete(
                message,
                f"🚫 {mention} reached <b>{outcome.active_count}/{outcome.limit}</b> warnings and has been <b>banned</b>.",
            )
        else:
            await _reply_admin_auto_delete(
                message,
                f"⚠️ Warning <b>{outcome.active_count}/{outcome.limit}</b> issued to {mention}, "
                f"but <b>ban failed</b> — ensure @elitemoderationbot has the <b>Ban Users</b> permission.",
            )
        return

    if outcome.escalation_action == "mute":
        if applied:
            await _reply_admin_auto_delete(
                message,
                f"🔇 {mention} reached <b>{outcome.active_count}/{outcome.limit}</b> warnings and has been <b>muted</b>.",
            )
        else:
            await _reply_admin_auto_delete(
                message,
                f"⚠️ Warning <b>{outcome.active_count}/{outcome.limit}</b> issued to {mention}, "
                f"but mute failed — check bot permissions.",
            )
        return

    await _reply_admin_auto_delete(
        message,
        f"⚠️ Warning issued to {mention} (<b>{outcome.active_count}/{outcome.limit}</b>).",
    )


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


@router.message(Command("warnings"))
async def cmd_warnings(
    message: Message, session: AsyncSession, is_admin: bool = False
) -> None:
    if message.chat.type == "private":
        await message.reply("Use /warnings inside a Telegram group.")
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
    warns = await repo.list_active_warnings(message.chat.id, target.user_id)
    if not warns:
        text = f"{mention} has 0 active warnings."
    else:
        lines = [f"<b>Active Warnings for {mention} ({len(warns)})</b>"]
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
        message.chat.id, message.chat.title or "Group", message.chat.username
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
    await _reply_admin_auto_delete(
        message, f"🔇 Muted {mention} for <b>{dur_label}</b>."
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


@router.message(Command("ban"))
async def cmd_ban(
    message: Message, session: AsyncSession, redis: Redis | None, is_admin: bool
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /ban inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    target, tail, err_hint = await _resolve_target_and_args(message, session)
    if not target:
        await _reply_admin_auto_delete(
            message,
            err_hint or "Reply to a member or specify @username / user ID to ban.",
        )
        return
    if target.user_id == message.bot.id:
        await _reply_admin_auto_delete(message, "Cannot ban myself.")
        return
    if await is_user_admin(message.bot, message.chat.id, target.user_id):
        await _reply_admin_auto_delete(message, "Cannot ban an administrator.")
        return

    reason = tail or "No reason provided"
    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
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
    await _reply_admin_auto_delete(message, f"🚫 Banned {mention}.")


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
    target, _, err_hint = await _resolve_target_and_args(message, session)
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
    await _reply_admin_auto_delete(message, f"👢 Kicked {mention}.")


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
    settings = await repo.get_or_create_group_settings(chat_id, chat_title, chat_username)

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

    now = time.time()
    join_key = (chat_id, user_id)
    if len(_recent_captcha_joins) > 2000:
        cutoff_ts = now - 60.0
        for k in [k for k, v in _recent_captcha_joins.items() if v < cutoff_ts]:
            _recent_captcha_joins.pop(k, None)
    if now - _recent_captcha_joins.get(join_key, 0.0) < 15.0:
        return
    _recent_captcha_joins[join_key] = now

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
            event.chat.id, event.chat.title or "Group", event.chat.username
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
        message.chat.id, message.chat.title or "Group", message.chat.username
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

    if text:
        await repo.increment_daily_chat(
            message.chat.id, utc_day_key(), message.from_user.id, message.from_user.username, message.from_user.first_name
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
        message.chat.id, message.chat.title or "Group", message.chat.username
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
        message.chat.id, message.chat.title or "Group", message.chat.username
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
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await repo.update_setting(message.chat.id, message.from_user.id, "warn_limit", limit)
    await repo.update_setting(
        message.chat.id, message.from_user.id, "warn_overflow_action", "ban"
    )
    await _reply_auto_delete(
        message,
        f"Warning limit set to <b>{limit}</b>. Users will be <b>banned</b> on warning <b>{limit}/{limit}</b>.",
    )


@router.message(Command("lock"))
async def cmd_lock(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /lock inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await repo.update_setting(message.chat.id, message.from_user.id, "chat_locked", True)
    await _reply_auto_delete(
        message, "Group chat locked. Only administrators may send messages."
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
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await repo.update_setting(message.chat.id, message.from_user.id, "chat_locked", False)
    if cfg.lockdown_until is not None:
        await repo.update_setting(message.chat.id, message.from_user.id, "lockdown_until", None)
    await _reply_auto_delete(message, "Group chat unlocked.")


@router.message(Command("filters"))
async def cmd_filters(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /filters inside a Telegram group.")
        return
    repo = GuardianRepository(session)
    await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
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


def _render_dashboard(rows) -> tuple[str, None]:
    if not rows:
        return (
            "🛡 <b>Owner Dashboard — @elitemoderationbot</b>\\n\\n"
            "No groups connected yet.\\n"
            "Add me as admin in a group to register it.",
            None,
        )
    lines = [
        "🛡 <b>Connected Groups — @elitemoderationbot</b>",
        f"Total Groups: <b>{len(rows)}</b>\\n",
    ]
    for idx, (group, cfg) in enumerate(rows, start=1):
        if group.username:
            handle_link = f"@{html.escape(group.username)} (https://t.me/{html.escape(group.username)})"
        else:
            handle_link = "Private Group"
        live = giveaway_service.get_active(group.group_id) is not None
        status_extra = " · 🎁 Event Live" if live else ""
        lines.append(
            f"{idx}. <b>{html.escape(group.title)}</b>\\n"
            f"   • <b>Handle/Link:</b> {handle_link}\\n"
            f"   • <b>Chat ID:</b> <code>{group.group_id}</code>\\n"
            f"   • <b>Status:</b> Connected{status_extra}"
        )
    return "\\n".join(lines), None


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
import logging
import re
import secrets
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
    pick_available_gift_id,
    resolve_gift_spec,
    utc_day_key,
)
from modules.giveaway.service import (
    format_long,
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

# Tracks which group chat each owner selected in bot DM: {owner_user_id: group_id}
OWNER_SELECTED_GROUP: dict[int, int] = {}
# Tracks active /startdaily wizard per owner: {owner_user_id: state_dict}
DAILY_WIZARD: dict[int, dict[str, object]] = {}
# Tracks active /giveaway wizard per owner: {owner_user_id: state_dict}
GIVEAWAY_WIZARD: dict[int, dict[str, object]] = {}
# Tracks active /sendgifts wizard per user: {user_id: state_dict}
SEND_GIFTS_WIZARD: dict[int, dict[str, object]] = {}
# Tracks pending paid Stars gift orders awaiting Telegram payment confirmation: {payload: order}
PENDING_SEND_GIFTS: dict[str, dict[str, object]] = {}


def _clear_other_wizards(user_id: int, keep: str | None = None) -> None:
    if keep != "daily":
        DAILY_WIZARD.pop(user_id, None)
    if keep != "giveaway":
        GIVEAWAY_WIZARD.pop(user_id, None)
    if keep != "sendgifts":
        SEND_GIFTS_WIZARD.pop(user_id, None)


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
                InlineKeyboardButton(text="End This Giveaway", callback_data=f"vault:payout:{group_id}"),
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
    # Find group username from all groups list
    group_username = None
    for g, _ in await repo.list_groups_with_settings():
        if g.group_id == group_id:
            group_username = g.username
            break
    group_display = (
        f"@{html.escape(group_username)} (https://t.me/{html.escape(group_username)})"
        if group_username
        else html.escape(title)
    )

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
        f"⭐ <b>Star Vault &amp; Daily Gifts</b> — <b>{group_display}</b>\\n"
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
    if giveaway_service.get_active(group.group_id):
        return False, f"An event is already live in <b>{html.escape(group.title)}</b>. Use /endgiveaway first.", None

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
        return False, f"Could not post giveaway banner in <b>{html.escape(group.title)}</b>: {html.escape(str(exc))}", None

    ev.banner_message_id = banner_msg.message_id

    # Broadcast and PIN banner message in the group chat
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
        f"🚀 <b>Live Giveaway Started in {html.escape(group.title)}!</b>\\n\\n"
        f"• <b>Mode:</b> {mode_label}\\n"
        f"• <b>Prize:</b> {html.escape(ev.prize)}\\n"
        f"• <b>Duration:</b> {format_short(duration_sec)}\\n"
        f"📌 <i>Banner broadcasted and pinned in group chat.</i>\\n"
        f"<i>Admins and owners are excluded from winning.</i>"
    )
    return True, confirm_text, ev


@router.message(Command("giveaway", "event"))
async def cmd_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target or not message.from_user:
        return
    group, _ = target

    parts = (message.text or "").split()[1:]
    if not parts:
        _clear_other_wizards(message.from_user.id, keep="giveaway")
        # Open interactive wizard in DM
        GIVEAWAY_WIZARD[message.from_user.id] = {
            "group_id": group.group_id,
            "group_title": group.title,
            "step": "mode",
            "mode": "still",
            "duration_sec": 120,
            "prize": "300 stars",
        }
        await message.reply(
            f"🎁 <b>Launch a Live Giveaway</b> — <b>{html.escape(group.title)}</b>\\n\\n"
            f"Choose the giveaway competition mode:\\n\\n"
            f"• ⏳ <b>Staying Still:</b> Members message to take the lead. Hold without interruption to win!\\n"
            f"• 🏁 <b>Chat Race:</b> Members race to send the most messages before timer expires!\\n\\n"
            f"<i>Admins and owners are automatically excluded from participating.</i>",
            reply_markup=_giveaway_mode_keyboard(group.group_id),
        )
        return

    # Direct slash command support: e.g. /giveaway still 2m 500 stars OR /giveaway race 2h 1000 stars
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

    prize = " ".join(prize_tokens).strip() or "300 stars"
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
        GIVEAWAY_WIZARD.pop(user_id, None)
        await callback.message.edit_text("Giveaway setup cancelled.", reply_markup=None)
        await callback.answer()
        return

    group_id = int(parts[2])
    if not await is_group_owner(callback.bot, group_id, user_id):
        await callback.answer("Only the group owner can manage giveaways.", show_alert=True)
        return

    repo = GuardianRepository(session)
    title = "Group"
    target_group = None
    for grp, _ in await repo.list_groups_with_settings():
        if grp.group_id == group_id:
            title = grp.title
            target_group = grp
            break

    wiz = GIVEAWAY_WIZARD.setdefault(
        user_id,
        {
            "group_id": group_id,
            "group_title": title,
            "step": "mode",
            "mode": "still",
            "duration_sec": 120,
            "prize": "300 stars",
        },
    )
    wiz["group_id"] = group_id
    wiz["group_title"] = title

    if action == "step_mode":
        wiz["step"] = "mode"
        await callback.message.edit_text(
            f"🎁 <b>Launch a Live Giveaway</b> — <b>{html.escape(title)}</b>\\n\\n"
            f"Choose the giveaway competition mode:\\n\\n"
            f"• ⏳ <b>Staying Still:</b> Members message to take the lead. Hold without interruption to win!\\n"
            f"• 🏁 <b>Chat Race:</b> Members race to send the most messages before timer expires!\\n\\n"
            f"<i>Admins and owners are automatically excluded from participating.</i>",
            reply_markup=_giveaway_mode_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "mode":
        mode = parts[3]
        wiz["mode"] = mode
        wiz["step"] = "dur"
        if mode == "still":
            wiz["duration_sec"] = 120
            prompt = (
                f"⏱ <b>Step 2/3 — Hold Timer</b> ({html.escape(title)})\\n"
                f"<b>Mode:</b> ⏳ Staying Still\\n\\n"
                f"How long must a member hold the lead without interruption to win?\\n"
                f"<i>Tap a button below or type a custom duration (e.g. 45s, 90s, 4m):</i>"
            )
        else:
            wiz["duration_sec"] = 7200
            prompt = (
                f"⏱ <b>Step 2/3 — Race Duration</b> ({html.escape(title)})\\n"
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
            f"⏱ <b>Step 2/3 — Hold Timer</b>\\nTap a button or type duration:"
            if mode == "still"
            else f"⏱ <b>Step 2/3 — Race Duration</b>\\nTap a button or type duration:"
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
            f"🎁 <b>Step 3/3 — Choose Prize</b> ({html.escape(title)})\\n"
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
            f"🎁 <b>Step 3/3 — Choose Prize</b> ({html.escape(title)})\\n"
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
                f"✍️ <b>Custom Prize Text</b>\\n\\n"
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
            f"• <b>Group:</b> {html.escape(title)}\\n"
            f"• <b>Mode:</b> {mode_label}\\n"
            f"• <b>Duration:</b> {dur_label}\\n"
            f"• <b>Prize:</b> {html.escape(str(wiz.get('prize')))}\\n\\n"
            f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {html.escape(title)}.</i>\\n"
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
            await callback.answer(text, show_alert=True)
            return
        GIVEAWAY_WIZARD.pop(user_id, None)
        markup = owner_end_keyboard(ev.event_id) if ev else None
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer("Giveaway launched!")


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
            await callback.bot.unpin_chat_message(
                chat_id=group_id, message_id=ev.banner_message_id
            )
        except Exception:
            pass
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
    payload = query.invoice_payload or ""
    if payload.startswith("starvault:"):
        _, gid_str, _ = payload.split(":", 2)
        group_id = int(gid_str)
        if not await is_group_owner(query.bot, group_id, query.from_user.id):
            await query.answer(ok=False, error_message="Only the group owner can fund this vault.")
            return
        await query.answer(ok=True)
        return
    if payload.startswith("sendgifts:"):
        order = PENDING_SEND_GIFTS.get(payload)
        if not order or int(order.get("sender_id", 0)) != query.from_user.id:
            await query.answer(ok=False, error_message="Gift order expired. Run /sendgifts again.")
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

    if payload.startswith("sendgifts:"):
        order = PENDING_SEND_GIFTS.pop(payload, None)
        if not order:
            await message.reply(
                "⭐ Payment received, but this /sendgifts session expired. Contact the bot owner."
            )
            return
        targets: list[tuple[int, str]] = list(order.get("targets", []))  # type: ignore[arg-type]
        gifts_each = int(order.get("gifts_each", 1))
        cost = int(order.get("gift_cost", 15))
        gift_label = str(order.get("gift_label", "Teddy"))
        explicit_gift_id = order.get("gift_id")
        comment = str(order.get("comment") or "").strip()

        gift_id = await pick_available_gift_id(
            message.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
        )
        if not gift_id:
            await message.reply(
                f"⚠️ Could not locate a matching Telegram Star gift for <b>{cost}⭐</b> in catalog right now."
            )
            return

        sent_lines: list[str] = []
        failed_lines: list[str] = []
        total_sent = 0
        for uid, display in targets:
            user_sent = 0
            last_err = ""
            for _ in range(gifts_each):
                try:
                    kwargs: dict[str, object] = {"user_id": uid, "gift_id": gift_id}
                    if comment:
                        kwargs["text"] = comment
                    await message.bot.send_gift(**kwargs)
                    user_sent += 1
                    total_sent += 1
                except TelegramAPIError as exc:
                    last_err = str(exc)
                    logger.warning("send_gift failed for user %s: %s", uid, exc)
                    break
            if user_sent > 0:
                sent_lines.append(f"• {html.escape(display)} × {user_sent}")
            if user_sent < gifts_each:
                failed_lines.append(
                    f"• {html.escape(display)} ({html.escape(last_err or 'delivery failed')})"
                )

        summary_parts = [
            f"🎉 <b>Star Gift Delivery Complete</b>",
            f"<b>Gift:</b> {html.escape(gift_label)} · <b>Delivered:</b> {total_sent}/{len(targets) * gifts_each}",
        ]
        if sent_lines:
            summary_parts.append("<b>Delivered to:</b>\\n" + "\\n".join(sent_lines))
        if failed_lines:
            summary_parts.append("<b>Failed:</b>\\n" + "\\n".join(failed_lines))
        await message.reply("\\n\\n".join(summary_parts))
        return

    if not payload.startswith("starvault:"):
        return
    _, gid_str, _ = payload.split(":", 2)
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
    _clear_other_wizards(message.from_user.id, keep="daily")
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
    _clear_other_wizards(user_id, keep="daily")
    parts = callback.data.split(":", 3)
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
    wiz_gw = GIVEAWAY_WIZARD.get(message.from_user.id)
    if wiz_gw:
        gw_step = str(wiz_gw.get("step"))
        group_id = int(wiz_gw["group_id"])  # type: ignore[arg-type]
        title = str(wiz_gw.get("group_title") or "Group")
        raw = message.text.strip()

        if gw_step == "dur":
            parsed = parse_duration(raw)
            if not parsed or parsed < 10:
                await message.reply("Enter a valid duration (e.g. 45s, 90s, 2m, 1h, 3h).")
                return
            wiz_gw["duration_sec"] = parsed
            wiz_gw["step"] = "prize"
            mode_label = "⏳ Staying Still" if wiz_gw.get("mode") == "still" else "🏁 Chat Race"
            await message.reply(
                f"🎁 <b>Step 3/3 — Choose Prize</b> ({html.escape(title)})\\n"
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
            await message.reply(
                f"🚀 <b>Confirm &amp; Launch Giveaway</b>\\n\\n"
                f"• <b>Group:</b> {html.escape(title)}\\n"
                f"• <b>Mode:</b> {mode_label}\\n"
                f"• <b>Duration:</b> {dur_label}\\n"
                f"• <b>Prize:</b> {html.escape(prize_text)}\\n\\n"
                f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {html.escape(title)}.</i>\\n"
                f"<i>Admins and owners will not be counted.</i>",
                reply_markup=_giveaway_confirm_keyboard(group_id),
            )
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
        _clear_other_wizards(message.from_user.id, keep="daily")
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
    marker = cfg.daily_last_payout_day or ""
    payout_day = marker[2:] if marker.startswith("r:") and len(marker) > 2 else utc_day_key()
    result = await deliver_daily_payout(message.bot, session, cfg, payout_day)
    await message.reply(result)
    try:
        await message.bot.send_message(chat_id=group.group_id, text=result)
    except TelegramAPIError:
        pass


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
        if not cfg.daily_giveaway_enabled:
            await callback.answer("No active 1-day giveaway. Run /startdaily first.", show_alert=True)
            return
        marker = cfg.daily_last_payout_day or ""
        payout_day = marker[2:] if marker.startswith("r:") and len(marker) > 2 else utc_day_key()
        result = await deliver_daily_payout(callback.bot, session, cfg, payout_day)
        await callback.message.answer(result)
        try:
            await callback.bot.send_message(chat_id=group_id, text=result)
        except TelegramAPIError:
            pass
        await callback.answer("Payout executed & giveaway stopped.")
        return
    await callback.answer()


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


def _sendgifts_gift_keyboard() -> InlineKeyboardMarkup:
    items = list(GIFT_PRESETS.items())[:8]  # top gifts up to 100 stars
    rows: list[list[InlineKeyboardButton]] = []
    for i in range(0, len(items), 2):
        row = [
            InlineKeyboardButton(text=label, callback_data=f"sg:gift:{key}")
            for key, (label, _) in items[i : i + 2]
        ]
        rows.append(row)
    rows.append([
        InlineKeyboardButton(text="« Back", callback_data="sg:step_cnt"),
        InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
    ])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _sendgifts_targets_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    rec_count = int(wiz.get("recipients_count", 1))
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    text = (
        f"✍️ <b>Step 4/4 — Recipient @usernames or IDs</b>\\n\\n"
        f"<b>Gift:</b> {gift_label}\\n"
        f"<b>Expected Recipients:</b> {rec_count} user(s)\\n\\n"
        f"Send the <b>@usernames</b> or <b>user IDs</b> separated by spaces or newlines "
        f"(e.g. <code>@alice @bob 123456789</code>):"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [InlineKeyboardButton(text="« Back", callback_data="sg:step_cmt")],
            [InlineKeyboardButton(text="Cancel", callback_data="sg:cancel")],
        ]
    )
    return text, markup


def _sendgifts_comment_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="💬 Comment", callback_data="sg:cmt:yes"),
                InlineKeyboardButton(text="Not Required", callback_data="sg:cmt:no"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="sg:step_gift"),
                InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
            ],
        ]
    )


async def _resolve_gift_targets(
    bot: Bot, session: AsyncSession, raw: str
) -> tuple[list[tuple[int, str]], list[str]]:
    tokens = [t.strip() for t in re.split(r"[\\s,]+", raw.strip()) if t.strip()]
    repo = GuardianRepository(session)
    resolved: list[tuple[int, str]] = []
    seen_ids: set[int] = set()
    unresolved: list[str] = []

    for tok in tokens:
        if tok.isdigit() and int(tok) > 0:
            uid = int(tok)
            if uid not in seen_ids:
                db_user = await repo.get_user_by_id(uid)
                label = f"@{db_user.username}" if db_user and db_user.username else f"ID {uid}"
                resolved.append((uid, label))
                seen_ids.add(uid)
            continue

        uname = tok.lstrip("@")
        if not uname or not re.match(r"^[a-zA-Z0-9_]{3,64}$", uname):
            unresolved.append(tok)
            continue

        db_user = await repo.find_user_by_username(uname)
        if db_user:
            if db_user.user_id not in seen_ids:
                resolved.append((db_user.user_id, f"@{db_user.username or uname}"))
                seen_ids.add(db_user.user_id)
            continue

        try:
            chat = await bot.get_chat(f"@{uname}")
            if chat.id > 0:
                await repo.upsert_user(
                    user_id=chat.id,
                    first_name=chat.first_name or uname,
                    username=chat.username or uname,
                    last_name=chat.last_name,
                )
                if chat.id not in seen_ids:
                    resolved.append((chat.id, f"@{chat.username or uname}"))
                    seen_ids.add(chat.id)
                continue
        except TelegramAPIError:
            pass
        unresolved.append(f"@{uname}")

    return resolved, unresolved


@router.message(Command("sendgifts", "gift"))
async def cmd_send_gifts(message: Message) -> None:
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
            text="🔒 /sendgifts works strictly in <b>my DM</b> to keep transactions secure and private.\\nOpen our private chat below.",
            reply_markup=markup,
        )
        return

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
        "targets_text": "",
        "resolved_targets": [],
    }
    await message.reply(
        "🎁 <b>Send Telegram Star Gifts</b> (Up to 100⭐ per gift)\\n\\n"
        "<b>Step 1/4 — Recipients Count</b>\\n"
        "How many recipients should receive gifts? (1 to 100)\\n"
        "<i>Tap a quick button below or type any number from 1 to 100:</i>",
        reply_markup=_sendgifts_recipients_keyboard(),
    )


@router.callback_query(F.data.startswith("sg:"))
async def cb_sendgifts_wizard(callback: CallbackQuery) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use /sendgifts in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    _clear_other_wizards(user_id, keep="sendgifts")
    parts = callback.data.split(":", 3)
    action = parts[1]

    if action == "cancel":
        SEND_GIFTS_WIZARD.pop(user_id, None)
        await callback.message.edit_text("Gift sending cancelled.", reply_markup=None)
        await callback.answer()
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
            "targets_text": "",
            "resolved_targets": [],
        },
    )

    if action == "step_rec":
        wiz["step"] = "recipients"
        await callback.message.edit_text(
            "🎁 <b>Send Telegram Star Gifts</b>\\n\\n"
            "<b>Step 1/4 — Recipients Count</b>\\n"
            "How many recipients should receive gifts? (1 to 100)\\n"
            "<i>Tap a quick button below or type any number from 1 to 100:</i>",
            reply_markup=_sendgifts_recipients_keyboard(),
        )
        await callback.answer()
        return

    if action == "rec":
        count = max(1, min(100, int(parts[2])))
        wiz["recipients_count"] = count
        wiz["step"] = "count"
        await callback.message.edit_text(
            f"🎁 <b>Send Telegram Star Gifts</b>\\n\\n"
            f"<b>Step 2/4 — Gifts per Recipient</b>\\n"
            f"Recipients: <b>{count}</b>\\n"
            f"How many gifts should each recipient get? (Tap or type 1–20)",
            reply_markup=_sendgifts_count_keyboard(),
        )
        await callback.answer()
        return

    if action == "step_cnt":
        wiz["step"] = "count"
        await callback.message.edit_text(
            f"🎁 <b>Send Telegram Star Gifts</b>\\n\\n"
            f"<b>Step 2/4 — Gifts per Recipient</b>\\n"
            f"Recipients: <b>{wiz.get('recipients_count', 1)}</b>\\n"
            f"How many gifts should each recipient get? (Tap or type 1–20)",
            reply_markup=_sendgifts_count_keyboard(),
        )
        await callback.answer()
        return

    if action in {"cnt", "step_gift"}:
        if action == "cnt":
            cnt = max(1, min(20, int(parts[2])))
            wiz["gifts_per_recipient"] = cnt
        else:
            cnt = int(wiz.get("gifts_per_recipient", 1))
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Send Telegram Star Gifts</b>\\n\\n"
            f"<b>Step 3/4 — Select Gift</b>\\n"
            f"Recipients: <b>{wiz.get('recipients_count')}</b> · Gifts each: <b>{cnt}</b>\\n\\n"
            f"Choose a Star gift (up to {MAX_GIFT_STARS}⭐) or type a custom Star amount (1–100):",
            reply_markup=_sendgifts_gift_keyboard(),
        )
        await callback.answer()
        return

    if action == "gift":
        key = parts[2]
        label, cost, gift_id, err = resolve_gift_spec(key)
        if err or not label:
            await callback.answer(err or "Invalid gift.", show_alert=True)
            return
        if cost > MAX_GIFT_STARS:
            await callback.answer(f"Gifts cannot exceed {MAX_GIFT_STARS} Stars.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        rec_count = int(wiz.get("recipients_count", 1))
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b>\\n\\n"
            f"<b>Recipients:</b> {rec_count} user(s) · <b>Gift:</b> {html.escape(label)} ({cost}⭐ each)\\n\\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_sendgifts_comment_keyboard(),
        )
        await callback.answer()
        return

    if action == "step_cmt":
        wiz["step"] = "comment"
        rec_count = int(wiz.get("recipients_count", 1))
        label = str(wiz.get("gift_label", "🧸 Teddy (15⭐)"))
        cost = int(wiz.get("gift_cost", 15))
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b>\\n\\n"
            f"<b>Recipients:</b> {rec_count} user(s) · <b>Gift:</b> {html.escape(label)} ({cost}⭐ each)\\n\\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_sendgifts_comment_keyboard(),
        )
        await callback.answer()
        return

    if action == "cmt":
        mode = parts[2]
        if mode == "yes":
            wiz["step"] = "comment_text"
            await callback.message.edit_text(
                "✍️ Send your <b>custom gift comment</b> message now (it will be attached to every delivered gift):",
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
        wiz["step"] = "targets"
        text, markup = _sendgifts_targets_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "step_targets":
        wiz["step"] = "targets"
        text, markup = _sendgifts_targets_prompt(wiz)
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
        total_stars = rec_count * gifts_each * cost
        gift_label = str(wiz.get("gift_label", "Teddy"))
        explicit_gift_id = wiz.get("gift_id")

        available_id = await pick_available_gift_id(
            callback.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
        )
        if available_id is None:
            await callback.answer(
                f"No Telegram gift found in catalog for {cost}⭐ right now.",
                show_alert=True,
            )
            return

        payload = f"sendgifts:{user_id}:{secrets.token_hex(4)}"
        PENDING_SEND_GIFTS[payload] = {
            "sender_id": user_id,
            "targets": resolved_targets,
            "gifts_each": gifts_each,
            "gift_cost": cost,
            "gift_label": gift_label,
            "gift_id": available_id,
            "comment": str(wiz.get("comment") or ""),
        }
        SEND_GIFTS_WIZARD.pop(user_id, None)

        await callback.bot.send_invoice(
            chat_id=callback.message.chat.id,
            title=f"Send {rec_count * gifts_each}× {gift_label}",
            description=f"Send {gifts_each}× {gift_label} to {rec_count} recipient(s) via @elitemoderationbot.",
            payload=payload,
            provider_token="",
            currency="XTR",
            prices=[LabeledPrice(label=f"{rec_count * gifts_each}× {gift_label}", amount=total_stars)],
        )
        await callback.answer("Telegram Stars invoice sent!")
        return

    await callback.answer()


@router.message(F.chat.type == "private", F.text, ~F.text.startswith("/"))
async def handle_private_wizard_text(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.text:
        return
    user_id = message.from_user.id
    raw = message.text.strip()

    # 1. /sendgifts wizard
    wiz_sg = SEND_GIFTS_WIZARD.get(user_id)
    if wiz_sg:
        sg_step = str(wiz_sg.get("step"))
        if sg_step == "recipients":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > 100:
                await message.reply("Enter a valid number of recipients between 1 and 100.")
                return
            count = int(raw)
            wiz_sg["recipients_count"] = count
            wiz_sg["step"] = "count"
            await message.reply(
                f"🎁 <b>Send Telegram Star Gifts</b>\\n\\n"
                f"<b>Step 2/4 — Gifts per Recipient</b>\\n"
                f"Recipients: <b>{count}</b>\\n"
                f"How many gifts should each recipient get? (Tap or type 1–20)",
                reply_markup=_sendgifts_count_keyboard(),
            )
            return

        if sg_step == "count":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > 20:
                await message.reply("Enter a valid number of gifts per recipient between 1 and 20.")
                return
            cnt = int(raw)
            wiz_sg["gifts_per_recipient"] = cnt
            wiz_sg["step"] = "gift"
            await message.reply(
                f"🎁 <b>Send Telegram Star Gifts</b>\\n\\n"
                f"<b>Step 3/4 — Select Gift</b>\\n"
                f"Recipients: <b>{wiz_sg.get('recipients_count')}</b> · Gifts each: <b>{cnt}</b>\\n\\n"
                f"Choose a Star gift (up to {MAX_GIFT_STARS}⭐) or type a custom Star amount (1–100):",
                reply_markup=_sendgifts_gift_keyboard(),
            )
            return

        if sg_step == "gift":
            label, cost, gift_id, err = resolve_gift_spec(raw)
            if err or not label:
                await message.reply(err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
                return
            if cost > MAX_GIFT_STARS:
                await message.reply(f"Gifts cannot exceed {MAX_GIFT_STARS} Stars.")
                return
            wiz_sg["gift_label"] = label
            wiz_sg["gift_cost"] = cost
            wiz_sg["gift_id"] = gift_id
            wiz_sg["step"] = "comment"
            rec_count = int(wiz_sg.get("recipients_count", 1))
            await message.reply(
                f"💬 <b>Step 3/4 — Gift Comment</b>\\n\\n"
                f"<b>Recipients:</b> {rec_count} user(s) · <b>Gift:</b> {html.escape(label)} ({cost}⭐ each)\\n\\n"
                f"Would you like to include a custom message with each delivered gift?",
                reply_markup=_sendgifts_comment_keyboard(),
            )
            return

        if sg_step == "comment_text":
            wiz_sg["comment"] = "" if raw.lower() in {"none", "no", "-"} else raw[:256]
            wiz_sg["step"] = "targets"
            text, markup = _sendgifts_targets_prompt(wiz_sg)
            await message.reply(text, reply_markup=markup)
            return

        if sg_step == "targets":
            resolved, unresolved = await _resolve_gift_targets(message.bot, session, raw)
            if unresolved:
                bad = ", ".join(html.escape(u) for u in unresolved)
                await message.reply(
                    f"⚠️ Could not resolve: {bad}\\n\\n"
                    "Send numeric Telegram user IDs (e.g. <code>123456789</code>) or ensure those @usernames have chatted in a connected group first."
                )
                return
            if not resolved:
                await message.reply("Send at least one valid @username or numeric user ID.")
                return
            if len(resolved) > 100:
                await message.reply("Maximum 100 recipients per batch.")
                return

            wiz_sg["resolved_targets"] = resolved
            wiz_sg["targets_text"] = raw
            wiz_sg["recipients_count"] = len(resolved)
            wiz_sg["step"] = "ready"

            gifts_each = int(wiz_sg.get("gifts_per_recipient", 1))
            cost = int(wiz_sg.get("gift_cost", 15))
            total_stars = len(resolved) * gifts_each * cost
            gift_label = str(wiz_sg.get("gift_label", "Teddy"))
            comment = str(wiz_sg.get("comment") or "").strip()
            recipients_preview = ", ".join(html.escape(lbl) for _, lbl in resolved[:10])
            if len(resolved) > 10:
                recipients_preview += f" (+{len(resolved) - 10} more)"
            comment_line = f"• <b>Comment:</b> <code>{html.escape(comment)}</code>\\n" if comment else ""

            await message.reply(
                f"⭐ <b>Confirm Gift Order — Send Gifts</b>\\n\\n"
                f"• <b>Gift:</b> {html.escape(gift_label)} ({cost}⭐ each)\\n"
                f"• <b>Recipients ({len(resolved)}):</b> {recipients_preview}\\n"
                f"• <b>Gifts Each:</b> {gifts_each}\\n"
                f"{comment_line}"
                f"• <b>Total Required:</b> <b>{total_stars} Telegram Stars</b>\\n\\n"
                f"<i>Tap below to generate the Stars invoice and dispatch the gifts after payment.</i>",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text=f"💳 Pay {total_stars} ⭐ & Send Gifts", callback_data="sg:dispatch")],
                        [
                            InlineKeyboardButton(text="« Edit Recipients", callback_data="sg:step_targets"),
                            InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
                        ],
                    ]
                ),
            )
            return
        return

    # 2. /giveaway wizard
    wiz_gw = GIVEAWAY_WIZARD.get(user_id)
    if wiz_gw:
        gw_step = str(wiz_gw.get("step"))
        group_id = int(wiz_gw["group_id"])  # type: ignore[arg-type]
        title = str(wiz_gw.get("group_title") or "Group")

        if gw_step == "dur":
            parsed = parse_duration(raw)
            if not parsed or parsed < 10:
                await message.reply("Enter a valid duration (e.g. 45s, 90s, 2m, 1h, 3h).")
                return
            wiz_gw["duration_sec"] = parsed
            wiz_gw["step"] = "prize"
            mode_label = "⏳ Staying Still" if wiz_gw.get("mode") == "still" else "🏁 Chat Race"
            await message.reply(
                f"🎁 <b>Step 3/3 — Choose Prize</b> ({html.escape(title)})\\n"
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
            await message.reply(
                f"🚀 <b>Confirm &amp; Launch Giveaway</b>\\n\\n"
                f"• <b>Group:</b> {html.escape(title)}\\n"
                f"• <b>Mode:</b> {mode_label}\\n"
                f"• <b>Duration:</b> {dur_label}\\n"
                f"• <b>Prize:</b> {html.escape(prize_text)}\\n\\n"
                f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {html.escape(title)}.</i>\\n"
                f"<i>Admins and owners will not be counted.</i>",
                reply_markup=_giveaway_confirm_keyboard(group_id),
            )
            return
        return

    # 3. /startdaily wizard
    wiz = DAILY_WIZARD.get(user_id)
    if not wiz:
        return
    step = str(wiz.get("step"))
    group_id = int(wiz["group_id"])  # type: ignore[arg-type]
    title = str(wiz.get("group_title") or "Group")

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
];
