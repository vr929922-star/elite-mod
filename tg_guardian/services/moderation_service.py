from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from aiogram import Bot
from aiogram.exceptions import TelegramRetryAfter
from aiogram.types import ChatPermissions
from redis.asyncio import Redis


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
    ) -> bool:
        if action in {"warn", "delete"}:
            return True

        lock_key = f"{self.prefix}:punish:{chat_id}:{user_id}:{action}"
        if self.redis is not None:
            acquired = await self.redis.set(lock_key, "1", nx=True, ex=5)
            if not acquired:
                return False
        else:
            now = datetime.now(timezone.utc).timestamp()
            if self._mem_locks.get(lock_key, 0.0) > now:
                return False
            self._mem_locks[lock_key] = now + 5.0

        try:
            if action == "mute":
                until = datetime.now(timezone.utc) + timedelta(seconds=duration_sec or 3600)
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
            await asyncio.sleep(exc.retry_after)
            return await self.apply(chat_id, user_id, action, duration_sec)
