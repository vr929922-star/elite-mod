from __future__ import annotations

from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup
from database.models import GroupSettings


def captcha_keyboard(token: str) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="Verify Human Access", callback_data=f"captcha:{token}"
                )
            ]
        ]
    )


def settings_keyboard(cfg: GroupSettings) -> InlineKeyboardMarkup:
    def state(flag: bool) -> str:
        return "ON" if flag else "OFF"

    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text=f"Anti-Link: {state(cfg.antilink_enabled)}",
                    callback_data="cfg:toggle:antilink_enabled",
                ),
                InlineKeyboardButton(
                    text=f"Anti-Flood: {state(cfg.antiflood_enabled)}",
                    callback_data="cfg:toggle:antiflood_enabled",
                ),
            ],
            [
                InlineKeyboardButton(
                    text=f"Anti-Spam: {state(cfg.antispam_enabled)}",
                    callback_data="cfg:toggle:antispam_enabled",
                ),
                InlineKeyboardButton(
                    text=f"Anti-Raid: {state(cfg.antiraid_enabled)}",
                    callback_data="cfg:toggle:antiraid_enabled",
                ),
            ],
            [
                InlineKeyboardButton(
                    text=f"CAPTCHA: {state(cfg.captcha_enabled)}",
                    callback_data="cfg:toggle:captcha_enabled",
                ),
                InlineKeyboardButton(
                    text=f"English-Only: {state(cfg.english_only_enabled)}",
                    callback_data="cfg:toggle:english_only_enabled",
                ),
            ],
            [
                InlineKeyboardButton(
                    text=f"Chat Lock: {state(cfg.chat_locked)}",
                    callback_data="cfg:toggle:chat_locked",
                ),
            ],
        ]
    )
