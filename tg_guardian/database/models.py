from __future__ import annotations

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
        default="1. No spam or unsolicited promotions.\n2. No suspicious links.\n3. Respect all members.",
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


