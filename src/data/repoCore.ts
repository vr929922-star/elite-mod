import { RepoFile } from '../types/guardian';

export const repoCoreFiles: RepoFile[] = [
  {
    path: 'tg_guardian/config.py',
    language: 'python',
    category: 'Root',
    summary: 'Pydantic v2 environment configuration with strict validation and no hardcoded secrets.',
    content: `from __future__ import annotations

from functools import lru_cache
from typing import Annotated
from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", "../.env"),
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    # Telegram
    bot_token: SecretStr = Field(..., description="BotFather API token")
    bot_parse_mode: str = Field(default="HTML")
    super_admin_ids: Annotated[list[int], NoDecode] = Field(default_factory=list)

    # Database: SQLite default for Fadehost single-container hosting, or PostgreSQL (asyncpg)
    database_url: str = Field(default="sqlite+aiosqlite:///./tg_guardian.db")
    db_pool_size: int = Field(default=10, ge=2, le=50)
    db_max_overflow: int = Field(default=20, ge=0, le=100)
    db_echo: bool = Field(default=False)

    # Redis (optional — leave empty on Fadehost single-container plans to use in-memory fallback)
    redis_url: str = Field(default="")
    redis_prefix: str = Field(default="tgg")

    # Moderation Defaults
    default_warn_limit: int = Field(default=3, ge=1, le=20)
    default_warn_expiry_hours: int = Field(default=168, ge=1, le=720)
    default_mute_minutes: int = Field(default=60, ge=1, le=43200)
    default_captcha_timeout_sec: int = Field(default=120, ge=30, le=600)
    default_flood_limit: int = Field(default=5, ge=2, le=30)
    default_flood_window_sec: int = Field(default=5, ge=1, le=60)
    default_raid_threshold: int = Field(default=8, ge=3, le=100)
    default_raid_window_sec: int = Field(default=10, ge=2, le=120)

    # Optional AI summary (Groq free tier, OpenRouter free tier, Gemini, or built-in offline fallback)
    groq_api_key: SecretStr = Field(default=SecretStr(""))
    groq_model: str = Field(default="llama-3.3-70b-versatile")
    openrouter_api_key: SecretStr = Field(default=SecretStr(""))
    openrouter_model: str = Field(default="meta-llama/llama-3.3-70b-instruct:free")
    gemini_api_key: SecretStr = Field(default=SecretStr(""))
    gemini_model: str = Field(default="gemini-helium")

    # Operational
    log_level: str = Field(default="INFO")
    health_host: str = Field(default="127.0.0.1")
    health_port: int = Field(default=8081)
    scheduler_interval_sec: int = Field(default=15, ge=5, le=120)

    @field_validator("super_admin_ids", mode="before")
    @classmethod
    def parse_admin_ids(cls, value: str | int | list[int]) -> list[int]:
        if isinstance(value, int):
            return [value]
        if isinstance(value, str):
            cleaned = value.strip().lstrip("[").rstrip("]")
            return [int(item.strip()) for item in cleaned.split(",") if item.strip()]
        return value

    @field_validator("database_url", mode="before")
    @classmethod
    def ensure_async_driver(cls, value: str) -> str:
        raw = str(value).strip()
        if raw.startswith("postgres://"):
            raw = "postgresql+asyncpg://" + raw[len("postgres://") :]
        elif raw.startswith("postgresql://"):
            raw = "postgresql+asyncpg://" + raw[len("postgresql://") :]
        elif raw.startswith("sqlite:///") and not raw.startswith("sqlite+aiosqlite:///"):
            raw = "sqlite+aiosqlite:///" + raw[len("sqlite:///") :]
        allowed = ("postgresql+asyncpg://", "sqlite+aiosqlite://")
        if not raw.startswith(allowed):
            raise ValueError(
                "DATABASE_URL must start with postgresql+asyncpg:// or sqlite+aiosqlite://"
            )
        return raw


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
`,
  },
  {
    path: 'tg_guardian/bot.py',
    language: 'python',
    category: 'Root',
    summary: 'Main Aiogram 3 entry point with PostgreSQL/Redis lifecycles, background sweeper, health server, and graceful shutdown.',
    content: `from __future__ import annotations

import asyncio
import logging
import signal
import sys
from contextlib import suppress

from aiohttp import web
from aiogram import Bot, Dispatcher
from aiogram.client.default import DefaultBotProperties
from aiogram.enums import ParseMode
from aiogram.fsm.storage.memory import MemoryStorage
from aiogram.fsm.storage.redis import RedisStorage
from aiogram.types import (
    BotCommand,
    BotCommandScopeAllChatAdministrators,
    BotCommandScopeAllGroupChats,
    BotCommandScopeAllPrivateChats,
    BotCommandScopeDefault,
)
from redis.asyncio import Redis

from config import get_settings
from database.engine import close_engine, get_session_factory, init_engine
from database.models import Base
from handlers import commands, giveaway, moderation, owner, reports, settings as settings_handler
from middlewares.db import DatabaseSessionMiddleware
from middlewares.error_handler import StructuredErrorMiddleware
from middlewares.permissions import PermissionContextMiddleware
from modules.antiraid.service import AntiRaidService
from modules.captcha.service import CaptchaService
from modules.giveaway.daily_stars import process_due_daily_payouts
from modules.giveaway.service import giveaway_service
from modules.warnings.service import WarningService
from utils.auto_delete import cancel_pending_auto_deletes
from utils.custom_emoji import CustomEmojiRequestMiddleware
from utils.logging_setup import configure_logging

logger = logging.getLogger("elitemoderationbot.bot")

GROUP_MEMBER_COMMANDS = [
    BotCommand(command="start", description="Show @elitemoderationbot info"),
    BotCommand(command="help", description="Show group command index"),
    BotCommand(command="rules", description="Display group rules"),
    BotCommand(command="summary", description="Summarize missed chat messages"),
    BotCommand(command="report", description="Report replied message to admins"),
    BotCommand(command="admins", description="List group administrators"),
    BotCommand(command="info", description="Inspect user details and warnings"),
    BotCommand(command="warns", description="Check how many warns a member has"),
    BotCommand(command="id", description="Get chat or user ID"),
]

GROUP_ADMIN_COMMANDS = [
    BotCommand(command="settings", description="Toggle group protection modules"),
    BotCommand(command="warn", description="Warn member (reply, @user, or ID)"),
    BotCommand(command="dwarn", description="Delete replied message and warn member"),
    BotCommand(command="setwarns", description="Set warn limit before ban (3 or 6)"),
    BotCommand(command="resetwarns", description="Clear member warnings"),
    BotCommand(command="mute", description="Mute member (reply, @user, or ID)"),
    BotCommand(command="dmute", description="Delete replied message and mute member"),
    BotCommand(command="unmute", description="Unmute member (reply, @user, or ID)"),
    BotCommand(command="ban", description="Ban member (reply, @user, or ID)"),
    BotCommand(command="dban", description="Delete replied message and ban member"),
    BotCommand(command="unban", description="Unban user (@user or numeric ID)"),
    BotCommand(command="kick", description="Kick member (reply, @user, or ID)"),
    BotCommand(command="promote", description="Promote member to admin (optional title)"),
    BotCommand(command="demote", description="Demote admin back to regular member"),
    BotCommand(command="purge", description="Delete messages from replied message"),
    BotCommand(command="pin", description="Pin replied message (/pin or /pin loud)"),
    BotCommand(command="unpin", description="Unpin replied, latest, or all messages"),
    BotCommand(command="antilink", description="Toggle URL and invite blocking"),
    BotCommand(command="antiflood", description="Toggle flood protection"),
    BotCommand(command="setflood", description="Set flood mute limit (e.g. /setflood 10)"),
    BotCommand(command="antispam", description="Toggle repeat/promo/mention guard"),
    BotCommand(command="antiraid", description="Toggle automatic join-raid lockdown"),
    BotCommand(command="captcha", description="Toggle new-member button verification"),
    BotCommand(command="lock", description="Lock chat (/lock all) or type (/lock sticker)"),
    BotCommand(command="unlock", description="Unlock chat (/unlock all) or type"),
    BotCommand(command="locks", description="Show active group content locks"),
    BotCommand(command="filters", description="Manage banned words and phrases"),
    *GROUP_MEMBER_COMMANDS,
]

PRIVATE_COMMANDS = [
    BotCommand(command="start", description="Show @elitemoderationbot welcome menu"),
    BotCommand(command="help", description="Open command reference"),
    BotCommand(command="pickgc", description="Select connected group/channel"),
    BotCommand(command="giveaway", description="Giveaway hub: live race, daily & airdrop"),
    BotCommand(command="daily", description="Daily top-chatter giveaway & balance"),
    BotCommand(command="airdrop", description="Timed raffle gift airdrop (2-15m)"),
    BotCommand(command="endgiveaway", description="Stop active live event"),
    BotCommand(command="sendgifts", description="Send Telegram Star gifts (up to 100⭐)"),
    BotCommand(command="cancel", description="Cancel active setup and payment button"),
    BotCommand(command="dashboard", description="Owner: Groups, Live, People, Logs & Payments"),
    BotCommand(command="id", description="Get your Telegram user ID"),
]


async def configure_bot_commands(bot: Bot) -> None:
    try:
        await bot.set_my_commands(GROUP_MEMBER_COMMANDS, scope=BotCommandScopeDefault())
        await bot.set_my_commands(GROUP_MEMBER_COMMANDS, scope=BotCommandScopeAllGroupChats())
        await bot.set_my_commands(GROUP_ADMIN_COMMANDS, scope=BotCommandScopeAllChatAdministrators())
        await bot.set_my_commands(PRIVATE_COMMANDS, scope=BotCommandScopeAllPrivateChats())
        logger.info("Registered Telegram slash command menus")
    except Exception:
        logger.exception("Failed to register Telegram slash command menus")


async def run_sweeper(
    bot: Bot,
    redis: Redis | None,
    interval_sec: int,
    stop_event: asyncio.Event,
) -> None:
    """Persistent DB-backed sweep loop so expirations survive restarts."""
    session_factory = get_session_factory()
    captcha_service = CaptchaService(redis)
    antiraid_service = AntiRaidService(redis)
    warning_service = WarningService()

    while not stop_event.is_set():
        try:
            async with session_factory() as session:
                await captcha_service.expire_pending_sessions(bot, session)
                await antiraid_service.expire_lockdowns(session)
                await warning_service.purge_expired_warnings(session)
                await process_due_daily_payouts(bot, session)
                await session.commit()
        except Exception:
            logger.exception("Sweeper iteration failed")

        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(stop_event.wait(), timeout=interval_sec)


async def run_giveaway_ticker(bot: Bot, stop_event: asyncio.Event) -> None:
    """Resolves active live giveaways and due timed airdrop raffles every second."""
    while not stop_event.is_set():
        try:
            await giveaway_service.process_finished(bot)
        except Exception:
            logger.exception("Giveaway ticker error")
        try:
            await giveaway.process_due_airdrop_raffles(bot)
        except Exception:
            logger.exception("Airdrop raffle ticker error")
        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(stop_event.wait(), timeout=1.0)


async def start_health_server(
    redis: Redis | None, host: str, port: int
) -> web.AppRunner:
    async def healthz(_: web.Request) -> web.Response:
        if redis is None:
            return web.json_response(
                {"status": "ok", "service": "tg_guardian", "redis": "disabled"}
            )
        try:
            await redis.ping()
            return web.json_response(
                {"status": "ok", "service": "tg_guardian", "redis": "ok"}
            )
        except Exception:
            return web.json_response(
                {"status": "degraded", "service": "tg_guardian", "redis": "error"},
                status=503,
            )

    app = web.Application()
    app.router.add_get("/healthz", healthz)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, host=host, port=port)
    await site.start()
    logger.info("Health endpoint bound to http://%s:%d/healthz", host, port)
    return runner


async def main() -> None:
    cfg = get_settings()
    configure_logging(cfg.log_level)

    engine = init_engine(
        cfg.database_url,
        pool_size=cfg.db_pool_size,
        max_overflow=cfg.db_max_overflow,
        echo=cfg.db_echo,
    )

    if cfg.database_url.startswith("sqlite+aiosqlite://"):
        def _ensure_sqlite_schema(sync_conn) -> None:
            legacy_tables = (
                "warnings",
                "moderation_actions",
                "word_filters",
                "allowed_domains",
                "captcha_sessions",
                "raid_events",
                "admin_logs",
                "daily_chat_counts",
            )
            tables = [
                row[0]
                for row in sync_conn.exec_driver_sql(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            ]
            migrated_tables: list[tuple[str, list[str]]] = []
            for name in tables:
                if name in legacy_tables:
                    cols = sync_conn.exec_driver_sql(
                        f'PRAGMA table_info("{name}")'
                    ).fetchall()
                    id_col = next((c for c in cols if c[1] == "id"), None)
                    if id_col and str(id_col[2]).upper() != "INTEGER":
                        count = sync_conn.exec_driver_sql(
                            f'SELECT COUNT(*) FROM "{name}"'
                        ).scalar()
                        if count == 0:
                            sync_conn.exec_driver_sql(f'DROP TABLE "{name}"')
                        else:
                            sync_conn.exec_driver_sql(
                                f'DROP TABLE IF EXISTS "{name}__old"'
                            )
                            sync_conn.exec_driver_sql(
                                f'ALTER TABLE "{name}" RENAME TO "{name}__old"'
                            )
                            migrated_tables.append((name, [str(c[1]) for c in cols]))

            Base.metadata.create_all(sync_conn)

            for name, old_cols in migrated_tables:
                new_cols = [
                    str(c[1])
                    for c in sync_conn.exec_driver_sql(
                        f'PRAGMA table_info("{name}")'
                    ).fetchall()
                ]
                copy_cols = [c for c in new_cols if c != "id" and c in old_cols]
                if copy_cols:
                    col_list = ", ".join(f'"{c}"' for c in copy_cols)
                    sync_conn.exec_driver_sql(
                        f'INSERT INTO "{name}" ({col_list}) SELECT {col_list} FROM "{name}__old"'
                    )
                sync_conn.exec_driver_sql(f'DROP TABLE "{name}__old"')

            existing_gs_cols = {
                str(c[1])
                for c in sync_conn.exec_driver_sql(
                    'PRAGMA table_info("group_settings")'
                ).fetchall()
            }
            gs_migrations = {
                "chat_locked": "BOOLEAN NOT NULL DEFAULT 0",
                "locked_types": "VARCHAR(255) NOT NULL DEFAULT ''",
                "english_only_enabled": "BOOLEAN NOT NULL DEFAULT 0",
                "summary_cooldown_sec": "INTEGER NOT NULL DEFAULT 60",
                "star_balance": "INTEGER NOT NULL DEFAULT 0",
                "daily_giveaway_enabled": "BOOLEAN NOT NULL DEFAULT 0",
                "daily_top_n": "INTEGER NOT NULL DEFAULT 5",
                "daily_gift_label": "VARCHAR(64) NOT NULL DEFAULT 'Teddy Bear (15⭐)'",
                "daily_gift_id": "VARCHAR(64)",
                "daily_gift_cost": "INTEGER NOT NULL DEFAULT 15",
                "daily_gift_comment": "VARCHAR(256) NOT NULL DEFAULT ''",
                "daily_last_payout_day": "VARCHAR(16)",
            }
            for col_name, col_ddl in gs_migrations.items():
                if col_name not in existing_gs_cols:
                    sync_conn.exec_driver_sql(
                        f'ALTER TABLE group_settings ADD COLUMN "{col_name}" {col_ddl}'
                    )

            existing_user_cols = {
                str(c[1])
                for c in sync_conn.exec_driver_sql(
                    'PRAGMA table_info("users")'
                ).fetchall()
            }
            if existing_user_cols and "airdrop_alerts_muted" not in existing_user_cols:
                sync_conn.exec_driver_sql(
                    'ALTER TABLE users ADD COLUMN "airdrop_alerts_muted" BOOLEAN NOT NULL DEFAULT 0'
                )

            existing_ad_cols = {
                str(c[1])
                for c in sync_conn.exec_driver_sql(
                    'PRAGMA table_info("gift_airdrops")'
                ).fetchall()
            }
            for col_name, col_ddl in {
                "card_chat_id": "BIGINT",
                "card_message_id": "BIGINT",
                "inline_message_id": "VARCHAR(128)",
                "duration_sec": "INTEGER NOT NULL DEFAULT 300",
                "ends_at": "DATETIME",
                "required_chat_id": "BIGINT",
                "required_chat_title": "VARCHAR(255)",
                "required_chat_url": "VARCHAR(255)",
                "broadcast_sent": "BOOLEAN NOT NULL DEFAULT 0",
            }.items():
                if existing_ad_cols and col_name not in existing_ad_cols:
                    sync_conn.exec_driver_sql(
                        f'ALTER TABLE gift_airdrops ADD COLUMN "{col_name}" {col_ddl}'
                    )

            existing_adc_cols = {
                str(c[1])
                for c in sync_conn.exec_driver_sql(
                    'PRAGMA table_info("gift_airdrop_claims")'
                ).fetchall()
            }
            for col_name, col_ddl in {
                "first_name": "VARCHAR(64)",
                "is_winner": "BOOLEAN NOT NULL DEFAULT 0",
            }.items():
                if existing_adc_cols and col_name not in existing_adc_cols:
                    sync_conn.exec_driver_sql(
                        f'ALTER TABLE gift_airdrop_claims ADD COLUMN "{col_name}" {col_ddl}'
                    )

            # Reset old aggressive all-ON defaults on unconfigured groups that have zero admin logs
            sync_conn.exec_driver_sql(
                """
                UPDATE group_settings
                SET antilink_enabled = 0,
                    antispam_enabled = 0,
                    antiflood_enabled = 0,
                    antiraid_enabled = 0,
                    captcha_enabled = 0,
                    english_only_enabled = 0
                WHERE antilink_enabled = 1
                  AND antispam_enabled = 1
                  AND antiflood_enabled = 1
                  AND antiraid_enabled = 1
                  AND captcha_enabled = 1
                  AND english_only_enabled = 1
                  AND NOT EXISTS (
                      SELECT 1 FROM admin_logs WHERE admin_logs.group_id = group_settings.group_id
                  )
                """
            )
            sync_conn.exec_driver_sql(
                "UPDATE group_settings SET english_only_enabled = 0 WHERE english_only_enabled = 1"
            )
            sync_conn.exec_driver_sql(
                "UPDATE group_settings SET warn_overflow_action = 'ban' WHERE warn_overflow_action != 'ban'"
            )

        async with engine.begin() as conn:
            await conn.run_sync(_ensure_sqlite_schema)
        logger.info("SQLite schema ready (Bot-Hosting single-container mode)")
    else:
        def _ensure_postgres_schema(sync_conn) -> None:
            Base.metadata.create_all(sync_conn)
            pg_migrations = [
                'ALTER TABLE users ADD COLUMN IF NOT EXISTS "airdrop_alerts_muted" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "chat_locked" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "locked_types" VARCHAR(255) NOT NULL DEFAULT \\'\\'',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "english_only_enabled" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "summary_cooldown_sec" INTEGER NOT NULL DEFAULT 60',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "star_balance" INTEGER NOT NULL DEFAULT 0',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_giveaway_enabled" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_top_n" INTEGER NOT NULL DEFAULT 5',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_label" VARCHAR(64) NOT NULL DEFAULT \\'Teddy Bear (15⭐)\\'',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_id" VARCHAR(64)',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_cost" INTEGER NOT NULL DEFAULT 15',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_comment" VARCHAR(256) NOT NULL DEFAULT \\'\\'',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_last_payout_day" VARCHAR(16)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "card_chat_id" BIGINT',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "card_message_id" BIGINT',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "inline_message_id" VARCHAR(128)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "duration_sec" INTEGER NOT NULL DEFAULT 300',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "ends_at" TIMESTAMPTZ',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "required_chat_id" BIGINT',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "required_chat_title" VARCHAR(255)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "required_chat_url" VARCHAR(255)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "broadcast_sent" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE gift_airdrop_claims ADD COLUMN IF NOT EXISTS "first_name" VARCHAR(64)',
                'ALTER TABLE gift_airdrop_claims ADD COLUMN IF NOT EXISTS "is_winner" BOOLEAN NOT NULL DEFAULT FALSE',
            ]
            for stmt in pg_migrations:
                sync_conn.exec_driver_sql(stmt)

        async with engine.begin() as conn:
            await conn.run_sync(_ensure_postgres_schema)
        logger.info("PostgreSQL schema ready")

    redis: Redis | None = None
    if cfg.redis_url.strip():
        redis = Redis.from_url(cfg.redis_url, encoding="utf-8", decode_responses=True)
        await redis.ping()
        storage = RedisStorage(redis=redis)
        logger.info("Connected to Redis")
    else:
        storage = MemoryStorage()
        logger.info("REDIS_URL empty — using MemoryStorage")

    bot = Bot(
        token=cfg.bot_token.get_secret_value(),
        default=DefaultBotProperties(parse_mode=ParseMode.HTML),
    )
    bot.session.middleware(CustomEmojiRequestMiddleware())
    dp = Dispatcher(storage=storage)

    # Outer & inner middlewares
    dp.update.outer_middleware(StructuredErrorMiddleware())
    dp.update.outer_middleware(DatabaseSessionMiddleware(get_session_factory(), redis))
    dp.message.middleware(PermissionContextMiddleware())
    dp.callback_query.middleware(PermissionContextMiddleware())

    # Routers (ordered: owner -> giveaway -> commands -> reports -> settings -> moderation)
    dp.include_router(owner.router)
    dp.include_router(giveaway.router)
    dp.include_router(commands.router)
    dp.include_router(reports.router)
    dp.include_router(settings_handler.router)
    dp.include_router(moderation.router)

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop_event.set)

    health_runner = await start_health_server(redis, cfg.health_host, cfg.health_port)
    sweeper_task = asyncio.create_task(
        run_sweeper(bot, redis, cfg.scheduler_interval_sec, stop_event)
    )
    giveaway_task = asyncio.create_task(run_giveaway_ticker(bot, stop_event))
    giveaway.schedule_stale_broadcast_cleanup(bot)
    await configure_bot_commands(bot)

    logger.info("Elite Moderation (@elitemoderationbot) starting long polling...")
    try:
        polling_task = asyncio.create_task(
            dp.start_polling(bot, allowed_updates=dp.resolve_used_update_types())
        )
        stop_wait = asyncio.create_task(stop_event.wait())
        done, pending = await asyncio.wait(
            {polling_task, stop_wait}, return_when=asyncio.FIRST_COMPLETED
        )
        for task in pending:
            task.cancel()
        if polling_task in done and not polling_task.cancelled():
            polling_task.result()
    finally:
        stop_event.set()
        sweeper_task.cancel()
        giveaway_task.cancel()
        with suppress(asyncio.CancelledError):
            await sweeper_task
        with suppress(asyncio.CancelledError):
            await giveaway_task
        await giveaway.cancel_background_tasks()
        await cancel_pending_auto_deletes()
        if health_runner is not None:
            await health_runner.cleanup()
        await bot.session.close()
        if redis is not None:
            await redis.aclose()
        await close_engine()
        logger.info("Elite Moderation shut down cleanly")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
`,
  },
  {
    path: 'tg_guardian/requirements.txt',
    language: 'txt',
    category: 'Root',
    summary: 'Pinned runtime and testing dependencies for Python 3.12+ ARM64.',
    content: `aiogram>=3.25.0,<4.0
aiohttp>=3.9.0
SQLAlchemy>=2.0.36,<2.1
asyncpg>=0.30.0
alembic>=1.14.0
redis>=5.2.0
pydantic>=2.10.3,<3.0
pydantic-settings>=2.6.1,<3.0
python-dotenv>=1.0.1
structlog>=24.4.0
pytest>=8.3.4
pytest-asyncio>=0.24.0
aiosqlite>=0.20.0
`,
  },
  {
    path: 'tg_guardian/.env.example',
    language: 'env',
    category: 'Root',
    summary: 'Template environment configuration — never commit real secrets or .env files.',
    content: `# Telegram Bot Token from @BotFather (REQUIRED)
BOT_TOKEN=123456789:REPLACE_WITH_YOUR_REAL_BOT_TOKEN

# Comma-separated numeric Telegram user IDs of the bot owner(s) for /dashboard
SUPER_ADMIN_IDS=

# Fadehost / single-container default (zero extra setup): SQLite async file
DATABASE_URL=sqlite+aiosqlite:///./tg_guardian.db
# Optional external PostgreSQL override:
# DATABASE_URL=postgresql+asyncpg://guardian:CHANGE_STRONG_PASSWORD@HOST:5432/tg_guardian
DB_POOL_SIZE=10
DB_MAX_OVERFLOW=20
DB_ECHO=false

# Redis (leave empty on single-container hosting to use MemoryStorage)
REDIS_URL=
# Optional external Redis override:
# REDIS_URL=redis://127.0.0.1:6379/0
REDIS_PREFIX=tgg

# Default moderation thresholds (overridable per group)
DEFAULT_WARN_LIMIT=3
DEFAULT_WARN_EXPIRY_HOURS=168
DEFAULT_MUTE_MINUTES=60
DEFAULT_CAPTCHA_TIMEOUT_SEC=120
DEFAULT_FLOOD_LIMIT=5
DEFAULT_FLOOD_WINDOW_SEC=5
DEFAULT_RAID_THRESHOLD=8
DEFAULT_RAID_WINDOW_SEC=10

# Optional AI summary (/summary) — Groq, OpenRouter, Gemini, or built-in offline fallback
GROQ_API_KEY=
GROQ_MODEL=llama-3.3-70b-versatile
OPENROUTER_API_KEY=
OPENROUTER_MODEL=meta-llama/llama-3.3-70b-instruct:free
GEMINI_API_KEY=
GEMINI_MODEL=gemini-helium

# Logging & loopback /healthz endpoint
LOG_LEVEL=INFO
HEALTH_HOST=127.0.0.1
HEALTH_PORT=8081
SCHEDULER_INTERVAL_SEC=15
`,
  },
  {
    path: 'tg_guardian/alembic.ini',
    language: 'ini',
    category: 'Root',
    summary: 'Alembic configuration pointing to async database/migrations environment.',
    content: `[alembic]
script_location = database/migrations
prepend_sys_path = .
sqlalchemy.url =

[loggers]
keys = root,sqlalchemy,alembic

[handlers]
keys = console

[formatters]
keys = generic

[logger_root]
level = WARN
handlers = console

[logger_sqlalchemy]
level = WARN
handlers =
qualname = sqlalchemy.engine

[logger_alembic]
level = INFO
handlers =
qualname = alembic

[handler_console]
class = StreamHandler
args = (sys.stderr,)
level = NOTSET
formatter = generic

[formatter_generic]
format = %(levelname)-5.5s [%(name)s] %(message)s
`,
  },
  {
    path: 'tg_guardian/README.md',
    language: 'markdown',
    category: 'Root',
    summary: 'Architecture overview, command index, and Oracle Cloud Always Free ARM64 setup guide.',
    content: `# Elite Moderation (@elitemoderationbot)

Deterministic, multi-group Telegram moderation bot built with Python 3.12+, Aiogram 3, SQLite/PostgreSQL, SQLAlchemy 2, Alembic, and optional Redis.

**Zero AI Moderation.** Every enforcement rule (bans, warns, mutes, filters, links, flood, raids) is transparent, deterministic, fast, and isolated per group. Admins and owners are exempt from all moderation restrictions. AI is only used optionally for \`/summary\` when \`GEMINI_API_KEY\` is set.

## Core Modules
- **Owner Dashboard (\`/dashboard\`)**: Bot-owner-only dashboard with **Groups** (Lock/Unlock), **Live** (active giveaways & timed airdrops), **People**, **Logs**, and **Payments** (including fees, refunds, and active airdrops).
- **Giveaways, Pins & Star Gifts (\`/sendgifts\`, \`/pickgc\`, \`/giveaway\`, \`/daily\`, \`/airdrop\`, \`/endgiveaway\`, \`/pin\`, \`/unpin\`)**: Send Star gifts (up to 100⭐), run live events or \`/daily\` top-chatter giveaways (auto-pinning race starts), pin/unpin messages for group admins, or create timed luck-based \`/airdrop\` raffles (2–15 min) with Must-Join checks and auto-expiring bot broadcasts.
- **Moderation & Auto-Clean**: \`/warn\`, \`/dwarn\`, \`/warns\`, \`/mute\`, \`/dmute\`, \`/unmute\`, \`/ban\`, \`/dban\`, \`/unban\`, \`/kick\`, \`/promote\`, \`/demote\`, \`/info\`, and \`/id\` work by reply, \`@username\`, or numeric user ID, displaying explicit reasons alongside warnings/bans and a one-tap \`Remove warn (admin only)\` button; admin/bot command messages auto-delete after 2 minutes.
- **AI Chat Summary (\`/summary\`)**: Recaps missed group messages via Gemini/Groq/OpenRouter with shared cooldown flood protection and offline fallback.
- **Anti-Spam / Anti-Flood (\`/setflood\`) / Anti-Link / Word Filters / Anti-Raid / CAPTCHA (\`/captcha on|off\`)**.
- **Warnings & Punishments**: Escalates to automatic **ban** when warnings hit the configured limit (\`warn_limit = 3\` default), clears warnings on ban, and parses durations (\`10m\`, \`2h\`, \`3d\`).
- **Logging**: Dedicated moderation log channel recording user ID, username, group ID, action, reason, admin, and UTC timestamp.

## Quick Start (Fadehost — Python Container)
1. Upload \`tg_guardian.zip\` in the Fadehost File Manager and extract into the server root (so \`bot.py\` and \`requirements.txt\` sit at top level).
2. In **Startup**, set:
   - **Startup File / Main Script**: \`bot.py\`
   - **Requirements File**: \`requirements.txt\` (or install automatically on boot)
3. Copy \`.env.example\` to \`.env\` and set \`BOT_TOKEN\`. Leave \`DATABASE_URL=sqlite+aiosqlite:///./tg_guardian.db\` and \`REDIS_URL=\` empty for instant zero-service startup on Fadehost (or plug in external PostgreSQL/Redis URLs later).
4. Press **Start** — SQLite/PostgreSQL tables and migrations are initialized automatically on boot.

## Optional: Local Docker
\`\`\`bash
cp .env.example .env
# Edit BOT_TOKEN, POSTGRES_PASSWORD, and DATABASE_URL (and REDIS_URL=redis://redis:6379/0)
docker compose up -d --build
\`\`\`

## Optional: VPS / Oracle Cloud (Systemd)
\`\`\`bash
sudo apt update && sudo apt install -y python3.12 python3.12-venv postgresql redis-server
python3.12 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# Database schema is initialized automatically on first launch
pytest -q
sudo cp systemd/tg-guardian.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now tg-guardian
\`\`\`

## Security Posture
- Never commit \`.env\` or hardcode bot tokens.
- Verify native Telegram administrator permissions on every privileged command.
- Prevent duplicate punishment races and never expose stack traces to Telegram chats.
`,
  },
];
