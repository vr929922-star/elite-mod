from __future__ import annotations

from collections import defaultdict, deque
import time
import uuid
from datetime import datetime, timedelta, timezone
from dataclasses import dataclass
from redis.asyncio import Redis
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import GroupSettings, RaidEvent
from database.repositories import GuardianRepository


@dataclass(frozen=True)
class RaidVerdict:
    triggered: bool
    join_count: int
    window_sec: int
    lockdown_until: datetime | None = None


class AntiRaidService:
    _mem_joins: dict[int, deque[float]] = defaultdict(deque)

    def __init__(self, redis: Redis | None = None, prefix: str = "tgg") -> None:
        self.redis = redis
        self.prefix = prefix

    async def register_join(
        self,
        session: AsyncSession,
        settings: GroupSettings,
        now: float | None = None,
    ) -> RaidVerdict:
        ts = now if now is not None else time.time()
        cutoff = ts - settings.antiraid_window_sec
        key = f"{self.prefix}:raid:{settings.group_id}"

        if self.redis is not None:
            member = f"{ts:.6f}:{uuid.uuid4().hex[:6]}"
            pipe = self.redis.pipeline(transaction=True)
            pipe.zremrangebyscore(key, 0, cutoff)
            pipe.zadd(key, {member: ts})
            pipe.zcard(key)
            pipe.expire(key, settings.antiraid_window_sec + 30)
            _, _, count, _ = await pipe.execute()
            join_count = int(count)
        else:
            win = self._mem_joins[settings.group_id]
            while win and win[0] <= cutoff:
                win.popleft()
            win.append(ts)
            join_count = len(win)

        if join_count < settings.antiraid_join_threshold:
            return RaidVerdict(
                triggered=False,
                join_count=join_count,
                window_sec=settings.antiraid_window_sec,
            )

        lockdown_until = datetime.now(timezone.utc) + timedelta(
            minutes=settings.antiraid_lockdown_minutes
        )
        settings.lockdown_until = lockdown_until
        if settings.antiraid_enable_captcha:
            settings.captcha_enabled = True

        repo = GuardianRepository(session)
        await repo.record_raid_event(
            group_id=settings.group_id,
            join_count=join_count,
            window_sec=settings.antiraid_window_sec,
            lockdown_until=lockdown_until,
            triggered_captcha=settings.antiraid_enable_captcha,
        )
        if self.redis is not None:
            await self.redis.delete(key)
        else:
            self._mem_joins.pop(settings.group_id, None)
        return RaidVerdict(
            triggered=True,
            join_count=join_count,
            window_sec=settings.antiraid_window_sec,
            lockdown_until=lockdown_until,
        )

    async def expire_lockdowns(self, session: AsyncSession) -> int:
        now = datetime.now(timezone.utc)
        res_settings = await session.execute(
            update(GroupSettings)
            .where(GroupSettings.lockdown_until.is_not(None), GroupSettings.lockdown_until <= now)
            .values(lockdown_until=None)
        )
        await session.execute(
            update(RaidEvent)
            .where(RaidEvent.resolved.is_(False), RaidEvent.lockdown_until <= now)
            .values(resolved=True)
        )
        return int(res_settings.rowcount or 0)
