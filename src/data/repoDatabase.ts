import { RepoFile } from '../types/guardian';

export const repoDatabaseFiles: RepoFile[] = [
  {
    path: 'tg_guardian/database/models.py',
    language: 'python',
    category: 'Database',
    summary: 'Async SQLAlchemy 2 ORM models with indexes covering all 10 required TG Guardian tables.',
    content: `from __future__ import annotations

from datetime import datetime, timezone
from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Base(DeclarativeBase):
    pass


PKInt = BigInteger().with_variant(Integer, "sqlite")


class User(Base):
    __tablename__ = "users"

    user_id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    username: Mapped[str | None] = mapped_column(String(64), index=True)
    first_name: Mapped[str] = mapped_column(String(128), nullable=False)
    last_name: Mapped[str | None] = mapped_column(String(128))
    is_bot: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    airdrop_alerts_muted: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    first_seen_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    last_seen_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=utcnow, nullable=False
    )


class Group(Base):
    __tablename__ = "groups"

    group_id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    username: Mapped[str | None] = mapped_column(String(64), index=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    joined_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    settings: Mapped[GroupSettings] = relationship(
        back_populates="group", uselist=False, cascade="all, delete-orphan"
    )


class GroupSettings(Base):
    __tablename__ = "group_settings"

    group_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("groups.group_id", ondelete="CASCADE"), primary_key=True
    )
    log_channel_id: Mapped[int | None] = mapped_column(BigInteger, index=True)

    # Anti-Link
    antilink_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    antilink_action: Mapped[str] = mapped_column(String(16), default="delete", nullable=False)

    # Anti-Spam
    antispam_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    antispam_repeat_threshold: Mapped[int] = mapped_column(Integer, default=3, nullable=False)
    antispam_max_mentions: Mapped[int] = mapped_column(Integer, default=5, nullable=False)
    antispam_action: Mapped[str] = mapped_column(String(16), default="mute", nullable=False)

    # Anti-Flood
    antiflood_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    antiflood_limit: Mapped[int] = mapped_column(Integer, default=5, nullable=False)
    antiflood_window_sec: Mapped[int] = mapped_column(Integer, default=5, nullable=False)
    antiflood_action: Mapped[str] = mapped_column(String(16), default="mute", nullable=False)

    # Anti-Raid & Lock
    antiraid_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    antiraid_join_threshold: Mapped[int] = mapped_column(Integer, default=8, nullable=False)
    antiraid_window_sec: Mapped[int] = mapped_column(Integer, default=10, nullable=False)
    antiraid_lockdown_minutes: Mapped[int] = mapped_column(Integer, default=15, nullable=False)
    antiraid_enable_captcha: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    lockdown_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    chat_locked: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    locked_types: Mapped[str] = mapped_column(String(255), default="", nullable=False)

    # CAPTCHA
    captcha_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    captcha_timeout_sec: Mapped[int] = mapped_column(Integer, default=120, nullable=False)

    # English-Only & Summary
    english_only_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    summary_cooldown_sec: Mapped[int] = mapped_column(Integer, default=60, nullable=False)

    # Warnings & Punishments
    warn_limit: Mapped[int] = mapped_column(Integer, default=3, nullable=False)
    warn_expiry_hours: Mapped[int] = mapped_column(Integer, default=168, nullable=False)
    warn_overflow_action: Mapped[str] = mapped_column(String(16), default="ban", nullable=False)
    default_mute_minutes: Mapped[int] = mapped_column(Integer, default=60, nullable=False)

    # Star Vault & Daily Top-Chatter Gift Giveaway (Group Owner Only)
    star_balance: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    daily_giveaway_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    daily_top_n: Mapped[int] = mapped_column(Integer, default=5, nullable=False)
    daily_gift_label: Mapped[str] = mapped_column(String(64), default="Teddy Bear (15⭐)", nullable=False)
    daily_gift_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    daily_gift_cost: Mapped[int] = mapped_column(Integer, default=15, nullable=False)
    daily_gift_comment: Mapped[str] = mapped_column(
        String(256), default="", nullable=False
    )
    daily_last_payout_day: Mapped[str | None] = mapped_column(String(16), nullable=True)

    # Community
    welcome_enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    welcome_message: Mapped[str] = mapped_column(
        Text,
        default="Welcome {username} to {group_name}. Read /rules before posting.",
        nullable=False,
    )
    goodbye_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    goodbye_message: Mapped[str] = mapped_column(
        Text, default="{username} has left {group_name}.", nullable=False
    )
    rules_text: Mapped[str] = mapped_column(
        Text,
        default="1. No spam or unsolicited promotions.\\n2. No suspicious links.\\n3. Respect all members.",
        nullable=False,
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=utcnow, nullable=False
    )

    group: Mapped[Group] = relationship(back_populates="settings")


class Warning(Base):
    __tablename__ = "warnings"
    __table_args__ = (
        Index("ix_warnings_group_user_active", "group_id", "user_id", "is_active"),
        Index("ix_warnings_expires_active", "is_active", "expires_at"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    group_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False
    )
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    issued_by: Mapped[int] = mapped_column(BigInteger, nullable=False)
    reason: Mapped[str] = mapped_column(String(512), default="No reason provided", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class ModerationAction(Base):
    __tablename__ = "moderation_actions"
    __table_args__ = (
        Index("ix_mod_actions_group_created", "group_id", "created_at"),
        Index("ix_mod_actions_group_user", "group_id", "target_user_id"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    group_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False
    )
    target_user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    admin_user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    action: Mapped[str] = mapped_column(String(32), nullable=False)
    reason: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    duration_sec: Mapped[int | None] = mapped_column(Integer)
    module: Mapped[str] = mapped_column(String(32), default="manual", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class WordFilter(Base):
    __tablename__ = "word_filters"
    __table_args__ = (
        UniqueConstraint("group_id", "pattern", name="uq_word_filters_group_pattern"),
        Index("ix_word_filters_group", "group_id"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    group_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False
    )
    pattern: Mapped[str] = mapped_column(String(128), nullable=False)
    action: Mapped[str] = mapped_column(String(16), default="delete", nullable=False)
    added_by: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class AllowedDomain(Base):
    __tablename__ = "allowed_domains"
    __table_args__ = (
        UniqueConstraint("group_id", "domain", name="uq_allowed_domains_group_domain"),
        Index("ix_allowed_domains_group", "group_id"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    group_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False
    )
    domain: Mapped[str] = mapped_column(String(253), nullable=False)
    added_by: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class CaptchaSession(Base):
    __tablename__ = "captcha_sessions"
    __table_args__ = (
        Index("ix_captcha_status_expires", "status", "expires_at"),
        Index("ix_captcha_group_user", "group_id", "user_id"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    group_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False
    )
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    token: Mapped[str] = mapped_column(String(32), unique=True, nullable=False)
    prompt_message_id: Mapped[int | None] = mapped_column(BigInteger)
    status: Mapped[str] = mapped_column(String(16), default="pending", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class RaidEvent(Base):
    __tablename__ = "raid_events"
    __table_args__ = (Index("ix_raid_events_group_started", "group_id", "started_at"),)

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    group_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False
    )
    join_count: Mapped[int] = mapped_column(Integer, nullable=False)
    window_sec: Mapped[int] = mapped_column(Integer, nullable=False)
    lockdown_until: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    triggered_captcha: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    resolved: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class AdminLog(Base):
    __tablename__ = "admin_logs"
    __table_args__ = (Index("ix_admin_logs_group_created", "group_id", "created_at"),)

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    group_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False
    )
    admin_user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    setting_key: Mapped[str] = mapped_column(String(64), nullable=False)
    old_value: Mapped[str | None] = mapped_column(Text)
    new_value: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class DailyChatCount(Base):
    __tablename__ = "daily_chat_counts"
    __table_args__ = (
        UniqueConstraint("group_id", "day_key", "user_id", name="uq_daily_chat_group_day_user"),
        Index("ix_daily_chat_group_day_count", "group_id", "day_key", "message_count"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    group_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False
    )
    day_key: Mapped[str] = mapped_column(String(16), nullable=False)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    username: Mapped[str | None] = mapped_column(String(64))
    first_name: Mapped[str] = mapped_column(String(128), default="Member", nullable=False)
    message_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)


class StarPayment(Base):
    __tablename__ = "star_payments"
    __table_args__ = (
        Index("ix_star_payments_created", "created_at"),
        Index("ix_star_payments_user_created", "user_id", "created_at"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    username: Mapped[str | None] = mapped_column(String(64))
    payment_type: Mapped[str] = mapped_column(String(24), nullable=False)
    group_id: Mapped[int | None] = mapped_column(BigInteger)
    subtotal_stars: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    fee_stars: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    total_stars: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    details: Mapped[str] = mapped_column(String(256), default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="paid", nullable=False)
    charge_id: Mapped[str | None] = mapped_column(String(128), unique=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class GiftAirdrop(Base):
    __tablename__ = "gift_airdrops"
    __table_args__ = (
        Index("ix_gift_airdrops_creator", "creator_id", "created_at"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    code: Mapped[str] = mapped_column(String(32), unique=True, index=True, nullable=False)
    creator_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    creator_username: Mapped[str | None] = mapped_column(String(64))
    gift_id: Mapped[str | None] = mapped_column(String(64))
    gift_label: Mapped[str] = mapped_column(String(64), nullable=False)
    gift_cost: Mapped[int] = mapped_column(Integer, nullable=False)
    comment: Mapped[str] = mapped_column(String(128), default="", nullable=False)
    total_slots: Mapped[int] = mapped_column(Integer, nullable=False)
    claimed_slots: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    subtotal_stars: Mapped[int] = mapped_column(Integer, nullable=False)
    fee_stars: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    total_stars: Mapped[int] = mapped_column(Integer, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    duration_sec: Mapped[int] = mapped_column(Integer, default=300, nullable=False)
    ends_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True, index=True)
    required_chat_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    required_chat_title: Mapped[str | None] = mapped_column(String(255), nullable=True)
    required_chat_url: Mapped[str | None] = mapped_column(String(255), nullable=True)
    broadcast_sent: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    charge_id: Mapped[str | None] = mapped_column(String(128))
    card_chat_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    card_message_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    inline_message_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class GiftAirdropClaim(Base):
    __tablename__ = "gift_airdrop_claims"
    __table_args__ = (
        UniqueConstraint("airdrop_id", "user_id", name="uq_airdrop_claim_user"),
        Index("ix_airdrop_claims_airdrop", "airdrop_id"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    airdrop_id: Mapped[int] = mapped_column(
        PKInt, ForeignKey("gift_airdrops.id", ondelete="CASCADE"), nullable=False
    )
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    username: Mapped[str | None] = mapped_column(String(64))
    first_name: Mapped[str | None] = mapped_column(String(64))
    is_winner: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    claimed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class GiftAirdropBroadcast(Base):
    __tablename__ = "gift_airdrop_broadcasts"
    __table_args__ = (
        Index("ix_airdrop_broadcasts_airdrop", "airdrop_id"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    airdrop_id: Mapped[int] = mapped_column(
        PKInt, ForeignKey("gift_airdrops.id", ondelete="CASCADE"), nullable=False
    )
    chat_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    message_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


`,
  },
  {
    path: 'tg_guardian/database/engine.py',
    language: 'python',
    category: 'Database',
    summary: 'Async SQLAlchemy engine factory with connection pooling and health-safe disposal.',
    content: `from __future__ import annotations

from sqlalchemy import event
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

_engine: AsyncEngine | None = None
_session_factory: async_sessionmaker[AsyncSession] | None = None


def init_engine(
    database_url: str,
    pool_size: int = 10,
    max_overflow: int = 20,
    echo: bool = False,
) -> AsyncEngine:
    global _engine, _session_factory
    if database_url.startswith("sqlite+"):
        _engine = create_async_engine(
            database_url,
            echo=echo,
            connect_args={"timeout": 30},
        )

        @event.listens_for(_engine.sync_engine, "connect")
        def _configure_sqlite_connection(dbapi_conn, _connection_record) -> None:
            cursor = dbapi_conn.cursor()
            try:
                cursor.execute("PRAGMA journal_mode=WAL")
            except Exception:
                pass
            cursor.execute("PRAGMA busy_timeout=30000")
            cursor.execute("PRAGMA synchronous=NORMAL")
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()
    else:
        _engine = create_async_engine(
            database_url,
            echo=echo,
            pool_pre_ping=True,
            pool_size=pool_size,
            max_overflow=max_overflow,
            pool_recycle=1800,
        )
    _session_factory = async_sessionmaker(
        bind=_engine,
        class_=AsyncSession,
        expire_on_commit=False,
        autoflush=False,
    )
    return _engine


def get_session_factory() -> async_sessionmaker[AsyncSession]:
    if _session_factory is None:
        raise RuntimeError("Database engine not initialized. Call init_engine() first.")
    return _session_factory


async def close_engine() -> None:
    global _engine, _session_factory
    if _engine is not None:
        await _engine.dispose()
    _engine = None
    _session_factory = None
`,
  },
  {
    path: 'tg_guardian/database/repositories.py',
    language: 'python',
    category: 'Database',
    summary: 'Strictly group-isolated async data access layer for settings, users, warnings, filters, and logs.',
    content: `from __future__ import annotations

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

`,
  },
  {
    path: 'tg_guardian/database/migrations/env.py',
    language: 'python',
    category: 'Database',
    summary: 'Async Alembic environment wired to config.py DATABASE_URL and SQLAlchemy Base metadata.',
    content: `from __future__ import annotations

import asyncio
from logging.config import fileConfig
from sqlalchemy import pool
from sqlalchemy.ext.asyncio import async_engine_from_config
from alembic import context

from config import get_settings
from database.models import Base

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def get_url() -> str:
    return get_settings().database_url


def run_migrations_offline() -> None:
    context.configure(
        url=get_url(),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def do_run_migrations(connection) -> None:
    context.configure(connection=connection, target_metadata=target_metadata)
    with context.begin_transaction():
        context.run_migrations()


async def run_async_migrations() -> None:
    configuration = config.get_section(config.config_ini_section) or {}
    configuration["sqlalchemy.url"] = get_url()
    connectable = async_engine_from_config(
        configuration,
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )
    async with connectable.connect() as connection:
        await connection.run_sync(do_run_migrations)
    await connectable.dispose()


def run_migrations_online() -> None:
    asyncio.run(run_async_migrations())


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
`,
  },
  {
    path: 'tg_guardian/database/migrations/versions/0001_initial_schema.py',
    language: 'python',
    category: 'Database',
    summary: 'Initial Alembic revision creating all 10 tables and composite indexes.',
    content: `"""initial TG Guardian schema

Revision ID: 0001_initial
Revises:
Create Date: 2026-12-27
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa

revision = "0001_initial"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "users",
        sa.Column("user_id", sa.BigInteger(), primary_key=True),
        sa.Column("username", sa.String(64), nullable=True),
        sa.Column("first_name", sa.String(128), nullable=False),
        sa.Column("last_name", sa.String(128), nullable=True),
        sa.Column("is_bot", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("first_seen_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_users_username", "users", ["username"])

    op.create_table(
        "groups",
        sa.Column("group_id", sa.BigInteger(), primary_key=True),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("username", sa.String(64), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("joined_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_groups_username", "groups", ["username"])

    op.create_table(
        "group_settings",
        sa.Column("group_id", sa.BigInteger(), sa.ForeignKey("groups.group_id", ondelete="CASCADE"), primary_key=True),
        sa.Column("log_channel_id", sa.BigInteger(), nullable=True),
        sa.Column("antilink_enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("antilink_action", sa.String(16), nullable=False, server_default="delete"),
        sa.Column("antispam_enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("antispam_repeat_threshold", sa.Integer(), nullable=False, server_default="3"),
        sa.Column("antispam_max_mentions", sa.Integer(), nullable=False, server_default="5"),
        sa.Column("antispam_action", sa.String(16), nullable=False, server_default="mute"),
        sa.Column("antiflood_enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("antiflood_limit", sa.Integer(), nullable=False, server_default="5"),
        sa.Column("antiflood_window_sec", sa.Integer(), nullable=False, server_default="5"),
        sa.Column("antiflood_action", sa.String(16), nullable=False, server_default="mute"),
        sa.Column("antiraid_enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("antiraid_join_threshold", sa.Integer(), nullable=False, server_default="8"),
        sa.Column("antiraid_window_sec", sa.Integer(), nullable=False, server_default="10"),
        sa.Column("antiraid_lockdown_minutes", sa.Integer(), nullable=False, server_default="15"),
        sa.Column("antiraid_enable_captcha", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("lockdown_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("chat_locked", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("captcha_enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("captcha_timeout_sec", sa.Integer(), nullable=False, server_default="120"),
        sa.Column("english_only_enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("summary_cooldown_sec", sa.Integer(), nullable=False, server_default="60"),
        sa.Column("warn_limit", sa.Integer(), nullable=False, server_default="3"),
        sa.Column("warn_expiry_hours", sa.Integer(), nullable=False, server_default="168"),
        sa.Column("warn_overflow_action", sa.String(16), nullable=False, server_default="ban"),
        sa.Column("default_mute_minutes", sa.Integer(), nullable=False, server_default="60"),
        sa.Column("star_balance", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("daily_giveaway_enabled", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("daily_top_n", sa.Integer(), nullable=False, server_default="5"),
        sa.Column("daily_gift_label", sa.String(64), nullable=False, server_default="Teddy Bear (15⭐)"),
        sa.Column("daily_gift_id", sa.String(64), nullable=True),
        sa.Column("daily_gift_cost", sa.Integer(), nullable=False, server_default="15"),
        sa.Column("daily_gift_comment", sa.String(256), nullable=False, server_default=""),
        sa.Column("daily_last_payout_day", sa.String(16), nullable=True),
        sa.Column("welcome_enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("welcome_message", sa.Text(), nullable=False),
        sa.Column("goodbye_enabled", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("goodbye_message", sa.Text(), nullable=False),
        sa.Column("rules_text", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_group_settings_log_channel_id", "group_settings", ["log_channel_id"])
    op.create_index("ix_group_settings_lockdown_until", "group_settings", ["lockdown_until"])

    op.create_table(
        "warnings",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("group_id", sa.BigInteger(), sa.ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("issued_by", sa.BigInteger(), nullable=False),
        sa.Column("reason", sa.String(512), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_warnings_group_user_active", "warnings", ["group_id", "user_id", "is_active"])
    op.create_index("ix_warnings_expires_active", "warnings", ["is_active", "expires_at"])

    op.create_table(
        "moderation_actions",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("group_id", sa.BigInteger(), sa.ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False),
        sa.Column("target_user_id", sa.BigInteger(), nullable=False),
        sa.Column("admin_user_id", sa.BigInteger(), nullable=False),
        sa.Column("action", sa.String(32), nullable=False),
        sa.Column("reason", sa.String(512), nullable=False),
        sa.Column("duration_sec", sa.Integer(), nullable=True),
        sa.Column("module", sa.String(32), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_mod_actions_group_created", "moderation_actions", ["group_id", "created_at"])
    op.create_index("ix_mod_actions_group_user", "moderation_actions", ["group_id", "target_user_id"])

    op.create_table(
        "word_filters",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("group_id", sa.BigInteger(), sa.ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False),
        sa.Column("pattern", sa.String(128), nullable=False),
        sa.Column("action", sa.String(16), nullable=False),
        sa.Column("added_by", sa.BigInteger(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("group_id", "pattern", name="uq_word_filters_group_pattern"),
    )
    op.create_index("ix_word_filters_group", "word_filters", ["group_id"])

    op.create_table(
        "allowed_domains",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("group_id", sa.BigInteger(), sa.ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False),
        sa.Column("domain", sa.String(253), nullable=False),
        sa.Column("added_by", sa.BigInteger(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("group_id", "domain", name="uq_allowed_domains_group_domain"),
    )
    op.create_index("ix_allowed_domains_group", "allowed_domains", ["group_id"])

    op.create_table(
        "captcha_sessions",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("group_id", sa.BigInteger(), sa.ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("token", sa.String(32), unique=True, nullable=False),
        sa.Column("prompt_message_id", sa.BigInteger(), nullable=True),
        sa.Column("status", sa.String(16), nullable=False, server_default="pending"),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_captcha_status_expires", "captcha_sessions", ["status", "expires_at"])
    op.create_index("ix_captcha_group_user", "captcha_sessions", ["group_id", "user_id"])

    op.create_table(
        "raid_events",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("group_id", sa.BigInteger(), sa.ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False),
        sa.Column("join_count", sa.Integer(), nullable=False),
        sa.Column("window_sec", sa.Integer(), nullable=False),
        sa.Column("lockdown_until", sa.DateTime(timezone=True), nullable=False),
        sa.Column("triggered_captcha", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("resolved", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("started_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_raid_events_group_started", "raid_events", ["group_id", "started_at"])

    op.create_table(
        "admin_logs",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("group_id", sa.BigInteger(), sa.ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False),
        sa.Column("admin_user_id", sa.BigInteger(), nullable=False),
        sa.Column("setting_key", sa.String(64), nullable=False),
        sa.Column("old_value", sa.Text(), nullable=True),
        sa.Column("new_value", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_admin_logs_group_created", "admin_logs", ["group_id", "created_at"])

    op.create_table(
        "daily_chat_counts",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("group_id", sa.BigInteger(), sa.ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False),
        sa.Column("day_key", sa.String(16), nullable=False),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("username", sa.String(64), nullable=True),
        sa.Column("first_name", sa.String(128), nullable=False, server_default="Member"),
        sa.Column("message_count", sa.Integer(), nullable=False, server_default="0"),
        sa.UniqueConstraint("group_id", "day_key", "user_id", name="uq_daily_chat_group_day_user"),
    )
    op.create_index("ix_daily_chat_group_day_count", "daily_chat_counts", ["group_id", "day_key", "message_count"])


def downgrade() -> None:
    for table in [
        "daily_chat_counts",
        "admin_logs",
        "raid_events",
        "captcha_sessions",
        "allowed_domains",
        "word_filters",
        "moderation_actions",
        "warnings",
        "group_settings",
        "groups",
        "users",
    ]:
        op.drop_table(table)
`,
  },
];
