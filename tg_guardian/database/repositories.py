from __future__ import annotations

from datetime import datetime, timedelta, timezone
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import (
    AdminLog,
    AllowedDomain,
    CaptchaSession,
    DailyChatCount,
    Group,
    GroupSettings,
    ModerationAction,
    RaidEvent,
    User,
    Warning,
    WordFilter,
)


class GuardianRepository:
    """All queries are parameterized via SQLAlchemy and scoped by group_id."""

    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    def _upsert_stmt(self, model: type[object]):
        bind = self.session.get_bind()
        dialect_name = bind.dialect.name if bind is not None else "sqlite"
        if dialect_name == "postgresql":
            return pg_insert(model)
        return sqlite_insert(model)

    async def upsert_user(
        self,
        user_id: int,
        first_name: str,
        username: str | None = None,
        last_name: str | None = None,
        is_bot: bool = False,
    ) -> None:
        now = datetime.now(timezone.utc)
        stmt = self._upsert_stmt(User).values(
            user_id=user_id,
            username=username[:64] if username else None,
            first_name=first_name[:128],
            last_name=last_name[:128] if last_name else None,
            is_bot=is_bot,
            first_seen_at=now,
            last_seen_at=now,
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=[User.user_id],
            set_={
                "username": stmt.excluded.username,
                "first_name": stmt.excluded.first_name,
                "last_name": stmt.excluded.last_name,
                "last_seen_at": now,
            },
        )
        await self.session.execute(stmt)

    async def get_user_by_id(self, user_id: int) -> User | None:
        return await self.session.get(User, user_id, populate_existing=True)

    async def find_user_by_username(self, username: str) -> User | None:
        clean = username.strip().lstrip("@").lower()
        if not clean:
            return None
        stmt = (
            select(User)
            .where(func.lower(User.username) == clean)
            .order_by(User.last_seen_at.desc())
            .limit(1)
        )
        return (await self.session.execute(stmt)).scalar_one_or_none()

    async def list_groups_with_settings(self) -> list[tuple[Group, GroupSettings]]:
        stmt = (
            select(Group, GroupSettings)
            .join(GroupSettings, Group.group_id == GroupSettings.group_id)
            .where(Group.is_active.is_(True))
            .order_by(Group.joined_at.desc())
        )
        rows = (await self.session.execute(stmt)).all()
        return [(group, settings) for group, settings in rows]

    async def get_group_with_settings(
        self, group_id: int
    ) -> tuple[Group, GroupSettings] | None:
        stmt = (
            select(Group, GroupSettings)
            .join(GroupSettings, Group.group_id == GroupSettings.group_id)
            .where(Group.group_id == group_id)
        )
        row = (await self.session.execute(stmt)).first()
        return (row[0], row[1]) if row else None

    async def get_or_create_group_settings(
        self,
        group_id: int,
        title: str,
        username: str | None = None,
        *,
        sync_username: bool = False,
    ) -> GroupSettings:
        now = datetime.now(timezone.utc)
        clean_username = username[:64] if username else None
        grp_stmt = self._upsert_stmt(Group).values(
            group_id=group_id,
            title=title[:255],
            username=clean_username,
            is_active=True,
            joined_at=now,
        )
        update_fields: dict[str, object] = {
            "title": grp_stmt.excluded.title,
            "is_active": True,
        }
        if sync_username:
            update_fields["username"] = grp_stmt.excluded.username
        else:
            update_fields["username"] = func.coalesce(
                grp_stmt.excluded.username, Group.username
            )
        grp_stmt = grp_stmt.on_conflict_do_update(
            index_elements=[Group.group_id],
            set_=update_fields,
        )
        await self.session.execute(grp_stmt)

        gs_stmt = self._upsert_stmt(GroupSettings).values(
            group_id=group_id,
            updated_at=now,
        )
        gs_stmt = gs_stmt.on_conflict_do_nothing(
            index_elements=[GroupSettings.group_id]
        )
        await self.session.execute(gs_stmt)

        settings = await self.session.get(
            GroupSettings, group_id, populate_existing=True
        )
        assert settings is not None
        return settings

    async def set_group_active(self, group_id: int, is_active: bool) -> None:
        group = await self.session.get(Group, group_id)
        if group is not None and group.is_active != is_active:
            group.is_active = is_active
            await self.session.flush()

    async def update_setting(
        self, group_id: int, admin_id: int, key: str, value: object
    ) -> GroupSettings:
        settings = await self.session.get(GroupSettings, group_id)
        if settings is None:
            raise ValueError(f"Group {group_id} is not registered")
        if not hasattr(settings, key):
            raise ValueError(f"Unknown setting key: {key}")

        old_value = getattr(settings, key)
        setattr(settings, key, value)
        self.session.add(
            AdminLog(
                group_id=group_id,
                admin_user_id=admin_id,
                setting_key=key,
                old_value=str(old_value) if old_value is not None else None,
                new_value=str(value) if value is not None else None,
            )
        )
        await self.session.flush()
        return settings

    async def add_warning(
        self,
        group_id: int,
        user_id: int,
        issued_by: int,
        reason: str,
        expiry_hours: int,
    ) -> tuple[Warning, int]:
        expires_at = datetime.now(timezone.utc) + timedelta(hours=expiry_hours)
        warn = Warning(
            group_id=group_id,
            user_id=user_id,
            issued_by=issued_by,
            reason=reason[:512],
            is_active=True,
            expires_at=expires_at,
        )
        self.session.add(warn)
        await self.session.flush()
        count = await self.count_active_warnings(group_id, user_id)
        return warn, count

    async def count_active_warnings(self, group_id: int, user_id: int) -> int:
        now = datetime.now(timezone.utc)
        stmt = select(func.count(Warning.id)).where(
            Warning.group_id == group_id,
            Warning.user_id == user_id,
            Warning.is_active.is_(True),
            Warning.expires_at > now,
        )
        result = await self.session.execute(stmt)
        return int(result.scalar_one() or 0)

    async def list_active_warnings(self, group_id: int, user_id: int) -> list[Warning]:
        now = datetime.now(timezone.utc)
        stmt = (
            select(Warning)
            .where(
                Warning.group_id == group_id,
                Warning.user_id == user_id,
                Warning.is_active.is_(True),
                Warning.expires_at > now,
            )
            .order_by(Warning.created_at.asc())
        )
        result = await self.session.execute(stmt)
        return list(result.scalars().all())

    async def reset_warnings(self, group_id: int, user_id: int) -> int:
        stmt = (
            update(Warning)
            .where(
                Warning.group_id == group_id,
                Warning.user_id == user_id,
                Warning.is_active.is_(True),
            )
            .values(is_active=False)
        )
        result = await self.session.execute(stmt)
        return int(result.rowcount or 0)

    async def deactivate_warning(self, group_id: int, warning_id: int) -> bool:
        stmt = (
            update(Warning)
            .where(
                Warning.group_id == group_id,
                Warning.id == warning_id,
                Warning.is_active.is_(True),
            )
            .values(is_active=False)
        )
        result = await self.session.execute(stmt)
        return (result.rowcount or 0) > 0

    async def list_word_filters(self, group_id: int) -> list[WordFilter]:
        stmt = (
            select(WordFilter)
            .where(WordFilter.group_id == group_id)
            .order_by(WordFilter.pattern.asc())
        )
        return list((await self.session.execute(stmt)).scalars().all())

    async def add_word_filter(
        self, group_id: int, pattern: str, action: str, added_by: int
    ) -> WordFilter:
        normalized = pattern.strip().lower()[:128]
        now = datetime.now(timezone.utc)
        stmt = self._upsert_stmt(WordFilter).values(
            group_id=group_id,
            pattern=normalized,
            action=action,
            added_by=added_by,
            created_at=now,
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=[WordFilter.group_id, WordFilter.pattern],
            set_={"action": action},
        )
        await self.session.execute(stmt)
        res = await self.session.execute(
            select(WordFilter)
            .where(WordFilter.group_id == group_id, WordFilter.pattern == normalized)
            .execution_options(populate_existing=True)
        )
        return res.scalar_one()

    async def remove_word_filter(self, group_id: int, pattern: str) -> bool:
        result = await self.session.execute(
            delete(WordFilter).where(
                WordFilter.group_id == group_id,
                WordFilter.pattern == pattern.strip().lower(),
            )
        )
        return (result.rowcount or 0) > 0

    async def list_allowed_domains(self, group_id: int) -> list[str]:
        stmt = (
            select(AllowedDomain.domain)
            .where(AllowedDomain.group_id == group_id)
            .order_by(AllowedDomain.domain.asc())
        )
        return list((await self.session.execute(stmt)).scalars().all())

    async def add_allowed_domain(self, group_id: int, domain: str, added_by: int) -> None:
        normalized = domain.strip().lower().lstrip(".")[:253]
        now = datetime.now(timezone.utc)
        stmt = self._upsert_stmt(AllowedDomain).values(
            group_id=group_id,
            domain=normalized,
            added_by=added_by,
            created_at=now,
        )
        stmt = stmt.on_conflict_do_nothing(
            index_elements=[AllowedDomain.group_id, AllowedDomain.domain]
        )
        await self.session.execute(stmt)

    async def remove_allowed_domain(self, group_id: int, domain: str) -> bool:
        normalized = domain.strip().lower().lstrip(".")
        result = await self.session.execute(
            delete(AllowedDomain).where(
                AllowedDomain.group_id == group_id,
                AllowedDomain.domain == normalized,
            )
        )
        return (result.rowcount or 0) > 0

    async def record_moderation_action(
        self,
        group_id: int,
        target_user_id: int,
        admin_user_id: int,
        action: str,
        reason: str,
        module: str = "manual",
        duration_sec: int | None = None,
    ) -> ModerationAction:
        entry = ModerationAction(
            group_id=group_id,
            target_user_id=target_user_id,
            admin_user_id=admin_user_id,
            action=action,
            reason=reason[:512],
            module=module,
            duration_sec=duration_sec,
        )
        self.session.add(entry)
        await self.session.flush()
        return entry

    async def record_raid_event(
        self,
        group_id: int,
        join_count: int,
        window_sec: int,
        lockdown_until: datetime,
        triggered_captcha: bool,
    ) -> RaidEvent:
        event = RaidEvent(
            group_id=group_id,
            join_count=join_count,
            window_sec=window_sec,
            lockdown_until=lockdown_until,
            triggered_captcha=triggered_captcha,
        )
        self.session.add(event)
        await self.session.flush()
        return event

    async def create_captcha_session(
        self,
        group_id: int,
        user_id: int,
        token: str,
        timeout_sec: int,
        prompt_message_id: int | None = None,
    ) -> CaptchaSession:
        await self.session.execute(
            update(CaptchaSession)
            .where(
                CaptchaSession.group_id == group_id,
                CaptchaSession.user_id == user_id,
                CaptchaSession.status == "pending",
            )
            .values(status="superseded")
        )
        expires_at = datetime.now(timezone.utc) + timedelta(seconds=timeout_sec)
        session = CaptchaSession(
            group_id=group_id,
            user_id=user_id,
            token=token,
            prompt_message_id=prompt_message_id,
            status="pending",
            expires_at=expires_at,
        )
        self.session.add(session)
        await self.session.flush()
        return session

    async def add_stars(self, group_id: int, amount: int) -> int:
        delta = max(0, int(amount))
        res = await self.session.execute(
            update(GroupSettings)
            .where(GroupSettings.group_id == group_id)
            .values(star_balance=GroupSettings.star_balance + delta)
        )
        if (res.rowcount or 0) == 0:
            raise ValueError(f"Group {group_id} is not registered")
        settings = await self.session.get(
            GroupSettings, group_id, populate_existing=True
        )
        assert settings is not None
        return int(settings.star_balance or 0)

    async def deduct_stars(self, group_id: int, amount: int) -> bool:
        cost = int(amount)
        if cost <= 0:
            return False
        res = await self.session.execute(
            update(GroupSettings)
            .where(
                GroupSettings.group_id == group_id,
                GroupSettings.star_balance >= cost,
            )
            .values(star_balance=GroupSettings.star_balance - cost)
        )
        if (res.rowcount or 0) == 0:
            return False
        await self.session.get(GroupSettings, group_id, populate_existing=True)
        return True

    async def increment_daily_chat(
        self,
        group_id: int,
        day_key: str,
        user_id: int,
        username: str | None,
        first_name: str,
    ) -> None:
        stmt = self._upsert_stmt(DailyChatCount).values(
            group_id=group_id,
            day_key=day_key,
            user_id=user_id,
            username=username[:64] if username else None,
            first_name=first_name[:128],
            message_count=1,
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=[
                DailyChatCount.group_id,
                DailyChatCount.day_key,
                DailyChatCount.user_id,
            ],
            set_={
                "message_count": DailyChatCount.message_count + 1,
                "username": stmt.excluded.username,
                "first_name": stmt.excluded.first_name,
            },
        )
        await self.session.execute(stmt)

    async def get_top_chatters(
        self, group_id: int, day_key: str, limit: int = 10
    ) -> list[DailyChatCount]:
        stmt = (
            select(DailyChatCount)
            .where(
                DailyChatCount.group_id == group_id,
                DailyChatCount.day_key == day_key,
            )
            .order_by(DailyChatCount.message_count.desc(), DailyChatCount.id.asc())
            .limit(max(1, min(limit, 20)))
        )
        return list((await self.session.execute(stmt)).scalars().all())
