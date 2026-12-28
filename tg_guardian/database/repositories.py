from __future__ import annotations

from datetime import datetime, timedelta, timezone
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import (
    AdminLog,
    AllowedDomain,
    CaptchaSession,
    DailyChatCount,
    GiftAirdrop,
    GiftAirdropBroadcast,
    GiftAirdropClaim,
    Group,
    GroupSettings,
    ModerationAction,
    RaidEvent,
    StarPayment,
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

    async def count_users(self) -> int:
        res = await self.session.execute(select(func.count(User.user_id)))
        return int(res.scalar_one() or 0)

    async def list_recent_users(self, limit: int = 20) -> list[User]:
        stmt = (
            select(User)
            .where(User.is_bot.is_(False))
            .order_by(User.last_seen_at.desc())
            .limit(max(1, min(limit, 50)))
        )
        return list((await self.session.execute(stmt)).scalars().all())

    async def list_recent_moderation_logs(
        self, limit: int = 15
    ) -> list[tuple[ModerationAction, str | None]]:
        stmt = (
            select(ModerationAction, Group.title)
            .outerjoin(Group, ModerationAction.group_id == Group.group_id)
            .order_by(ModerationAction.created_at.desc(), ModerationAction.id.desc())
            .limit(max(1, min(limit, 40)))
        )
        rows = (await self.session.execute(stmt)).all()
        return [(action, title) for action, title in rows]

    async def record_star_payment(
        self,
        *,
        user_id: int,
        username: str | None,
        payment_type: str,
        subtotal_stars: int,
        fee_stars: int,
        total_stars: int,
        details: str = "",
        status: str = "paid",
        group_id: int | None = None,
        charge_id: str | None = None,
    ) -> StarPayment:
        if charge_id:
            existing = (
                await self.session.execute(
                    select(StarPayment).where(StarPayment.charge_id == charge_id)
                )
            ).scalar_one_or_none()
            if existing is not None:
                existing.status = status
                existing.details = details[:256]
                await self.session.flush()
                return existing
        entry = StarPayment(
            user_id=user_id,
            username=username[:64] if username else None,
            payment_type=payment_type[:24],
            group_id=group_id,
            subtotal_stars=max(0, int(subtotal_stars)),
            fee_stars=max(0, int(fee_stars)),
            total_stars=max(0, int(total_stars)),
            details=details[:256],
            status=status[:24],
            charge_id=charge_id[:128] if charge_id else None,
        )
        self.session.add(entry)
        await self.session.flush()
        return entry

    async def list_recent_payments(self, limit: int = 15) -> list[StarPayment]:
        stmt = (
            select(StarPayment)
            .order_by(StarPayment.created_at.desc(), StarPayment.id.desc())
            .limit(max(1, min(limit, 40)))
        )
        return list((await self.session.execute(stmt)).scalars().all())

    async def get_payment_totals(self) -> tuple[int, int, int, int]:
        """Returns (paid_count, total_stars_paid, total_fee_stars, refunded_count)."""
        stmt_paid = select(
            func.count(StarPayment.id),
            func.coalesce(func.sum(StarPayment.total_stars), 0),
            func.coalesce(func.sum(StarPayment.fee_stars), 0),
        ).where(StarPayment.status != "refunded")
        row = (await self.session.execute(stmt_paid)).one()
        stmt_ref = select(func.count(StarPayment.id)).where(
            StarPayment.status == "refunded"
        )
        ref_count = int((await self.session.execute(stmt_ref)).scalar_one() or 0)
        return int(row[0] or 0), int(row[1] or 0), int(row[2] or 0), ref_count

    async def create_gift_airdrop(
        self,
        *,
        code: str,
        creator_id: int,
        creator_username: str | None,
        gift_id: str | None,
        gift_label: str,
        gift_cost: int,
        comment: str,
        total_slots: int,
        subtotal_stars: int,
        fee_stars: int,
        total_stars: int,
        duration_sec: int = 300,
        ends_at: datetime | None = None,
        required_chat_id: int | None = None,
        required_chat_title: str | None = None,
        required_chat_url: str | None = None,
        charge_id: str | None = None,
    ) -> GiftAirdrop:
        now = datetime.now(timezone.utc)
        drop = GiftAirdrop(
            code=code[:32],
            creator_id=creator_id,
            creator_username=creator_username[:64] if creator_username else None,
            gift_id=gift_id[:64] if gift_id else None,
            gift_label=gift_label[:64],
            gift_cost=max(1, int(gift_cost)),
            comment=comment[:128],
            total_slots=max(1, int(total_slots)),
            claimed_slots=0,
            subtotal_stars=max(0, int(subtotal_stars)),
            fee_stars=max(0, int(fee_stars)),
            total_stars=max(0, int(total_stars)),
            is_active=True,
            duration_sec=max(60, int(duration_sec)),
            ends_at=ends_at,
            required_chat_id=required_chat_id,
            required_chat_title=required_chat_title[:255] if required_chat_title else None,
            required_chat_url=required_chat_url[:255] if required_chat_url else None,
            broadcast_sent=False,
            charge_id=charge_id[:128] if charge_id else None,
            created_at=now,
        )
        self.session.add(drop)
        await self.session.flush()
        return drop

    async def get_gift_airdrop_by_code(self, code: str) -> GiftAirdrop | None:
        clean = code.strip()
        if not clean:
            return None
        stmt = select(GiftAirdrop).where(GiftAirdrop.code == clean)
        return (await self.session.execute(stmt)).scalar_one_or_none()

    async def list_recent_airdrops(self, limit: int = 10) -> list[GiftAirdrop]:
        stmt = (
            select(GiftAirdrop)
            .order_by(GiftAirdrop.created_at.desc(), GiftAirdrop.id.desc())
            .limit(max(1, min(limit, 30)))
        )
        return list((await self.session.execute(stmt)).scalars().all())

    async def list_active_airdrops(self) -> list[GiftAirdrop]:
        stmt = (
            select(GiftAirdrop)
            .where(GiftAirdrop.is_active.is_(True))
            .order_by(GiftAirdrop.ends_at.asc(), GiftAirdrop.id.desc())
        )
        return list((await self.session.execute(stmt)).scalars().all())

    async def list_due_airdrops(self, now: datetime) -> list[GiftAirdrop]:
        stmt = (
            select(GiftAirdrop)
            .where(
                GiftAirdrop.is_active.is_(True),
                GiftAirdrop.ends_at.is_not(None),
                GiftAirdrop.ends_at <= now,
            )
            .order_by(GiftAirdrop.ends_at.asc())
        )
        return list((await self.session.execute(stmt)).scalars().all())

    async def close_airdrop_for_draw(self, airdrop_id: int) -> bool:
        """Atomically marks an active airdrop closed so a raffle draw runs strictly once."""
        res = await self.session.execute(
            update(GiftAirdrop)
            .where(
                GiftAirdrop.id == airdrop_id,
                GiftAirdrop.is_active.is_(True),
            )
            .values(is_active=False)
        )
        await self.session.flush()
        return (res.rowcount or 0) > 0

    async def set_airdrop_required_chat(
        self,
        airdrop_id: int,
        *,
        required_chat_id: int | None,
        required_chat_title: str | None = None,
        required_chat_url: str | None = None,
    ) -> None:
        drop = await self.session.get(GiftAirdrop, airdrop_id)
        if drop is None:
            return
        drop.required_chat_id = required_chat_id
        drop.required_chat_title = required_chat_title[:255] if required_chat_title else None
        drop.required_chat_url = required_chat_url[:255] if required_chat_url else None
        await self.session.flush()

    async def mark_airdrop_broadcast_sent(self, airdrop_id: int) -> bool:
        res = await self.session.execute(
            update(GiftAirdrop)
            .where(
                GiftAirdrop.id == airdrop_id,
                GiftAirdrop.broadcast_sent.is_(False),
            )
            .values(broadcast_sent=True)
        )
        await self.session.flush()
        return (res.rowcount or 0) > 0

    async def add_airdrop_broadcast_messages(
        self, airdrop_id: int, targets: list[tuple[int, int]]
    ) -> None:
        if not targets:
            return
        self.session.add_all(
            [
                GiftAirdropBroadcast(
                    airdrop_id=airdrop_id,
                    chat_id=int(cid),
                    message_id=int(mid),
                )
                for cid, mid in targets
            ]
        )
        await self.session.flush()

    async def list_airdrop_broadcast_messages(
        self, airdrop_id: int
    ) -> list[tuple[int, int]]:
        stmt = select(
            GiftAirdropBroadcast.chat_id, GiftAirdropBroadcast.message_id
        ).where(GiftAirdropBroadcast.airdrop_id == airdrop_id)
        rows = (await self.session.execute(stmt)).all()
        return [(int(cid), int(mid)) for cid, mid in rows]

    async def list_stale_ended_airdrop_broadcasts(
        self, ended_before: datetime
    ) -> dict[int, list[tuple[int, int]]]:
        """Returns {airdrop_id: [(chat_id, message_id), ...]} for ended airdrops whose cleanup was interrupted."""
        stmt = (
            select(
                GiftAirdropBroadcast.airdrop_id,
                GiftAirdropBroadcast.chat_id,
                GiftAirdropBroadcast.message_id,
            )
            .join(GiftAirdrop, GiftAirdrop.id == GiftAirdropBroadcast.airdrop_id)
            .where(
                GiftAirdrop.is_active.is_(False),
                GiftAirdrop.ends_at.is_not(None),
                GiftAirdrop.ends_at <= ended_before,
            )
        )
        grouped: dict[int, list[tuple[int, int]]] = {}
        for aid, cid, mid in (await self.session.execute(stmt)).all():
            grouped.setdefault(int(aid), []).append((int(cid), int(mid)))
        return grouped

    async def clear_airdrop_broadcast_messages(self, airdrop_id: int) -> None:
        await self.session.execute(
            delete(GiftAirdropBroadcast).where(
                GiftAirdropBroadcast.airdrop_id == airdrop_id
            )
        )
        await self.session.flush()

    async def mark_airdrop_winners(
        self, airdrop_id: int, winner_user_ids: list[int]
    ) -> None:
        if not winner_user_ids:
            return
        await self.session.execute(
            update(GiftAirdropClaim)
            .where(
                GiftAirdropClaim.airdrop_id == airdrop_id,
                GiftAirdropClaim.user_id.in_(winner_user_ids),
            )
            .values(is_winner=True)
        )
        await self.session.flush()

    async def count_recent_airdrop_broadcasts(self, since: datetime) -> int:
        stmt = select(func.count(GiftAirdrop.id)).where(
            GiftAirdrop.broadcast_sent.is_(True),
            GiftAirdrop.created_at >= since,
        )
        return int((await self.session.execute(stmt)).scalar_one() or 0)

    async def set_user_airdrop_alerts_muted(self, user_id: int, muted: bool) -> None:
        await self.session.execute(
            update(User)
            .where(User.user_id == user_id)
            .values(airdrop_alerts_muted=bool(muted))
        )
        await self.session.flush()

    async def list_broadcast_user_ids(
        self,
        exclude_user_id: int | None = None,
        limit: int = 5000,
        respect_mute: bool = True,
    ) -> list[int]:
        stmt = select(User.user_id).where(User.is_bot.is_(False))
        if respect_mute:
            stmt = stmt.where(User.airdrop_alerts_muted.is_(False))
        if exclude_user_id is not None:
            stmt = stmt.where(User.user_id != exclude_user_id)
        stmt = stmt.order_by(User.last_seen_at.desc()).limit(max(1, min(limit, 10000)))
        return [int(uid) for uid in (await self.session.execute(stmt)).scalars().all()]

    async def list_active_daily_giveaways(self) -> list[tuple[Group, GroupSettings]]:
        stmt = (
            select(Group, GroupSettings)
            .join(GroupSettings, Group.group_id == GroupSettings.group_id)
            .where(GroupSettings.daily_giveaway_enabled.is_(True))
            .order_by(Group.title.asc())
        )
        return list((await self.session.execute(stmt)).all())

    async def set_airdrop_card_target(
        self,
        airdrop_id: int,
        *,
        card_chat_id: int | None = None,
        card_message_id: int | None = None,
        inline_message_id: str | None = None,
    ) -> None:
        drop = await self.session.get(GiftAirdrop, airdrop_id)
        if drop is None:
            return
        if card_chat_id is not None and card_message_id is not None:
            drop.card_chat_id = card_chat_id
            drop.card_message_id = card_message_id
        if inline_message_id is not None:
            drop.inline_message_id = inline_message_id[:128]
        await self.session.flush()

    async def list_airdrop_claims(self, airdrop_id: int) -> list[GiftAirdropClaim]:
        stmt = (
            select(GiftAirdropClaim)
            .where(GiftAirdropClaim.airdrop_id == airdrop_id)
            .order_by(GiftAirdropClaim.claimed_at.asc(), GiftAirdropClaim.id.asc())
        )
        return list((await self.session.execute(stmt)).scalars().all())

    async def get_airdrop_claim(
        self, airdrop_id: int, user_id: int
    ) -> GiftAirdropClaim | None:
        stmt = select(GiftAirdropClaim).where(
            GiftAirdropClaim.airdrop_id == airdrop_id,
            GiftAirdropClaim.user_id == user_id,
        )
        return (await self.session.execute(stmt)).scalar_one_or_none()

    async def enter_airdrop_raffle(
        self,
        airdrop_id: int,
        user_id: int,
        username: str | None = None,
        first_name: str | None = None,
    ) -> tuple[str, int]:
        """Records 1 raffle entry per user atomically. Returns (status, total_entries)."""
        drop = await self.session.get(GiftAirdrop, airdrop_id, populate_existing=True)
        if drop is None:
            return "not_found", 0
        if not drop.is_active:
            return "ended", int(drop.claimed_slots)
        existing = await self.get_airdrop_claim(airdrop_id, user_id)
        if existing is not None:
            return "already_entered", int(drop.claimed_slots)

        try:
            async with self.session.begin_nested():
                self.session.add(
                    GiftAirdropClaim(
                        airdrop_id=airdrop_id,
                        user_id=user_id,
                        username=username[:64] if username else None,
                        first_name=first_name[:64] if first_name else None,
                        is_winner=False,
                    )
                )
                await self.session.flush()
        except IntegrityError:
            drop = await self.session.get(GiftAirdrop, airdrop_id, populate_existing=True)
            return "already_entered", int(drop.claimed_slots) if drop else 0

        await self.session.execute(
            update(GiftAirdrop)
            .where(GiftAirdrop.id == airdrop_id)
            .values(claimed_slots=GiftAirdrop.claimed_slots + 1)
        )
        await self.session.flush()
        drop = await self.session.get(GiftAirdrop, airdrop_id, populate_existing=True)
        return "ok", int(drop.claimed_slots) if drop else 0

    async def try_claim_airdrop_slot(
        self,
        airdrop_id: int,
        user_id: int,
        username: str | None = None,
        first_name: str | None = None,
    ) -> tuple[str, int, int]:
        """Atomically reserves one airdrop slot. Returns (status, claimed_slots, total_slots)."""
        drop = await self.session.get(GiftAirdrop, airdrop_id, populate_existing=True)
        if drop is None:
            return "not_found", 0, 0
        existing = (
            await self.session.execute(
                select(GiftAirdropClaim).where(
                    GiftAirdropClaim.airdrop_id == airdrop_id,
                    GiftAirdropClaim.user_id == user_id,
                )
            )
        ).scalar_one_or_none()
        if existing is not None:
            return "already_claimed", int(drop.claimed_slots), int(drop.total_slots)

        res = await self.session.execute(
            update(GiftAirdrop)
            .where(
                GiftAirdrop.id == airdrop_id,
                GiftAirdrop.is_active.is_(True),
                GiftAirdrop.claimed_slots < GiftAirdrop.total_slots,
            )
            .values(claimed_slots=GiftAirdrop.claimed_slots + 1)
        )
        if (res.rowcount or 0) == 0:
            drop = await self.session.get(GiftAirdrop, airdrop_id, populate_existing=True)
            return (
                "ended",
                int(drop.claimed_slots) if drop else 0,
                int(drop.total_slots) if drop else 0,
            )

        try:
            async with self.session.begin_nested():
                self.session.add(
                    GiftAirdropClaim(
                        airdrop_id=airdrop_id,
                        user_id=user_id,
                        username=username[:64] if username else None,
                        first_name=first_name[:64] if first_name else None,
                    )
                )
                await self.session.flush()
        except IntegrityError:
            await self.session.execute(
                update(GiftAirdrop)
                .where(
                    GiftAirdrop.id == airdrop_id,
                    GiftAirdrop.claimed_slots > 0,
                )
                .values(claimed_slots=GiftAirdrop.claimed_slots - 1)
            )
            drop = await self.session.get(GiftAirdrop, airdrop_id, populate_existing=True)
            return (
                "already_claimed",
                int(drop.claimed_slots) if drop else 0,
                int(drop.total_slots) if drop else 0,
            )

        drop = await self.session.get(GiftAirdrop, airdrop_id, populate_existing=True)
        if drop and drop.claimed_slots >= drop.total_slots:
            drop.is_active = False
            await self.session.flush()
        return (
            "ok",
            int(drop.claimed_slots) if drop else 0,
            int(drop.total_slots) if drop else 0,
        )

    async def rollback_airdrop_claim(self, airdrop_id: int, user_id: int) -> None:
        del_res = await self.session.execute(
            delete(GiftAirdropClaim).where(
                GiftAirdropClaim.airdrop_id == airdrop_id,
                GiftAirdropClaim.user_id == user_id,
            )
        )
        if (del_res.rowcount or 0) > 0:
            await self.session.execute(
                update(GiftAirdrop)
                .where(
                    GiftAirdrop.id == airdrop_id,
                    GiftAirdrop.claimed_slots > 0,
                )
                .values(
                    claimed_slots=GiftAirdrop.claimed_slots - 1,
                    is_active=True,
                )
            )
            await self.session.flush()

