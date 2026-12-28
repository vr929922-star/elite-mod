from __future__ import annotations

import html
from aiogram import F, Router
from aiogram.filters import Command
from aiogram.types import CallbackQuery, Message
from sqlalchemy.ext.asyncio import AsyncSession

from database.repositories import GuardianRepository
from keyboards.inline import settings_keyboard
from utils.auto_delete import schedule_auto_delete

router = Router(name="settings")

ALLOWED_TOGGLE_FIELDS = {
    "antilink_enabled",
    "antiflood_enabled",
    "antispam_enabled",
    "antiraid_enabled",
    "captcha_enabled",
    "chat_locked",
}
VALID_FILTER_ACTIONS = {"delete", "warn", "mute", "kick", "ban"}


def _render_settings(title: str, cfg) -> str:
    return (
        f"<b>@elitemoderationbot Settings — {html.escape(title)}</b>\n"
        f"Anti-Link: {'ON' if cfg.antilink_enabled else 'OFF'} ({cfg.antilink_action})\n"
        f"Anti-Flood: {'ON' if cfg.antiflood_enabled else 'OFF'} ({cfg.antiflood_limit}/{cfg.antiflood_window_sec}s)\n"
        f"Anti-Spam: {'ON' if cfg.antispam_enabled else 'OFF'} (repeat={cfg.antispam_repeat_threshold})\n"
        f"Anti-Raid: {'ON' if cfg.antiraid_enabled else 'OFF'} ({cfg.antiraid_join_threshold}/{cfg.antiraid_window_sec}s)\n"
        f"CAPTCHA: {'ON' if cfg.captcha_enabled else 'OFF'} ({cfg.captcha_timeout_sec}s)\n"
        f"Chat Lock: {'ON' if cfg.chat_locked else 'OFF'}\n"
        f"Warnings: {cfg.warn_limit} → {cfg.warn_overflow_action}"
    )


async def _reply_auto_delete(message: Message, text: str, **kwargs) -> Message:
    sent = await message.reply(text, **kwargs)
    if message.chat.type in {"group", "supergroup"}:
        schedule_auto_delete(message.bot, message.chat.id, message.message_id, sent.message_id)
    return sent


@router.message(Command("settings"))
async def cmd_settings(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private":
        await message.reply("Use /settings inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    await _reply_auto_delete(
        message,
        _render_settings(message.chat.title or "Group", cfg),
        reply_markup=settings_keyboard(cfg),
    )


@router.callback_query(F.data.startswith("cfg:toggle:"))
async def cb_toggle_setting(
    callback: CallbackQuery, session: AsyncSession, is_admin: bool
) -> None:
    if not is_admin or not callback.message:
        await callback.answer("Administrator permissions required.", show_alert=True)
        return
    field = callback.data.split(":", 2)[2]
    if field not in ALLOWED_TOGGLE_FIELDS:
        await callback.answer("Invalid setting.", show_alert=True)
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        callback.message.chat.id,
        callback.message.chat.title or "Group",
        callback.message.chat.username,
        sync_username=True,
    )
    next_val = not bool(getattr(cfg, field))
    cfg = await repo.update_setting(
        callback.message.chat.id, callback.from_user.id, field, next_val
    )
    await callback.message.edit_text(
        _render_settings(callback.message.chat.title or "Group", cfg),
        reply_markup=settings_keyboard(cfg),
    )
    await callback.answer(f"Updated: {'ON' if next_val else 'OFF'}")


