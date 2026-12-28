from __future__ import annotations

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
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "locked_types" VARCHAR(255) NOT NULL DEFAULT \'\'',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "english_only_enabled" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "summary_cooldown_sec" INTEGER NOT NULL DEFAULT 60',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "star_balance" INTEGER NOT NULL DEFAULT 0',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_giveaway_enabled" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_top_n" INTEGER NOT NULL DEFAULT 5',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_label" VARCHAR(64) NOT NULL DEFAULT \'Teddy Bear (15⭐)\'',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_id" VARCHAR(64)',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_cost" INTEGER NOT NULL DEFAULT 15',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_comment" VARCHAR(256) NOT NULL DEFAULT \'\'',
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
