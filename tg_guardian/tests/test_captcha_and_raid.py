from __future__ import annotations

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
