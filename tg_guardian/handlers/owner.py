from __future__ import annotations

import html
import time
from datetime import datetime, timezone
from aiogram import F, Router
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message
from sqlalchemy.ext.asyncio import AsyncSession

from config import get_settings
from database.repositories import GuardianRepository
from modules.giveaway.daily_stars import format_race_remaining
from modules.giveaway.service import giveaway_service

router = Router(name="owner")


def _is_bot_owner(user_id: int | None) -> bool:
    if user_id is None:
        return False
    return user_id in get_settings().super_admin_ids


def _fmt_ts(dt: datetime | None) -> str:
    if dt is None:
        return "—"
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%m-%d %H:%M UTC")


def _fmt_remaining(ends_at: datetime | None) -> str:
    if ends_at is None:
        return "—"
    target = ends_at if ends_at.tzinfo is not None else ends_at.replace(tzinfo=timezone.utc)
    rem = int((target.astimezone(timezone.utc) - datetime.now(timezone.utc)).total_seconds())
    if rem <= 0:
        return "Drawing..."
    mins, secs = divmod(rem, 60)
    if mins >= 60:
        hrs, mins = divmod(mins, 60)
        return f"{hrs}h {mins}m"
    if mins > 0:
        return f"{mins}m {secs}s"
    return f"{secs}s"


