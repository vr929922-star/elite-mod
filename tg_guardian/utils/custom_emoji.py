from __future__ import annotations

import logging
import os
import re
from typing import Any, Awaitable, Callable

from aiogram.client.default import Default
from aiogram.client.session.middlewares.base import BaseRequestMiddleware
from aiogram.exceptions import TelegramBadRequest
from aiogram.methods import (
    AnswerInlineQuery,
    EditMessageCaption,
    EditMessageReplyMarkup,
    EditMessageText,
    SendAnimation,
    SendDocument,
    SendMessage,
    SendPhoto,
    SendVideo,
)
from aiogram.methods.base import TelegramMethod, TelegramType
from aiogram.types import InlineKeyboardMarkup, InputTextMessageContent, ReplyKeyboardMarkup

logger = logging.getLogger("elitemoderationbot.emoji")

# Exact mapping of all 50 bot emojis -> Telegram custom emoji IDs.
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
    # Giveaways UI & Owner History (45–50)
    "🎟": "5377599075237502153",
    "📊": "5431577498364158238",
    "➕": "5226945370684140473",
    "🪙": "5379600444098093058",
    "📜": "5956561916573782596",
    "🟢": "5416081784641168838",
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
_EMOJI_ALTS = "|".join(re.escape(k) for k in sorted(_LOOKUP_MAP.keys(), key=len, reverse=True))
_EMOJI_PATTERN = re.compile(_EMOJI_ALTS)
_LEADING_EMOJI_PATTERN = re.compile(rf"^\s*({_EMOJI_ALTS})\s*(.*)$", re.DOTALL)

# Tokenize HTML tags so we never rewrite inside tags, <code>, <pre>, or <tg-emoji>.
_HTML_TOKEN_PATTERN = re.compile(r"(<[^>]+>)")

_TEXT_METHODS = (SendMessage, EditMessageText)
_CAPTION_METHODS = (SendPhoto, SendAnimation, SendDocument, SendVideo, EditMessageCaption)
_MARKUP_METHODS = (EditMessageReplyMarkup,)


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


def _transform_button(btn: Any) -> tuple[Any, bool]:
    if not hasattr(btn, "text") or not isinstance(btn.text, str):
        return btn, False
    if getattr(btn, "icon_custom_emoji_id", None):
        return btn, False
    model_fields = getattr(btn.__class__, "model_fields", {})
    if "icon_custom_emoji_id" not in model_fields:
        return btn, False
    match = _LEADING_EMOJI_PATTERN.match(btn.text)
    if not match:
        return btn, False
    emoji_char, remainder = match.group(1), match.group(2).strip()
    emoji_id = _LOOKUP_MAP.get(emoji_char)
    if not emoji_id or not remainder:
        return btn, False
    return btn.model_copy(update={"text": remainder, "icon_custom_emoji_id": emoji_id}), True


def apply_custom_emojis_to_markup(reply_markup: Any) -> tuple[Any, bool]:
    """Attach icon_custom_emoji_id to InlineKeyboardButton / KeyboardButton starting with a mapped emoji."""
    if not reply_markup or not custom_emojis_enabled():
        return reply_markup, False

    if isinstance(reply_markup, InlineKeyboardMarkup):
        changed = False
        new_rows = []
        for row in reply_markup.inline_keyboard:
            new_row = []
            for btn in row:
                new_btn, btn_changed = _transform_button(btn)
                if btn_changed:
                    changed = True
                new_row.append(new_btn)
            new_rows.append(new_row)
        if changed:
            return reply_markup.model_copy(update={"inline_keyboard": new_rows}), True
        return reply_markup, False

    if isinstance(reply_markup, ReplyKeyboardMarkup):
        changed = False
        new_rows = []
        for row in reply_markup.keyboard:
            new_row = []
            for btn in row:
                new_btn, btn_changed = _transform_button(btn)
                if btn_changed:
                    changed = True
                new_row.append(new_btn)
            new_rows.append(new_row)
        if changed:
            return reply_markup.model_copy(update={"keyboard": new_rows}), True
        return reply_markup, False

    return reply_markup, False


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
        or "icon_custom_emoji" in msg
        or "document_invalid" in msg
        or "emoji" in msg
        or "entity" in msg
    )


