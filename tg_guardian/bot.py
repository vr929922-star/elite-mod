from __future__ import annotations

import asyncio
import logging
import os
import signal
import sys
from contextlib import suppress
from pathlib import Path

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
    MenuButtonWebApp,
    WebAppInfo,
)
from redis.asyncio import Redis

from config import get_settings
from database.engine import close_engine, get_session_factory, init_engine
from database.models import Base
from handlers import commands, giveaway, group_events, owner
from middlewares.db import DatabaseSessionMiddleware
from middlewares.error_handler import StructuredErrorMiddleware
from middlewares.permissions import PermissionContextMiddleware
from modules.giveaway.daily_stars import process_due_daily_payouts
from modules.giveaway.service import giveaway_service
from utils.auto_delete import cancel_pending_auto_deletes, sweep_due_auto_deletes
from utils.custom_emoji import CustomEmojiRequestMiddleware
from utils.logging_setup import configure_logging
from webapp_api import register_webapp_routes

logger = logging.getLogger("elitemoderationbot.bot")

GROUP_COMMANDS = [
    BotCommand(command="eligibility", description="Check your active giveaway eligibility card"),
    BotCommand(command="dailyrace", description="Show active 24h daily race Top 10 card"),
    BotCommand(command="leaderboard", description="Show group Top 10 chatters card"),
    BotCommand(command="rank", description="Show member rank card (or reply/tag)"),
    BotCommand(command="stats", description="Show your Host Stats PNG card"),
    BotCommand(command="start", description="Show giveaway bot info"),
    BotCommand(command="help", description="Show giveaway commands"),
    BotCommand(command="id", description="Get chat or user ID"),
]

PRIVATE_COMMANDS = [
    BotCommand(command="start", description="Open Giveaways & Races menu"),
    BotCommand(command="stats", description="View your Host Stats PNG card"),
    BotCommand(command="help", description="Open command reference"),
    BotCommand(command="pickgc", description="Select connected group/channel"),
    BotCommand(command="giveaway", description="Timed raffle, Hold Still, or Chat Race"),
    BotCommand(command="daily", description="24h free top-chatter race setup"),
    BotCommand(command="airdrop", description="Host a free timed raffle giveaway (alias)"),
    BotCommand(command="endairdrop", description="End active giveaway & draw winners now"),
    BotCommand(command="endgiveaway", description="Stop active live event"),
    BotCommand(command="cancel", description="Cancel active giveaway setup"),
    BotCommand(command="dashboard", description="Owner: Live Giveaways, Groups, People & History"),
    BotCommand(command="broadcast", description="Owner: send an update to users and groups"),
    BotCommand(command="id", description="Get your Telegram user ID"),
]


async def configure_bot_commands(bot: Bot) -> None:
    try:
        await bot.set_my_commands(GROUP_COMMANDS, scope=BotCommandScopeDefault())
        await bot.set_my_commands(GROUP_COMMANDS, scope=BotCommandScopeAllGroupChats())
        await bot.set_my_commands(GROUP_COMMANDS, scope=BotCommandScopeAllChatAdministrators())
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
    """Persistent DB-backed sweep loop so 24-hour daily race payouts survive restarts."""
    del redis
    session_factory = get_session_factory()

    while not stop_event.is_set():
        try:
            async with session_factory() as session:
                await process_due_daily_payouts(bot, session)
                await session.commit()
        except Exception:
            logger.exception("Sweeper iteration failed")

        try:
            await sweep_due_auto_deletes(bot)
        except Exception:
            logger.exception("Auto-delete sweeper failed")

        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(stop_event.wait(), timeout=interval_sec)


async def run_giveaway_ticker(bot: Bot, stop_event: asyncio.Event) -> None:
    """Resolves active live giveaways and due timed raffle giveaways."""
    while not stop_event.is_set():
        try:
            await giveaway_service.process_finished(bot)
        except Exception:
            logger.exception("Giveaway ticker error")
        try:
            await giveaway.process_due_airdrop_raffles(bot)
        except Exception:
            logger.exception("Airdrop raffle ticker error")
        try:
            await giveaway.refresh_active_airdrop_cards(bot)
        except Exception:
            logger.exception("Airdrop card refresh ticker error")
        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(stop_event.wait(), timeout=1.0)


