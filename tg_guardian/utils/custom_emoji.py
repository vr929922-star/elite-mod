from __future__ import annotations

import logging
import os
import re
from typing import Any, Awaitable, Callable

from aiogram.client.default import Default
from aiogram.client.session.middlewares.base import BaseRequestMiddleware
from aiogram.exceptions import TelegramBadRequest
from aiogram.methods import (
    EditMessageCaption,
    EditMessageText,
    SendAnimation,
    SendDocument,
    SendMessage,
    SendPhoto,
    SendVideo,
)
from aiogram.methods.base import TelegramMethod, TelegramType

logger = logging.getLogger("elitemoderationbot.emoji")

# Exact mapping of all 44 bot emojis -> Telegram custom emoji IDs.
# Telegram renders <tg-emoji emoji-id="ID">emoji</tg-emoji> automatically
# when the bot owner has Telegram Premium (or a Fragment collectible username),
# and falls back to the standard emoji otherwise.
CUSTOM_EMOJI_MAP: dict[str, str] = {
    # General & Status (1–14)
    "✅": "5895514131896733546",
    "⚠️": "5420323339723881652",
    "🔒": "5197288647275071607",
    "🔄": "5264727218734524899",
    "⏳": "5382162868831552869",
    "⏱": "5382194935057372936",
    "➡️": "5416117059207572332",
    "👇": "5470177992950946662",
    "📌": "5397782960512444700",
    "📢": "5424818078833715060",
    "💬": "5465300082628763143",
    "✍️": "5470060791883374114",
    "🗑": "5445267414562389170",
    "✨": "5472164874886846699",
    # Moderation & Roles (15–22)
    "🛡": "5893365724830765382",
    "👑": "5467406098367521267",
    "👤": "5256143829672672750",
    "🚫": "5240241223632954241",
    "🔇": "5890838600433536921",
    "🔊": "5388632425314140043",
    "👢": "5210952531676504517",
    "🚨": "5395695537687123235",
    # Giveaways, Payments & Ranks (23–36)
    "⭐": "5463289097336405244",
    "🎁": "5199749070830197566",
    "💰": "5375296873982604963",
    "💳": "5445353829304387411",
    "🚀": "5445284980978621387",
    "🎉": "5436040291507247633",
    "🏁": "5411520005386806155",
    "🏴": "5411091492204716695",
    "🏆": "5409008750893734809",
    "🥇": "5280735858926822987",
    "🥈": "5283195573812340110",
    "🥉": "5282750778409233531",
    "4️⃣": "5793901252987330401",
    "5️⃣": "5794066823976592976",
    # Star Gift Presets (37–44)
    "🧸": "5397915559037785261",
    "❤️": "5449505950283078474",
    "🌹": "5440911110838425969",
    "💐": "5190661263629243818",
    "🎂": "5370999492914976897",
    "🍾": "5370900768796711127",
    "💍": "5402100905883488232",
    "💎": "5471952986970267163",
}

# Build variant lookup table so emojis match with or without VS16 (\ufe0f).
_LOOKUP_MAP: dict[str, str] = {}
for _emoji, _eid in CUSTOM_EMOJI_MAP.items():
    _LOOKUP_MAP[_emoji] = _eid
    _stripped = _emoji.replace("\ufe0f", "")
    _LOOKUP_MAP.setdefault(_stripped, _eid)
    if _emoji not in {"4️⃣", "5️⃣"} and "\ufe0f" not in _emoji:
        _LOOKUP_MAP.setdefault(_emoji + "\ufe0f", _eid)

# Longest-first alternation so multi-codepoint emojis (4️⃣, ⚠️, ❤️, ✍️) match cleanly.
_EMOJI_PATTERN = re.compile(
    "|".join(re.escape(k) for k in sorted(_LOOKUP_MAP.keys(), key=len, reverse=True))
)

# Tokenize HTML tags so we never rewrite inside tags, <code>, <pre>, or <tg-emoji>.
_HTML_TOKEN_PATTERN = re.compile(r"(<[^>]+>)")

