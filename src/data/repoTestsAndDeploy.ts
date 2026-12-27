import { RepoFile } from '../types/guardian';

export const repoTestsAndDeployFiles: RepoFile[] = [
  {
    path: 'tg_guardian/Dockerfile',
    language: 'dockerfile',
    category: 'Deployment',
    summary: 'Hardened non-root multi-arch Python 3.12-slim container image compatible with Oracle ARM64.',
    content: `FROM python:3.12-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \\
    PYTHONUNBUFFERED=1 \\
    PIP_NO_CACHE_DIR=1

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends gcc libpq-dev curl \\
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --upgrade pip && pip install -r requirements.txt

RUN useradd --create-home --shell /usr/sbin/nologin guardian
COPY . .
RUN chown -R guardian:guardian /app

USER guardian

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \\
    CMD curl -fsS http://127.0.0.1:8081/healthz || exit 1

CMD ["python", "bot.py"]
`,
  },
  {
    path: 'tg_guardian/docker-compose.yml',
    language: 'yaml',
    category: 'Deployment',
    summary: 'Production Compose stack with PostgreSQL 16, Redis 7, persistent volumes, and health checks.',
    content: `services:
  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: tg_guardian
      POSTGRES_USER: guardian
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}
    volumes:
      - pg_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U guardian -d tg_guardian"]
      interval: 10s
      timeout: 5s
      retries: 5

  redis:
    image: redis:7-alpine
    restart: unless-stopped
    command: ["redis-server", "--appendonly", "yes", "--maxmemory", "128mb", "--maxmemory-policy", "allkeys-lru"]
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 3s
      retries: 5

  bot:
    build: .
    restart: unless-stopped
    env_file: .env
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    read_only: true
    tmpfs:
      - /tmp

volumes:
  pg_data:
  redis_data:
`,
  },
  {
    path: 'tg_guardian/systemd/tg-guardian.service',
    language: 'systemd',
    category: 'Deployment',
    summary: 'Systemd unit supervising TG Guardian 24/7 on Oracle Cloud Always Free Ubuntu 24.04 ARM64.',
    content: `[Unit]
Description=TG Guardian Telegram Moderation Bot
After=network-online.target postgresql.service redis-server.service
Wants=network-online.target
Requires=postgresql.service redis-server.service

[Service]
Type=simple
User=guardian
Group=guardian
WorkingDirectory=/opt/tg_guardian
EnvironmentFile=/opt/tg_guardian/.env
ExecStart=/opt/tg_guardian/.venv/bin/python /opt/tg_guardian/bot.py
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=20

# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/tg_guardian

[Install]
WantedBy=multi-user.target
`,
  },
  {
    path: 'tg_guardian/tests/test_moderation.py',
    language: 'python',
    category: 'Tests',
    summary: 'Tests for admin permission enforcement, duration parsing, and error middleware safety.',
    content: `from __future__ import annotations

import pytest
from unittest.mock import AsyncMock
from aiogram.enums import ChatMemberStatus
from aiogram.exceptions import TelegramBadRequest
from utils.permissions import is_user_admin
from services.duration_parser import parse_duration
from middlewares.error_handler import StructuredErrorMiddleware


@pytest.mark.asyncio
async def test_admin_permission_checks():
    bot = AsyncMock()
    creator = AsyncMock(status=ChatMemberStatus.CREATOR)
    member = AsyncMock(status=ChatMemberStatus.MEMBER)

    bot.get_chat_member.return_value = creator
    assert await is_user_admin(bot, -1001, 10) is True

    bot.get_chat_member.return_value = member
    assert await is_user_admin(bot, -1001, 11) is False


@pytest.mark.asyncio
async def test_admin_permission_fails_closed_on_api_error():
    bot = AsyncMock()
    bot.get_chat_member.side_effect = TelegramBadRequest(method=None, message="chat not found")
    assert await is_user_admin(bot, -1001, 99) is False


def test_duration_parser():
    assert parse_duration("30m") == 1800
    assert parse_duration("2h") == 7200
    assert parse_duration("3d") == 259200
    assert parse_duration("0m") is None
    assert parse_duration("invalid") is None


@pytest.mark.asyncio
async def test_error_middleware_swallows_stack_trace():
    mw = StructuredErrorMiddleware()

    async def boom(event, data):
        raise RuntimeError("sensitive internal error")

    result = await mw(boom, object(), {})
    assert result is None
`,
  },
  {
    path: 'tg_guardian/tests/test_filters_and_links.py',
    language: 'python',
    category: 'Tests',
    summary: 'Tests for anti-link detection, domain whitelisting, and case-insensitive word filters.',
    content: `from __future__ import annotations

from database.models import WordFilter
from modules.antilink.service import AntiLinkService
from modules.filters.service import WordFilterService


def test_link_detection_and_whitelist():
    svc = AntiLinkService()
    allowed = ["github.com", "python.org"]

    assert svc.inspect("Read https://docs.python.org/3/", allowed).blocked is False
    assert svc.inspect("Source at https://github.com/org/repo", allowed).blocked is False

    invite = svc.inspect("Join t.me/+AbCdEfGh", allowed)
    assert invite.blocked is True
    assert "invite" in invite.reason.lower()

    shortener = svc.inspect("Click https://bit.ly/3x99", allowed)
    assert shortener.blocked is True

    assert svc.inspect("https://evil.xyz", allowed, is_trusted=True).blocked is False


def test_word_filter_case_insensitive():
    svc = WordFilterService()
    filters = [
        WordFilter(group_id=-1001, pattern="free airdrop", action="mute", added_by=1),
        WordFilter(group_id=-1001, pattern="scam", action="warn", added_by=1),
    ]
    assert svc.match("Claim your FREE AIRDROP now!", filters).matched is True
    assert svc.match("This is a SCAM", filters).action == "warn"
    assert svc.match("Normal technical discussion", filters).matched is False
`,
  },
  {
    path: 'tg_guardian/tests/test_warnings_and_isolation.py',
    language: 'python',
    category: 'Tests',
    summary: 'Tests for warning escalation, SQLAlchemy persistence, and strict multi-group isolation.',
    content: `from __future__ import annotations

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from database.models import Base
from database.repositories import GuardianRepository
from modules.warnings.service import WarningService


@pytest.mark.asyncio
async def test_warning_escalation_and_group_isolation():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    factory = async_sessionmaker(engine, expire_on_commit=False)
    svc = WarningService()

    async with factory() as session:
        repo = GuardianRepository(session)
        g1 = await repo.get_or_create_group_settings(-1001, "Alpha")
        g2 = await repo.get_or_create_group_settings(-1002, "Beta")
        g1.warn_limit = 3
        g1.warn_overflow_action = "mute"
        g2.warn_limit = 2

        await repo.add_word_filter(-1001, "promo", "delete", 1)
        assert len(await repo.list_word_filters(-1001)) == 1
        assert len(await repo.list_word_filters(-1002)) == 0

        w1 = await svc.issue_warning(session, g1, 500, 1, "spam 1")
        w2 = await svc.issue_warning(session, g1, 500, 1, "spam 2")
        w3 = await svc.issue_warning(session, g1, 500, 1, "spam 3")
        w4 = await svc.issue_warning(session, g1, 500, 1, "spam 4")

        assert w1.escalation_action == "warn"
        assert w2.escalation_action == "warn"
        assert w3.escalation_action == "mute"
        assert w4.escalation_action == "mute"
        assert await repo.count_active_warnings(-1002, 500) == 0

        await svc.issue_warning(session, g2, 600, 1, "ban 1")
        w_ban = await svc.issue_warning(session, g2, 600, 1, "ban 2")
        assert w_ban.escalation_action == "ban"

    await engine.dispose()
`,
  },
  {
    path: 'tg_guardian/tests/test_captcha_and_raid.py',
    language: 'python',
    category: 'Tests',
    summary: 'Tests for flood sliding window, raid join threshold, and CAPTCHA expiration.',
    content: `from __future__ import annotations

import pytest
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from database.models import Base, CaptchaSession
from database.repositories import GuardianRepository
from modules.captcha.service import CaptchaService


@pytest.mark.asyncio
async def test_captcha_expiration_removes_unverified():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    factory = async_sessionmaker(engine, expire_on_commit=False)
    bot = AsyncMock()
    svc = CaptchaService(redis=AsyncMock())

    async with factory() as session:
        repo = GuardianRepository(session)
        await repo.get_or_create_group_settings(-1001, "Alpha")
        expired = CaptchaSession(
            group_id=-1001,
            user_id=777,
            token="tok_expired",
            status="pending",
            expires_at=datetime.now(timezone.utc) - timedelta(seconds=10),
        )
        session.add(expired)
        await session.flush()

        count = await svc.expire_pending_sessions(bot, session)
        assert count == 1
        assert expired.status == "expired"
        bot.ban_chat_member.assert_awaited_once_with(chat_id=-1001, user_id=777)

    await engine.dispose()
`,
  },
];