async def start_health_server(
    redis: Redis | None,
    host: str,
    port: int,
    *,
    bot: Bot | None = None,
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

    @web.middleware
    async def security_headers_middleware(request: web.Request, handler) -> web.StreamResponse:
        resp = await handler(request)
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("Referrer-Policy", "no-referrer")
        return resp

    app = web.Application(
        client_max_size=8 * 1024 * 1024,
        middlewares=[security_headers_middleware],
    )
    app.router.add_get("/healthz", healthz)

    if bot is not None:
        root_dist = Path(__file__).resolve().parent.parent / "dist"
        local_dist = Path(__file__).resolve().parent / "dist"
        dist_dir = root_dist if root_dist.is_dir() else (local_dist if local_dist.is_dir() else None)
        register_webapp_routes(app, bot, dist_dir=dist_dir)

    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, host=host, port=port)
    await site.start()
    logger.info("Web & health server bound to http://%s:%d", host, port)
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
            legacy_tables = ("daily_chat_counts",)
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
                "star_balance": "INTEGER NOT NULL DEFAULT 0",
                "daily_giveaway_enabled": "BOOLEAN NOT NULL DEFAULT 0",
                "daily_top_n": "INTEGER NOT NULL DEFAULT 5",
                "daily_gift_label": "VARCHAR(64) NOT NULL DEFAULT '🧸 Teddy (15⭐)'",
                "daily_gift_id": "VARCHAR(64)",
                "daily_gift_cost": "INTEGER NOT NULL DEFAULT 15",
                "daily_gift_comment": "VARCHAR(256) NOT NULL DEFAULT ''",
                "daily_last_payout_day": "VARCHAR(24)",
            }
            for col_name, col_ddl in gs_migrations.items():
                if existing_gs_cols and col_name not in existing_gs_cols:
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
            if existing_user_cols and "has_dm" not in existing_user_cols:
                sync_conn.exec_driver_sql(
                    'ALTER TABLE users ADD COLUMN "has_dm" BOOLEAN NOT NULL DEFAULT 0'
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
                "host_name": "VARCHAR(64)",
                "duration_sec": "INTEGER NOT NULL DEFAULT 300",
                "ends_at": "DATETIME",
                "required_chat_id": "BIGINT",
                "required_chat_title": "VARCHAR(255)",
                "required_chat_url": "VARCHAR(255)",
                "extra_required_chats": "TEXT",
                "bonus_channels": "TEXT",
                "min_messages": "INTEGER NOT NULL DEFAULT 0",
                "msg_chat_id": "BIGINT",
                "msg_chat_title": "VARCHAR(255)",
                "msg_chat_url": "VARCHAR(255)",
                "msg_bonus_per": "INTEGER NOT NULL DEFAULT 0",
                "msg_bonus_max": "INTEGER NOT NULL DEFAULT 0",
                "ref_bonus_max": "INTEGER NOT NULL DEFAULT 0",
                "is_custom_prize": "BOOLEAN NOT NULL DEFAULT 0",
                "banner_file_id": "VARCHAR(255)",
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
                "referred_by": "BIGINT",
                "bonus_entries": "INTEGER NOT NULL DEFAULT 0",
                "channel_bonus": "INTEGER NOT NULL DEFAULT 0",
                "msg_bonus": "INTEGER NOT NULL DEFAULT 0",
            }.items():
                if existing_adc_cols and col_name not in existing_adc_cols:
                    sync_conn.exec_driver_sql(
                        f'ALTER TABLE gift_airdrop_claims ADD COLUMN "{col_name}" {col_ddl}'
                    )

            # Rebuild leaf tables if an older DB left behind removed NOT NULL columns
            # (e.g. legacy group_settings.antilink_enabled) that break new inserts.
            safe_rebuild_tables = (
                "group_settings",
                "users",
                "daily_chat_counts",
                "star_payments",
                "gift_airdrop_claims",
                "gift_airdrop_broadcasts",
            )
            for tbl_name in safe_rebuild_tables:
                table_obj = Base.metadata.tables.get(tbl_name)
                if table_obj is None:
                    continue
                pragma_rows = sync_conn.exec_driver_sql(
                    f'PRAGMA table_info("{tbl_name}")'
                ).fetchall()
                if not pragma_rows:
                    continue
                model_cols = list(table_obj.columns.keys())
                model_col_set = set(model_cols)
                stale_notnull = [
                    str(c[1])
                    for c in pragma_rows
                    if str(c[1]) not in model_col_set
                    and int(c[3] or 0) == 1
                    and c[4] is None
                ]
                if not stale_notnull:
                    continue
                old_col_names = [str(c[1]) for c in pragma_rows]
                copy_cols = [c for c in model_cols if c in old_col_names]
                backup_name = f"{tbl_name}__legacy"
                sync_conn.exec_driver_sql(f'DROP TABLE IF EXISTS "{backup_name}"')
                sync_conn.exec_driver_sql(
                    f'ALTER TABLE "{tbl_name}" RENAME TO "{backup_name}"'
                )
                for idx_row in sync_conn.exec_driver_sql(
                    f"SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='{backup_name}' AND sql IS NOT NULL"
                ).fetchall():
                    sync_conn.exec_driver_sql(f'DROP INDEX IF EXISTS "{idx_row[0]}"')
                table_obj.create(sync_conn)
                if copy_cols:
                    col_list = ", ".join(f'"{c}"' for c in copy_cols)
                    sync_conn.exec_driver_sql(
                        f'INSERT INTO "{tbl_name}" ({col_list}) SELECT {col_list} FROM "{backup_name}"'
                    )
                sync_conn.exec_driver_sql(f'DROP TABLE "{backup_name}"')
                logger.info(
                    "Migrated legacy SQLite table %s (dropped stale NOT NULL columns: %s)",
                    tbl_name,
                    ", ".join(stale_notnull),
                )

        async with engine.begin() as conn:
            await conn.run_sync(_ensure_sqlite_schema)
        logger.info("SQLite schema ready (Bot-Hosting single-container mode)")
    else:
        def _ensure_postgres_schema(sync_conn) -> None:
            Base.metadata.create_all(sync_conn)
            pg_migrations = [
                'ALTER TABLE users ADD COLUMN IF NOT EXISTS "airdrop_alerts_muted" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE users ADD COLUMN IF NOT EXISTS "has_dm" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "star_balance" INTEGER NOT NULL DEFAULT 0',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_giveaway_enabled" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_top_n" INTEGER NOT NULL DEFAULT 5',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_label" VARCHAR(64) NOT NULL DEFAULT \'🧸 Teddy (15⭐)\'',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_id" VARCHAR(64)',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_cost" INTEGER NOT NULL DEFAULT 15',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_gift_comment" VARCHAR(256) NOT NULL DEFAULT \'\'',
                'ALTER TABLE group_settings ADD COLUMN IF NOT EXISTS "daily_last_payout_day" VARCHAR(24)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "card_chat_id" BIGINT',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "card_message_id" BIGINT',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "inline_message_id" VARCHAR(128)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "host_name" VARCHAR(64)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "duration_sec" INTEGER NOT NULL DEFAULT 300',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "ends_at" TIMESTAMPTZ',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "required_chat_id" BIGINT',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "required_chat_title" VARCHAR(255)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "required_chat_url" VARCHAR(255)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "extra_required_chats" TEXT',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "bonus_channels" TEXT',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "min_messages" INTEGER NOT NULL DEFAULT 0',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "msg_chat_id" BIGINT',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "msg_chat_title" VARCHAR(255)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "msg_chat_url" VARCHAR(255)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "msg_bonus_per" INTEGER NOT NULL DEFAULT 0',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "msg_bonus_max" INTEGER NOT NULL DEFAULT 0',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "ref_bonus_max" INTEGER NOT NULL DEFAULT 0',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "is_custom_prize" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "banner_file_id" VARCHAR(255)',
                'ALTER TABLE gift_airdrops ADD COLUMN IF NOT EXISTS "broadcast_sent" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE gift_airdrop_claims ADD COLUMN IF NOT EXISTS "first_name" VARCHAR(64)',
                'ALTER TABLE gift_airdrop_claims ADD COLUMN IF NOT EXISTS "is_winner" BOOLEAN NOT NULL DEFAULT FALSE',
                'ALTER TABLE gift_airdrop_claims ADD COLUMN IF NOT EXISTS "referred_by" BIGINT',
                'ALTER TABLE gift_airdrop_claims ADD COLUMN IF NOT EXISTS "bonus_entries" INTEGER NOT NULL DEFAULT 0',
                'ALTER TABLE gift_airdrop_claims ADD COLUMN IF NOT EXISTS "channel_bonus" INTEGER NOT NULL DEFAULT 0',
                'ALTER TABLE gift_airdrop_claims ADD COLUMN IF NOT EXISTS "msg_bonus" INTEGER NOT NULL DEFAULT 0',
            ]
            for stmt in pg_migrations:
                sync_conn.exec_driver_sql(stmt)

            from sqlalchemy import text as sa_text

            for tbl_name, table_obj in Base.metadata.tables.items():
                model_col_set = set(table_obj.columns.keys())
                rows = sync_conn.execute(
                    sa_text(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_schema = current_schema() AND table_name = :tbl "
                        "AND is_nullable = 'NO' AND column_default IS NULL"
                    ),
                    {"tbl": tbl_name},
                ).fetchall()
                for (col_name,) in rows:
                    if str(col_name) not in model_col_set:
                        sync_conn.exec_driver_sql(
                            f'ALTER TABLE "{tbl_name}" ALTER COLUMN "{col_name}" DROP NOT NULL'
                        )
                        logger.info(
                            "Relaxed legacy PostgreSQL column %s.%s to DROP NOT NULL",
                            tbl_name,
                            col_name,
                        )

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

    # Routers (ordered: owner -> giveaway -> commands -> group_events)
    dp.include_router(owner.router)
    dp.include_router(giveaway.router)
    dp.include_router(commands.router)
    dp.include_router(group_events.router)

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop_event.set)

    env_server_port = os.environ.get("SERVER_PORT", "").strip()
    if cfg.server_port:
        bind_host, bind_port = "0.0.0.0", int(cfg.server_port)
    elif env_server_port.isdigit():
        bind_host, bind_port = "0.0.0.0", int(env_server_port)
    else:
        bind_host, bind_port = cfg.health_host, cfg.health_port

    health_runner = await start_health_server(redis, bind_host, bind_port, bot=bot)
    sweeper_task = asyncio.create_task(
        run_sweeper(bot, redis, cfg.scheduler_interval_sec, stop_event)
    )
    giveaway_task = asyncio.create_task(run_giveaway_ticker(bot, stop_event))
    giveaway.schedule_stale_broadcast_cleanup(bot)
    await configure_bot_commands(bot)

    webapp_url = (cfg.webapp_url or os.environ.get("WEBAPP_URL", "")).strip()
    if webapp_url.startswith("https://"):
        root_idx = Path(__file__).resolve().parent.parent / "dist" / "index.html"
        local_idx = Path(__file__).resolve().parent / "dist" / "index.html"
        idx_file = root_idx if root_idx.is_file() else (local_idx if local_idx.is_file() else None)
        versioned_url = webapp_url
        if idx_file is not None:
            sep = "&" if "?" in webapp_url else "?"
            versioned_url = f"{webapp_url}{sep}v={int(idx_file.stat().st_mtime)}"
        try:
            await bot.set_chat_menu_button(
                menu_button=MenuButtonWebApp(
                    text="Open App",
                    web_app=WebAppInfo(url=versioned_url),
                )
            )
            logger.info("Registered Telegram Menu Button -> %s", versioned_url)
        except Exception as exc:
            logger.warning("Could not register Telegram Menu Button (%s): %s", versioned_url, exc)
    else:
        logger.warning("WEBAPP_URL not set to an https:// URL — Telegram Menu Button skipped.")

    logger.info("Elite Giveaways (@elitemoderationbot) starting long polling...")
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
        await owner.cancel_broadcast_tasks()
        await cancel_pending_auto_deletes()
        if health_runner is not None:
            await health_runner.cleanup()
        await bot.session.close()
        if redis is not None:
            await redis.aclose()
        await close_engine()
        logger.info("Elite Giveaways shut down cleanly")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
