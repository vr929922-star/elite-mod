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


def _render_dashboard(rows) -> tuple[str, InlineKeyboardMarkup | None]:
    if not rows:
        return (
            "🛡 <b>Owner Dashboard — @elitemoderationbot</b>\n\n"
            "No groups connected yet.\n"
            "Add me as admin in a group (or send any message or /settings inside a group where I'm already added) to register it.",
            None,
        )
    lines = [
        f"🛡 <b>Owner Dashboard — @elitemoderationbot</b>",
        f"Total Groups: <b>{len(rows)}</b>\n",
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
            f"{idx}. <b>{html.escape(group.title)}</b> (<code>{group.group_id}</code>)\n"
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
    return "\n".join(lines), InlineKeyboardMarkup(inline_keyboard=keyboard)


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
