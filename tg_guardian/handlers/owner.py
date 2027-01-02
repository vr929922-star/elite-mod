from __future__ import annotations

import asyncio
import html
import logging
import time
from contextlib import suppress
from datetime import datetime, timezone
from aiogram import F, Router
from aiogram.exceptions import TelegramAPIError, TelegramRetryAfter
from aiogram.filters import Command
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message
from sqlalchemy.ext.asyncio import AsyncSession

from config import get_settings
from database.repositories import GuardianRepository
from modules.giveaway.daily_stars import format_race_remaining
from modules.giveaway.service import giveaway_service

logger = logging.getLogger("elitemoderationbot.owner")
router = Router(name="owner")

# {owner_user_id: {"step": "compose"|"confirm", "mode": "copy"|"text", ...}}
OWNER_BROADCAST_WIZARD: dict[int, dict[str, object]] = {}
_BROADCAST_TASKS: set[asyncio.Task[object]] = set()


def clear_owner_broadcast(user_id: int) -> bool:
    return OWNER_BROADCAST_WIZARD.pop(user_id, None) is not None


async def cancel_broadcast_tasks() -> None:
    tasks = list(_BROADCAST_TASKS)
    for task in tasks:
        task.cancel()
    for task in tasks:
        with suppress(asyncio.CancelledError):
            await task
    _BROADCAST_TASKS.clear()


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


def _dashboard_nav_keyboard(active_tab: str = "giveaways") -> InlineKeyboardMarkup:
    def _lbl(key: str, text: str) -> str:
        return f"• {text} •" if active_tab == key else text

    rows: list[list[InlineKeyboardButton]] = [
        [
            InlineKeyboardButton(text=_lbl("giveaways", "🎁 Live"), callback_data="owner:tab:giveaways"),
            InlineKeyboardButton(text=_lbl("groups", "👤 Groups"), callback_data="owner:tab:groups"),
        ],
        [
            InlineKeyboardButton(text=_lbl("people", "👤 People"), callback_data="owner:tab:people"),
            InlineKeyboardButton(text=_lbl("history", "📜 History"), callback_data="owner:tab:history"),
        ],
        [
            InlineKeyboardButton(text="📢 Broadcast Update", callback_data="owner:broadcast"),
            InlineKeyboardButton(text="🔄 Refresh", callback_data=f"owner:tab:{active_tab}"),
        ],
    ]
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _render_groups_tab(rows) -> tuple[str, InlineKeyboardMarkup]:
    if not rows:
        text = (
            "👤 <b>Owner Dashboard — Connected Groups</b>\n\n"
            "No groups connected yet.\n"
            "Add me as admin in a group to host daily races and live giveaways."
        )
        return text, _dashboard_nav_keyboard("groups")

    lines = [
        "👤 <b>Owner Dashboard — Connected Groups</b>",
        f"Total Groups: <b>{len(rows)}</b>\n",
    ]
    for idx, (group, cfg) in enumerate(rows, start=1):
        handle_link = f"@{html.escape(group.username)}" if group.username else "Private Group"
        live = giveaway_service.get_active(group.group_id) is not None
        status_parts: list[str] = []
        if live:
            status_parts.append("🎁 Live Event")
        if cfg.daily_giveaway_enabled:
            status_parts.append("⏳ 24h Daily Race")
        if not status_parts:
            status_parts.append("Idle")
        lines.append(
            f"{idx}. <b>{html.escape(group.title)}</b> ({handle_link})\n"
            f"   • <b>ID:</b> <code>{group.group_id}</code>\n"
            f"   • <b>Activity:</b> {' · '.join(status_parts)}"
        )
    return "\n".join(lines), _dashboard_nav_keyboard("groups")