def _dashboard_nav_keyboard(active_tab: str = "groups", groups_rows=None) -> InlineKeyboardMarkup:
    def _lbl(key: str, text: str) -> str:
        return f"• {text} •" if active_tab == key else text

    rows: list[list[InlineKeyboardButton]] = [
        [
            InlineKeyboardButton(text=_lbl("groups", "🛡 Groups"), callback_data="owner:tab:groups"),
            InlineKeyboardButton(text=_lbl("giveaways", "🎁 Live"), callback_data="owner:tab:giveaways"),
        ],
        [
            InlineKeyboardButton(text=_lbl("people", "👤 People"), callback_data="owner:tab:people"),
            InlineKeyboardButton(text=_lbl("logs", "📋 Logs"), callback_data="owner:tab:logs"),
        ],
        [
            InlineKeyboardButton(text=_lbl("payments", "💰 Payments"), callback_data="owner:tab:payments"),
        ],
    ]
    if active_tab == "groups" and groups_rows:
        for group, cfg in groups_rows[:6]:
            short_title = (group.title or "Group")[:18]
            lock_label = f"🔓 Unlock {short_title}" if cfg.chat_locked else f"🔒 Lock {short_title}"
            rows.append(
                [InlineKeyboardButton(text=lock_label, callback_data=f"owner:lock:{group.group_id}")]
            )
    rows.append([InlineKeyboardButton(text="🔄 Refresh", callback_data=f"owner:tab:{active_tab}")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _render_groups_tab(rows) -> tuple[str, InlineKeyboardMarkup]:
    if not rows:
        text = (
            "🛡 <b>Owner Dashboard — @elitemoderationbot</b>\n\n"
            "No groups connected yet.\n"
            "Add me as admin in a group to register it."
        )
        return text, _dashboard_nav_keyboard("groups", rows)

    lines = [
        "🛡 <b>Owner Dashboard — Groups</b>",
        f"Total Groups: <b>{len(rows)}</b>\n",
    ]
    for idx, (group, cfg) in enumerate(rows, start=1):
        if group.username:
            handle_link = f"@{html.escape(group.username)}"
        else:
            handle_link = "Private Group"
        live = giveaway_service.get_active(group.group_id) is not None
        status_parts = ["Locked" if cfg.chat_locked else "Open"]
        if live:
            status_parts.append("🎁 Live Event")
        if cfg.daily_giveaway_enabled:
            status_parts.append("📅 Daily Active")
        lines.append(
            f"{idx}. <b>{html.escape(group.title)}</b> ({handle_link})\n"
            f"   • <b>ID:</b> <code>{group.group_id}</code> · <b>Vault:</b> {cfg.star_balance}⭐\n"
            f"   • <b>Status:</b> {' · '.join(status_parts)}"
        )
    return "\n".join(lines), _dashboard_nav_keyboard("groups", rows)


async def _render_people_tab(repo: GuardianRepository) -> tuple[str, InlineKeyboardMarkup]:
    total = await repo.count_users()
    users = await repo.list_recent_users(limit=15)
    if not users:
        text = (
            "👤 <b>Owner Dashboard — People</b>\n\n"
            f"Total Users: <b>{total}</b>\n"
            "No users recorded yet."
        )
        return text, _dashboard_nav_keyboard("people")

    lines = [
        "👤 <b>Owner Dashboard — People</b>",
        f"Total Seen: <b>{total}</b> · Showing latest {len(users)}\n",
    ]
    for idx, u in enumerate(users, start=1):
        handle = f"@{html.escape(u.username)}" if u.username else "no username"
        name = html.escape((u.first_name or "Member")[:28])
        lines.append(
            f"{idx}. <b>{name}</b> ({handle})\n"
            f"   • ID: <code>{u.user_id}</code> · Seen: {_fmt_ts(u.last_seen_at)}"
        )
    return "\n".join(lines), _dashboard_nav_keyboard("people")


async def _render_logs_tab(repo: GuardianRepository) -> tuple[str, InlineKeyboardMarkup]:
    rows = await repo.list_recent_moderation_logs(limit=12)
    if not rows:
        text = (
            "📋 <b>Owner Dashboard — Logs</b>\n\n"
            "No moderation actions logged yet."
        )
        return text, _dashboard_nav_keyboard("logs")

    lines = [
        "📋 <b>Owner Dashboard — Logs</b>",
        f"Latest <b>{len(rows)}</b> moderation action(s)\n",
    ]
    for idx, (entry, group_title) in enumerate(rows, start=1):
        gname = html.escape((group_title or str(entry.group_id))[:24])
        reason = html.escape((entry.reason or "—")[:64])
        lines.append(
            f"{idx}. <b>{html.escape(entry.action.upper())}</b> in <b>{gname}</b>\n"
            f"   • Target: <code>{entry.target_user_id}</code> · By: <code>{entry.admin_user_id}</code>\n"
            f"   • {reason} <i>({_fmt_ts(entry.created_at)})</i>"
        )
    return "\n".join(lines), _dashboard_nav_keyboard("logs")


async def _render_payments_tab(repo: GuardianRepository) -> tuple[str, InlineKeyboardMarkup]:
    paid_count, total_stars, total_fees, refunded_count = await repo.get_payment_totals()
    payments = await repo.list_recent_payments(limit=10)
    airdrops = await repo.list_recent_airdrops(limit=5)

    lines = [
        "💰 <b>Owner Dashboard — Payments</b>",
        f"Paid: <b>{paid_count}</b> · Volume: <b>{total_stars}⭐</b> · Fees: <b>{total_fees}⭐</b> · Refunded: <b>{refunded_count}</b>",
    ]

    if airdrops:
        lines.append("\n<b>Recent Airdrops:</b>")
        for d in airdrops:
            state = "Active" if d.is_active else "Ended"
            lines.append(
                f"• <code>{html.escape(d.code)}</code> — {html.escape(d.gift_label)} "
                f"({d.claimed_slots}/{d.total_slots} claimed · {state})"
            )

    if not payments:
        lines.append("\nNo Star payments recorded yet.")
    else:
        lines.append("\n<b>Latest Transactions:</b>")
        for idx, p in enumerate(payments, start=1):
            who = f"@{html.escape(p.username)}" if p.username else f"<code>{p.user_id}</code>"
            fee_txt = f" (+{p.fee_stars}⭐ fee)" if p.fee_stars > 0 else ""
            lines.append(
                f"{idx}. <b>{html.escape(p.payment_type)}</b> · <b>{p.total_stars}⭐</b>{fee_txt} [{html.escape(p.status)}]\n"
                f"   • {who} · {html.escape((p.details or '—')[:56])} <i>({_fmt_ts(p.created_at)})</i>"
            )
    return "\n".join(lines), _dashboard_nav_keyboard("payments")


async def _render_giveaways_tab(repo: GuardianRepository) -> tuple[str, InlineKeyboardMarkup]:
    active_airdrops = await repo.list_active_airdrops()
    active_daily = await repo.list_active_daily_giveaways()
    active_events = [ev for ev in giveaway_service._events.values() if ev.active]

    total_active = len(active_airdrops) + len(active_events) + len(active_daily)
    lines = [
        "🎁 <b>Owner Dashboard — Live Giveaways</b>",
        f"Active Now: <b>{total_active}</b> "
        f"(<b>{len(active_airdrops)}</b> Raffles · <b>{len(active_events)}</b> Live Events · <b>{len(active_daily)}</b> Daily)",
    ]

    lines.append("\n<b>🎟 Active Timed Raffle Airdrops:</b>")
    if not active_airdrops:
        lines.append("<i>None active right now.</i>")
    else:
        for idx, d in enumerate(active_airdrops, start=1):
            req = (
                html.escape(d.required_chat_title or str(d.required_chat_id))
                if d.required_chat_id
                else "Open"
            )
            lines.append(
                f"{idx}. <code>{html.escape(d.code)}</code> — {html.escape(d.gift_label)}\n"
                f"   • Entries: <b>{d.claimed_slots}</b> · Winners: <b>{d.total_slots}</b> · Left: <b>{_fmt_remaining(d.ends_at)}</b>\n"
                f"   • Gate: {req}"
            )

    lines.append("\n<b>🏁 Active Live Group Events:</b>")
    if not active_events:
        lines.append("<i>None active right now.</i>")
    else:
        now_ts = time.time()
        for idx, ev in enumerate(active_events, start=1):
            mode_label = "Staying Still" if ev.mode == "still" else "Chat Race"
            rem = max(0, int(ev.ends_at - now_ts)) if ev.ends_at else 0
            mins, secs = divmod(rem, 60)
            left_txt = f"{mins}m {secs}s" if mins else f"{secs}s"
            lines.append(
                f"{idx}. <b>{mode_label}</b> (<code>{ev.group_id}</code>)\n"
                f"   • Prize: {html.escape(str(ev.prize))} · Left: <b>{left_txt}</b>"
            )

    lines.append("\n<b>📅 Active Daily Giveaways:</b>")
    if not active_daily:
        lines.append("<i>None active right now.</i>")
    else:
        for idx, (grp, cfg) in enumerate(active_daily, start=1):
            gname = html.escape((grp.title or str(grp.group_id))[:28])
            sched = html.escape(format_race_remaining(cfg.daily_last_payout_day))
            lines.append(
                f"{idx}. <b>{gname}</b> (<code>{grp.group_id}</code>)\n"
                f"   • {html.escape(cfg.daily_gift_label)} × Top {cfg.daily_top_n} · Vault: {cfg.star_balance}⭐ · Ends: {sched}"
            )

    return "\n".join(lines), _dashboard_nav_keyboard("giveaways")


async def _render_tab(repo: GuardianRepository, tab: str) -> tuple[str, InlineKeyboardMarkup]:
    if tab == "giveaways":
        return await _render_giveaways_tab(repo)
    if tab == "people":
        return await _render_people_tab(repo)
    if tab == "logs":
        return await _render_logs_tab(repo)
    if tab == "payments":
        return await _render_payments_tab(repo)
    rows = await repo.list_groups_with_settings()
    return _render_groups_tab(rows)


@router.message(Command("dashboard"))
async def cmd_owner_dashboard(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not _is_bot_owner(message.from_user.id):
        await message.reply("Access denied. Bot owner only.")
        return
    repo = GuardianRepository(session)
    text, markup = await _render_tab(repo, "groups")
    await message.reply(text, reply_markup=markup)


async def _deliver_dashboard(callback: CallbackQuery, text: str, markup: InlineKeyboardMarkup) -> None:
    if not callback.message:
        return
    if getattr(callback.message, "text", None) is not None:
        try:
            await callback.message.edit_text(text, reply_markup=markup)
            return
        except TelegramAPIError as exc:
            if "message is not modified" in str(exc).lower():
                return
    await callback.message.answer(text, reply_markup=markup)


@router.callback_query(F.data == "owner:open")
async def cb_owner_open(callback: CallbackQuery, session: AsyncSession) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    repo = GuardianRepository(session)
    text, markup = await _render_tab(repo, "groups")
    if callback.message:
        await callback.message.answer(text, reply_markup=markup)
    await callback.answer()


@router.callback_query(F.data.startswith("owner:tab:"))
async def cb_owner_tab(callback: CallbackQuery, session: AsyncSession) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    tab = (callback.data or "").split(":", 2)[2]
    if tab not in {"groups", "giveaways", "people", "logs", "payments"}:
        tab = "groups"
    repo = GuardianRepository(session)
    text, markup = await _render_tab(repo, tab)
    await _deliver_dashboard(callback, text, markup)
    await callback.answer()


@router.callback_query(F.data.startswith("owner:lock:"))
async def cb_owner_toggle_lock(callback: CallbackQuery, session: AsyncSession) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    try:
        group_id = int((callback.data or "").split(":", 2)[2])
    except (IndexError, ValueError):
        await callback.answer("Invalid group ID.", show_alert=True)
        return
    repo = GuardianRepository(session)
    rows = await repo.list_groups_with_settings()
    target = next((cfg for g, cfg in rows if g.group_id == group_id), None)
    if target is None:
        await callback.answer("Group not found.", show_alert=True)
        return
    await repo.update_setting(group_id, callback.from_user.id, "chat_locked", not target.chat_locked)
    updated_rows = await repo.list_groups_with_settings()
    text, markup = _render_groups_tab(updated_rows)
    await _deliver_dashboard(callback, text, markup)
    await callback.answer("Updated lock status.")
