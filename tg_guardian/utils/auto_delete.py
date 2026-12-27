from __future__ import annotations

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
