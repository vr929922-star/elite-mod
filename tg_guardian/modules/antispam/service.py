from __future__ import annotations

import hashlib
import re
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from redis.asyncio import Redis

MENTION_RE = re.compile(r"(?:@[a-zA-Z0-9_]{4,}|tg://user\?id=\d+)", re.IGNORECASE)
PROMO_PATTERNS = (
    re.compile(r"\b(free\s+crypto|guaranteed\s+profit|airdrop\s+live|dm\s+me\s+for|100x\s+signal)\b", re.IGNORECASE),
    re.compile(r"\b(earn\s+\$\d+|passive\s+income|double\s+your\s+(btc|eth|usdt))\b", re.IGNORECASE),
)
SUSPICIOUS_PATTERNS = (
    re.compile(r"(.)\1{9,}"),
    re.compile(r"([\u200b-\u200f\ufeff]){3,}"),
)


@dataclass(frozen=True)
class SpamVerdict:
    flagged: bool
    reason: str = ""
    rule: str = ""


def normalize_text(text: str) -> str:
    return re.sub(r"\s+", " ", text.strip().lower())


def hash_message(text: str) -> str:
    return hashlib.sha256(normalize_text(text).encode("utf-8")).hexdigest()[:16]


class AntiSpamService:
    _mem_repeats: dict[str, deque[float]] = defaultdict(deque)

    def __init__(self, redis: Redis | None = None, prefix: str = "tgg") -> None:
        self.redis = redis
        self.prefix = prefix

    async def inspect(
        self,
        group_id: int,
        user_id: int,
        text: str,
        repeat_threshold: int = 3,
        max_mentions: int = 5,
        repeat_window_sec: int = 120,
    ) -> SpamVerdict:
        if not text:
            return SpamVerdict(flagged=False)

        mentions = MENTION_RE.findall(text)
        if len(mentions) > max_mentions:
            return SpamVerdict(
                flagged=True,
                rule="excessive_mentions",
                reason=f"Excessive mentions ({len(mentions)} > {max_mentions})",
            )

        for pattern in PROMO_PATTERNS:
            if pattern.search(text):
                return SpamVerdict(
                    flagged=True,
                    rule="promo_pattern",
                    reason="Repetitive or unsolicited promotional phrasing",
                )

        for pattern in SUSPICIOUS_PATTERNS:
            if pattern.search(text):
                return SpamVerdict(
                    flagged=True,
                    rule="suspicious_pattern",
                    reason="Suspicious character obfuscation or repetition",
                )

        digest = hash_message(text)
        key = f"{self.prefix}:spam:{group_id}:{user_id}:{digest}"
        if self.redis is not None:
            count = await self.redis.incr(key)
            if count == 1:
                await self.redis.expire(key, repeat_window_sec)
        else:
            now = time.time()
            cutoff = now - repeat_window_sec
            if len(self._mem_repeats) > 2000:
                stale = [k for k, v in self._mem_repeats.items() if not v or v[-1] <= cutoff]
                for k in stale:
                    self._mem_repeats.pop(k, None)
            win = self._mem_repeats[key]
            while win and win[0] <= cutoff:
                win.popleft()
            win.append(now)
            count = len(win)
        if count >= repeat_threshold:
            return SpamVerdict(
                flagged=True,
                rule="repeated_message",
                reason=f"Repeated identical message ({count}x in {repeat_window_sec}s)",
            )

        return SpamVerdict(flagged=False)
