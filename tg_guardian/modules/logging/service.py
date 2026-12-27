from __future__ import annotations

import html
import logging
from datetime import datetime, timezone
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError, TelegramRetryAfter
import asyncio

logger = logging.getLogger("tg_guardian.modlog")


class ModLogService:
    async def emit(
        self,
        bot: Bot,
        log_channel_id: int | None,
        *,
        group_id: int,
        action: str,
        target_user_id: int,
        target_username: str | None,
        admin_id: int,
        admin_label: str,
        reason: str,
    ) -> None:
        timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        username_line = f"@{html.escape(target_username)}" if target_username else "N/A"
        payload = (
            f"<b>Elite Moderation (@elitemoderationbot) — {html.escape(action.upper())}</b>\n"
            f"<b>User ID:</b> <code>{target_user_id}</code>\n"
            f"<b>Username:</b> {username_line}\n"
            f"<b>Group ID:</b> <code>{group_id}</code>\n"
            f"<b>Admin:</b> {html.escape(admin_label)} (<code>{admin_id}</code>)\n"
            f"<b>Reason:</b> {html.escape(reason or 'None')}\n"
            f"<b>Timestamp:</b> <code>{timestamp}</code>"
        )

        logger.info(
            "mod_event group_id=%s action=%s target=%s admin=%s reason=%s",
            group_id,
            action,
            target_user_id,
            admin_id,
            reason,
        )

        if not log_channel_id:
            return

        try:
            await bot.send_message(chat_id=log_channel_id, text=payload)
        except TelegramRetryAfter as exc:
            await asyncio.sleep(exc.retry_after)
            try:
                await bot.send_message(chat_id=log_channel_id, text=payload)
            except TelegramAPIError:
                logger.warning("Failed delayed modlog delivery to %s", log_channel_id)
        except TelegramAPIError as exc:
            logger.warning("Failed modlog delivery to %s: %s", log_channel_id, exc)