async def _render_people_tab(repo: GuardianRepository) -> tuple[str, InlineKeyboardMarkup]:
    total = await repo.count_users()
    dm_count = await repo.count_dm_users()
    users = await repo.list_recent_users(limit=15)
    if not users:
        text = (
            "👤 <b>Owner Dashboard — People</b>\n\n"
            f"Total Users: <b>{total}</b> · DM Reachable: <b>{dm_count}</b>\n"
            "No users recorded yet."
        )
        return text, _dashboard_nav_keyboard("people")

    lines = [
        "👤 <b>Owner Dashboard — People</b>",
        f"Total Seen: <b>{total}</b> · DM Reachable: <b>{dm_count}</b> · Showing latest {len(users)}\n",
    ]
    for idx, u in enumerate(users, start=1):
        handle = f"@{html.escape(u.username)}" if u.username else "no username"
        name = html.escape((u.first_name or "Member")[:28])
        lines.append(
            f"{idx}. <b>{name}</b> ({handle})\n"
            f"   • ID: <code>{u.user_id}</code> · Seen: {_fmt_ts(u.last_seen_at)}"
        )
    return "\n".join(lines), _dashboard_nav_keyboard("people")


async def _render_history_tab(repo: GuardianRepository) -> tuple[str, InlineKeyboardMarkup]:
    airdrops = await repo.list_recent_airdrops(limit=15)

    lines = [
        "📜 <b>Owner Dashboard — Giveaway History</b>",
        f"Showing latest <b>{len(airdrops)}</b> giveaway(s)\n",
    ]

    if not airdrops:
        lines.append("<i>No giveaways recorded yet.</i>")
    else:
        for idx, d in enumerate(airdrops, start=1):
            state = "🟢 Active" if d.is_active else "🏁 Ended"
            host = html.escape((getattr(d, "host_name", None) or d.creator_username or f"User {d.creator_id}")[:28])
            lines.append(
                f"{idx}. <code>{html.escape(d.code)}</code> — <b>{html.escape(d.gift_label)}</b> [{state}]\n"
                f"   • Host: {host} · Entries: <b>{d.claimed_slots}</b> · Winners: <b>{d.total_slots}</b> <i>({_fmt_ts(d.created_at)})</i>"
            )
    return "\n".join(lines), _dashboard_nav_keyboard("history")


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

    lines.append("\n<b>🎁 Active Timed Giveaways:</b>")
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

    lines.append("\n<b>⏳ Active 24h Daily Races:</b>")
    if not active_daily:
        lines.append("<i>None active right now.</i>")
    else:
        for idx, (grp, cfg) in enumerate(active_daily, start=1):
            gname = html.escape((grp.title or str(grp.group_id))[:28])
            sched = html.escape(format_race_remaining(cfg.daily_last_payout_day))
            lines.append(
                f"{idx}. <b>{gname}</b> (<code>{grp.group_id}</code>)\n"
                f"   • {html.escape(cfg.daily_gift_label)} × Top {cfg.daily_top_n} · Ends: {sched}"
            )

    nav_markup = _dashboard_nav_keyboard("giveaways")
    bcast_rows: list[list[InlineKeyboardButton]] = []
    for d in active_airdrops[:5]:
        bcast_rows.append(
            [
                InlineKeyboardButton(
                    text=f"📢 Broadcast in Bot ({d.code})",
                    callback_data=f"owner:gw_bcast:{d.code}",
                )
            ]
        )
    if bcast_rows:
        markup = InlineKeyboardMarkup(inline_keyboard=bcast_rows + nav_markup.inline_keyboard)
    else:
        markup = nav_markup

    return "\n".join(lines), markup


async def _render_tab(repo: GuardianRepository, tab: str) -> tuple[str, InlineKeyboardMarkup]:
    if tab == "giveaways":
        return await _render_giveaways_tab(repo)
    if tab == "people":
        return await _render_people_tab(repo)
    if tab == "history":
        return await _render_history_tab(repo)
    rows = await repo.list_groups_with_settings()
    return _render_groups_tab(rows)


