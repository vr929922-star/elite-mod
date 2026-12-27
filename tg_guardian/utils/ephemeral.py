from __future__ import annotations

import logging
from typing import Any
import aiohttp
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from aiogram.types import InlineKeyboardMarkup

logger = logging.getLogger("tg_guardian.ephemeral")


def _api_url(bot: Bot, method: str) -> str:
    return f"https://api.telegram.org/bot{bot.token}/{method}"


async def send_ephemeral_message(
    bot: Bot,
    chat_id: int,
    receiver_user_id: int,
    text: str,
    reply_markup: InlineKeyboardMarkup | None = None,
    parse_mode: str = "HTML",
) -> tuple[int | None, bool]:
    """
    Sends an ephemeral message ("Only visible to you") in a group chat using
    Telegram Bot API 10.3+ ephemeral_message_parameters (with 10.2 fallback).
    Returns (message_id, is_ephemeral).
    """
    markup_dict: dict[str, Any] | None = (
        reply_markup.model_dump(exclude_none=True) if reply_markup else None
    )
    payload_v103: dict[str, Any] = {
        "chat_id": chat_id,
        "text": text,
        "parse_mode": parse_mode,
        "ephemeral_message_parameters": {"receiver_user_id": receiver_user_id},
    }
    if markup_dict:
        payload_v103["reply_markup"] = markup_dict

    timeout = aiohttp.ClientTimeout(total=10)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as http:
            async with http.post(_api_url(bot, "sendMessage"), json=payload_v103) as resp:
                data = await resp.json()
                if data.get("ok") and isinstance(data.get("result"), dict):
                    res = data["result"]
                    return int(res.get("ephemeral_message_id") or res.get("message_id") or 0) or None, True
                logger.warning("Ephemeral v10.3 sendMessage rejected: %s", data)

            # Bot API 10.2 fallback (top-level receiver_user_id)
            payload_v102 = {
                "chat_id": chat_id,
                "text": text,
                "parse_mode": parse_mode,
                "receiver_user_id": receiver_user_id,
            }
            if markup_dict:
                payload_v102["reply_markup"] = markup_dict
            async with http.post(_api_url(bot, "sendMessage"), json=payload_v102) as resp2:
                data2 = await resp2.json()
                if data2.get("ok") and isinstance(data2.get("result"), dict):
                    res2 = data2["result"]
                    return int(res2.get("ephemeral_message_id") or res2.get("message_id") or 0) or None, True
                logger.warning("Ephemeral v10.2 fallback rejected, using standard message: %s", data2)
    except Exception as exc:
        logger.warning("Ephemeral HTTP call failed, falling back to standard message: %s", exc)

    # Last-resort fallback for older Telegram clients/servers
    try:
        sent = await bot.send_message(
            chat_id=chat_id,
            text=text,
            parse_mode=parse_mode,
            reply_markup=reply_markup,
        )
        return sent.message_id, False
    except TelegramAPIError as exc:
        logger.warning("Failed to send CAPTCHA prompt: %s", exc)
        return None, False


async def delete_ephemeral_or_normal(
    bot: Bot,
    chat_id: int,
    message_id: int,
    receiver_user_id: int | None = None,
) -> None:
    if receiver_user_id is not None:
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as http:
                async with http.post(
                    _api_url(bot, "deleteEphemeralMessage"),
                    json={
                        "chat_id": chat_id,
                        "message_id": message_id,
                        "receiver_user_id": receiver_user_id,
                    },
                ) as resp:
                    data = await resp.json()
                    if data.get("ok"):
                        return
        except Exception:
            pass
    try:
        await bot.delete_message(chat_id=chat_id, message_id=message_id)
    except TelegramAPIError:
        pass
