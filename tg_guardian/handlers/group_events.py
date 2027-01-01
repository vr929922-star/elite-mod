from __future__ import annotations

import html
import logging
from aiogram import F, Router
from aiogram.exceptions import TelegramAPIError
from aiogram.types import ChatMemberUpdated, Message
from sqlalchemy.ext.asyncio import AsyncSession

from config import get_settings
from database.repositories import GuardianRepository
from modules.giveaway.daily_stars import utc_day_key
from modules.giveaway.service import giveaway_service

logger = logging.getLogger("elitemoderationbot.group_events")
router = Router(name="group_events")


@router.my_chat_member()
async def on_my_chat_member(
    event: ChatMemberUpdated, session: AsyncSession
) -> None:
    if event.chat.type not in {"group", "supergroup", "channel"}:
        return
    repo = GuardianRepository(session)
    new_status = event.new_chat_member.status
    is_channel = event.chat.type == "channel"
    label = "Channel" if is_channel else "Group"
    if new_status in {"member", "administrator"}:
        await repo.get_or_create_group_settings(
            event.chat.id,
            event.chat.title or label,
            event.chat.username,
            sync_username=True,
        )
        cfg = get_settings()
        handle_link = (
            f"@{html.escape(event.chat.username)} (https://t.me/{html.escape(event.chat.username)})"
            if event.chat.username
            else f"Private {label}"
        )
        notice = (
            f"🎁 <b>{label} Connected!</b>\n"
            f"• <b>Title:</b> {html.escape(event.chat.title or label)}\n"
            f"• <b>Handle/Link:</b> {handle_link}\n"
            f"• <b>Chat ID:</b> <code>{event.chat.id}</code>\n"
            f"• <b>Status:</b> Ready for Giveaways &amp; Daily Races"
        )
        for admin_id in cfg.super_admin_ids:
            try:
                await event.bot.send_message(admin_id, notice)
            except TelegramAPIError:
                pass
    elif new_status in {"left", "kicked"}:
        await repo.set_group_active(event.chat.id, False)


@router.channel_post()
async def on_channel_post_sync(
    message: Message, session: AsyncSession
) -> None:
    """Auto-registers existing channels where the bot is already an admin when a post arrives."""
    if message.chat.type != "channel":
        return
    repo = GuardianRepository(session)
    await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Channel",
        message.chat.username,
        sync_username=True,
    )


@router.message(F.chat.type.in_({"group", "supergroup"}))
async def on_group_message(
    message: Message, session: AsyncSession, is_admin: bool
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

    if message.from_user.is_bot or message.from_user.id == 1087968824:
        return
    if message.sender_chat is not None and message.sender_chat.id == message.chat.id:
        return

    text = message.text or message.caption or ""
    if text.startswith("/"):
        return

    await repo.increment_daily_chat(
        message.chat.id,
        utc_day_key(),
        message.from_user.id,
        message.from_user.username,
        message.from_user.first_name,
    )
    tracked_drops = await repo.list_active_airdrops_for_group_messages(message.chat.id)
    for tdrop in tracked_drops:
        await repo.increment_daily_chat(
            message.chat.id,
            f"ad:{tdrop.code}",
            message.from_user.id,
            message.from_user.username,
            message.from_user.first_name,
        )

    # Admins and group owners are excluded from 24h daily races and live Hold Still / Chat Race contests
    if is_admin:
        return

    if settings.daily_giveaway_enabled and (settings.daily_last_payout_day or "").startswith("t:"):
        await repo.increment_daily_chat(
            message.chat.id,
            settings.daily_last_payout_day,
            message.from_user.id,
            message.from_user.username,
            message.from_user.first_name,
        )
    await giveaway_service.handle_message_event(
        message.bot,
        message.chat.id,
        message.from_user.id,
        message.from_user.username,
        message.from_user.first_name,
    )
