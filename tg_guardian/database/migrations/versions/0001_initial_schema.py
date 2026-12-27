"""initial TG Guardian schema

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
