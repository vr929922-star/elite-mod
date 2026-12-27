from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import logging
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError, TelegramRetryAfter
from aiogram.types import ChatPermissions
from redis.asyncio import Redis

logger = logging.getLogger("tg_guardian.punishment")


class PunishmentExecutor:
    _mem_locks: dict[str, float] = {}

    def __init__(self, bot: Bot, redis: Redis | None = None, prefix: str = "tgg") -> None:
        self.bot = bot
        self.redis = redis
        self.prefix = prefix

    async def apply(
        self,
        chat_id: int,
        user_id: int,
        action: str,
        duration_sec: int | None = None,
        bypass_lock: bool = False,
        _retries: int = 0,
    ) -> bool:
        if action in {"warn", "delete"}:
            return True

        lock_key = f"{self.prefix}:punish:{chat_id}:{user_id}:{action}"
        if not bypass_lock:
            if self.redis is not None:
                acquired = await self.redis.set(lock_key, "1", nx=True, ex=5)
                if not acquired:
                    return False
            else:
                now = datetime.now(timezone.utc).timestamp()
                if len(self._mem_locks) > 2000:
                    stale = [k for k, exp in self._mem_locks.items() if exp <= now]
                    for k in stale:
                        self._mem_locks.pop(k, None)
                if self._mem_locks.get(lock_key, 0.0) > now:
                    return False
                self._mem_locks[lock_key] = now + 5.0

        async def _release_lock() -> None:
            if bypass_lock:
                return
            if self.redis is not None:
                try:
                    await self.redis.delete(lock_key)
                except Exception:
                    pass
            else:
                self._mem_locks.pop(lock_key, None)

        try:
            if action == "mute":
                effective_dur = max(35, int(duration_sec or 3600))
                until = datetime.now(timezone.utc) + timedelta(seconds=effective_dur)
                await self.bot.restrict_chat_member(
                    chat_id=chat_id,
                    user_id=user_id,
                    permissions=ChatPermissions(can_send_messages=False),
                    until_date=until,
                )
            elif action == "kick":
                await self.bot.ban_chat_member(chat_id=chat_id, user_id=user_id)
                await self.bot.unban_chat_member(
                    chat_id=chat_id, user_id=user_id, only_if_banned=True
                )
            elif action == "ban":
                await self.bot.ban_chat_member(chat_id=chat_id, user_id=user_id)
            return True
        except TelegramRetryAfter as exc:
            await _release_lock()
            if _retries >= 2:
                logger.warning("RetryAfter cap reached for %s on %s in %s", action, user_id, chat_id)
                return False
            await asyncio.sleep(exc.retry_after)
            return await self.apply(
                chat_id, user_id, action, duration_sec, bypass_lock=bypass_lock, _retries=_retries + 1
            )
        except TelegramAPIError as exc:
            await _release_lock()
            logger.warning("Failed punishment %s for %s in %s: %s", action, user_id, chat_id, exc)
            return False
