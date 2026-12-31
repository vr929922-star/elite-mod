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
    has_dm: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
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

    # Star Vault & 24-Hour Daily Race Giveaway (Group Owner Only)
    star_balance: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    daily_giveaway_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    daily_top_n: Mapped[int] = mapped_column(Integer, default=5, nullable=False)
    daily_gift_label: Mapped[str] = mapped_column(
        String(64), default="🧸 Teddy (15⭐)", nullable=False
    )
    daily_gift_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    daily_gift_cost: Mapped[int] = mapped_column(Integer, default=15, nullable=False)
    daily_gift_comment: Mapped[str] = mapped_column(
        String(256), default="", nullable=False
    )
    daily_last_payout_day: Mapped[str | None] = mapped_column(String(24), nullable=True)

    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=utcnow, nullable=False
    )

    group: Mapped[Group] = relationship(back_populates="settings")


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
    day_key: Mapped[str] = mapped_column(String(24), nullable=False)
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
    host_name: Mapped[str | None] = mapped_column(String(64))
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
    extra_required_chats: Mapped[str | None] = mapped_column(Text, nullable=True)
    bonus_channels: Mapped[str | None] = mapped_column(Text, nullable=True)
    min_messages: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    msg_chat_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    msg_chat_title: Mapped[str | None] = mapped_column(String(255), nullable=True)
    msg_chat_url: Mapped[str | None] = mapped_column(String(255), nullable=True)
    msg_bonus_per: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    msg_bonus_max: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    ref_bonus_max: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    is_custom_prize: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    banner_file_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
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
    referred_by: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    bonus_entries: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    channel_bonus: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    msg_bonus: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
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


class GiftAirdropPost(Base):
    __tablename__ = "gift_airdrop_posts"
    __table_args__ = (
        UniqueConstraint("airdrop_id", "chat_id", name="uq_airdrop_post_chat"),
        Index("ix_airdrop_posts_airdrop", "airdrop_id"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    airdrop_id: Mapped[int] = mapped_column(
        PKInt, ForeignKey("gift_airdrops.id", ondelete="CASCADE"), nullable=False
    )
    chat_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    message_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    title: Mapped[str | None] = mapped_column(String(255), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class PendingAutoDelete(Base):
    __tablename__ = "pending_auto_deletes"
    __table_args__ = (
        UniqueConstraint("chat_id", "message_id", name="uq_pending_auto_delete_target"),
        Index("ix_pending_auto_deletes_delete_at", "delete_at"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    chat_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    message_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    delete_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class CryptoInvoice(Base):
    __tablename__ = "crypto_invoices"
    __table_args__ = (
        Index("ix_crypto_invoices_status_expires", "status", "expires_at"),
        Index("ix_crypto_invoices_user_created", "user_id", "created_at"),
    )

    id: Mapped[int] = mapped_column(PKInt, primary_key=True, autoincrement=True)
    code: Mapped[str] = mapped_column(String(32), unique=True, index=True, nullable=False)
    memo: Mapped[str] = mapped_column(String(64), unique=True, index=True, nullable=False)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    username: Mapped[str | None] = mapped_column(String(64))
    order_type: Mapped[str] = mapped_column(String(24), nullable=False)  # buygift | airdrop | daily_deposit
    asset: Mapped[str] = mapped_column(String(12), nullable=False)       # TON | USDT
    network: Mapped[str] = mapped_column(String(16), default="testnet", nullable=False)
    amount_stars: Mapped[int] = mapped_column(Integer, nullable=False)
    expected_amount_raw: Mapped[str] = mapped_column(String(64), nullable=False)  # integer nanotons or micro-USDT
    display_amount: Mapped[str] = mapped_column(String(48), nullable=False)
    usd_amount: Mapped[str] = mapped_column(String(32), nullable=False)
    ton_usd_rate: Mapped[str] = mapped_column(String(32), default="", nullable=False)
    recipient_address: Mapped[str] = mapped_column(String(128), nullable=False)
    order_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="pending", nullable=False)
    tx_hash: Mapped[str | None] = mapped_column(String(128), unique=True, nullable=True)
    sender_address: Mapped[str | None] = mapped_column(String(128), nullable=True)
    chat_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    message_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


