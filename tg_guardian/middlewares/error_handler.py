from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable
from aiogram import BaseMiddleware
from aiogram.exceptions import TelegramAPIError
from aiogram.types import TelegramObject

logger = logging.getLogger("tg_guardian.errors")


class StructuredErrorMiddleware(BaseMiddleware):
    async def __call__(
        self,
        handler: Callable[[TelegramObject, dict[str, Any]], Awaitable[Any]],
        event: TelegramObject,
        data: dict[str, Any],
    ) -> Any:
        try:
            return await handler(event, data)
        except TelegramAPIError as exc:
            logger.warning("Telegram API error handled: %s", exc)
            return None
        except Exception:
            logger.exception("Unhandled update processing exception")
            return None
