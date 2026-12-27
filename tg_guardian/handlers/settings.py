from __future__ import annotations

from aiogram import F, Router
from aiogram.filters import Command
from aiogram.types import CallbackQuery, Message
from sqlalchemy.ext.asyncio import AsyncSession

from database.repositories import GuardianRepository
from keyboards.inline import settings_keyboard

router = Router(name="settings")

ALLOWED_TOGGLE_FIELDS = {
    "antilink_enabled",
    "antiflood_enabled",
    "antispam_enabled",
    "antiraid_enabled",
    "captcha_enabled",
    "english_only_enabled",
    "chat_locked",
}


def _render_settings(title: str, cfg) -> str:
    return (
        f"<b>@elitemoderationbot Settings — {title}</b>\n"
        f"Anti-Link: {'ON' if cfg.antilink_enabled else 'OFF'} ({cfg.antilink_action})\n"
        f"Anti-Flood: {'ON' if cfg.antiflood_enabled else 'OFF'} ({cfg.antiflood_limit}/{cfg.antiflood_window_sec}s)\n"
        f"Anti-Spam: {'ON' if cfg.antispam_enabled else 'OFF'} (repeat={cfg.antispam_repeat_threshold})\n"
        f"Anti-Raid: {'ON' if cfg.antiraid_enabled else 'OFF'} ({cfg.antiraid_join_threshold}/{cfg.antiraid_window_sec}s)\n"
        f"CAPTCHA: {'ON' if cfg.captcha_enabled else 'OFF'} ({cfg.captcha_timeout_sec}s)\n"
        f"English-Only: {'ON' if cfg.english_only_enabled else 'OFF'}\n"
        f"Chat Lock: {'ON' if cfg.chat_locked else 'OFF'}\n"
        f"Warnings: {cfg.warn_limit} → {cfg.warn_overflow_action}"
    )


@router.message(Command("settings"))
async def cmd_settings(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await message.reply(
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
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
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
        await message.reply(
            f"{label} is currently <b>{'ACTIVE (ON)' if active else 'OFF'}</b>{extra}.\n"
            f"Use <code>/{cmd_name} on</code> or <code>/{cmd_name} off</code>."
        )
        return
    enabled = parts[1].lower() == "on"
    await repo.update_setting(message.chat.id, message.from_user.id, field, enabled)
    await message.reply(f"✅ {label} is now <b>{'ACTIVE (ON)' if enabled else 'OFF'}</b>.")


@router.message(Command("antilink"))
async def cmd_antilink(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antilink_enabled", "Anti-Link")


@router.message(Command("antiflood"))
async def cmd_antiflood(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "antiflood_enabled", "Anti-Flood")


@router.message(Command("setflood"))
async def cmd_setflood(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    parts = (message.text or "").split()
    if len(parts) < 2:
        status = f"ACTIVE ({cfg.antiflood_limit} msgs / {cfg.antiflood_window_sec}s → {cfg.antiflood_action})" if cfg.antiflood_enabled else "OFF"
        await message.reply(
            f"Anti-Flood is currently <b>{status}</b>.\n"
            "Usage: <code>/setflood 10</code> (mute after 10 rapid messages) or <code>/setflood off</code>."
        )
        return
    arg = parts[1].lower()
    if arg in {"off", "0", "disable"}:
        await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_enabled", False)
        await message.reply("✅ Anti-Flood is now <b>OFF</b>.")
        return
    if not arg.isdigit() or int(arg) < 2 or int(arg) > 100:
        await message.reply("Usage: <code>/setflood &lt;2-100&gt;</code> or <code>/setflood off</code>")
        return
    limit = int(arg)
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_limit", limit)
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_action", "mute")
    await repo.update_setting(message.chat.id, message.from_user.id, "antiflood_enabled", True)
    await message.reply(
        f"✅ <b>Anti-Flood ACTIVE:</b> users sending more than <b>{limit}</b> messages "
        f"within <b>{cfg.antiflood_window_sec}s</b> will be <b>muted</b> for <b>{cfg.default_mute_minutes}m</b>."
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


@router.message(Command("englishonly"))
async def cmd_englishonly(message: Message, session: AsyncSession, is_admin: bool) -> None:
    await _toggle_module(message, session, is_admin, "english_only_enabled", "English-Only")


@router.message(Command("setwarns"))
async def cmd_setwarns(
    message: Message, session: AsyncSession, is_group_owner: bool
) -> None:
    if message.chat.type == "private":
        await message.reply("Run /setwarns inside a group chat.")
        return
    if not is_group_owner:
        await message.reply("Only the <b>group owner</b> can change the warning limit.")
        return
    parts = (message.text or "").split()
    if len(parts) < 2 or not parts[1].isdigit():
        await message.reply("Usage: /setwarns &lt;1-20&gt; (e.g. /setwarns 3 or /setwarns 6)")
        return
    limit = int(parts[1])
    if limit < 1 or limit > 20:
        await message.reply("Warning limit must be between 1 and 20.")
        return
    repo = GuardianRepository(session)
    await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await repo.update_setting(message.chat.id, message.from_user.id, "warn_limit", limit)
    await repo.update_setting(
        message.chat.id, message.from_user.id, "warn_overflow_action", "ban"
    )
    await message.reply(
        f"Warning limit set to <b>{limit}</b>. Users will be <b>banned</b> on warning <b>{limit}/{limit}</b>."
    )


@router.message(Command("lock"))
async def cmd_lock(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    await repo.update_setting(message.chat.id, message.from_user.id, "chat_locked", True)
    await message.reply("Group chat locked. Only administrators may send messages.")


@router.message(Command("unlock"))
async def cmd_unlock(message: Message, session: AsyncSession, is_admin: bool) -> None:
    if not is_admin:
        await message.reply("Administrator permissions required.")
        return
    repo = GuardianRepository(session)
    await repo.update_setting(message.chat.id, message.from_user.id, "chat_locked", False)
    await message.reply("Group chat unlocked.")


@router.message(Command("filters"))
async def cmd_filters(message: Message, session: AsyncSession, is_admin: bool) -> None:
    parts = (message.text or "").split(maxsplit=3)
    repo = GuardianRepository(session)
    if len(parts) == 1 or parts[1].lower() == "list":
        entries = await repo.list_word_filters(message.chat.id)
        if not entries:
            await message.reply("No word filters configured for this group.")
            return
        body = "\n".join(f"• <code>{e.pattern}</code> → {e.action}" for e in entries)
        await message.reply(f"<b>Active Word Filters ({len(entries)})</b>\n{body}")
        return
    if not is_admin:
        await message.reply("Administrator permissions required to modify filters.")
        return
    sub = parts[1].lower()
    if sub == "add" and len(parts) >= 3:
        action = parts[3].lower() if len(parts) == 4 else "delete"
        await repo.add_word_filter(message.chat.id, parts[2], action, message.from_user.id)
        await message.reply(f"Added filter <code>{parts[2].lower()}</code> ({action}).")
    elif sub == "remove" and len(parts) >= 3:
        ok = await repo.remove_word_filter(message.chat.id, parts[2])
        await message.reply("Filter removed." if ok else "Filter not found.")
    else:
        await message.reply("Usage: /filters list | add <word> [action] | remove <word>")
