from __future__ import annotations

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
    await message.reply("\n".join(lines))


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
