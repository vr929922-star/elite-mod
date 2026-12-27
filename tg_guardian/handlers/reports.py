from __future__ import annotations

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
