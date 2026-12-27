from __future__ import annotations

import html
import re
import time
from collections import Counter
from dataclasses import dataclass
from redis.asyncio import Redis

STOP_WORDS = frozenset({
    "the", "and", "for", "that", "this", "with", "you", "your", "are", "was", "were",
    "have", "has", "had", "not", "but", "from", "they", "them", "what", "when", "where",
    "how", "why", "can", "will", "just", "about", "into", "like", "does", "did", "here",
})


@dataclass(frozen=True)
class SummaryEntry:
    sender_name: str
    text: str
    timestamp: float


class ChatSummaryService:
    """Compact deterministic topic recap with cooldown to prevent flooding."""

    NOISE_RE = re.compile(
        r"^(ok|okay|k|lol|lmao|haha|yes|yeah|yep|no|nope|hi|hey|yo|ty|thx|thanks|nice|cool|brb|\W+)$",
        re.IGNORECASE,
    )

    def __init__(self, redis: Redis | None = None, prefix: str = "tgg") -> None:
        self.redis = redis
        self.prefix = prefix
        self._mem_cooldown: dict[int, tuple[float, int]] = {}

    async def acquire_cooldown(self, group_id: int, message_id: int, cooldown_sec: int = 60) -> int | None:
        if self.redis is not None:
            key = f"{self.prefix}:summary:cd:{group_id}"
            existing = await self.redis.get(key)
            if existing is not None:
                return int(existing)
            await self.redis.set(key, str(message_id), ex=cooldown_sec)
            return None
        now = time.time()
        entry = self._mem_cooldown.get(group_id)
        if entry and now < entry[0]:
            return entry[1]
        self._mem_cooldown[group_id] = (now + cooldown_sec, message_id)
        return None

    @staticmethod
    def _keywords(text: str) -> set[str]:
        cleaned = re.sub(r"https?://\S+", "", text.lower())
        return {w for w in re.findall(r"[a-z0-9]{4,}", cleaned) if w not in STOP_WORDS}

    @staticmethod
    def _shorten(text: str, limit: int = 85) -> str:
        clean = re.sub(r"\s+", " ", re.sub(r"https?://\S+", "a link", text)).strip().rstrip(".!?")
        return clean if len(clean) <= limit else clean[: limit - 3].rsplit(" ", 1)[0] + "..."

    def summarize(self, entries: list[SummaryEntry], since_ts: float, until_ts: float | None = None) -> str:
        end_ts = until_ts if until_ts is not None else time.time()
        window = [
            e
            for e in entries
            if since_ts < e.timestamp <= end_ts
            and not e.text.startswith("/")
            and not self.NOISE_RE.match(e.text.strip())
        ]
        if not window:
            return "Nothing notable came up while you were offline."

        clusters: list[dict] = []
        for entry in window:
            kws = self._keywords(entry.text)
            best_idx, best_score = -1, 0
            for idx, c in enumerate(clusters):
                overlap = len(kws & c["kws"])
                close = (entry.timestamp - c["last_ts"]) <= 75 and bool(kws)
                score = overlap + 1 if overlap else (1 if close else 0)
                if score > best_score and len(c["items"]) < 6:
                    best_idx, best_score = idx, score
            if best_idx >= 0:
                clusters[best_idx]["items"].append(entry)
                clusters[best_idx]["kws"].update(kws)
                clusters[best_idx]["last_ts"] = entry.timestamp
            else:
                clusters.append({"items": [entry], "kws": set(kws), "last_ts": entry.timestamp})

        clusters.sort(key=lambda c: len(c["items"]), reverse=True)
        main_topics = [c for c in clusters if len(c["items"]) >= 2][:2]
        remaining = [c for c in clusters if c not in main_topics]
        if not main_topics and remaining:
            main_topics = remaining[:2]
            remaining = remaining[2:]

        sections: list[str] = []
        for topic in main_topics:
            freq = Counter(kw for e in topic["items"] for kw in self._keywords(e.text))
            title = html.escape(
                " ".join(w.capitalize() for w, _ in freq.most_common(3)) or "Group Discussion"
            )
            first, last = topic["items"][0], topic["items"][-1]
            verb = "asked about" if "?" in first.text else "brought up"
            opener = html.escape(self._shorten(first.text))
            first_name = html.escape(first.sender_name)
            last_name = html.escape(last.sender_name)
            if len(topic["items"]) == 1:
                body = f"<b>{first_name}</b> {verb} \"{opener}.\""
            else:
                follow = html.escape(self._shorten(last.text))
                if last.sender_name == first.sender_name:
                    body = f"<b>{first_name}</b> {verb} \"{opener}\" and added \"{follow}.\""
                else:
                    reply_verb = "asked" if "?" in last.text else "noted"
                    body = f"<b>{first_name}</b> {verb} \"{opener}.\" <b>{last_name}</b> {reply_verb} \"{follow}.\""
            sections.append(f"📌 <b>{title}</b>\n{body}")

        if remaining:
            bullets = [
                f"• <b>{html.escape(c['items'][0].sender_name)}</b> mentioned \"{html.escape(self._shorten(c['items'][0].text, 68))}.\""
                for c in remaining[:3]
            ]
            sections.append("📌 <b>Other Topics</b>\n" + "\n".join(bullets))

        return "\n\n".join(sections)