class CustomEmojiRequestMiddleware(BaseRequestMiddleware):
    """Automatically maps standard emojis in outgoing HTML messages, captions, and buttons to custom emojis.

    - Message/caption HTML text: wraps mapped emojis in <tg-emoji emoji-id="...">emoji</tg-emoji>.
    - Inline/reply buttons: sets icon_custom_emoji_id when the button starts with a mapped emoji
      (when running aiogram 3.25+ which declares the field).
    - Never touches invoice strings or callback toasts.
    - If Telegram rejects any custom emoji or icon ID, retries once with the original standard emojis.
    """

    async def __call__(
        self,
        make_request: Callable[[Any, TelegramMethod[TelegramType]], Awaitable[TelegramType]],
        bot: Any,
        method: TelegramMethod[TelegramType],
    ) -> TelegramType:
        if not custom_emojis_enabled():
            return await make_request(bot, method)

        if isinstance(method, AnswerInlineQuery):
            new_results = []
            any_changed = False
            for res in method.results:
                res_updates: dict[str, Any] = {}
                imc = getattr(res, "input_message_content", None)
                if isinstance(imc, InputTextMessageContent) and _is_html_parse_mode(
                    getattr(imc, "parse_mode", None)
                ):
                    orig_txt = getattr(imc, "message_text", "")
                    if isinstance(orig_txt, str) and orig_txt:
                        mapped_txt = apply_custom_emojis(orig_txt)
                        if mapped_txt != orig_txt:
                            res_updates["input_message_content"] = imc.model_copy(
                                update={"message_text": mapped_txt}
                            )
                rm = getattr(res, "reply_markup", None)
                if rm is not None:
                    new_rm, rm_changed = apply_custom_emojis_to_markup(rm)
                    if rm_changed:
                        res_updates["reply_markup"] = new_rm
                if res_updates:
                    any_changed = True
                    new_results.append(res.model_copy(update=res_updates))
                else:
                    new_results.append(res)
            if not any_changed:
                return await make_request(bot, method)
            try:
                return await make_request(bot, method.model_copy(update={"results": new_results}))
            except TelegramBadRequest as exc:
                if _is_custom_emoji_error(exc):
                    logger.warning(
                        "Telegram rejected inline custom emoji markup (%s); retrying with standard emojis",
                        exc,
                    )
                    return await make_request(bot, method)
                raise

        field_name: str | None = None
        if isinstance(method, _TEXT_METHODS):
            field_name = "text"
        elif isinstance(method, _CAPTION_METHODS):
            field_name = "caption"
        elif not isinstance(method, _MARKUP_METHODS):
            return await make_request(bot, method)

        updates: dict[str, Any] = {}

        if field_name is not None and _is_html_parse_mode(getattr(method, "parse_mode", None)):
            original_val = getattr(method, field_name, None)
            if isinstance(original_val, str) and original_val:
                transformed = apply_custom_emojis(original_val)
                if transformed != original_val:
                    updates[field_name] = transformed

        orig_markup = getattr(method, "reply_markup", None)
        if orig_markup is not None:
            new_markup, markup_changed = apply_custom_emojis_to_markup(orig_markup)
            if markup_changed:
                updates["reply_markup"] = new_markup

        if not updates:
            return await make_request(bot, method)

        updated_method = method.model_copy(update=updates)
        try:
            return await make_request(bot, updated_method)
        except TelegramBadRequest as exc:
            if _is_custom_emoji_error(exc):
                if "reply_markup" in updates and field_name in updates:
                    try:
                        text_only_method = method.model_copy(
                            update={field_name: updates[field_name]}
                        )
                        return await make_request(bot, text_only_method)
                    except TelegramBadRequest:
                        pass
                logger.warning(
                    "Telegram rejected custom emoji markup/icon (%s); retrying with standard emojis",
                    exc,
                )
                return await make_request(bot, method)
            raise
