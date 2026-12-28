from __future__ import annotations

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

    reason_block = f"\n<b>Reason:</b>\n{html.escape(tail)}" if tail else ""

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
        text = "\n".join(lines)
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
        f"\n<b>Reason:</b>\n{html.escape(reason)}"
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
    reason_block = f"\n<b>Reason:</b>\n{html.escape(tail)}" if tail else ""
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
    reason_block = f"\n<b>Reason:</b>\n{html.escape(tail)}" if tail else ""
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
            title_note = f"\n<b>Title:</b> {html.escape(custom_title)}"
        except TelegramAPIError:
            title_note = "\n<i>(Promoted, but Telegram didn't allow setting that custom title.)</i>"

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
    reason_block = f"\n<b>Reason:</b>\n{html.escape(reason_text)}" if reason_text else ""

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
            "Reply to the message you want to pin.\n"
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
            f"⚠️ Could not pin message: {html.escape(str(exc)[:120])}\n"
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
                f"⚠️ Could not unpin all messages: {html.escape(str(exc)[:120])}\n"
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
            f"⚠️ Could not unpin message: {html.escape(str(exc)[:120])}\n"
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
        f"{welcome_text}\n"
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
            f"🛡 <b>Group Connected!</b>\n"
            f"• <b>Title:</b> {html.escape(event.chat.title or 'Group')}\n"
            f"• <b>Handle/Link:</b> {handle_link}\n"
            f"• <b>Chat ID:</b> <code>{event.chat.id}</code>\n"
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
        link_payload = "\n".join([text, *entity_urls]) if entity_urls else text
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