def _broadcast_audience_keyboard(dm_count: int, all_count: int, group_count: int) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = [
        [
            InlineKeyboardButton(
                text=f"👤 DM Starters ({dm_count})",
                callback_data="owner:bcast:dm_users",
            ),
            InlineKeyboardButton(
                text=f"👤 Groups ({group_count})",
                callback_data="owner:bcast:groups",
            ),
        ],
        [
            InlineKeyboardButton(
                text=f"📢 All Users ({all_count})",
                callback_data="owner:bcast:users",
            ),
            InlineKeyboardButton(
                text=f"📢 Both ({dm_count + group_count})",
                callback_data="owner:bcast:both",
            ),
        ],
        [
            InlineKeyboardButton(text="✍️ Change Message", callback_data="owner:bcast:recompose"),
            InlineKeyboardButton(text="🚫 Cancel", callback_data="owner:bcast:cancel"),
        ],
    ]
    return InlineKeyboardMarkup(inline_keyboard=rows)


async def _prompt_broadcast_audience(
    repo: GuardianRepository,
    owner_id: int,
    draft: dict[str, object],
) -> tuple[str, InlineKeyboardMarkup]:
    dm_user_ids = await repo.list_broadcast_user_ids(
        exclude_user_id=owner_id,
        limit=10000,
        respect_mute=False,
        dm_only=True,
    )
    all_user_ids = await repo.list_broadcast_user_ids(
        exclude_user_id=owner_id,
        limit=10000,
        respect_mute=False,
        dm_only=False,
    )
    groups = await repo.list_groups_with_settings()
    OWNER_BROADCAST_WIZARD[owner_id] = {
        **draft,
        "step": "confirm",
    }
    preview = str(draft.get("preview") or "Attached message ready")
    dm_count = len(dm_user_ids)
    all_count = len(all_user_ids)
    grp_count = len(groups)
    text = (
        "📢 <b>Confirm Owner Broadcast</b>\n\n"
        f"<b>Preview:</b> {html.escape(preview[:240])}\n\n"
        "Choose target audience:\n"
        f"• <b>Bot DM Users:</b> {dm_count} <i>(Members who opened /start in private — 100% reachable)</i>\n"
        f"• <b>All Group Members:</b> {all_count} <i>(Includes group chatters; Telegram blocks DMs if they never opened bot DM)</i>\n"
        f"• <b>Connected Groups:</b> {grp_count} <i>(Broadcasts directly inside group chats)</i>"
    )
    return text, _broadcast_audience_keyboard(dm_count, all_count, grp_count)


async def _deliver_broadcast(
    bot,
    chat_ids: list[int],
    draft: dict[str, object],
    *,
    dm_status_out: dict[int, bool] | None = None,
) -> tuple[int, int, dict[str, int]]:
    sent = 0
    failed = 0
    breakdown = {
        "never_opened": 0,
        "blocked": 0,
        "other": 0,
    }
    mode = draft.get("mode", "copy")
    text_body = str(draft.get("text", ""))
    from_chat_id = draft.get("from_chat_id")
    src_msg_id = draft.get("message_id")

    for target_id in chat_ids:
        for attempt in range(2):
            try:
                if mode == "text":
                    await bot.send_message(chat_id=target_id, text=text_body)
                else:
                    await bot.copy_message(
                        chat_id=target_id,
                        from_chat_id=int(from_chat_id),  # type: ignore[arg-type]
                        message_id=int(src_msg_id),  # type: ignore[arg-type]
                    )
                sent += 1
                if dm_status_out is not None and target_id > 0:
                    dm_status_out[target_id] = True
                break
            except TelegramRetryAfter as exc:
                if attempt == 0:
                    await asyncio.sleep(min(float(exc.retry_after) + 0.5, 15.0))
                    continue
                failed += 1
                breakdown["other"] += 1
            except TelegramAPIError as exc:
                failed += 1
                err_l = str(exc).lower()
                if "can't initiate" in err_l or "chat not found" in err_l:
                    breakdown["never_opened"] += 1
                    if dm_status_out is not None and target_id > 0:
                        dm_status_out[target_id] = False
                elif "blocked" in err_l or "user is deactivated" in err_l:
                    breakdown["blocked"] += 1
                    if dm_status_out is not None and target_id > 0:
                        dm_status_out[target_id] = False
                else:
                    breakdown["other"] += 1
                break
        await asyncio.sleep(0.04)

    return sent, failed, breakdown


