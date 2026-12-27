import { RepoFile } from '../types/guardian';

export const repoModuleFiles: RepoFile[] = [
  {
    path: 'tg_guardian/modules/antispam/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'Deterministic repeat-hash, promotional repetition, excessive mention, and suspicious pattern detection.',
    content: `from __future__ import annotations

import hashlib
import re
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from redis.asyncio import Redis

MENTION_RE = re.compile(r"(?:@[a-zA-Z0-9_]{4,}|tg://user\\?id=\\d+)", re.IGNORECASE)
PROMO_PATTERNS = (
    re.compile(r"\\b(free\\s+crypto|guaranteed\\s+profit|airdrop\\s+live|dm\\s+me\\s+for|100x\\s+signal)\\b", re.IGNORECASE),
    re.compile(r"\\b(earn\\s+\\$\\d+|passive\\s+income|double\\s+your\\s+(btc|eth|usdt))\\b", re.IGNORECASE),
)
SUSPICIOUS_PATTERNS = (
    re.compile(r"(.)\\1{9,}"),
    re.compile(r"([\\u200b-\\u200f\\ufeff]){3,}"),
)


@dataclass(frozen=True)
class SpamVerdict:
    flagged: bool
    reason: str = ""
    rule: str = ""


def normalize_text(text: str) -> str:
    return re.sub(r"\\s+", " ", text.strip().lower())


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
`,
  },
  {
    path: 'tg_guardian/modules/antiflood/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'Redis sorted-set sliding-window flood detector isolated per (group_id, user_id).',
    content: `from __future__ import annotations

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
`,
  },
  {
    path: 'tg_guardian/modules/antilink/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'URL, t.me invite, shortener, and suspicious link matcher with domain whitelist support.',
    content: `from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import urlparse

URL_RE = re.compile(
    r"(?:https?://|www\\.)[^\\s<>\\"'()]+|\\b(?:t\\.me|telegram\\.me|telegram\\.dog)/[^\\s<>\\"'()]+",
    re.IGNORECASE,
)
SUSPICIOUS_TLDS = (".zip", ".mov", ".tk", ".ml", ".ga", ".cf", ".gq", ".xyz")
URL_SHORTENERS = frozenset({"bit.ly", "tinyurl.com", "is.gd", "shorturl.at", "rb.gy", "cutt.ly"})


@dataclass(frozen=True)
class LinkVerdict:
    blocked: bool
    matched_domain: str | None = None
    reason: str = ""


def extract_domain(raw_url: str) -> str:
    candidate = raw_url if raw_url.lower().startswith(("http://", "https://")) else f"https://{raw_url}"
    parsed = urlparse(candidate)
    host = (parsed.hostname or "").lower().rstrip(".")
    return host[4:] if host.startswith("www.") else host


def is_domain_whitelisted(domain: str, allowed_domains: list[str]) -> bool:
    clean = domain.lower().rstrip(".")
    for allowed in allowed_domains:
        entry = allowed.strip().lower().lstrip(".")
        if clean == entry or clean.endswith(f".{entry}"):
            return True
    return False


class AntiLinkService:
    def inspect(
        self,
        text: str,
        allowed_domains: list[str],
        is_trusted: bool = False,
    ) -> LinkVerdict:
        if is_trusted or not text:
            return LinkVerdict(blocked=False)

        matches = URL_RE.findall(text)
        if not matches:
            return LinkVerdict(blocked=False)

        for raw_url in matches:
            domain = extract_domain(raw_url)
            if not domain:
                continue
            if is_domain_whitelisted(domain, allowed_domains):
                continue

            if domain in {"t.me", "telegram.me", "telegram.dog"}:
                if "+" in raw_url or "joinchat" in raw_url.lower():
                    return LinkVerdict(
                        blocked=True,
                        matched_domain=domain,
                        reason="Unauthorized Telegram invite link",
                    )
                return LinkVerdict(
                    blocked=True,
                    matched_domain=domain,
                    reason="Unauthorized Telegram link",
                )

            if domain in URL_SHORTENERS:
                return LinkVerdict(
                    blocked=True,
                    matched_domain=domain,
                    reason=f"Blocked URL shortener ({domain})",
                )

            if any(domain.endswith(tld) for tld in SUSPICIOUS_TLDS):
                return LinkVerdict(
                    blocked=True,
                    matched_domain=domain,
                    reason=f"Suspicious TLD detected ({domain})",
                )

            return LinkVerdict(
                blocked=True,
                matched_domain=domain,
                reason=f"Unapproved external link ({domain})",
            )

        return LinkVerdict(blocked=False)
`,
  },
  {
    path: 'tg_guardian/modules/antiraid/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'Join-velocity raid detector with automatic temporary lockdowns and persistent DB expiration.',
    content: `from __future__ import annotations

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
    def __init__(self, redis: Redis, prefix: str = "tgg") -> None:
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
        member = f"{ts:.6f}:{uuid.uuid4().hex[:6]}"

        pipe = self.redis.pipeline(transaction=True)
        pipe.zremrangebyscore(key, 0, cutoff)
        pipe.zadd(key, {member: ts})
        pipe.zcard(key)
        pipe.expire(key, settings.antiraid_window_sec + 30)
        _, _, count, _ = await pipe.execute()

        join_count = int(count)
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
        await self.redis.delete(key)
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
`,
  },
  {
    path: 'tg_guardian/modules/captcha/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'Independent per-group button CAPTCHA verification with restart-safe timeout removal.',
    content: `from __future__ import annotations

import logging
import secrets
from datetime import datetime, timezone
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from redis.asyncio import Redis
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import CaptchaSession
from database.repositories import GuardianRepository
from utils.ephemeral import delete_ephemeral_or_normal

logger = logging.getLogger("tg_guardian.captcha")


class CaptchaService:
    def __init__(self, redis: Redis | None, prefix: str = "tgg") -> None:
        self.redis = redis
        self.prefix = prefix

    def generate_token(self) -> str:
        return secrets.token_hex(8)

    async def create_challenge(
        self,
        session: AsyncSession,
        group_id: int,
        user_id: int,
        timeout_sec: int,
        prompt_message_id: int | None = None,
    ) -> CaptchaSession:
        token = self.generate_token()
        repo = GuardianRepository(session)
        return await repo.create_captcha_session(
            group_id=group_id,
            user_id=user_id,
            token=token,
            timeout_sec=timeout_sec,
            prompt_message_id=prompt_message_id,
        )

    async def verify_token(
        self,
        session: AsyncSession,
        group_id: int,
        user_id: int,
        token: str,
    ) -> bool:
        now = datetime.now(timezone.utc)
        stmt = select(CaptchaSession).where(
            CaptchaSession.group_id == group_id,
            CaptchaSession.user_id == user_id,
            CaptchaSession.token == token,
            CaptchaSession.status == "pending",
        )
        row = (await session.execute(stmt)).scalar_one_or_none()
        if row is None or row.expires_at <= now:
            if row is not None:
                row.status = "expired"
            return False

        row.status = "verified"
        await session.flush()
        return True

    async def expire_pending_sessions(self, bot: Bot, session: AsyncSession) -> int:
        now = datetime.now(timezone.utc)
        stmt = select(CaptchaSession).where(
            CaptchaSession.status == "pending",
            CaptchaSession.expires_at <= now,
        )
        expired = list((await session.execute(stmt)).scalars().all())
        for item in expired:
            item.status = "expired"
            try:
                await bot.ban_chat_member(chat_id=item.group_id, user_id=item.user_id)
                await bot.unban_chat_member(
                    chat_id=item.group_id, user_id=item.user_id, only_if_banned=True
                )
                if item.prompt_message_id:
                    await delete_ephemeral_or_normal(
                        bot=bot,
                        chat_id=item.group_id,
                        message_id=item.prompt_message_id,
                        receiver_user_id=item.user_id,
                    )
            except TelegramAPIError as exc:
                logger.warning("CAPTCHA expiry kick failed for %s: %s", item.user_id, exc)
        return len(expired)
`,
  },
  {
    path: 'tg_guardian/modules/filters/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'Case-insensitive per-group word and phrase filter matcher.',
    content: `from __future__ import annotations

import re
from dataclasses import dataclass
from database.models import WordFilter


@dataclass(frozen=True)
class FilterMatch:
    matched: bool
    pattern: str | None = None
    action: str = "delete"


class WordFilterService:
    def match(self, text: str, filters: list[WordFilter]) -> FilterMatch:
        if not text or not filters:
            return FilterMatch(matched=False)

        lowered = text.lower()
        for entry in filters:
            phrase = entry.pattern.strip().lower()
            if not phrase:
                continue
            if " " in phrase:
                if phrase in lowered:
                    return FilterMatch(matched=True, pattern=entry.pattern, action=entry.action)
            else:
                if re.search(rf"(?<!\\w){re.escape(phrase)}(?!\\w)", lowered):
                    return FilterMatch(matched=True, pattern=entry.pattern, action=entry.action)

        return FilterMatch(matched=False)
`,
  },
  {
    path: 'tg_guardian/modules/warnings/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'Flexible warning escalation engine (warn -> warn -> temporary mute -> overflow action).',
    content: `from __future__ import annotations

from datetime import datetime, timezone
from dataclasses import dataclass
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import GroupSettings, Warning
from database.repositories import GuardianRepository


@dataclass(frozen=True)
class WarningOutcome:
    active_count: int
    limit: int
    escalation_action: str
    duration_sec: int | None


class WarningService:
    def determine_escalation(
        self, count: int, settings: GroupSettings
    ) -> tuple[str, int | None]:
        if count < settings.warn_limit:
            return "warn", None
        duration = (
            settings.default_mute_minutes * 60
            if settings.warn_overflow_action == "mute"
            else None
        )
        return settings.warn_overflow_action, duration

    async def issue_warning(
        self,
        session: AsyncSession,
        settings: GroupSettings,
        user_id: int,
        issued_by: int,
        reason: str,
    ) -> WarningOutcome:
        repo = GuardianRepository(session)
        _, active_count = await repo.add_warning(
            group_id=settings.group_id,
            user_id=user_id,
            issued_by=issued_by,
            reason=reason,
            expiry_hours=settings.warn_expiry_hours,
        )
        action, duration = self.determine_escalation(active_count, settings)
        await repo.record_moderation_action(
            group_id=settings.group_id,
            target_user_id=user_id,
            admin_user_id=issued_by,
            action=action,
            reason=f"Warning {active_count}/{settings.warn_limit}: {reason}",
            module="warnings",
            duration_sec=duration,
        )
        return WarningOutcome(
            active_count=active_count,
            limit=settings.warn_limit,
            escalation_action=action,
            duration_sec=duration,
        )

    async def purge_expired_warnings(self, session: AsyncSession) -> int:
        now = datetime.now(timezone.utc)
        res = await session.execute(
            update(Warning)
            .where(Warning.is_active.is_(True), Warning.expires_at <= now)
            .values(is_active=False)
        )
        return int(res.rowcount or 0)
`,
  },
  {
    path: 'tg_guardian/modules/welcome/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'HTML-safe template rendering for welcome and goodbye messages with username/group variables.',
    content: `from __future__ import annotations

import html


class WelcomeService:
    def render_template(
        self,
        template: str,
        username: str | None,
        first_name: str,
        user_id: int,
        group_name: str,
    ) -> str:
        display_handle = (
            f"@{html.escape(username)}"
            if username
            else f'<a href="tg://user?id={user_id}">{html.escape(first_name)}</a>'
        )
        safe_group = html.escape(group_name)
        safe_first = html.escape(first_name)
        return (
            template.replace("{username}", display_handle)
            .replace("{first_name}", safe_first)
            .replace("{group_name}", safe_group)
            .replace("{user_id}", str(user_id))
        )
`,
  },
  {
    path: 'tg_guardian/modules/logging/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'Structured log-channel emitter recording user ID, username, group ID, action, reason, admin, and UTC timestamp.',
    content: `from __future__ import annotations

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
            f"<b>Elite Moderation (@elitemoderationbot) — {html.escape(action.upper())}</b>\\n"
            f"<b>User ID:</b> <code>{target_user_id}</code>\\n"
            f"<b>Username:</b> {username_line}\\n"
            f"<b>Group ID:</b> <code>{group_id}</code>\\n"
            f"<b>Admin:</b> {html.escape(admin_label)} (<code>{admin_id}</code>)\\n"
            f"<b>Reason:</b> {html.escape(reason or 'None')}\\n"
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
`,
  },
  {
    path: 'tg_guardian/modules/englishonly/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'Strict English-only detector blocking non-Latin scripts, diacritics, and mixed/romanized phrases without warning or mentioning the user.',
    content: `from __future__ import annotations

import re
from dataclasses import dataclass

NON_LATIN_SCRIPT_RE = re.compile(
    r"[\\u0370-\\u03FF\\u0400-\\u052F\\u0590-\\u06FF\\u0750-\\u077F\\u0900-\\u0D7F"
    r"\\u0E00-\\u0E7F\\u1100-\\u11FF\\u3040-\\u30FF\\u3130-\\u318F\\u3400-\\u9FFF\\uAC00-\\uD7AF]"
)
NON_ENGLISH_LATIN_RE = re.compile(
    r"[àáâãäåçèéêëìíîïñòóôõöøùúûüýÿāăąćčďđēĕėęěğģīĭįıķĺļľłńņňōŏőœŕŗřśŝşšţťūŭůűųźżžßđơư]",
    re.IGNORECASE,
)
NON_ENGLISH_ROMANIZED_RE = re.compile(
    r"\\b(kaise|kaisa|kaisi|kya|bhai|yaar|nahi|nhi|haan|accha|achha|mera|meri|tera|teri|"
    r"tum|aap|bahut|samajh|karo|karna|chalo|abhi|kidhar|kahan|kyun|kyu|thik|theek|mujhe|"
    r"tumhe|wala|wali|bhi|sirf|arre|arey|paisa|paisay|dost|namaste|shukriya|hola|"
    r"como\\s+estas|gracias|por\\s+favor|amigo|bonjour|merci|salut|pourquoi|oui|hallo|"
    r"danke|bitte|obrigado|obrigada|ciao|grazie|privet|spasibo|habibi|wallah|inshallah|"
    r"mashallah|salam|shukran|terima\\s+kasih|selamat|merhaba|tesekkur|kamusta|salamat|"
    r"konnichiwa|arigato|annyeong|ni\\s+hao|xie\\s+xie)\\b",
    re.IGNORECASE,
)
STRIP_ALLOWED_RE = re.compile(r"https?://\\S+|@[a-zA-Z0-9_]+|[\\d\\s\\W]+", re.UNICODE)


@dataclass(frozen=True)
class EnglishVerdict:
    is_non_english: bool
    reason: str = ""


class EnglishOnlyService:
    def inspect(self, text: str) -> EnglishVerdict:
        cleaned = text.strip()
        if not cleaned or cleaned.startswith("/"):
            return EnglishVerdict(is_non_english=False)
        if not STRIP_ALLOWED_RE.sub("", cleaned):
            return EnglishVerdict(is_non_english=False)
        if NON_LATIN_SCRIPT_RE.search(cleaned):
            return EnglishVerdict(is_non_english=True, reason="non_latin_script")
        if NON_ENGLISH_LATIN_RE.search(cleaned):
            return EnglishVerdict(is_non_english=True, reason="non_english_diacritic")
        if NON_ENGLISH_ROMANIZED_RE.search(cleaned):
            return EnglishVerdict(is_non_english=True, reason="mixed_or_romanized_language")
        return EnglishVerdict(is_non_english=False)
`,
  },
  {
    path: 'tg_guardian/modules/summary/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'Deterministic offline-to-online chat recap with Redis shared-timeline flood prevention.',
    content: `from __future__ import annotations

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
        r"^(ok|okay|k|lol|lmao|haha|yes|yeah|yep|no|nope|hi|hey|yo|ty|thx|thanks|nice|cool|brb|\\W+)$",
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
        cleaned = re.sub(r"https?://\\S+", "", text.lower())
        return {w for w in re.findall(r"[a-z0-9]{4,}", cleaned) if w not in STOP_WORDS}

    @staticmethod
    def _shorten(text: str, limit: int = 85) -> str:
        clean = re.sub(r"\\s+", " ", re.sub(r"https?://\\S+", "a link", text)).strip().rstrip(".!?")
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
            title = " ".join(w.capitalize() for w, _ in freq.most_common(3)) or "Group Discussion"
            first, last = topic["items"][0], topic["items"][-1]
            verb = "asked about" if "?" in first.text else "brought up"
            opener = self._shorten(first.text)
            if len(topic["items"]) == 1:
                body = f"<b>{first.sender_name}</b> {verb} \\"{opener}.\\""
            else:
                follow = self._shorten(last.text)
                if last.sender_name == first.sender_name:
                    body = f"<b>{first.sender_name}</b> {verb} \\"{opener}\\" and added \\"{follow}.\\""
                else:
                    reply_verb = "asked" if "?" in last.text else "noted"
                    body = f"<b>{first.sender_name}</b> {verb} \\"{opener}.\\" <b>{last.sender_name}</b> {reply_verb} \\"{follow}.\\""
            sections.append(f"📌 <b>{title}</b>\\n{body}")

        if remaining:
            bullets = [
                f"• <b>{c['items'][0].sender_name}</b> mentioned \\"{self._shorten(c['items'][0].text, 68)}.\\""
                for c in remaining[:3]
            ]
            sections.append("📌 <b>Other Topics</b>\\n" + "\\n".join(bullets))

        return "\\n\\n".join(sections)
`,
  },
  {
    path: 'tg_guardian/modules/giveaway/service.py',
    language: 'python',
    category: 'Modules',
    summary: 'King-of-the-Hill hold-the-lead giveaway event state manager with lead-steal alerts and automatic winner resolution.',
    content: `from __future__ import annotations

import html
import logging
import time
from dataclasses import dataclass
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup

logger = logging.getLogger("elitemoderationbot.giveaway")


def format_short(total_sec: float) -> str:
    s = max(0, int(total_sec))
    return f"{s // 60}m {s % 60}s"


def format_long(total_sec: float) -> str:
    s = max(0, int(total_sec))
    return f"{s // 60} min {s % 60} sec"


@dataclass
class GiveawayEvent:
    event_id: str
    group_id: int
    prize: str
    hold_duration_sec: int
    ends_at: float
    started_by: int
    banner_message_id: int | None = None
    leader_id: int | None = None
    leader_username: str | None = None
    active: bool = True


def render_banner(ev: GiveawayEvent, now: float | None = None) -> str:
    cur = now if now is not None else time.time()
    remaining = max(0, int(ev.ends_at - cur))
    if ev.leader_username:
        leader_line = (
            f"👑 <b>Leader:</b> @{html.escape(ev.leader_username)} · "
            f"<b>{format_short(remaining)}</b> left"
        )
    else:
        leader_line = (
            f"👑 <b>Leader:</b> Waiting for first message... · "
            f"<b>{format_short(remaining)}</b> left"
        )
    return (
        "🎉 <b>Event is LIVE!</b>\\n"
        "──────────────────\\n"
        f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\\n"
        f"⏱ <b>Hold the lead for:</b> {format_short(ev.hold_duration_sec)}\\n"
        "⭐ <b>1 message =</b> Take the lead\\n"
        f"{leader_line}\\n"
        "──────────────────\\n"
        "Jump into the chat and take the top spot!"
    )


def owner_end_keyboard(event_id: str) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="End Event (Owner)", callback_data=f"evend:{event_id}"
                )
            ]
        ]
    )


class GiveawayService:
    def __init__(self) -> None:
        self._events: dict[int, GiveawayEvent] = {}

    def get_active(self, group_id: int) -> GiveawayEvent | None:
        ev = self._events.get(group_id)
        return ev if ev and ev.active else None

    def start_event(
        self, group_id: int, prize: str, hold_duration_sec: int, started_by: int
    ) -> GiveawayEvent:
        now = time.time()
        ev = GiveawayEvent(
            event_id=f"ev_{int(now * 1000)}",
            group_id=group_id,
            prize=prize,
            hold_duration_sec=hold_duration_sec,
            ends_at=now + hold_duration_sec,
            started_by=started_by,
        )
        self._events[group_id] = ev
        return ev

    def cancel_event(self, group_id: int) -> GiveawayEvent | None:
        ev = self.get_active(group_id)
        if not ev:
            return None
        ev.active = False
        self._events.pop(group_id, None)
        return ev

    async def handle_message_lead(
        self, bot: Bot, group_id: int, user_id: int, username: str
    ) -> None:
        ev = self.get_active(group_id)
        if not ev or ev.leader_id == user_id:
            return
        prev_leader = ev.leader_username
        ev.leader_id = user_id
        ev.leader_username = username
        ev.ends_at = time.time() + ev.hold_duration_sec

        if ev.banner_message_id:
            try:
                await bot.edit_message_text(
                    chat_id=group_id,
                    message_id=ev.banner_message_id,
                    text=render_banner(ev),
                    reply_markup=owner_end_keyboard(ev.event_id),
                )
            except TelegramAPIError:
                pass

        if prev_leader:
            alert = (
                f"⏱ @{html.escape(prev_leader)} <b>lost the lead!</b>\\n\\n"
                f"@{html.escape(username)} has taken the top spot!\\n\\n"
                f"🏴 Event ends in: <b>{format_long(ev.hold_duration_sec)}</b>"
            )
        else:
            alert = (
                f"⏱ @{html.escape(username)} <b>took the first lead!</b>\\n\\n"
                f"🏴 Event ends in: <b>{format_long(ev.hold_duration_sec)}</b>"
            )
        try:
            await bot.send_message(chat_id=group_id, text=alert)
        except TelegramAPIError as exc:
            logger.warning("Failed to post lead alert in %s: %s", group_id, exc)

    async def process_finished(self, bot: Bot) -> None:
        now = time.time()
        finished = [ev for ev in self._events.values() if ev.active and now >= ev.ends_at]
        for ev in finished:
            ev.active = False
            self._events.pop(ev.group_id, None)
            if ev.leader_username:
                banner_done = (
                    "🏁 <b>Event ENDED!</b>\\n"
                    "──────────────────\\n"
                    f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\\n"
                    f"🏆 <b>Winner:</b> @{html.escape(ev.leader_username)}"
                )
                announce = (
                    "🏆 <b>Event Ended!</b>\\n\\n"
                    f"@{html.escape(ev.leader_username)} held the lead for "
                    f"<b>{format_short(ev.hold_duration_sec)}</b> and won "
                    f"<b>{html.escape(ev.prize)}</b>!"
                )
            else:
                banner_done = (
                    "🏁 <b>Event ENDED!</b>\\n"
                    "──────────────────\\n"
                    f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\\n"
                    "No winner (no messages sent)."
                )
                announce = (
                    f"🏁 <b>Event Ended!</b> No messages were received for "
                    f"<b>{html.escape(ev.prize)}</b>."
                )

            if ev.banner_message_id:
                try:
                    await bot.edit_message_text(
                        chat_id=ev.group_id,
                        message_id=ev.banner_message_id,
                        text=banner_done,
                        reply_markup=None,
                    )
                except TelegramAPIError:
                    pass
            try:
                await bot.send_message(chat_id=ev.group_id, text=announce)
            except TelegramAPIError as exc:
                logger.warning("Failed to announce giveaway winner in %s: %s", ev.group_id, exc)


giveaway_service = GiveawayService()
`,
  },
  {
    path: 'tg_guardian/modules/giveaway/daily_stars.py',
    language: 'python',
    category: 'Modules',
    summary: 'Telegram Stars vault helpers, gift preset resolution, and end-of-day top-chatter gift delivery via Bot API send_gift().',
    content: `from __future__ import annotations

import html
import logging
from datetime import datetime, timedelta, timezone
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import GroupSettings
from database.repositories import GuardianRepository

logger = logging.getLogger("elitemoderationbot.daily_stars")

MAX_GIFT_STARS = 100
MAX_DAILY_WINNERS = 20

GIFT_PRESETS: dict[str, tuple[str, int]] = {
    "heart": ("❤️ Heart (15⭐)", 15),
    "teddy": ("🧸 Teddy (15⭐)", 15),
    "giftbox": ("🎁 Gift Box (25⭐)", 25),
    "rose": ("🌹 Rose (25⭐)", 25),
    "cake": ("🎂 Cake (50⭐)", 50),
    "bouquet": ("💐 Bouquet (50⭐)", 50),
    "rocket": ("🚀 Rocket (50⭐)", 50),
    "champagne": ("🍾 Champagne (50⭐)", 50),
    "trophy": ("🏆 Trophy (100⭐)", 100),
    "ring": ("💍 Ring (100⭐)", 100),
    "diamond": ("💎 Diamond (100⭐)", 100),
}


def utc_day_key(dt: datetime | None = None) -> str:
    cur = dt if dt is not None else datetime.now(timezone.utc)
    return cur.strftime("%Y-%m-%d")


def resolve_gift_spec(raw: str) -> tuple[str | None, int, str | None, str | None]:
    """Returns (label, cost, explicit_gift_id, error_msg)."""
    token = raw.strip().lower()
    if token in GIFT_PRESETS:
        label, cost = GIFT_PRESETS[token]
        return label, cost, None, None
    if token.isdigit():
        val = int(token)
        if val <= 5000:
            if val < 1 or val > MAX_GIFT_STARS:
                return None, val, None, f"Gifts must cost between 1 and {MAX_GIFT_STARS} Stars."
            return f"{val}⭐ Star Gift", val, None, None
        return f"Gift #{token}", 15, token, None
    return f"{raw.strip() or 'Teddy'} (15⭐)", 15, None, None


async def pick_available_gift_id(
    bot: Bot, target_cost: int, explicit_gift_id: str | None = None
) -> str | None:
    if explicit_gift_id:
        return explicit_gift_id
    capped = min(target_cost, MAX_GIFT_STARS)
    try:
        catalog = await bot.get_available_gifts()
        gifts = [
            g for g in (getattr(catalog, "gifts", []) or [])
            if getattr(g, "star_count", 0) <= MAX_GIFT_STARS
        ]
        exact = [g for g in gifts if getattr(g, "star_count", 0) == capped]
        if exact:
            return str(exact[0].id)
        cheaper = sorted(
            [g for g in gifts if getattr(g, "star_count", 0) <= capped],
            key=lambda g: getattr(g, "star_count", 0),
            reverse=True,
        )
        if cheaper:
            return str(cheaper[0].id)
    except Exception as exc:
        logger.warning("Could not fetch available Telegram gifts: %s", exc)
    return None


async def deliver_daily_payout(
    bot: Bot,
    session: AsyncSession,
    cfg: GroupSettings,
    day_key: str,
) -> str:
    repo = GuardianRepository(session)
    limit = max(1, min(int(cfg.daily_top_n), MAX_DAILY_WINNERS))
    ranked = await repo.get_top_chatters(cfg.group_id, day_key, limit=limit)

    # Always stop after this 1-day run until the owner starts another via /startdaily
    cfg.daily_giveaway_enabled = False
    cfg.daily_last_payout_day = day_key
    await session.flush()

    if not ranked:
        return (
            "No eligible chatters recorded for this day.\\n"
            "🏁 <i>This 1-day giveaway has ended. Run /startdaily to host another.</i>"
        )

    cost = max(1, min(int(cfg.daily_gift_cost), MAX_GIFT_STARS))
    comment = (cfg.daily_gift_comment or "").strip()
    gift_id = await pick_available_gift_id(bot, cost, cfg.daily_gift_id)
    delivered: list[str] = []
    skipped = 0
    failed = 0

    for entry in ranked:
        if cfg.star_balance < cost:
            skipped += 1
            continue
        ok = False
        if gift_id:
            try:
                kwargs = {"user_id": entry.user_id, "gift_id": gift_id}
                if comment:
                    kwargs["text"] = comment
                await bot.send_gift(**kwargs)
                ok = True
            except TelegramAPIError as exc:
                failed += 1
                logger.warning("send_gift failed for user %s: %s", entry.user_id, exc)
                continue
        else:
            ok = True

        if ok:
            await repo.deduct_stars(cfg.group_id, cost)
            handle = f"@{html.escape(entry.username)}" if entry.username else html.escape(entry.first_name)
            delivered.append(
                f"{len(delivered) + 1}. {handle} ({entry.message_count} msgs) → <b>{html.escape(cfg.daily_gift_label)}</b>"
            )

    if not delivered:
        return (
            f"Could not deliver gifts (Balance: <b>{cfg.star_balance}⭐</b>, "
            f"needed <b>{cost}⭐</b> each, failed: {failed}).\\n"
            "🏁 <i>This 1-day giveaway has ended. Run /startdaily to host another.</i>"
        )

    comment_block = f"\\n\\n💬 <i>&quot;{html.escape(comment)}&quot;</i>" if comment else ""
    extra = ""
    if skipped or failed:
        extra = f"\\n\\n<i>Skipped (low balance): {skipped} · Failed deliveries: {failed}</i>"

    return (
        "🎁 <b>Daily Giveaway Delivered!</b>\\n"
        f"Top <b>{len(delivered)}</b> chatter(s) received <b>{html.escape(cfg.daily_gift_label)}</b>\\n\\n"
        + "\\n".join(delivered)
        + comment_block
        + f"\\n💰 Remaining vault: <b>{cfg.star_balance} Stars</b>{extra}\\n"
        + "🏁 <i>This 1-day giveaway has ended automatically. Run /startdaily to host another.</i>"
    )


async def process_due_daily_payouts(bot: Bot, session: AsyncSession) -> int:
    """Pays out scheduled 1-day giveaways once their scheduled UTC day finishes, then disables them."""
    today_key = utc_day_key(datetime.now(timezone.utc))
    stmt = select(GroupSettings).where(GroupSettings.daily_giveaway_enabled.is_(True))
    configs = list((await session.execute(stmt)).scalars().all())
    processed = 0

    for cfg in configs:
        marker = cfg.daily_last_payout_day or ""
        if marker.startswith("r:"):
            target_day = marker[2:]
            # Wait until the scheduled UTC day has ended
            if today_key <= target_day:
                continue
        else:
            # Legacy rows without r: marker: treat as finished rather than auto-rehosting
            cfg.daily_giveaway_enabled = False
            await session.flush()
            continue

        summary = await deliver_daily_payout(bot, session, cfg, target_day)
        try:
            await bot.send_message(chat_id=cfg.group_id, text=summary)
        except TelegramAPIError as exc:
            logger.warning("Failed sending daily giveaway announcement to %s: %s", cfg.group_id, exc)
        processed += 1

    return processed
`,
  },
];
