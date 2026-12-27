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
from utils.logging_setup import configure_logging

logger = logging.getLogger("elitemoderationbot.bot")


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
                if redis is not None:
                    await antiraid_service.expire_lockdowns(session)
                await warning_service.purge_expired_warnings(session)
                await process_due_daily_payouts(bot, session)
                await session.commit()
        except Exception:
            logger.exception("Sweeper iteration failed")

        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(stop_event.wait(), timeout=interval_sec)


async def run_giveaway_ticker(bot: Bot, stop_event: asyncio.Event) -> None:
    """Resolves active King-of-the-Hill giveaway winners every second."""
    while not stop_event.is_set():
        try:
            await giveaway_service.process_finished(bot)
        except Exception:
            logger.exception("Giveaway ticker error")
        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(stop_event.wait(), timeout=1.0)


async def start_health_server(
    redis: Redis, host: str, port: int
) -> web.AppRunner:
    async def healthz(_: web.Request) -> web.Response:
        try:
            await redis.ping()
            return web.json_response({"status": "ok", "service": "tg_guardian"})
        except Exception:
            return web.json_response(
                {"status": "degraded", "service": "tg_guardian"}, status=503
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
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        logger.info("SQLite schema ready (Fadehost single-container mode)")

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

    health_runner = None
    if redis is not None:
        health_runner = await start_health_server(redis, cfg.health_host, cfg.health_port)
    sweeper_task = asyncio.create_task(
        run_sweeper(bot, redis, cfg.scheduler_interval_sec, stop_event)
    )
    giveaway_task = asyncio.create_task(run_giveaway_ticker(bot, stop_event))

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
