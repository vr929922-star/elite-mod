from __future__ import annotations

from typing import Any, Awaitable, Callable
from aiogram import BaseMiddleware
from aiogram.types import CallbackQuery, Message, TelegramObject
from utils.permissions import is_group_owner, is_user_admin


class PermissionContextMiddleware(BaseMiddleware):
    async def __call__(
        self,
        handler: Callable[[TelegramObject, dict[str, Any]], Awaitable[Any]],
        event: TelegramObject,
        data: dict[str, Any],
    ) -> Any:
        chat = None
        user = None
        if isinstance(event, Message):
            chat, user = event.chat, event.from_user
        elif isinstance(event, CallbackQuery) and event.message:
            chat, user = event.message.chat, event.from_user

        if chat and user and chat.type in {"group", "supergroup"}:
            data["is_admin"] = await is_user_admin(event.bot, chat.id, user.id)
            data["is_group_owner"] = await is_group_owner(event.bot, chat.id, user.id)
        else:
            data["is_admin"] = False
            data["is_group_owner"] = False

        return await handler(event, data)
