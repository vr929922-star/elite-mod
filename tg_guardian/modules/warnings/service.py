from __future__ import annotations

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
    warning_id: int | None = None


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
        warn, active_count = await repo.add_warning(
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
            warning_id=warn.id,
        )

    async def purge_expired_warnings(self, session: AsyncSession) -> int:
        now = datetime.now(timezone.utc)
        res = await session.execute(
            update(Warning)
            .where(Warning.is_active.is_(True), Warning.expires_at <= now)
            .values(is_active=False)
        )
        return int(res.rowcount or 0)