async def _run_broadcast_job(
    bot,
    owner_chat_id: int,
    status_msg_id: int,
    audience_label: str,
    chat_ids: list[int],
    draft: dict[str, object],
) -> None:
    dm_status: dict[int, bool] = {}
    sent, failed, breakdown = await _deliver_broadcast(
        bot, chat_ids, draft, dm_status_out=dm_status
    )
    if dm_status:
        try:
            from database.engine import get_session_factory

            reachable_ids = [uid for uid, ok in dm_status.items() if ok]
            unreachable_ids = [uid for uid, ok in dm_status.items() if not ok]
            session_factory = get_session_factory()
            async with session_factory() as db_session:
                repo = GuardianRepository(db_session)
                if reachable_ids:
                    await repo.bulk_set_users_has_dm(reachable_ids, True)
                if unreachable_ids:
                    await repo.bulk_set_users_has_dm(unreachable_ids, False)
                await db_session.commit()
        except Exception:
            logger.exception("Failed updating has_dm status after broadcast")
    summary_lines = [
        "✅ <b>Broadcast Complete!</b>\n",
        f"• <b>Audience:</b> {html.escape(audience_label)}",
        f"• <b>Targeted:</b> {len(chat_ids)}",
        f"• <b>Delivered:</b> <b>{sent}</b>",
    ]
    if breakdown["never_opened"]:
        summary_lines.append(
            f"• <b>Never Opened Bot DM:</b> {breakdown['never_opened']}\n"
            f"  <i>(Telegram API rule: bots cannot DM users who haven't tapped /start in private)</i>"
        )
    if breakdown["blocked"]:
        summary_lines.append(f"• <b>Blocked Bot:</b> {breakdown['blocked']}")
    if breakdown["other"]:
        summary_lines.append(f"• <b>Other Delivery Errors:</b> {breakdown['other']}")
    if not failed:
        summary_lines.append("• <b>Result:</b> 100% Delivered")

    summary = "\n".join(summary_lines)
    try:
        await bot.edit_message_text(
            chat_id=owner_chat_id,
            message_id=status_msg_id,
            text=summary,
            reply_markup=None,
        )
    except TelegramAPIError:
        try:
            await bot.send_message(chat_id=owner_chat_id, text=summary)
        except TelegramAPIError as exc:
            logger.warning("Failed sending broadcast report to %s: %s", owner_chat_id, exc)