async def _toggle_module(
    message: Message, session: AsyncSession, is_admin: bool, field: str, label: str
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use protection commands inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    cmd_name = label.lower().replace("-", "")
    parts = (message.text or "").split()
    if len(parts) < 2 or parts[1].lower() not in {"on", "off"}:
        active = bool(getattr(cfg, field))
        extra = ""
        if field == "antiflood_enabled":
            extra = f" ({cfg.antiflood_limit} msgs / {cfg.antiflood_window_sec}s → {cfg.antiflood_action})"
        elif field == "captcha_enabled":
            extra = f" (timeout: {cfg.captcha_timeout_sec}s)"
        await _reply_auto_delete(
            message,
            f"{label} is currently <b>{'ACTIVE (ON)' if active else 'OFF'}</b>{extra}.\n"
            f"Use <code>/{cmd_name} on</code> or <code>/{cmd_name} off</code>.",
        )
        return
    enabled = parts[1].lower() == "on"
    await repo.update_setting(message.chat.id, message.from_user.id, field, enabled)
    await _reply_auto_delete(
        message, f"✅ {label} is now <b>{'ACTIVE (ON)' if enabled else 'OFF'}</b>."
    )


@router.message(Command("antilink"))
async def cmd_antilink(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antilink_enabled", "Anti-Link")


@router.message(Command("antiflood"))
async def cmd_antiflood(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antiflood_enabled", "Anti-Flood")


@router.message(Command("setflood"))
async def cmd_setflood(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /setflood inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    parts = (message.text or "").split()
    if len(parts) < 2:
        status = f"ACTIVE ({cfg.antiflood_limit} msgs / {cfg.antiflood_window_sec}s → {cfg.antiflood_action})" if cfg.antiflood_enabled else "OFF"
        await _reply_auto_delete(
            message,
            f"Anti-Flood is currently <b>{status}</b>.\n"
            "Usage: <code>/setflood 10</code> (mute after 10 rapid messages) or <code>/setflood off</code>.",
        )
        return
    arg = parts[1].lower()
    if arg in {"off", "0", "disable"}:
        await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_enabled", False)
        await _reply_auto_delete(message, "✅ Anti-Flood is now <b>OFF</b>.")
        return
    if not arg.isdigit() or int(arg) < 2 or int(arg) > 100:
        await _reply_auto_delete(
            message, "Usage: <code>/setflood &lt;2-100&gt;</code> or <code>/setflood off</code>"
        )
        return
    limit = int(arg)
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_limit", limit)
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_action", "mute")
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_enabled", True)
    await _reply_auto_delete(
        message,
        f"✅ <b>Anti-Flood ACTIVE:</b> users sending more than <b>{limit}</b> messages "
        f"within <b>{cfg.antiflood_window_sec}s</b> will be <b>muted</b> for <b>{cfg.default_mute_minutes}m</b>.",
    )


@router.message(Command("antispam"))
async def cmd_antispam(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antispam_enabled", "Anti-Spam")


@router.message(Command("antiraid"))
async def cmd_antiraid(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antiraid_enabled", "Anti-Raid")


@router.message(Command("captcha"))
async def cmd_captcha(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "captcha_enabled", "CAPTCHA")


@router.message(Command("setwarns"))
async def cmd_setwarns(
    message: Message, session: AsyncSession, is_group_owner: bool
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Run /setwarns inside a group chat.")
        return
    if not is_group_owner:
        await message.reply("Only the <b>group owner</b> can change the warning limit.")
        return
    parts = (message.text or "").split()
    if len(parts) < 2 or not parts[1].isdigit():
        await _reply_auto_delete(
            message, "Usage: /setwarns &lt;1-20&gt; (e.g. /setwarns 3 or /setwarns 6)"
        )
        return
    limit = int(parts[1])
    if limit < 1 or limit > 20:
        await _reply_auto_delete(message, "Warning limit must be between 1 and 20.")
        return
    repo = GuardianRepository(session)
    await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    await repo.update_setting(message.chat.id, message.from_user.id, "warn_limit", limit)
    await repo.update_setting(
        message.chat.id, message.from_user.id, "warn_overflow_action", "ban"
    )
    await _reply_auto_delete(
        message,
        f"Warning limit set to <b>{limit}</b>. Users will be <b>banned</b> on warning <b>{limit}/{limit}</b>.",
    )


LOCK_TYPE_ORDER: tuple[str, ...] = (
    "sticker",
    "gif",
    "photo",
    "video",
    "voice",
    "audio",
    "document",
    "videonote",
    "poll",
    "media",
    "forward",
    "url",
)

LOCK_TYPE_ALIASES: dict[str, str] = {
    "sticker": "sticker",
    "stickers": "sticker",
    "gif": "gif",
    "gifs": "gif",
    "animation": "gif",
    "animations": "gif",
    "photo": "photo",
    "photos": "photo",
    "pic": "photo",
    "pics": "photo",
    "image": "photo",
    "images": "photo",
    "video": "video",
    "videos": "video",
    "voice": "voice",
    "voices": "voice",
    "audio": "audio",
    "audios": "audio",
    "document": "document",
    "documents": "document",
    "doc": "document",
    "docs": "document",
    "file": "document",
    "files": "document",
    "videonote": "videonote",
    "videonotes": "videonote",
    "poll": "poll",
    "polls": "poll",
    "media": "media",
    "forward": "forward",
    "forwards": "forward",
    "fwd": "forward",
    "url": "url",
    "urls": "url",
    "link": "url",
    "links": "url",
}

_LOCK_LABELS: dict[str, str] = {
    "sticker": "stickers",
    "gif": "GIFs",
    "photo": "photos",
    "video": "videos",
    "voice": "voice notes",
    "audio": "audio files",
    "document": "documents",
    "videonote": "video notes",
    "poll": "polls",
    "media": "media",
    "forward": "forwarded messages",
    "url": "links/URLs",
}


def parse_locked_types(raw: str | None) -> set[str]:
    if not raw:
        return set()
    out: set[str] = set()
    for part in str(raw).split(","):
        canonical = LOCK_TYPE_ALIASES.get(part.strip().lower())
        if canonical and canonical != "url":
            out.add(canonical)
    return out


def serialize_locked_types(locked: set[str]) -> str:
    return ",".join(t for t in LOCK_TYPE_ORDER if t in locked and t != "url")


def match_locked_type(message: Message, locked: set[str]) -> str | None:
    """Return the canonical lock type violated by message, or None."""
    if not locked:
        return None
    if "forward" in locked and (
        getattr(message, "forward_origin", None) is not None
        or getattr(message, "forward_date", None) is not None
    ):
        return "forward"
    if "sticker" in locked and getattr(message, "sticker", None) is not None:
        return "sticker"
    if "gif" in locked and getattr(message, "animation", None) is not None:
        return "gif"
    if "photo" in locked and getattr(message, "photo", None):
        return "photo"
    if "video" in locked and getattr(message, "video", None) is not None:
        return "video"
    if "voice" in locked and getattr(message, "voice", None) is not None:
        return "voice"
    if "audio" in locked and getattr(message, "audio", None) is not None:
        return "audio"
    if "document" in locked and getattr(message, "document", None) is not None:
        return "document"
    if "videonote" in locked and getattr(message, "video_note", None) is not None:
        return "videonote"
    if "poll" in locked and getattr(message, "poll", None) is not None:
        return "poll"
    if "media" in locked and any(
        (
            getattr(message, "photo", None),
            getattr(message, "video", None),
            getattr(message, "animation", None),
            getattr(message, "document", None),
            getattr(message, "audio", None),
            getattr(message, "voice", None),
            getattr(message, "video_note", None),
        )
    ):
        return "media"
    return None


@router.message(Command("lock"))
async def cmd_lock(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /lock inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    parts = (message.text or "").split()[1:]
    if not parts:
        types_str = ", ".join(f"<code>{t}</code>" for t in LOCK_TYPE_ORDER)
        await _reply_auto_delete(
            message,
            "<b>Lock Usage</b>\n"
            "• <code>/lock all</code> — lock entire chat (admins only)\n"
            "• <code>/lock sticker</code> — lock a specific type (or multiple)\n\n"
            f"<b>Types:</b> <code>all</code>, {types_str}",
        )
        return

    lower_parts = [p.strip().lower() for p in parts]
    if "all" in lower_parts:
        await repo.update_setting(message.chat.id, message.from_user.id, "chat_locked", True)
        await _reply_auto_delete(
            message, "🔒 Group chat locked. Only administrators may send messages."
        )
        return

    requested: list[str] = []
    unknown: list[str] = []
    for raw_tok in parts:
        tok = raw_tok.strip().lower()
        canonical = LOCK_TYPE_ALIASES.get(tok)
        if canonical:
            if canonical not in requested:
                requested.append(canonical)
        else:
            unknown.append(raw_tok)

    if not requested:
        types_str = ", ".join(f"<code>{t}</code>" for t in LOCK_TYPE_ORDER)
        await _reply_auto_delete(
            message,
            f"Unknown lock type. Supported types:\n<code>all</code>, {types_str}\n\n"
            "Example: <code>/lock sticker</code> or <code>/lock all</code>",
        )
        return

    locked = parse_locked_types(getattr(cfg, "locked_types", ""))
    lock_url = False
    for item in requested:
        if item == "url":
            lock_url = True
        else:
            locked.add(item)

    if lock_url:
        await repo.update_setting(message.chat.id, message.from_user.id, "antilink_enabled", True)
    if any(item != "url" for item in requested):
        await repo.update_setting(
            message.chat.id, message.from_user.id, "locked_types", serialize_locked_types(locked)
        )

    labels = ", ".join(f"<b>{_LOCK_LABELS[t]}</b>" for t in requested)
    extra = f"\n<i>Ignored unknown: {html.escape(', '.join(unknown))}</i>" if unknown else ""
    await _reply_auto_delete(
        message,
        f"🔒 Locked {labels}. Non-admin messages matching this will be deleted.{extra}",
    )


@router.message(Command("unlock"))
async def cmd_unlock(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /unlock inside a Telegram group.")
        return
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    parts = (message.text or "").split()[1:]
    if not parts:
        types_str = ", ".join(f"<code>{t}</code>" for t in LOCK_TYPE_ORDER)
        await _reply_auto_delete(
            message,
            "<b>Unlock Usage</b>\n"
            "• <code>/unlock all</code> — unlock entire chat\n"
            "• <code>/unlock sticker</code> — unlock a specific type\n\n"
            f"<b>Types:</b> <code>all</code>, {types_str}",
        )
        return

    lower_parts = [p.strip().lower() for p in parts]
    if "all" in lower_parts:
        await repo.update_setting(message.chat.id, message.from_user.id, "chat_locked", False)
        if cfg.lockdown_until is not None:
            await repo.update_setting(message.chat.id, message.from_user.id, "lockdown_until", None)
        await _reply_auto_delete(message, "Group chat unlocked.")
        return

    requested: list[str] = []
    for raw_tok in parts:
        canonical = LOCK_TYPE_ALIASES.get(raw_tok.strip().lower())
        if canonical and canonical not in requested:
            requested.append(canonical)

    if not requested:
        types_str = ", ".join(f"<code>{t}</code>" for t in LOCK_TYPE_ORDER)
        await _reply_auto_delete(
            message,
            f"Unknown lock type. Supported types:\n<code>all</code>, {types_str}",
        )
        return

    locked = parse_locked_types(getattr(cfg, "locked_types", ""))
    unlock_url = False
    for item in requested:
        if item == "url":
            unlock_url = True
        else:
            locked.discard(item)

    if unlock_url:
        await repo.update_setting(message.chat.id, message.from_user.id, "antilink_enabled", False)
    if any(item != "url" for item in requested):
        await repo.update_setting(
            message.chat.id, message.from_user.id, "locked_types", serialize_locked_types(locked)
        )

    labels = ", ".join(f"<b>{_LOCK_LABELS[t]}</b>" for t in requested)
    await _reply_auto_delete(message, f"Unlocked {labels}.")


@router.message(Command("locks"))
async def cmd_locks(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /locks inside a Telegram group.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    locked = parse_locked_types(getattr(cfg, "locked_types", ""))
    active: list[str] = []
    if cfg.chat_locked:
        active.append("entire chat (all)")
    for t in LOCK_TYPE_ORDER:
        if t == "url" and cfg.antilink_enabled:
            active.append(_LOCK_LABELS["url"])
        elif t in locked:
            active.append(_LOCK_LABELS[t])

    active_text = ", ".join(f"<b>{a}</b>" for a in active) if active else "None"
    types_str = ", ".join(f"<code>{t}</code>" for t in LOCK_TYPE_ORDER)
    await _reply_auto_delete(
        message,
        f"🔒 <b>Active Locks</b>\n"
        f"• Locked: {active_text}\n\n"
        f"<b>Usage:</b> <code>/lock all</code> · <code>/lock sticker</code> · <code>/unlock all</code>\n"
        f"<b>Types:</b> <code>all</code>, {types_str}",
    )


@router.message(Command("filters"))
async def cmd_filters(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /filters inside a Telegram group.")
        return
    repo = GuardianRepository(session)
    await repo.get_or_create_group_settings(
        message.chat.id,
        message.chat.title or "Group",
        message.chat.username,
        sync_username=True,
    )
    parts = (message.text or "").split(maxsplit=3)
    if len(parts) == 1 or parts[1].lower() == "list":
        entries = await repo.list_word_filters(message.chat.id)
        if not entries:
            msg = "No word filters configured for this group."
        else:
            body = "\n".join(
                f"• <code>{html.escape(e.pattern)}</code> → {html.escape(e.action)}"
                for e in entries
            )
            msg = f"<b>Active Word Filters ({len(entries)})</b>\n{body}"
        if is_admin:
            await _reply_auto_delete(message, msg)
        else:
            await message.reply(msg)
        return
    if not is_admin:
        await message.reply("Administrator permissions required to modify filters.")
        return
    sub = parts[1].lower()
    if sub == "add" and len(parts) >= 3:
        action = parts[3].lower() if len(parts) == 4 else "delete"
        if action not in VALID_FILTER_ACTIONS:
            await _reply_auto_delete(
                message, "Action must be one of: delete, warn, mute, kick, ban."
            )
            return
        await repo.add_word_filter(message.chat.id, parts[2], action, message.from_user.id)
        await _reply_auto_delete(
            message,
            f"Added filter <code>{html.escape(parts[2].lower())}</code> ({html.escape(action)}).",
        )
    elif sub == "remove" and len(parts) >= 3:
        ok = await repo.remove_word_filter(message.chat.id, parts[2])
        await _reply_auto_delete(message, "Filter removed." if ok else "Filter not found.")
    else:
        await _reply_auto_delete(
            message, "Usage: /filters list | add &lt;word&gt; [action] | remove &lt;word&gt;"
        )