_TEXT_METHODS = (SendMessage, EditMessageText)
_CAPTION_METHODS = (SendPhoto, SendAnimation, SendDocument, SendVideo, EditMessageCaption)


def custom_emojis_enabled() -> bool:
    raw = os.getenv("CUSTOM_EMOJIS_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def get_custom_emoji_id(emoji: str) -> str | None:
    return _LOOKUP_MAP.get(emoji) or _LOOKUP_MAP.get(emoji.replace("\ufe0f", ""))


def apply_custom_emojis(html_text: str) -> str:
    """Wrap mapped emojis in Telegram HTML <tg-emoji> tags safely."""
    if not html_text or not custom_emojis_enabled():
        return html_text

    tokens = _HTML_TOKEN_PATTERN.split(html_text)
    out: list[str] = []
    skip_depth_code = 0
    skip_depth_pre = 0
    skip_depth_tg_emoji = 0

    for tok in tokens:
        if not tok:
            continue
        if tok.startswith("<") and tok.endswith(">"):
            lower = tok.lower()
            if lower.startswith("<code") and (len(lower) == 5 or lower[5] in " >"):
                skip_depth_code += 1
            elif lower.startswith("</code"):
                skip_depth_code = max(0, skip_depth_code - 1)
            elif lower.startswith("<pre") and (len(lower) == 4 or lower[4] in " >"):
                skip_depth_pre += 1
            elif lower.startswith("</pre"):
                skip_depth_pre = max(0, skip_depth_pre - 1)
            elif lower.startswith("<tg-emoji") and (len(lower) == 9 or lower[9] in " >"):
                skip_depth_tg_emoji += 1
            elif lower.startswith("</tg-emoji"):
                skip_depth_tg_emoji = max(0, skip_depth_tg_emoji - 1)
            out.append(tok)
            continue

        if skip_depth_code or skip_depth_pre or skip_depth_tg_emoji:
            out.append(tok)
        else:
            out.append(
                _EMOJI_PATTERN.sub(
                    lambda m: f'<tg-emoji emoji-id="{_LOOKUP_MAP[m.group(0)]}">{m.group(0)}</tg-emoji>',
                    tok,
                )
            )

    return "".join(out)


def _is_html_parse_mode(parse_mode: Any) -> bool:
    if isinstance(parse_mode, Default):
        return True
    if parse_mode is None:
        return False
    return str(parse_mode).upper() == "HTML"


def _is_custom_emoji_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return (
        "custom_emoji" in msg
        or "document_invalid" in msg
        or "emoji" in msg
        or "entity" in msg
    )


class CustomEmojiRequestMiddleware(BaseRequestMiddleware):
    """Automatically maps standard emojis in outgoing HTML messages to custom emojis.

    Never modifies InlineKeyboardButton/ReplyKeyboardButton labels, invoice strings,
    or callback toasts. If Telegram rejects a custom emoji ID, retries once with the
    original standard emojis so bot replies never fail.
    """

    async def __call__(
        self,
        make_request: Callable[[Any, TelegramMethod[TelegramType]], Awaitable[TelegramType]],
        bot: Any,
        method: TelegramMethod[TelegramType],
    ) -> TelegramType:
        if not custom_emojis_enabled():
            return await make_request(bot, method)

        field_name: str | None = None
        if isinstance(method, _TEXT_METHODS):
            field_name = "text"
        elif isinstance(method, _CAPTION_METHODS):
            field_name = "caption"

        if field_name is None:
            return await make_request(bot, method)

        if not _is_html_parse_mode(getattr(method, "parse_mode", None)):
            return await make_request(bot, method)

        original_val = getattr(method, field_name, None)
        if not isinstance(original_val, str) or not original_val:
            return await make_request(bot, method)

        transformed = apply_custom_emojis(original_val)
        if transformed == original_val:
            return await make_request(bot, method)

        updated_method = method.model_copy(update={field_name: transformed})
        try:
            return await make_request(bot, updated_method)
        except TelegramBadRequest as exc:
            if _is_custom_emoji_error(exc):
                logger.warning(
                    "Telegram rejected custom emoji markup (%s); retrying with standard emojis",
                    exc,
                )
                return await make_request(bot, method)
            raise
