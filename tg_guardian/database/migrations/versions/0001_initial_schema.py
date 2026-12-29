"""initial gifting & giveaway schema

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
        sa.Column("has_dm", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("airdrop_alerts_muted", sa.Boolean(), nullable=False, server_default=sa.text("false")),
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
        sa.Column("star_balance", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("daily_giveaway_enabled", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("daily_top_n", sa.Integer(), nullable=False, server_default="5"),
        sa.Column("daily_gift_label", sa.String(64), nullable=False, server_default="🧸 Teddy (15⭐)"),
        sa.Column("daily_gift_id", sa.String(64), nullable=True),
        sa.Column("daily_gift_cost", sa.Integer(), nullable=False, server_default="15"),
        sa.Column("daily_gift_comment", sa.String(256), nullable=False, server_default=""),
        sa.Column("daily_last_payout_day", sa.String(24), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )

    op.create_table(
        "daily_chat_counts",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("group_id", sa.BigInteger(), sa.ForeignKey("groups.group_id", ondelete="CASCADE"), nullable=False),
        sa.Column("day_key", sa.String(24), nullable=False),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("username", sa.String(64), nullable=True),
        sa.Column("first_name", sa.String(128), nullable=False, server_default="Member"),
        sa.Column("message_count", sa.Integer(), nullable=False, server_default="0"),
        sa.UniqueConstraint("group_id", "day_key", "user_id", name="uq_daily_chat_group_day_user"),
    )
    op.create_index("ix_daily_chat_group_day_count", "daily_chat_counts", ["group_id", "day_key", "message_count"])

    op.create_table(
        "star_payments",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("username", sa.String(64), nullable=True),
        sa.Column("payment_type", sa.String(24), nullable=False),
        sa.Column("group_id", sa.BigInteger(), nullable=True),
        sa.Column("subtotal_stars", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("fee_stars", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("total_stars", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("details", sa.String(256), nullable=False, server_default=""),
        sa.Column("status", sa.String(24), nullable=False, server_default="paid"),
        sa.Column("charge_id", sa.String(128), unique=True, nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_star_payments_created", "star_payments", ["created_at"])
    op.create_index("ix_star_payments_user_created", "star_payments", ["user_id", "created_at"])

    op.create_table(
        "gift_airdrops",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("code", sa.String(32), unique=True, nullable=False),
        sa.Column("creator_id", sa.BigInteger(), nullable=False),
        sa.Column("creator_username", sa.String(64), nullable=True),
        sa.Column("host_name", sa.String(64), nullable=True),
        sa.Column("gift_id", sa.String(64), nullable=True),
        sa.Column("gift_label", sa.String(64), nullable=False),
        sa.Column("gift_cost", sa.Integer(), nullable=False),
        sa.Column("comment", sa.String(128), nullable=False, server_default=""),
        sa.Column("total_slots", sa.Integer(), nullable=False),
        sa.Column("claimed_slots", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("subtotal_stars", sa.Integer(), nullable=False),
        sa.Column("fee_stars", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("total_stars", sa.Integer(), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("duration_sec", sa.Integer(), nullable=False, server_default="300"),
        sa.Column("ends_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("required_chat_id", sa.BigInteger(), nullable=True),
        sa.Column("required_chat_title", sa.String(255), nullable=True),
        sa.Column("required_chat_url", sa.String(255), nullable=True),
        sa.Column("broadcast_sent", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("charge_id", sa.String(128), nullable=True),
        sa.Column("card_chat_id", sa.BigInteger(), nullable=True),
        sa.Column("card_message_id", sa.BigInteger(), nullable=True),
        sa.Column("inline_message_id", sa.String(128), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_gift_airdrops_code", "gift_airdrops", ["code"], unique=True)
    op.create_index("ix_gift_airdrops_creator", "gift_airdrops", ["creator_id", "created_at"])
    op.create_index("ix_gift_airdrops_ends_at", "gift_airdrops", ["ends_at"])

    op.create_table(
        "gift_airdrop_claims",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("airdrop_id", sa.BigInteger(), sa.ForeignKey("gift_airdrops.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("username", sa.String(64), nullable=True),
        sa.Column("first_name", sa.String(64), nullable=True),
        sa.Column("is_winner", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("claimed_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("airdrop_id", "user_id", name="uq_airdrop_claim_user"),
    )
    op.create_index("ix_airdrop_claims_airdrop", "gift_airdrop_claims", ["airdrop_id"])

    op.create_table(
        "gift_airdrop_broadcasts",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("airdrop_id", sa.BigInteger(), sa.ForeignKey("gift_airdrops.id", ondelete="CASCADE"), nullable=False),
        sa.Column("chat_id", sa.BigInteger(), nullable=False),
        sa.Column("message_id", sa.BigInteger(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_airdrop_broadcasts_airdrop", "gift_airdrop_broadcasts", ["airdrop_id"])


def downgrade() -> None:
    for table in [
        "gift_airdrop_broadcasts",
        "gift_airdrop_claims",
        "gift_airdrops",
        "star_payments",
        "daily_chat_counts",
        "group_settings",
        "groups",
        "users",
    ]:
        op.drop_table(table)
