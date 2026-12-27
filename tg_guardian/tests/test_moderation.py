from __future__ import annotations

import pytest
from unittest.mock import AsyncMock
from aiogram.enums import ChatMemberStatus
from aiogram.exceptions import TelegramBadRequest
from utils.permissions import is_user_admin
from services.duration_parser import parse_duration
from middlewares.error_handler import StructuredErrorMiddleware


@pytest.mark.asyncio
async def test_admin_permission_checks():
    bot = AsyncMock()
    creator = AsyncMock(status=ChatMemberStatus.CREATOR)
    member = AsyncMock(status=ChatMemberStatus.MEMBER)

    bot.get_chat_member.return_value = creator
    assert await is_user_admin(bot, -1001, 10) is True

    bot.get_chat_member.return_value = member
    assert await is_user_admin(bot, -1001, 11) is False


@pytest.mark.asyncio
async def test_admin_permission_fails_closed_on_api_error():
    bot = AsyncMock()
    bot.get_chat_member.side_effect = TelegramBadRequest(method=None, message="chat not found")
    assert await is_user_admin(bot, -1001, 99) is False


def test_duration_parser():
    assert parse_duration("30m") == 1800
    assert parse_duration("2h") == 7200
    assert parse_duration("3d") == 259200
    assert parse_duration("0m") is None
    assert parse_duration("invalid") is None


@pytest.mark.asyncio
async def test_error_middleware_swallows_stack_trace():
    mw = StructuredErrorMiddleware()

    async def boom(event, data):
        raise RuntimeError("sensitive internal error")

    result = await mw(boom, object(), {})
    assert result is None
