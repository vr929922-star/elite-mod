from __future__ import annotations

import time
import uuid
from dataclasses import dataclass
from redis.asyncio import Redis


@dataclass(frozen=True)
class FloodVerdict:
    exceeded: bool
    count: int
    limit: int
    window_sec: int


class AntiFloodService:
    """Sliding-window counter backed by Redis sorted sets to avoid fixed-window spikes."""

    def __init__(self, redis: Redis, prefix: str = "tgg") -> None:
        self.redis = redis
        self.prefix = prefix

    async def check_and_record(
        self,
        group_id: int,
        user_id: int,
        limit: int = 5,
        window_sec: int = 5,
        now: float | None = None,
    ) -> FloodVerdict:
        ts = now if now is not None else time.time()
        cutoff = ts - window_sec
        key = f"{self.prefix}:flood:{group_id}:{user_id}"
        member = f"{ts:.6f}:{uuid.uuid4().hex[:6]}"

        pipe = self.redis.pipeline(transaction=True)
        pipe.zremrangebyscore(key, 0, cutoff)
        pipe.zadd(key, {member: ts})
        pipe.zcard(key)
        pipe.expire(key, window_sec + 5)
        _, _, count, _ = await pipe.execute()

        current = int(count)
        return FloodVerdict(
            exceeded=current > limit,
            count=current,
            limit=limit,
            window_sec=window_sec,
        )

    async def reset(self, group_id: int, user_id: int) -> None:
        await self.redis.delete(f"{self.prefix}:flood:{group_id}:{user_id}")
