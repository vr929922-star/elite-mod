from __future__ import annotations

import asyncio
import logging
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError

logger = logging.getLogger("tg_guardian.auto_delete")

AUTO_DELETE_DELAY_SEC = 120
LOSER_DM_DELETE_DELAY_SEC = 300
_PENDING_TASKS: set[asyncio.Task[None]] = set()
_KEYED_TASKS: dict[tuple[int, int], asyncio.Task[None]] = {}


def _get_session_factory_safe():
    try:
        from database.engine import get_session_factory

        return get_session_factory()
    except Exception:
        return None


async def _persist_auto_deletes(
    chat_id: int, message_ids: tuple[int, ...], delete_at: datetime
) -> None:
    session_factory = _get_session_factory_safe()
    if session_factory is None:
        return
    try:
        from database.repositories import GuardianRepository

        async with session_factory() as session:
            repo = GuardianRepository(session)
            await repo.upsert_pending_auto_deletes(chat_id, list(message_ids), delete_at)
            await session.commit()
    except Exception:
        logger.debug("Could not persist pending auto-delete for %s/%s", chat_id, message_ids)


async def _remove_persisted_auto_deletes(
    chat_id: int, message_ids: tuple[int, ...]
) -> None:
    session_factory = _get_session_factory_safe()
    if session_factory is None:
        return
    try:
        from database.repositories import GuardianRepository

        async with session_factory() as session:
            repo = GuardianRepository(session)
            await repo.delete_pending_auto_deletes(chat_id, list(message_ids))
            await session.commit()
    except Exception:
        logger.debug("Could not remove persisted auto-delete for %s/%s", chat_id, message_ids)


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
        await _remove_persisted_auto_deletes(chat_id, message_ids)
    except asyncio.CancelledError:
        return
    finally:
        current = asyncio.current_task()
        for msg_id in message_ids:
            if not msg_id:
                continue
            key = (chat_id, msg_id)
            if _KEYED_TASKS.get(key) is current:
                _KEYED_TASKS.pop(key, None)


def _spawn_bg(coro) -> None:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        coro.close()
        return
    task = loop.create_task(coro)
    _PENDING_TASKS.add(task)
    task.add_done_callback(_PENDING_TASKS.discard)


def cancel_auto_delete(chat_id: int, *message_ids: int | None) -> None:
    """Cancel any scheduled auto-deletion for the given message(s)."""
    targets = tuple(dict.fromkeys(mid for mid in message_ids if mid))
    if not targets:
        return
    for msg_id in targets:
        task = _KEYED_TASKS.pop((chat_id, msg_id), None)
        if task is not None and not task.done():
            task.cancel()
    _spawn_bg(_remove_persisted_auto_deletes(chat_id, targets))


def schedule_auto_delete(
    bot: Bot,
    chat_id: int,
    *message_ids: int | None,
    delay_sec: int = AUTO_DELETE_DELAY_SEC,
) -> None:
    """Schedule deletion of command/menu/loser messages after delay_sec (persisted & resets timer)."""
    targets = tuple(dict.fromkeys(mid for mid in message_ids if mid))
    if not targets:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    for msg_id in targets:
        prev = _KEYED_TASKS.pop((chat_id, msg_id), None)
        if prev is not None and not prev.done():
            prev.cancel()
    delete_at = datetime.now(timezone.utc) + timedelta(seconds=max(1, int(delay_sec)))
    _spawn_bg(_persist_auto_deletes(chat_id, targets, delete_at))
    task = loop.create_task(_delayed_delete(bot, chat_id, targets, delay_sec))
    _PENDING_TASKS.add(task)
    for msg_id in targets:
        _KEYED_TASKS[(chat_id, msg_id)] = task
    task.add_done_callback(_PENDING_TASKS.discard)


async def sweep_due_auto_deletes(bot: Bot, limit: int = 200) -> int:
    """Deletes any persisted messages whose delete_at has passed (survives bot restarts)."""
    session_factory = _get_session_factory_safe()
    if session_factory is None:
        return 0
    from database.repositories import GuardianRepository

    now = datetime.now(timezone.utc)
    async with session_factory() as session:
        repo = GuardianRepository(session)
        rows = await repo.list_due_auto_deletes(now, limit=limit)
    if not rows:
        return 0

    done_ids: list[int] = []
    deleted = 0
    for row in rows:
        try:
            await bot.delete_message(chat_id=int(row.chat_id), message_id=int(row.message_id))
            deleted += 1
        except TelegramAPIError:
            pass
        done_ids.append(int(row.id))
        key = (int(row.chat_id), int(row.message_id))
        task = _KEYED_TASKS.pop(key, None)
        if task is not None and not task.done():
            task.cancel()

    async with session_factory() as session:
        repo = GuardianRepository(session)
        await repo.delete_pending_auto_delete_ids(done_ids)
        await session.commit()
    return deleted


async def cancel_pending_auto_deletes() -> None:
    """Cancels in-memory timers on shutdown while keeping DB rows intact for next startup."""
    tasks = list(_PENDING_TASKS)
    for task in tasks:
        task.cancel()
    for task in tasks:
        with suppress(asyncio.CancelledError):
            await task
    _PENDING_TASKS.clear()
    _KEYED_TASKS.clear()

