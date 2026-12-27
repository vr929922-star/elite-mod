from __future__ import annotations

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
            "🛡 <b>Owner Dashboard — @elitemoderationbot</b>\n\n"
            "No groups connected yet.\n"
            "Add me as admin in a group to register it.",
            None,
        )
    lines = [
        "🛡 <b>Connected Groups — @elitemoderationbot</b>",
        f"Total Groups: <b>{len(rows)}</b>\n",
    ]
    for idx, (group, cfg) in enumerate(rows, start=1):
        if group.username:
            handle_link = f"@{html.escape(group.username)} (https://t.me/{html.escape(group.username)})"
        else:
            handle_link = "Private Group"
        live = giveaway_service.get_active(group.group_id) is not None
        status_extra = " · 🎁 Event Live" if live else ""
        lines.append(
            f"{idx}. <b>{html.escape(group.title)}</b>\n"
            f"   • <b>Handle/Link:</b> {handle_link}\n"
            f"   • <b>Chat ID:</b> <code>{group.group_id}</code>\n"
            f"   • <b>Status:</b> Connected{status_extra}"
        )
    return "\n".join(lines), None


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