@router.message(Command("broadcast"))
async def cmd_owner_broadcast(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not _is_bot_owner(message.from_user.id):
        await message.reply("Access denied. Bot owner only.")
        return
    if message.chat.type != "private":
        await message.reply("🔒 Run <code>/broadcast</code> in my private DM so drafts stay private.")
        return

    owner_id = message.from_user.id
    repo = GuardianRepository(session)
    parts = (message.text or "").split(None, 1)
    inline_text = parts[1].strip() if len(parts) > 1 else ""

    if inline_text:
        text, markup = await _prompt_broadcast_audience(
            repo,
            owner_id,
            {
                "mode": "text",
                "text": html.escape(inline_text),
                "preview": inline_text,
            },
        )
        await message.reply(text, reply_markup=markup)
        return

    if message.reply_to_message:
        rep = message.reply_to_message
        preview = rep.text or rep.caption or "[Media / Forwarded update]"
        text, markup = await _prompt_broadcast_audience(
            repo,
            owner_id,
            {
                "mode": "copy",
                "from_chat_id": rep.chat.id,
                "message_id": rep.message_id,
                "preview": preview,
            },
        )
        await message.reply(text, reply_markup=markup)
        return

    OWNER_BROADCAST_WIZARD[owner_id] = {"step": "compose"}
    await message.reply(
        "📢 <b>Owner Broadcast</b>\n\n"
        "Send the update message you want to broadcast now.\n"
        "<i>Supports text, photos, videos, GIFs, or captions — or type /cancel.</i>",
        reply_markup=InlineKeyboardMarkup(
            inline_keyboard=[[InlineKeyboardButton(text="🚫 Cancel", callback_data="owner:bcast:cancel")]]
        ),
    )


@router.message(
    F.chat.type == "private",
    lambda m: bool(
        m.from_user
        and m.from_user.id in OWNER_BROADCAST_WIZARD
        and OWNER_BROADCAST_WIZARD[m.from_user.id].get("step") == "compose"
        and not (m.text or "").lstrip().startswith("/")
    ),
)
async def on_owner_broadcast_draft(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not _is_bot_owner(message.from_user.id):
        return
    owner_id = message.from_user.id
    repo = GuardianRepository(session)
    preview = message.text or message.caption or "[Media update]"
    text, markup = await _prompt_broadcast_audience(
        repo,
        owner_id,
        {
            "mode": "copy",
            "from_chat_id": message.chat.id,
            "message_id": message.message_id,
            "preview": preview,
        },
    )
    await message.reply(text, reply_markup=markup)


@router.message(Command("dashboard"))
async def cmd_owner_dashboard(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not _is_bot_owner(message.from_user.id):
        await message.reply("Access denied. Bot owner only.")
        return
    repo = GuardianRepository(session)
    text, markup = await _render_tab(repo, "giveaways")
    await message.reply(text, reply_markup=markup)


def _is_airdrop_ended(ends_at: datetime | None) -> bool:
    if ends_at is None:
        return False
    target = ends_at if ends_at.tzinfo is not None else ends_at.replace(tzinfo=timezone.utc)
    return target.astimezone(timezone.utc) <= datetime.now(timezone.utc)


@router.message(Command("broadcastgw"))
async def cmd_owner_broadcast_giveaway(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not _is_bot_owner(message.from_user.id):
        await message.reply("Access denied. Bot owner only.")
        return
    owner_id = message.from_user.id
    repo = GuardianRepository(session)
    parts = (message.text or "").split(maxsplit=1)
    if len(parts) > 1 and parts[1].strip():
        code = parts[1].strip().lstrip("#")
        drop = await repo.get_gift_airdrop_by_code(code)
        if drop is None:
            await message.reply(f"Giveaway <code>{html.escape(code)}</code> not found.")
            return
        if not drop.is_active or _is_airdrop_ended(drop.ends_at):
            await message.reply(
                f"Giveaway <code>{html.escape(str(drop.code))}</code> is no longer active."
            )
            return
        from handlers.giveaway import spawn_owner_bot_dm_broadcast

        started, reason = spawn_owner_bot_dm_broadcast(
            message.bot, drop.id, notify_owner_id=owner_id
        )
        if not started:
            await message.reply(html.escape(reason))
            return
        await message.reply(
            f"📢 Broadcasting <b>{html.escape(str(drop.gift_label))}</b> "
            f"(<code>{html.escape(str(drop.code))}</code>) to bot users in DM.\n"
            "I'll send a summary here when finished."
        )
        return

    active_airdrops = [
        d for d in await repo.list_active_airdrops() if not _is_airdrop_ended(d.ends_at)
    ]
    if not active_airdrops:
        await message.reply("No active timed giveaways right now.")
        return

    lines = [
        "📢 <b>Broadcast a Giveaway in Bot</b>",
        "New giveaways already post automatically to @Giveawaysbroadcast.",
        "Tap a button below to also DM all eligible bot users:\n",
    ]
    rows: list[list[InlineKeyboardButton]] = []
    for idx, d in enumerate(active_airdrops[:10], start=1):
        lines.append(
            f"{idx}. <code>{html.escape(str(d.code))}</code> — <b>{html.escape(str(d.gift_label))}</b> "
            f"(Left: {_fmt_remaining(d.ends_at)})"
        )
        rows.append(
            [
                InlineKeyboardButton(
                    text=f"📢 Broadcast in Bot ({d.code})",
                    callback_data=f"owner:gw_bcast:{d.code}",
                )
            ]
        )
    await message.reply(
        "\n".join(lines),
        reply_markup=InlineKeyboardMarkup(inline_keyboard=rows),
    )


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
    text, markup = await _render_tab(repo, "giveaways")
    if callback.message:
        await callback.message.answer(text, reply_markup=markup)
    await callback.answer()


@router.callback_query(F.data == "owner:broadcast")
async def cb_owner_broadcast(callback: CallbackQuery) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    OWNER_BROADCAST_WIZARD[callback.from_user.id] = {"step": "compose"}
    if callback.message:
        await callback.message.answer(
            "📢 <b>Owner Broadcast</b>\n\n"
            "Send the update message you want to broadcast now.\n"
            "<i>Supports text, photos, videos, GIFs, or captions — or type /cancel.</i>",
            reply_markup=InlineKeyboardMarkup(
                inline_keyboard=[[InlineKeyboardButton(text="🚫 Cancel", callback_data="owner:bcast:cancel")]]
            ),
        )
    await callback.answer()


@router.callback_query(F.data.startswith("owner:bcast:"))
async def cb_owner_bcast_action(callback: CallbackQuery, session: AsyncSession) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    owner_id = callback.from_user.id
    action = (callback.data or "").split(":", 2)[2]

    if action == "cancel":
        clear_owner_broadcast(owner_id)
        if callback.message:
            with suppress(TelegramAPIError):
                await callback.message.edit_text("Broadcast cancelled.", reply_markup=None)
        await callback.answer("Cancelled")
        return

    if action == "recompose":
        OWNER_BROADCAST_WIZARD[owner_id] = {"step": "compose"}
        if callback.message:
            with suppress(TelegramAPIError):
                await callback.message.edit_text(
                    "📢 <b>Send your updated broadcast message now:</b>\n"
                    "<i>Supports text, photos, videos, GIFs, or captions — or type /cancel.</i>",
                    reply_markup=InlineKeyboardMarkup(
                        inline_keyboard=[
                            [InlineKeyboardButton(text="🚫 Cancel", callback_data="owner:bcast:cancel")]
                        ]
                    ),
                )
        await callback.answer()
        return

    if action not in {"dm_users", "users", "groups", "both"}:
        await callback.answer()
        return

    draft = OWNER_BROADCAST_WIZARD.pop(owner_id, None)
    if not draft or draft.get("step") != "confirm":
        await callback.answer("Broadcast draft expired. Run /broadcast again.", show_alert=True)
        return

    repo = GuardianRepository(session)
    targets: list[int] = []
    seen: set[int] = set()

    if action in {"dm_users", "both"}:
        user_ids = await repo.list_broadcast_user_ids(
            exclude_user_id=owner_id,
            limit=10000,
            respect_mute=False,
            dm_only=True,
        )
        for uid in user_ids:
            if uid not in seen:
                seen.add(uid)
                targets.append(uid)
    elif action == "users":
        user_ids = await repo.list_broadcast_user_ids(
            exclude_user_id=owner_id,
            limit=10000,
            respect_mute=False,
            dm_only=False,
        )
        for uid in user_ids:
            if uid not in seen:
                seen.add(uid)
                targets.append(uid)

    if action in {"groups", "both"}:
        groups = await repo.list_groups_with_settings()
        for grp, _ in groups:
            if grp.group_id not in seen:
                seen.add(grp.group_id)
                targets.append(grp.group_id)

    audience_label = {
        "dm_users": "Bot DM Users (100% Reachable)",
        "users": "All Bot Users",
        "groups": "Connected Groups",
        "both": "DM Starters & Connected Groups",
    }[action]
    audience_html = html.escape(audience_label)

    if not targets:
        if callback.message:
            with suppress(TelegramAPIError):
                await callback.message.edit_text(
                    f"No recipients found for <b>{audience_html}</b>.",
                    reply_markup=None,
                )
        await callback.answer("No recipients")
        return

    if callback.message:
        status_msg = callback.message
        with suppress(TelegramAPIError):
            await status_msg.edit_text(
                f"⏳ <b>Broadcasting to {len(targets)} {audience_html}...</b>",
                reply_markup=None,
            )
    else:
        status_msg = await callback.bot.send_message(
            owner_id, f"⏳ <b>Broadcasting to {len(targets)} {audience_html}...</b>"
        )

    await callback.answer("Sending broadcast...")
    task = asyncio.create_task(
        _run_broadcast_job(
            callback.bot,
            status_msg.chat.id,
            status_msg.message_id,
            audience_label,
            targets,
            draft,
        )
    )
    _BROADCAST_TASKS.add(task)
    task.add_done_callback(_BROADCAST_TASKS.discard)


@router.callback_query(F.data.startswith("owner:gw_bcast:"))
async def cb_owner_gw_broadcast(callback: CallbackQuery, session: AsyncSession) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    code = (callback.data or "").split(":", 2)[2].strip()
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None or not drop.is_active or _is_airdrop_ended(drop.ends_at):
        await callback.answer("This giveaway is no longer active.", show_alert=True)
        return
    from handlers.giveaway import spawn_owner_bot_dm_broadcast

    started, reason = spawn_owner_bot_dm_broadcast(
        callback.bot, drop.id, notify_owner_id=callback.from_user.id
    )
    if not started:
        await callback.answer(reason, show_alert=True)
        return

    msg_text = str(getattr(callback.message, "text", None) or "")
    is_dashboard = "Owner Dashboard" in msg_text
    if callback.message and not is_dashboard:
        with suppress(TelegramAPIError):
            await callback.message.edit_text(
                f"📢 Broadcasting <b>{html.escape(str(drop.gift_label))}</b> "
                f"(<code>{html.escape(str(drop.code))}</code>) to bot users in DM.\n\n"
                "I'll send a summary here when finished.",
                reply_markup=None,
            )
        await callback.answer("Broadcasting to bot users...")
    else:
        await callback.answer(
            f"Broadcasting {drop.code} to bot users in DM. I'll DM you a summary.",
            show_alert=True,
        )


@router.callback_query(F.data == "owner:gw_bcast_skip")
async def cb_owner_gw_broadcast_skip(callback: CallbackQuery) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    if callback.message:
        with suppress(TelegramAPIError):
            await callback.message.edit_text(
                "Skipped bot DM broadcast. The giveaway remains live in @Giveawaysbroadcast.",
                reply_markup=None,
            )
    await callback.answer("Skipped bot broadcast")


@router.callback_query(F.data.startswith("owner:tab:"))
async def cb_owner_tab(callback: CallbackQuery, session: AsyncSession) -> None:
    if not _is_bot_owner(callback.from_user.id):
        await callback.answer("Access denied. Bot owner only.", show_alert=True)
        return
    tab = (callback.data or "").split(":", 2)[2]
    if tab not in {"giveaways", "groups", "people", "history"}:
        tab = "giveaways"
    repo = GuardianRepository(session)
    text, markup = await _render_tab(repo, tab)
    await _deliver_dashboard(callback, text, markup)
    await callback.answer()
