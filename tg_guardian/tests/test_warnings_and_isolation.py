from __future__ import annotations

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
