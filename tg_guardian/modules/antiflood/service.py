from __future__ import annotations

import time
import uuid
from collections import defaultdict, deque
from dataclasses import dataclass
from redis.asyncio import Redis


@dataclass(frozen=True)
class FloodVerdict:
    exceeded: bool
    count: int
    limit: int
    window_sec: int


class AntiFloodService:
    """Sliding-window counter backed by Redis sorted sets with in-memory fallback."""

    _mem_windows: dict[str, deque[float]] = defaultdict(deque)

    def __init__(self, redis: Redis | None = None, prefix: str = "tgg") -> None:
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

        if self.redis is not None:
            member = f"{ts:.6f}:{uuid.uuid4().hex[:6]}"
            pipe = self.redis.pipeline(transaction=True)
            pipe.zremrangebyscore(key, 0, cutoff)
            pipe.zadd(key, {member: ts})
            pipe.zcard(key)
            pipe.expire(key, window_sec + 5)
            _, _, count, _ = await pipe.execute()
            current = int(count)
        else:
            if len(self._mem_windows) > 2000:
                stale = [k for k, v in self._mem_windows.items() if not v or v[-1] <= cutoff]
                for k in stale:
                    self._mem_windows.pop(k, None)
            win = self._mem_windows[key]
            while win and win[0] <= cutoff:
                win.popleft()
            win.append(ts)
            current = len(win)

        return FloodVerdict(
            exceeded=current > limit,
            count=current,
            limit=limit,
            window_sec=window_sec,
        )

    async def reset(self, group_id: int, user_id: int) -> None:
        key = f"{self.prefix}:flood:{group_id}:{user_id}"
        if self.redis is not None:
            await self.redis.delete(key)
        else:
            self._mem_windows.pop(key, None)
