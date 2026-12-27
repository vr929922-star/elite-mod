from __future__ import annotations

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
                    f"🏁 <b>Event Cancelled</b> by group owner.\n"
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
        f"🏁 <b>Event Cancelled</b> by group owner.\n🎁 <b>Prize:</b> {html.escape(ev.prize)}",
        reply_markup=None,
    )
    await callback.answer("Event cancelled.")
