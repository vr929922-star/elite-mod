from __future__ import annotations

import html
import logging
import re
import secrets
from aiogram import Bot, F, Router
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command
from aiogram.types import (
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    LabeledPrice,
    Message,
    PreCheckoutQuery,
)
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import Group, GroupSettings
from database.repositories import GuardianRepository
from modules.giveaway.daily_stars import (
    GIFT_PRESETS,
    MAX_DAILY_WINNERS,
    MAX_GIFT_STARS,
    deliver_daily_payout,
    pick_available_gift_id,
    resolve_gift_spec,
    utc_day_key,
)
from modules.giveaway.service import (
    format_long,
    format_short,
    giveaway_service,
    owner_end_keyboard,
    render_banner,
)
from services.duration_parser import parse_duration
from utils.ephemeral import send_ephemeral_message
from utils.permissions import is_group_owner

logger = logging.getLogger("elitemoderationbot.giveaway")
router = Router(name="giveaway")

# Tracks which group chat each owner selected in bot DM: {owner_user_id: group_id}
OWNER_SELECTED_GROUP: dict[int, int] = {}
# Tracks active /startdaily wizard per owner: {owner_user_id: state_dict}
DAILY_WIZARD: dict[int, dict[str, object]] = {}
# Tracks active /giveaway wizard per owner: {owner_user_id: state_dict}
GIVEAWAY_WIZARD: dict[int, dict[str, object]] = {}
# Tracks active /sendgifts wizard per user: {user_id: state_dict}
SEND_GIFTS_WIZARD: dict[int, dict[str, object]] = {}
# Tracks pending paid Stars gift orders awaiting Telegram payment confirmation: {payload: order}
PENDING_SEND_GIFTS: dict[str, dict[str, object]] = {}


def _clear_other_wizards(user_id: int, keep: str | None = None) -> None:
    if keep != "daily":
        DAILY_WIZARD.pop(user_id, None)
    if keep != "giveaway":
        GIVEAWAY_WIZARD.pop(user_id, None)
    if keep != "sendgifts":
        SEND_GIFTS_WIZARD.pop(user_id, None)


async def _get_owned_groups(
    bot: Bot, session: AsyncSession, user_id: int
) -> list[tuple[Group, GroupSettings]]:
    repo = GuardianRepository(session)
    all_groups = await repo.list_groups_with_settings()
    owned: list[tuple[Group, GroupSettings]] = []
    for group, settings in all_groups:
        if await is_group_owner(bot, group.group_id, user_id):
            owned.append((group, settings))
    return owned


def _group_picker_keyboard(
    owned: list[tuple[Group, GroupSettings]]
) -> InlineKeyboardMarkup:
    rows = [
        [
            InlineKeyboardButton(
                text=f"📢 {group.title[:36]}",
                callback_data=f"gvpick:{group.group_id}",
            )
        ]
        for group, _ in owned
    ]
    return InlineKeyboardMarkup(inline_keyboard=rows)


async def _notify_dm_only(message: Message) -> None:
    """In group chats: ignore non-owners silently; send an ephemeral DM link only to the owner."""
    if not message.from_user:
        return
    if not await is_group_owner(message.bot, message.chat.id, message.from_user.id):
        return
    # Remove the owner's command from public group history when possible
    try:
        await message.delete()
    except TelegramAPIError:
        pass
    me = await message.bot.get_me()
    dm_url = f"https://t.me/{me.username}?start=giveaway" if me.username else None
    markup = (
        InlineKeyboardMarkup(
            inline_keyboard=[[InlineKeyboardButton(text="Open Bot DM", url=dm_url)]]
        )
        if dm_url
        else None
    )
    await send_ephemeral_message(
        bot=message.bot,
        chat_id=message.chat.id,
        receiver_user_id=message.from_user.id,
        text=(
            "🔒 Giveaway &amp; Star Vault commands work <b>only in my DM</b> so nobody else can see them.\n"
            "Open our private chat and select your group first."
        ),
        reply_markup=markup,
    )


async def _resolve_dm_group(
    message: Message, session: AsyncSession
) -> tuple[Group, GroupSettings] | None:
    if message.chat.type != "private":
        await _notify_dm_only(message)
        return None
    if not message.from_user:
        return None
    owned = await _get_owned_groups(message.bot, session, message.from_user.id)
    if not owned:
        await message.reply(
            "You don't own any connected groups yet.\n"
            "Add me as an admin in a group you own, then run /pickgc here."
        )
        return None
    selected_id = OWNER_SELECTED_GROUP.get(message.from_user.id)
    if selected_id is not None:
        for group, settings in owned:
            if group.group_id == selected_id:
                return group, settings
    await message.reply(
        "<b>Select a group first</b> for your giveaway &amp; Star Vault commands:",
        reply_markup=_group_picker_keyboard(owned),
    )
    return None


def _vault_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="🚀 Start 1-Day Giveaway", callback_data=f"sd:begin:{group_id}"),
            ],
            [
                InlineKeyboardButton(text="+100 ⭐ Deposit", callback_data=f"vault:fund:{group_id}:100"),
                InlineKeyboardButton(text="End This Giveaway", callback_data=f"vault:payout:{group_id}"),
            ],
            [
                InlineKeyboardButton(text="🔄 Switch Group", callback_data="gvswitch"),
            ],
        ]
    )


def _winners_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="Top 1", callback_data=f"sd:win:{group_id}:1"),
                InlineKeyboardButton(text="Top 2", callback_data=f"sd:win:{group_id}:2"),
                InlineKeyboardButton(text="Top 3", callback_data=f"sd:win:{group_id}:3"),
                InlineKeyboardButton(text="Top 5", callback_data=f"sd:win:{group_id}:5"),
            ],
            [
                InlineKeyboardButton(text="Top 10", callback_data=f"sd:win:{group_id}:10"),
                InlineKeyboardButton(text="Top 15", callback_data=f"sd:win:{group_id}:15"),
                InlineKeyboardButton(text="Top 20", callback_data=f"sd:win:{group_id}:20"),
            ],
            [InlineKeyboardButton(text="Cancel", callback_data="sd:cancel")],
        ]
    )


def _gifts_keyboard(group_id: int) -> InlineKeyboardMarkup:
    items = list(GIFT_PRESETS.items())
    rows: list[list[InlineKeyboardButton]] = []
    for i in range(0, len(items), 2):
        row = [
            InlineKeyboardButton(text=label, callback_data=f"sd:gift:{group_id}:{key}")
            for key, (label, _) in items[i : i + 2]
        ]
        rows.append(row)
    rows.append([
        InlineKeyboardButton(text="« Back", callback_data=f"sd:begin:{group_id}"),
        InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
    ])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _comment_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="💬 Comment", callback_data=f"sd:cmt:{group_id}:yes"),
                InlineKeyboardButton(text="Not Required", callback_data=f"sd:cmt:{group_id}:no"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data=f"sd:step_gift:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
            ],
        ]
    )


def _format_deposit_step(
    title: str, state: dict[str, object], star_balance: int
) -> tuple[str, InlineKeyboardMarkup]:
    group_id = int(state["group_id"])  # type: ignore[arg-type]
    top_n = int(state["top_n"])  # type: ignore[arg-type]
    gift_label = str(state["gift_label"])
    gift_cost = int(state["gift_cost"])  # type: ignore[arg-type]
    comment = str(state.get("comment") or "").strip()
    required = top_n * gift_cost
    shortfall = max(0, required - star_balance)
    comment_display = f"<code>{html.escape(comment)}</code>" if comment else "<i>(none — normal gift)</i>"

    if shortfall > 0:
        status_line = f"⚠️ <b>Deposit needed:</b> <b>{shortfall} Stars</b> to launch this 1-day giveaway."
        primary_row = [
            InlineKeyboardButton(text=f"💳 Deposit {shortfall} ⭐", callback_data=f"vault:fund:{group_id}:{shortfall}"),
            InlineKeyboardButton(text="🔄 Refresh", callback_data=f"sd:review:{group_id}"),
        ]
    else:
        status_line = "✅ <b>Vault balance covers this giveaway!</b> Ready to launch for today."
        primary_row = [
            InlineKeyboardButton(text="🚀 Start 1-Day Giveaway", callback_data=f"sd:confirm:{group_id}"),
        ]

    text = (
        f"⭐ <b>Step 4/4 — Star Balance Deposit</b>\n"
        f"<b>Group:</b> {html.escape(title)}\n"
        f"<b>Winners:</b> Top <b>{top_n}</b> chatters\n"
        f"<b>Gift:</b> {html.escape(gift_label)} <i>(max {MAX_GIFT_STARS}⭐)</i>\n"
        f"<b>Comment:</b> {comment_display}\n"
        f"<b>Duration:</b> <b>1 day only</b> <i>(stops automatically after payout)</i>\n\n"
        f"<b>Required Balance:</b> <b>{required} Stars</b> ({top_n} × {gift_cost}⭐)\n"
        f"<b>Current Vault:</b> <b>{star_balance} Stars</b>\n"
        f"{status_line}"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            primary_row,
            [
                InlineKeyboardButton(text="« Back", callback_data=f"sd:step_cmt:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
            ],
        ]
    )
    return text, markup


async def _send_stars_invoice(message: Message, group_id: int, amount: int) -> None:
    await message.bot.send_invoice(
        chat_id=message.chat.id,
        title=f"Giveaway Star Vault (+{amount} Stars)",
        description=f"Deposit {amount} Telegram Stars into @elitemoderationbot vault for group {group_id}.",
        payload=f"starvault:{group_id}:{amount}",
        provider_token="",
        currency="XTR",
        prices=[LabeledPrice(label=f"{amount} Stars Vault Deposit", amount=amount)],
    )


async def _format_vault_text(session: AsyncSession, group_id: int, title: str) -> str:
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(group_id, title, None)
    # Find group username from all groups list
    group_username = None
    for g, _ in await repo.list_groups_with_settings():
        if g.group_id == group_id:
            group_username = g.username
            break
    group_display = (
        f"@{html.escape(group_username)} (https://t.me/{html.escape(group_username)})"
        if group_username
        else html.escape(title)
    )

    leaders = await repo.get_top_chatters(group_id, utc_day_key(), limit=5)
    if leaders:
        board = "\n".join(
            f"{idx}. @{html.escape(r.username) if r.username else html.escape(r.first_name)} — <b>{r.message_count}</b> msgs"
            for idx, r in enumerate(leaders, start=1)
        )
    else:
        board = "No clean chat messages recorded today yet."
    if cfg.daily_giveaway_enabled:
        comment_display = (
            f"<code>{html.escape(cfg.daily_gift_comment)}</code>"
            if (cfg.daily_gift_comment or "").strip()
            else "<i>(none — normal gift)</i>"
        )
        daily = (
            f"<b>Status:</b> Active today <i>(1-day run — auto-stops after payout)</i>\n"
            f"<b>Prize:</b> Top <b>{cfg.daily_top_n}</b> (1–20) · {html.escape(cfg.daily_gift_label)}\n"
            f"<b>Comment:</b> {comment_display}\n"
            f"<b>Required:</b> <b>{cfg.daily_top_n * cfg.daily_gift_cost} Stars</b>"
        )
    else:
        daily = "<b>Status:</b> Inactive <i>(run /startdaily to launch a 1-day giveaway)</i>"
    return (
        f"⭐ <b>Star Vault &amp; Daily Gifts</b> — <b>{group_display}</b>\n"
        f"💰 <b>Stored Balance:</b> <b>{cfg.star_balance} Stars</b>\n"
        f"{daily}\n\n"
        f"<b>Today's Top Chatters:</b>\n{board}"
    )


@router.message(Command("pickgc", "selectgc", "mygroups"))
async def cmd_pick_gc(message: Message, session: AsyncSession) -> None:
    if message.chat.type != "private":
        await _notify_dm_only(message)
        return
    if not message.from_user:
        return
    owned = await _get_owned_groups(message.bot, session, message.from_user.id)
    if not owned:
        await message.reply(
            "You don't own any connected groups yet.\n"
            "Add me as an admin in a group you own first."
        )
        return
    await message.reply(
        "<b>Choose a group</b> to manage giveaways &amp; Stars privately:",
        reply_markup=_group_picker_keyboard(owned),
    )


@router.callback_query(F.data == "gvswitch")
async def cb_switch_group(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to switch groups.", show_alert=True)
        return
    owned = await _get_owned_groups(callback.bot, session, callback.from_user.id)
    if not owned:
        await callback.answer("No owned groups found.", show_alert=True)
        return
    await callback.message.edit_text(
        "<b>Choose a group</b> to manage giveaways &amp; Stars privately:",
        reply_markup=_group_picker_keyboard(owned),
    )
    await callback.answer()


@router.callback_query(F.data.startswith("gvpick:"))
async def cb_pick_group(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to select a group.", show_alert=True)
        return
    group_id = int(callback.data.split(":", 1)[1])
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can manage this group.", show_alert=True)
        return
    OWNER_SELECTED_GROUP[callback.from_user.id] = group_id
    repo = GuardianRepository(session)
    title = "Group"
    for grp, _ in await repo.list_groups_with_settings():
        if grp.group_id == group_id:
            title = grp.title
            break
    text = await _format_vault_text(session, group_id, title)
    await callback.message.edit_text(
        f"Selected <b>{html.escape(title)}</b> for giveaways.\n\n{text}",
        reply_markup=_vault_keyboard(group_id),
    )
    await callback.answer(f"Selected {title}")


def _giveaway_mode_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="⏳ Staying Still (Hold Lead)",
                    callback_data=f"gw:mode:{group_id}:still",
                )
            ],
            [
                InlineKeyboardButton(
                    text="🏁 Chat Race (Most Messages)",
                    callback_data=f"gw:mode:{group_id}:race",
                )
            ],
            [InlineKeyboardButton(text="Cancel", callback_data="gw:cancel")],
        ]
    )


def _giveaway_duration_keyboard(group_id: int, mode: str) -> InlineKeyboardMarkup:
    if mode == "still":
        return InlineKeyboardMarkup(
            inline_keyboard=[
                [
                    InlineKeyboardButton(text="30s", callback_data=f"gw:dur:{group_id}:30"),
                    InlineKeyboardButton(text="1m", callback_data=f"gw:dur:{group_id}:60"),
                    InlineKeyboardButton(text="2m", callback_data=f"gw:dur:{group_id}:120"),
                ],
                [
                    InlineKeyboardButton(text="3m", callback_data=f"gw:dur:{group_id}:180"),
                    InlineKeyboardButton(text="5m", callback_data=f"gw:dur:{group_id}:300"),
                    InlineKeyboardButton(text="10m", callback_data=f"gw:dur:{group_id}:600"),
                ],
                [
                    InlineKeyboardButton(text="« Back", callback_data=f"gw:step_mode:{group_id}"),
                    InlineKeyboardButton(text="Cancel", callback_data="gw:cancel"),
                ],
            ]
        )
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="30m", callback_data=f"gw:dur:{group_id}:1800"),
                InlineKeyboardButton(text="1h", callback_data=f"gw:dur:{group_id}:3600"),
                InlineKeyboardButton(text="2h", callback_data=f"gw:dur:{group_id}:7200"),
            ],
            [
                InlineKeyboardButton(text="4h", callback_data=f"gw:dur:{group_id}:14400"),
                InlineKeyboardButton(text="6h", callback_data=f"gw:dur:{group_id}:21600"),
                InlineKeyboardButton(text="12h", callback_data=f"gw:dur:{group_id}:43200"),
                InlineKeyboardButton(text="24h", callback_data=f"gw:dur:{group_id}:86400"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data=f"gw:step_mode:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="gw:cancel"),
            ],
        ]
    )


def _giveaway_prize_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="100⭐", callback_data=f"gw:prz:{group_id}:100 stars"),
                InlineKeyboardButton(text="250⭐", callback_data=f"gw:prz:{group_id}:250 stars"),
                InlineKeyboardButton(text="300⭐", callback_data=f"gw:prz:{group_id}:300 stars"),
            ],
            [
                InlineKeyboardButton(text="500⭐", callback_data=f"gw:prz:{group_id}:500 stars"),
                InlineKeyboardButton(text="1000⭐", callback_data=f"gw:prz:{group_id}:1000 stars"),
                InlineKeyboardButton(text="✍️ Custom Prize", callback_data=f"gw:prz:{group_id}:custom"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data=f"gw:step_dur:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="gw:cancel"),
            ],
        ]
    )


def _giveaway_confirm_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="🚀 Launch Giveaway", callback_data=f"gw:launch:{group_id}"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data=f"gw:step_prize:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="gw:cancel"),
            ],
        ]
    )


async def _launch_giveaway_event(
    bot: Bot,
    group: Group,
    mode: str,
    duration_sec: int,
    prize: str,
    started_by: int,
) -> tuple[bool, str, object]:
    if giveaway_service.get_active(group.group_id):
        return False, f"An event is already live in <b>{html.escape(group.title)}</b>. Use /endgiveaway first.", None

    ev = giveaway_service.start_event(
        group_id=group.group_id,
        prize=prize,
        duration_sec=duration_sec,
        started_by=started_by,
        mode=mode,
    )
    try:
        banner_msg = await bot.send_message(
            chat_id=group.group_id,
            text=render_banner(ev),
            reply_markup=owner_end_keyboard(ev.event_id),
        )
    except TelegramAPIError as exc:
        giveaway_service.cancel_event(group.group_id)
        return False, f"Could not post giveaway banner in <b>{html.escape(group.title)}</b>: {html.escape(str(exc))}", None

    ev.banner_message_id = banner_msg.message_id

    # Broadcast and PIN banner message in the group chat
    try:
        await bot.pin_chat_message(
            chat_id=group.group_id,
            message_id=banner_msg.message_id,
            disable_notification=False,
        )
        ev.pinned = True
    except TelegramAPIError as exc:
        logger.warning("Could not pin giveaway banner in %s: %s", group.group_id, exc)

    mode_label = "⏳ Staying Still" if mode == "still" else "🏁 Chat Race"
    confirm_text = (
        f"🚀 <b>Live Giveaway Started in {html.escape(group.title)}!</b>\n\n"
        f"• <b>Mode:</b> {mode_label}\n"
        f"• <b>Prize:</b> {html.escape(ev.prize)}\n"
        f"• <b>Duration:</b> {format_short(duration_sec)}\n"
        f"📌 <i>Banner broadcasted and pinned in group chat.</i>\n"
        f"<i>Admins and owners are excluded from winning.</i>"
    )
    return True, confirm_text, ev


@router.message(Command("giveaway", "event"))
async def cmd_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target or not message.from_user:
        return
    group, _ = target

    parts = (message.text or "").split()[1:]
    if not parts:
        _clear_other_wizards(message.from_user.id, keep="giveaway")
        # Open interactive wizard in DM
        GIVEAWAY_WIZARD[message.from_user.id] = {
            "group_id": group.group_id,
            "group_title": group.title,
            "step": "mode",
            "mode": "still",
            "duration_sec": 120,
            "prize": "300 stars",
        }
        await message.reply(
            f"🎁 <b>Launch a Live Giveaway</b> — <b>{html.escape(group.title)}</b>\n\n"
            f"Choose the giveaway competition mode:\n\n"
            f"• ⏳ <b>Staying Still:</b> Members message to take the lead. Hold without interruption to win!\n"
            f"• 🏁 <b>Chat Race:</b> Members race to send the most messages before timer expires!\n\n"
            f"<i>Admins and owners are automatically excluded from participating.</i>",
            reply_markup=_giveaway_mode_keyboard(group.group_id),
        )
        return

    # Direct slash command support: e.g. /giveaway still 2m 500 stars OR /giveaway race 2h 1000 stars
    mode = "still"
    dur_token = parts[0]
    prize_tokens = parts[1:]

    if parts[0].lower() in {"still", "hold", "stay", "staying"}:
        mode = "still"
        dur_token = parts[1] if len(parts) > 1 else "2m"
        prize_tokens = parts[2:] if len(parts) > 2 else []
    elif parts[0].lower() in {"race", "msgs", "activity"}:
        mode = "race"
        dur_token = parts[1] if len(parts) > 1 else "2h"
        prize_tokens = parts[2:] if len(parts) > 2 else []

    parsed_dur = parse_duration(dur_token)
    if mode == "still":
        duration_sec = parsed_dur if parsed_dur and 10 <= parsed_dur <= 86400 else 120
    else:
        duration_sec = parsed_dur if parsed_dur and 60 <= parsed_dur <= 604800 else 7200

    prize = " ".join(prize_tokens).strip() or "300 stars"
    ok, text, ev = await _launch_giveaway_event(
        bot=message.bot,
        group=group,
        mode=mode,
        duration_sec=duration_sec,
        prize=prize,
        started_by=message.from_user.id,
    )
    if not ok:
        await message.reply(text)
        return

    markup = owner_end_keyboard(ev.event_id) if ev else None
    await message.reply(text, reply_markup=markup)


@router.callback_query(F.data.startswith("gw:"))
async def cb_giveaway_wizard(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use giveaway commands in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    parts = callback.data.split(":", 3)
    action = parts[1]
    _clear_other_wizards(user_id, keep="giveaway")

    if action == "cancel":
        GIVEAWAY_WIZARD.pop(user_id, None)
        await callback.message.edit_text("Giveaway setup cancelled.", reply_markup=None)
        await callback.answer()
        return

    group_id = int(parts[2])
    if not await is_group_owner(callback.bot, group_id, user_id):
        await callback.answer("Only the group owner can manage giveaways.", show_alert=True)
        return

    repo = GuardianRepository(session)
    title = "Group"
    target_group = None
    for grp, _ in await repo.list_groups_with_settings():
        if grp.group_id == group_id:
            title = grp.title
            target_group = grp
            break

    wiz = GIVEAWAY_WIZARD.setdefault(
        user_id,
        {
            "group_id": group_id,
            "group_title": title,
            "step": "mode",
            "mode": "still",
            "duration_sec": 120,
            "prize": "300 stars",
        },
    )
    wiz["group_id"] = group_id
    wiz["group_title"] = title

    if action == "step_mode":
        wiz["step"] = "mode"
        await callback.message.edit_text(
            f"🎁 <b>Launch a Live Giveaway</b> — <b>{html.escape(title)}</b>\n\n"
            f"Choose the giveaway competition mode:\n\n"
            f"• ⏳ <b>Staying Still:</b> Members message to take the lead. Hold without interruption to win!\n"
            f"• 🏁 <b>Chat Race:</b> Members race to send the most messages before timer expires!\n\n"
            f"<i>Admins and owners are automatically excluded from participating.</i>",
            reply_markup=_giveaway_mode_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "mode":
        mode = parts[3]
        wiz["mode"] = mode
        wiz["step"] = "dur"
        if mode == "still":
            wiz["duration_sec"] = 120
            prompt = (
                f"⏱ <b>Step 2/3 — Hold Timer</b> ({html.escape(title)})\n"
                f"<b>Mode:</b> ⏳ Staying Still\n\n"
                f"How long must a member hold the lead without interruption to win?\n"
                f"<i>Tap a button below or type a custom duration (e.g. 45s, 90s, 4m):</i>"
            )
        else:
            wiz["duration_sec"] = 7200
            prompt = (
                f"⏱ <b>Step 2/3 — Race Duration</b> ({html.escape(title)})\n"
                f"<b>Mode:</b> 🏁 Chat Race\n\n"
                f"How long should the race run? (Hours or minutes)\n"
                f"<i>Tap a duration below or type hours (e.g. 3h, 5h, 8h, 24h):</i>"
            )
        await callback.message.edit_text(prompt, reply_markup=_giveaway_duration_keyboard(group_id, mode))
        await callback.answer()
        return

    if action == "step_dur":
        wiz["step"] = "dur"
        mode = str(wiz.get("mode", "still"))
        prompt = (
            f"⏱ <b>Step 2/3 — Hold Timer</b>\nTap a button or type duration:"
            if mode == "still"
            else f"⏱ <b>Step 2/3 — Race Duration</b>\nTap a button or type duration:"
        )
        await callback.message.edit_text(prompt, reply_markup=_giveaway_duration_keyboard(group_id, mode))
        await callback.answer()
        return

    if action == "dur":
        dur_sec = max(10, int(parts[3]))
        wiz["duration_sec"] = dur_sec
        wiz["step"] = "prize"
        mode_label = "⏳ Staying Still" if wiz.get("mode") == "still" else "🏁 Chat Race"
        await callback.message.edit_text(
            f"🎁 <b>Step 3/3 — Choose Prize</b> ({html.escape(title)})\n"
            f"<b>Mode:</b> {mode_label}\n"
            f"<b>Duration:</b> {format_short(dur_sec)}\n\n"
            f"Select a Star prize below, or tap <b>Custom Prize</b> / type your prize text:",
            reply_markup=_giveaway_prize_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "step_prize":
        wiz["step"] = "prize"
        mode_label = "⏳ Staying Still" if wiz.get("mode") == "still" else "🏁 Chat Race"
        await callback.message.edit_text(
            f"🎁 <b>Step 3/3 — Choose Prize</b> ({html.escape(title)})\n"
            f"<b>Mode:</b> {mode_label}\n"
            f"<b>Duration:</b> {format_short(int(wiz.get('duration_sec', 120)))}\n\n"
            f"Select a Star prize below, or tap <b>Custom Prize</b> / type your prize text:",
            reply_markup=_giveaway_prize_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "prz":
        prize_choice = parts[3]
        if prize_choice == "custom":
            wiz["step"] = "prize_custom"
            await callback.message.edit_text(
                f"✍️ <b>Custom Prize Text</b>\n\n"
                f"Send your custom prize text now (e.g. <code>500 stars</code>, "
                f"<code>Telegram Premium 3 Months</code>, <code>5 TON</code>):",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="« Back", callback_data=f"gw:step_prize:{group_id}")],
                        [InlineKeyboardButton(text="Cancel", callback_data="gw:cancel")],
                    ]
                ),
            )
            await callback.answer()
            return

        wiz["prize"] = prize_choice
        wiz["step"] = "confirm"
        mode_label = "⏳ Staying Still (Hold the Lead)" if wiz.get("mode") == "still" else "🏁 Chat Race (Most Messages)"
        dur_label = format_short(int(wiz.get("duration_sec", 120)))
        await callback.message.edit_text(
            f"🚀 <b>Confirm &amp; Launch Giveaway</b>\n\n"
            f"• <b>Group:</b> {html.escape(title)}\n"
            f"• <b>Mode:</b> {mode_label}\n"
            f"• <b>Duration:</b> {dur_label}\n"
            f"• <b>Prize:</b> {html.escape(str(wiz.get('prize')))}\n\n"
            f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {html.escape(title)}.</i>\n"
            f"<i>Admins and owners will not be counted.</i>",
            reply_markup=_giveaway_confirm_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "launch":
        if not target_group:
            await callback.answer("Group not found.", show_alert=True)
            return
        mode = str(wiz.get("mode", "still"))
        dur_sec = int(wiz.get("duration_sec", 120))
        prize = str(wiz.get("prize", "300 stars"))

        ok, text, ev = await _launch_giveaway_event(
            bot=callback.bot,
            group=target_group,
            mode=mode,
            duration_sec=dur_sec,
            prize=prize,
            started_by=user_id,
        )
        if not ok:
            await callback.answer(text, show_alert=True)
            return
        GIVEAWAY_WIZARD.pop(user_id, None)
        markup = owner_end_keyboard(ev.event_id) if ev else None
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer("Giveaway launched!")


@router.message(Command("endgiveaway"))
async def cmd_end_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, _ = target
    ev = giveaway_service.cancel_event(group.group_id)
    if not ev:
        await message.reply(f"No active giveaway event in <b>{html.escape(group.title)}</b>.")
        return
    if ev.banner_message_id:
        try:
            await message.bot.unpin_chat_message(
                chat_id=group.group_id, message_id=ev.banner_message_id
            )
        except Exception:
            pass
        try:
            await message.bot.edit_message_text(
                chat_id=group.group_id,
                message_id=ev.banner_message_id,
                text=(
                    f"🏁 <b>Event Cancelled</b> by group owner.\n"
                    f"🎁 <b>Prize:</b> {html.escape(ev.prize)}"
                ),
                reply_markup=None,
            )
        except Exception:
            pass
    await message.reply(f"Cancelled giveaway in <b>{html.escape(group.title)}</b>.")


@router.callback_query(F.data.startswith("evend:"))
async def cb_end_giveaway(callback: CallbackQuery) -> None:
    if not callback.message:
        return
    ev_id = callback.data.split(":", 1)[1]
    group_id = callback.message.chat.id
    if callback.message.chat.type == "private":
        selected = OWNER_SELECTED_GROUP.get(callback.from_user.id)
        if selected is None:
            await callback.answer("Select a group with /pickgc first.", show_alert=True)
            return
        group_id = selected
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can end this event.", show_alert=True)
        return
    ev = giveaway_service.cancel_event(group_id)
    if not ev or (ev_id and ev.event_id != ev_id):
        await callback.answer("Event already ended.", show_alert=True)
        return
    if ev.banner_message_id:
        try:
            await callback.bot.unpin_chat_message(
                chat_id=group_id, message_id=ev.banner_message_id
            )
        except Exception:
            pass
        try:
            await callback.bot.edit_message_text(
                chat_id=group_id,
                message_id=ev.banner_message_id,
                text=f"🏁 <b>Event Cancelled</b> by group owner.\n🎁 <b>Prize:</b> {html.escape(ev.prize)}",
                reply_markup=None,
            )
        except Exception:
            pass
    await callback.answer("Event cancelled.")


@router.message(Command("fundstars"))
async def cmd_fund_stars(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, _ = target
    parts = (message.text or "").split()
    amount = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 100
    if amount < 1:
        await message.reply("Usage: /fundstars &lt;amount&gt; (minimum 1 Star)")
        return
    await _send_stars_invoice(message, group.group_id, amount)


@router.pre_checkout_query()
async def handle_star_pre_checkout(query: PreCheckoutQuery) -> None:
    payload = query.invoice_payload or ""
    if payload.startswith("starvault:"):
        _, gid_str, _ = payload.split(":", 2)
        group_id = int(gid_str)
        if not await is_group_owner(query.bot, group_id, query.from_user.id):
            await query.answer(ok=False, error_message="Only the group owner can fund this vault.")
            return
        await query.answer(ok=True)
        return
    if payload.startswith("sendgifts:"):
        order = PENDING_SEND_GIFTS.get(payload)
        if not order or int(order.get("sender_id", 0)) != query.from_user.id:
            await query.answer(ok=False, error_message="Gift order expired. Run /sendgifts again.")
            return
        await query.answer(ok=True)
        return
    await query.answer(ok=False, error_message="Unknown invoice payload.")


@router.message(F.successful_payment)
async def handle_star_payment(message: Message, session: AsyncSession) -> None:
    payment = message.successful_payment
    if not payment:
        return
    payload = payment.invoice_payload or ""

    if payload.startswith("sendgifts:"):
        order = PENDING_SEND_GIFTS.pop(payload, None)
        if not order:
            await message.reply(
                "⭐ Payment received, but this /sendgifts session expired. Contact the bot owner."
            )
            return
        targets: list[tuple[int, str]] = list(order.get("targets", []))  # type: ignore[arg-type]
        gifts_each = int(order.get("gifts_each", 1))
        cost = int(order.get("gift_cost", 15))
        gift_label = str(order.get("gift_label", "Teddy"))
        explicit_gift_id = order.get("gift_id")
        comment = str(order.get("comment") or "").strip()

        gift_id = await pick_available_gift_id(
            message.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
        )
        if not gift_id:
            await message.reply(
                f"⚠️ Could not locate a matching Telegram Star gift for <b>{cost}⭐</b> in catalog right now."
            )
            return

        sent_lines: list[str] = []
        failed_lines: list[str] = []
        total_sent = 0
        for uid, display in targets:
            user_sent = 0
            last_err = ""
            for _ in range(gifts_each):
                try:
                    kwargs: dict[str, object] = {"user_id": uid, "gift_id": gift_id}
                    if comment:
                        kwargs["text"] = comment
                    await message.bot.send_gift(**kwargs)
                    user_sent += 1
                    total_sent += 1
                except TelegramAPIError as exc:
                    last_err = str(exc)
                    logger.warning("send_gift failed for user %s: %s", uid, exc)
                    break
            if user_sent > 0:
                sent_lines.append(f"• {html.escape(display)} × {user_sent}")
            if user_sent < gifts_each:
                failed_lines.append(
                    f"• {html.escape(display)} ({html.escape(last_err or 'delivery failed')})"
                )

        summary_parts = [
            f"🎉 <b>Star Gift Delivery Complete</b>",
            f"<b>Gift:</b> {html.escape(gift_label)} · <b>Delivered:</b> {total_sent}/{len(targets) * gifts_each}",
        ]
        if sent_lines:
            summary_parts.append("<b>Delivered to:</b>\n" + "\n".join(sent_lines))
        if failed_lines:
            summary_parts.append("<b>Failed:</b>\n" + "\n".join(failed_lines))
        await message.reply("\n\n".join(summary_parts))
        return

    if not payload.startswith("starvault:"):
        return
    _, gid_str, _ = payload.split(":", 2)
    group_id = int(gid_str)
    stars = int(payment.total_amount)
    repo = GuardianRepository(session)
    title = "Group"
    for grp, _ in await repo.list_groups_with_settings():
        if grp.group_id == group_id:
            title = grp.title
            break
    new_balance = await repo.add_stars(group_id, stars)
    user_id = message.from_user.id if message.from_user else 0
    wiz = DAILY_WIZARD.get(user_id)
    if wiz and int(wiz.get("group_id", 0)) == group_id and wiz.get("step") == "deposit":
        text, markup = _format_deposit_step(title, wiz, new_balance)
        await message.reply(
            f"⭐ <b>Deposited {stars} Stars!</b>\n\n{text}",
            reply_markup=markup,
        )
        return
    await message.reply(
        f"⭐ <b>Stars Stored!</b>\n"
        f"Added <b>{stars} Stars</b> to <b>{html.escape(title)}</b>'s vault.\n"
        f"💰 <b>Total Vault Balance:</b> <b>{new_balance} Stars</b>",
        reply_markup=_vault_keyboard(group_id),
    )


@router.message(Command("starvault", "balance"))
async def cmd_star_vault(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, _ = target
    text = await _format_vault_text(session, group.group_id, group.title)
    await message.reply(text, reply_markup=_vault_keyboard(group.group_id))


@router.message(Command("startdaily"))
async def cmd_start_daily(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target or not message.from_user:
        return
    group, _ = target
    _clear_other_wizards(message.from_user.id, keep="daily")
    DAILY_WIZARD[message.from_user.id] = {
        "group_id": group.group_id,
        "group_title": group.title,
        "step": "winners",
        "top_n": 5,
        "gift_label": "🧸 Teddy (15⭐)",
        "gift_cost": 15,
        "gift_id": None,
        "comment": "",
    }
    await message.reply(
        f"🎁 <b>Step 1/4 — Winners</b> ({html.escape(group.title)})\n"
        f"How many <b>top chatters</b> should win today's 1-day giveaway?\n"
        f"<i>Tap a button below or type any number from 1 to {MAX_DAILY_WINNERS}.</i>",
        reply_markup=_winners_keyboard(group.group_id),
    )


@router.callback_query(F.data.startswith("sd:"))
async def cb_start_daily_wizard(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use /startdaily in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    _clear_other_wizards(user_id, keep="daily")
    parts = callback.data.split(":", 3)
    action = parts[1]

    if action == "cancel":
        DAILY_WIZARD.pop(user_id, None)
        await callback.message.edit_text("Daily giveaway setup cancelled.", reply_markup=None)
        await callback.answer()
        return

    group_id = int(parts[2])
    if not await is_group_owner(callback.bot, group_id, user_id):
        await callback.answer("Only the group owner can configure this giveaway.", show_alert=True)
        return

    repo = GuardianRepository(session)
    title = "Group"
    for grp, _ in await repo.list_groups_with_settings():
        if grp.group_id == group_id:
            title = grp.title
            break
    cfg = await repo.get_or_create_group_settings(group_id, title, None)
    wiz = DAILY_WIZARD.setdefault(
        user_id,
        {
            "group_id": group_id,
            "group_title": title,
            "step": "winners",
            "top_n": 5,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
        },
    )
    wiz["group_id"] = group_id
    wiz["group_title"] = title

    if action == "begin":
        wiz["step"] = "winners"
        await callback.message.edit_text(
            f"🎁 <b>Step 1/4 — Winners</b> ({html.escape(title)})\n"
            f"How many <b>top chatters</b> should win today's 1-day giveaway?\n"
            f"<i>Tap a button below or type any number from 1 to {MAX_DAILY_WINNERS}.</i>",
            reply_markup=_winners_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "win":
        top_n = max(1, min(MAX_DAILY_WINNERS, int(parts[3])))
        wiz["top_n"] = top_n
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/4 — Select Gift</b> ({html.escape(title)})\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\n\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=_gifts_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "step_gift":
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/4 — Select Gift</b> ({html.escape(title)})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> chatters\n\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=_gifts_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "gift":
        key = parts[3]
        label, cost, gift_id, err = resolve_gift_spec(key)
        if err or not label:
            await callback.answer(err or "Invalid gift.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({html.escape(title)})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(label)}\n\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "step_cmt":
        wiz["step"] = "comment"
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({html.escape(title)})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(str(wiz['gift_label']))}\n\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "cmt":
        mode = parts[3]
        if mode == "yes":
            wiz["step"] = "comment_text"
            await callback.message.edit_text(
                "✍️ Send your <b>custom gift comment</b> message now (it will be attached to every delivered gift):",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="Not Required", callback_data=f"sd:cmt:{group_id}:no")],
                        [InlineKeyboardButton(text="Cancel", callback_data="sd:cancel")],
                    ]
                ),
            )
            await callback.answer()
            return
        wiz["comment"] = ""
        wiz["step"] = "deposit"
        text, markup = _format_deposit_step(title, wiz, cfg.star_balance)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "review":
        wiz["step"] = "deposit"
        text, markup = _format_deposit_step(title, wiz, cfg.star_balance)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer("Balance refreshed.")
        return

    if action == "confirm":
        top_n = int(wiz["top_n"])  # type: ignore[arg-type]
        cost = int(wiz["gift_cost"])  # type: ignore[arg-type]
        required = top_n * cost
        if cfg.star_balance < required:
            shortfall = required - cfg.star_balance
            await callback.answer(f"Deposit {shortfall} more Stars first.", show_alert=True)
            return
        cfg.daily_giveaway_enabled = True
        cfg.daily_top_n = top_n
        cfg.daily_gift_label = str(wiz["gift_label"])
        cfg.daily_gift_cost = cost
        cfg.daily_gift_id = wiz.get("gift_id")  # type: ignore[assignment]
        cfg.daily_gift_comment = str(wiz.get("comment") or "")[:256]
        cfg.daily_last_payout_day = f"r:{utc_day_key()}"
        await session.flush()
        DAILY_WIZARD.pop(user_id, None)
        text = await _format_vault_text(session, group_id, title)
        await callback.message.edit_text(
            f"🚀 <b>1-Day Giveaway Launched!</b>\n"
            f"It will deliver at the end of today and <b>stop automatically</b> until you run /startdaily again.\n\n{text}",
            reply_markup=_vault_keyboard(group_id),
        )
        await callback.answer("1-day giveaway active!")


@router.message(F.chat.type == "private", F.text, ~F.text.startswith("/"))
async def handle_daily_wizard_text(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.text:
        return
    wiz_gw = GIVEAWAY_WIZARD.get(message.from_user.id)
    if wiz_gw:
        gw_step = str(wiz_gw.get("step"))
        group_id = int(wiz_gw["group_id"])  # type: ignore[arg-type]
        title = str(wiz_gw.get("group_title") or "Group")
        raw = message.text.strip()

        if gw_step == "dur":
            parsed = parse_duration(raw)
            if not parsed or parsed < 10:
                await message.reply("Enter a valid duration (e.g. 45s, 90s, 2m, 1h, 3h).")
                return
            wiz_gw["duration_sec"] = parsed
            wiz_gw["step"] = "prize"
            mode_label = "⏳ Staying Still" if wiz_gw.get("mode") == "still" else "🏁 Chat Race"
            await message.reply(
                f"🎁 <b>Step 3/3 — Choose Prize</b> ({html.escape(title)})\n"
                f"<b>Mode:</b> {mode_label}\n"
                f"<b>Duration:</b> {format_short(parsed)}\n\n"
                f"Select a Star prize below, or tap <b>Custom Prize</b> / type your prize text:",
                reply_markup=_giveaway_prize_keyboard(group_id),
            )
            return

        if gw_step in {"prize", "prize_custom"}:
            prize_text = raw[:128]
            wiz_gw["prize"] = prize_text
            wiz_gw["step"] = "confirm"
            mode_label = (
                "⏳ Staying Still (Hold the Lead)"
                if wiz_gw.get("mode") == "still"
                else "🏁 Chat Race (Most Messages)"
            )
            dur_label = format_short(int(wiz_gw.get("duration_sec", 120)))
            await message.reply(
                f"🚀 <b>Confirm &amp; Launch Giveaway</b>\n\n"
                f"• <b>Group:</b> {html.escape(title)}\n"
                f"• <b>Mode:</b> {mode_label}\n"
                f"• <b>Duration:</b> {dur_label}\n"
                f"• <b>Prize:</b> {html.escape(prize_text)}\n\n"
                f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {html.escape(title)}.</i>\n"
                f"<i>Admins and owners will not be counted.</i>",
                reply_markup=_giveaway_confirm_keyboard(group_id),
            )
            return

    wiz = DAILY_WIZARD.get(message.from_user.id)
    if not wiz:
        return
    step = str(wiz.get("step"))
    group_id = int(wiz["group_id"])  # type: ignore[arg-type]
    title = str(wiz.get("group_title") or "Group")
    raw = message.text.strip()

    if step == "winners":
        if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_DAILY_WINNERS:
            await message.reply(f"Enter a number between 1 and {MAX_DAILY_WINNERS}.")
            return
        top_n = int(raw)
        wiz["top_n"] = top_n
        wiz["step"] = "gift"
        await message.reply(
            f"🎁 <b>Step 2/4 — Select Gift</b> ({html.escape(title)})\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\n\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=_gifts_keyboard(group_id),
        )
        return

    if step == "gift":
        label, cost, gift_id, err = resolve_gift_spec(raw)
        if err or not label:
            await message.reply(err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        await message.reply(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({html.escape(title)})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(label)}\n\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        return

    if step == "comment_text":
        wiz["comment"] = "" if raw.lower() in {"none", "no", "-"} else raw[:256]
        wiz["step"] = "deposit"
        repo = GuardianRepository(session)
        cfg = await repo.get_or_create_group_settings(group_id, title, None)
        text, markup = _format_deposit_step(title, wiz, cfg.star_balance)
        await message.reply(text, reply_markup=markup)


@router.message(Command("dailygiveaway"))
async def cmd_daily_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, cfg = target
    parts = (message.text or "").split(maxsplit=3)[1:]
    if not parts or not parts[0].isdigit():
        await cmd_start_daily(message, session)
        return
    top_n = int(parts[0])
    if top_n < 1 or top_n > MAX_DAILY_WINNERS:
        await message.reply(f"Winners count must be between 1 and {MAX_DAILY_WINNERS}.")
        return
    gift_label, gift_cost, gift_id, err = resolve_gift_spec(parts[1] if len(parts) > 1 else "teddy")
    if err or gift_label is None:
        await message.reply(err or "Invalid gift selection.")
        return
    raw_comment = parts[2].strip() if len(parts) > 2 else ""
    comment = "" if raw_comment.lower() in {"none", "no", "-"} else raw_comment

    required = top_n * gift_cost
    if cfg.star_balance < required and message.from_user:
        _clear_other_wizards(message.from_user.id, keep="daily")
        DAILY_WIZARD[message.from_user.id] = {
            "group_id": group.group_id,
            "group_title": group.title,
            "step": "deposit",
            "top_n": top_n,
            "gift_label": gift_label,
            "gift_cost": gift_cost,
            "gift_id": gift_id,
            "comment": comment[:256],
        }
        text, markup = _format_deposit_step(group.title, DAILY_WIZARD[message.from_user.id], cfg.star_balance)
        await message.reply(text, reply_markup=markup)
        return

    cfg.daily_giveaway_enabled = True
    cfg.daily_top_n = top_n
    cfg.daily_gift_label = gift_label
    cfg.daily_gift_cost = gift_cost
    cfg.daily_gift_id = gift_id
    cfg.daily_gift_comment = comment[:256]
    cfg.daily_last_payout_day = f"r:{utc_day_key()}"
    await session.flush()

    text = await _format_vault_text(session, group.group_id, group.title)
    await message.reply(
        f"🚀 <b>1-Day Giveaway Active!</b> (stops automatically after payout)\n\n{text}",
        reply_markup=_vault_keyboard(group.group_id),
    )


@router.message(Command("setgiftmsg"))
async def cmd_set_gift_msg(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, cfg = target
    parts = (message.text or "").split(maxsplit=1)
    raw_comment = parts[1].strip() if len(parts) > 1 else ""
    next_comment = "" if raw_comment.lower() in {"", "none", "no", "-"} else raw_comment[:256]
    cfg.daily_gift_comment = next_comment
    await session.flush()
    if next_comment:
        await message.reply(f"Gift message for <b>{html.escape(group.title)}</b> set to: <code>{html.escape(next_comment)}</code>")
    else:
        await message.reply(f"Gift message cleared for <b>{html.escape(group.title)}</b> (gifts will be sent with no comment).")


@router.message(Command("enddaily"))
async def cmd_end_daily(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, cfg = target
    if not cfg.daily_giveaway_enabled:
        await message.reply(f"No active 1-day giveaway for <b>{html.escape(group.title)}</b>. Run /startdaily first.")
        return
    marker = cfg.daily_last_payout_day or ""
    payout_day = marker[2:] if marker.startswith("r:") and len(marker) > 2 else utc_day_key()
    result = await deliver_daily_payout(message.bot, session, cfg, payout_day)
    await message.reply(result)
    try:
        await message.bot.send_message(chat_id=group.group_id, text=result)
    except TelegramAPIError:
        pass


@router.message(Command("canceldaily"))
async def cmd_cancel_daily(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, cfg = target
    cfg.daily_giveaway_enabled = False
    await session.flush()
    await message.reply(f"1-day giveaway cancelled for <b>{html.escape(group.title)}</b>.")


@router.callback_query(F.data.startswith("vault:"))
async def cb_vault_action(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Manage Star Vault in bot DM.", show_alert=True)
        return
    parts = callback.data.split(":")
    action = parts[1]
    group_id = int(parts[2])
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can manage the star vault.", show_alert=True)
        return
    OWNER_SELECTED_GROUP[callback.from_user.id] = group_id
    if action == "fund":
        amount = max(1, int(parts[3]) if len(parts) > 3 else 100)
        await _send_stars_invoice(callback.message, group_id, amount)
        await callback.answer("Invoice sent.")
        return
    repo = GuardianRepository(session)
    title = "Group"
    for grp, _ in await repo.list_groups_with_settings():
        if grp.group_id == group_id:
            title = grp.title
            break
    cfg = await repo.get_or_create_group_settings(group_id, title, None)
    if action == "payout":
        if not cfg.daily_giveaway_enabled:
            await callback.answer("No active 1-day giveaway. Run /startdaily first.", show_alert=True)
            return
        marker = cfg.daily_last_payout_day or ""
        payout_day = marker[2:] if marker.startswith("r:") and len(marker) > 2 else utc_day_key()
        result = await deliver_daily_payout(callback.bot, session, cfg, payout_day)
        await callback.message.answer(result)
        try:
            await callback.bot.send_message(chat_id=group_id, text=result)
        except TelegramAPIError:
            pass
        await callback.answer("Payout executed & giveaway stopped.")
        return
    await callback.answer()


def _sendgifts_recipients_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="1", callback_data="sg:rec:1"),
                InlineKeyboardButton(text="2", callback_data="sg:rec:2"),
                InlineKeyboardButton(text="3", callback_data="sg:rec:3"),
                InlineKeyboardButton(text="5", callback_data="sg:rec:5"),
                InlineKeyboardButton(text="10", callback_data="sg:rec:10"),
            ],
            [
                InlineKeyboardButton(text="25", callback_data="sg:rec:25"),
                InlineKeyboardButton(text="50", callback_data="sg:rec:50"),
                InlineKeyboardButton(text="100", callback_data="sg:rec:100"),
            ],
            [InlineKeyboardButton(text="Cancel", callback_data="sg:cancel")],
        ]
    )


def _sendgifts_count_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="1 Gift", callback_data="sg:cnt:1"),
                InlineKeyboardButton(text="2 Gifts", callback_data="sg:cnt:2"),
                InlineKeyboardButton(text="3 Gifts", callback_data="sg:cnt:3"),
                InlineKeyboardButton(text="5 Gifts", callback_data="sg:cnt:5"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="sg:step_rec"),
                InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
            ],
        ]
    )


def _sendgifts_gift_keyboard() -> InlineKeyboardMarkup:
    items = list(GIFT_PRESETS.items())[:8]  # top gifts up to 100 stars
    rows: list[list[InlineKeyboardButton]] = []
    for i in range(0, len(items), 2):
        row = [
            InlineKeyboardButton(text=label, callback_data=f"sg:gift:{key}")
            for key, (label, _) in items[i : i + 2]
        ]
        rows.append(row)
    rows.append([
        InlineKeyboardButton(text="« Back", callback_data="sg:step_cnt"),
        InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
    ])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _sendgifts_targets_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    rec_count = int(wiz.get("recipients_count", 1))
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    text = (
        f"✍️ <b>Step 4/4 — Recipient @usernames or IDs</b>\n\n"
        f"<b>Gift:</b> {gift_label}\n"
        f"<b>Expected Recipients:</b> {rec_count} user(s)\n\n"
        f"Send the <b>@usernames</b> or <b>user IDs</b> separated by spaces or newlines "
        f"(e.g. <code>@alice @bob 123456789</code>):"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [InlineKeyboardButton(text="« Back", callback_data="sg:step_cmt")],
            [InlineKeyboardButton(text="Cancel", callback_data="sg:cancel")],
        ]
    )
    return text, markup


def _sendgifts_comment_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="💬 Comment", callback_data="sg:cmt:yes"),
                InlineKeyboardButton(text="Not Required", callback_data="sg:cmt:no"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="sg:step_gift"),
                InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
            ],
        ]
    )


async def _resolve_gift_targets(
    bot: Bot, session: AsyncSession, raw: str
) -> tuple[list[tuple[int, str]], list[str]]:
    tokens = [t.strip() for t in re.split(r"[\s,]+", raw.strip()) if t.strip()]
    repo = GuardianRepository(session)
    resolved: list[tuple[int, str]] = []
    seen_ids: set[int] = set()
    unresolved: list[str] = []

    for tok in tokens:
        if tok.isdigit() and int(tok) > 0:
            uid = int(tok)
            if uid not in seen_ids:
                db_user = await repo.get_user_by_id(uid)
                label = f"@{db_user.username}" if db_user and db_user.username else f"ID {uid}"
                resolved.append((uid, label))
                seen_ids.add(uid)
            continue

        uname = tok.lstrip("@")
        if not uname or not re.match(r"^[a-zA-Z0-9_]{3,64}$", uname):
            unresolved.append(tok)
            continue

        db_user = await repo.find_user_by_username(uname)
        if db_user:
            if db_user.user_id not in seen_ids:
                resolved.append((db_user.user_id, f"@{db_user.username or uname}"))
                seen_ids.add(db_user.user_id)
            continue

        try:
            chat = await bot.get_chat(f"@{uname}")
            if chat.id > 0:
                await repo.upsert_user(
                    user_id=chat.id,
                    first_name=chat.first_name or uname,
                    username=chat.username or uname,
                    last_name=chat.last_name,
                )
                if chat.id not in seen_ids:
                    resolved.append((chat.id, f"@{chat.username or uname}"))
                    seen_ids.add(chat.id)
                continue
        except TelegramAPIError:
            pass
        unresolved.append(f"@{uname}")

    return resolved, unresolved


@router.message(Command("sendgifts", "gift"))
async def cmd_send_gifts(message: Message) -> None:
    if message.chat.type != "private":
        try:
            await message.delete()
        except TelegramAPIError:
            pass
        me = await message.bot.get_me()
        dm_url = f"https://t.me/{me.username}?start=sendgifts" if me.username else None
        markup = (
            InlineKeyboardMarkup(
                inline_keyboard=[[InlineKeyboardButton(text="Open Bot DM to Send Gifts", url=dm_url)]]
            )
            if dm_url
            else None
        )
        await send_ephemeral_message(
            bot=message.bot,
            chat_id=message.chat.id,
            receiver_user_id=message.from_user.id if message.from_user else 0,
            text="🔒 /sendgifts works strictly in <b>my DM</b> to keep transactions secure and private.\nOpen our private chat below.",
            reply_markup=markup,
        )
        return

    if not message.from_user:
        return

    _clear_other_wizards(message.from_user.id, keep="sendgifts")
    SEND_GIFTS_WIZARD[message.from_user.id] = {
        "step": "recipients",
        "recipients_count": 1,
        "gifts_per_recipient": 1,
        "gift_label": "🧸 Teddy (15⭐)",
        "gift_cost": 15,
        "gift_id": None,
        "comment": "",
        "targets_text": "",
        "resolved_targets": [],
    }
    await message.reply(
        "🎁 <b>Send Telegram Star Gifts</b> (Up to 100⭐ per gift)\n\n"
        "<b>Step 1/4 — Recipients Count</b>\n"
        "How many recipients should receive gifts? (1 to 100)\n"
        "<i>Tap a quick button below or type any number from 1 to 100:</i>",
        reply_markup=_sendgifts_recipients_keyboard(),
    )


@router.callback_query(F.data.startswith("sg:"))
async def cb_sendgifts_wizard(callback: CallbackQuery) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use /sendgifts in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    _clear_other_wizards(user_id, keep="sendgifts")
    parts = callback.data.split(":", 3)
    action = parts[1]

    if action == "cancel":
        SEND_GIFTS_WIZARD.pop(user_id, None)
        await callback.message.edit_text("Gift sending cancelled.", reply_markup=None)
        await callback.answer()
        return

    wiz = SEND_GIFTS_WIZARD.setdefault(
        user_id,
        {
            "step": "recipients",
            "recipients_count": 1,
            "gifts_per_recipient": 1,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
            "targets_text": "",
            "resolved_targets": [],
        },
    )

    if action == "step_rec":
        wiz["step"] = "recipients"
        await callback.message.edit_text(
            "🎁 <b>Send Telegram Star Gifts</b>\n\n"
            "<b>Step 1/4 — Recipients Count</b>\n"
            "How many recipients should receive gifts? (1 to 100)\n"
            "<i>Tap a quick button below or type any number from 1 to 100:</i>",
            reply_markup=_sendgifts_recipients_keyboard(),
        )
        await callback.answer()
        return

    if action == "rec":
        count = max(1, min(100, int(parts[2])))
        wiz["recipients_count"] = count
        wiz["step"] = "count"
        await callback.message.edit_text(
            f"🎁 <b>Send Telegram Star Gifts</b>\n\n"
            f"<b>Step 2/4 — Gifts per Recipient</b>\n"
            f"Recipients: <b>{count}</b>\n"
            f"How many gifts should each recipient get? (Tap or type 1–20)",
            reply_markup=_sendgifts_count_keyboard(),
        )
        await callback.answer()
        return

    if action == "step_cnt":
        wiz["step"] = "count"
        await callback.message.edit_text(
            f"🎁 <b>Send Telegram Star Gifts</b>\n\n"
            f"<b>Step 2/4 — Gifts per Recipient</b>\n"
            f"Recipients: <b>{wiz.get('recipients_count', 1)}</b>\n"
            f"How many gifts should each recipient get? (Tap or type 1–20)",
            reply_markup=_sendgifts_count_keyboard(),
        )
        await callback.answer()
        return

    if action in {"cnt", "step_gift"}:
        if action == "cnt":
            cnt = max(1, min(20, int(parts[2])))
            wiz["gifts_per_recipient"] = cnt
        else:
            cnt = int(wiz.get("gifts_per_recipient", 1))
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Send Telegram Star Gifts</b>\n\n"
            f"<b>Step 3/4 — Select Gift</b>\n"
            f"Recipients: <b>{wiz.get('recipients_count')}</b> · Gifts each: <b>{cnt}</b>\n\n"
            f"Choose a Star gift (up to {MAX_GIFT_STARS}⭐) or type a custom Star amount (1–100):",
            reply_markup=_sendgifts_gift_keyboard(),
        )
        await callback.answer()
        return

    if action == "gift":
        key = parts[2]
        label, cost, gift_id, err = resolve_gift_spec(key)
        if err or not label:
            await callback.answer(err or "Invalid gift.", show_alert=True)
            return
        if cost > MAX_GIFT_STARS:
            await callback.answer(f"Gifts cannot exceed {MAX_GIFT_STARS} Stars.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        rec_count = int(wiz.get("recipients_count", 1))
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b>\n\n"
            f"<b>Recipients:</b> {rec_count} user(s) · <b>Gift:</b> {html.escape(label)} ({cost}⭐ each)\n\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_sendgifts_comment_keyboard(),
        )
        await callback.answer()
        return

    if action == "step_cmt":
        wiz["step"] = "comment"
        rec_count = int(wiz.get("recipients_count", 1))
        label = str(wiz.get("gift_label", "🧸 Teddy (15⭐)"))
        cost = int(wiz.get("gift_cost", 15))
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b>\n\n"
            f"<b>Recipients:</b> {rec_count} user(s) · <b>Gift:</b> {html.escape(label)} ({cost}⭐ each)\n\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_sendgifts_comment_keyboard(),
        )
        await callback.answer()
        return

    if action == "cmt":
        mode = parts[2]
        if mode == "yes":
            wiz["step"] = "comment_text"
            await callback.message.edit_text(
                "✍️ Send your <b>custom gift comment</b> message now (it will be attached to every delivered gift):",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="Not Required", callback_data="sg:cmt:no")],
                        [InlineKeyboardButton(text="Cancel", callback_data="sg:cancel")],
                    ]
                ),
            )
            await callback.answer()
            return
        wiz["comment"] = ""
        wiz["step"] = "targets"
        text, markup = _sendgifts_targets_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "step_targets":
        wiz["step"] = "targets"
        text, markup = _sendgifts_targets_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "dispatch":
        resolved_targets = list(wiz.get("resolved_targets") or [])  # type: ignore[arg-type]
        if not resolved_targets:
            await callback.answer("Please enter recipient @usernames or user IDs first.", show_alert=True)
            return
        rec_count = len(resolved_targets)
        gifts_each = int(wiz.get("gifts_per_recipient", 1))
        cost = int(wiz.get("gift_cost", 15))
        total_stars = rec_count * gifts_each * cost
        gift_label = str(wiz.get("gift_label", "Teddy"))
        explicit_gift_id = wiz.get("gift_id")

        available_id = await pick_available_gift_id(
            callback.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
        )
        if available_id is None:
            await callback.answer(
                f"No Telegram gift found in catalog for {cost}⭐ right now.",
                show_alert=True,
            )
            return

        payload = f"sendgifts:{user_id}:{secrets.token_hex(4)}"
        PENDING_SEND_GIFTS[payload] = {
            "sender_id": user_id,
            "targets": resolved_targets,
            "gifts_each": gifts_each,
            "gift_cost": cost,
            "gift_label": gift_label,
            "gift_id": available_id,
            "comment": str(wiz.get("comment") or ""),
        }
        SEND_GIFTS_WIZARD.pop(user_id, None)

        await callback.bot.send_invoice(
            chat_id=callback.message.chat.id,
            title=f"Send {rec_count * gifts_each}× {gift_label}",
            description=f"Send {gifts_each}× {gift_label} to {rec_count} recipient(s) via @elitemoderationbot.",
            payload=payload,
            provider_token="",
            currency="XTR",
            prices=[LabeledPrice(label=f"{rec_count * gifts_each}× {gift_label}", amount=total_stars)],
        )
        await callback.answer("Telegram Stars invoice sent!")
        return

    await callback.answer()


@router.message(F.chat.type == "private", F.text, ~F.text.startswith("/"))
async def handle_private_wizard_text(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.text:
        return
    user_id = message.from_user.id
    raw = message.text.strip()

    # 1. /sendgifts wizard
    wiz_sg = SEND_GIFTS_WIZARD.get(user_id)
    if wiz_sg:
        sg_step = str(wiz_sg.get("step"))
        if sg_step == "recipients":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > 100:
                await message.reply("Enter a valid number of recipients between 1 and 100.")
                return
            count = int(raw)
            wiz_sg["recipients_count"] = count
            wiz_sg["step"] = "count"
            await message.reply(
                f"🎁 <b>Send Telegram Star Gifts</b>\n\n"
                f"<b>Step 2/4 — Gifts per Recipient</b>\n"
                f"Recipients: <b>{count}</b>\n"
                f"How many gifts should each recipient get? (Tap or type 1–20)",
                reply_markup=_sendgifts_count_keyboard(),
            )
            return

        if sg_step == "count":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > 20:
                await message.reply("Enter a valid number of gifts per recipient between 1 and 20.")
                return
            cnt = int(raw)
            wiz_sg["gifts_per_recipient"] = cnt
            wiz_sg["step"] = "gift"
            await message.reply(
                f"🎁 <b>Send Telegram Star Gifts</b>\n\n"
                f"<b>Step 3/4 — Select Gift</b>\n"
                f"Recipients: <b>{wiz_sg.get('recipients_count')}</b> · Gifts each: <b>{cnt}</b>\n\n"
                f"Choose a Star gift (up to {MAX_GIFT_STARS}⭐) or type a custom Star amount (1–100):",
                reply_markup=_sendgifts_gift_keyboard(),
            )
            return

        if sg_step == "gift":
            label, cost, gift_id, err = resolve_gift_spec(raw)
            if err or not label:
                await message.reply(err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
                return
            if cost > MAX_GIFT_STARS:
                await message.reply(f"Gifts cannot exceed {MAX_GIFT_STARS} Stars.")
                return
            wiz_sg["gift_label"] = label
            wiz_sg["gift_cost"] = cost
            wiz_sg["gift_id"] = gift_id
            wiz_sg["step"] = "comment"
            rec_count = int(wiz_sg.get("recipients_count", 1))
            await message.reply(
                f"💬 <b>Step 3/4 — Gift Comment</b>\n\n"
                f"<b>Recipients:</b> {rec_count} user(s) · <b>Gift:</b> {html.escape(label)} ({cost}⭐ each)\n\n"
                f"Would you like to include a custom message with each delivered gift?",
                reply_markup=_sendgifts_comment_keyboard(),
            )
            return

        if sg_step == "comment_text":
            wiz_sg["comment"] = "" if raw.lower() in {"none", "no", "-"} else raw[:256]
            wiz_sg["step"] = "targets"
            text, markup = _sendgifts_targets_prompt(wiz_sg)
            await message.reply(text, reply_markup=markup)
            return

        if sg_step == "targets":
            resolved, unresolved = await _resolve_gift_targets(message.bot, session, raw)
            if unresolved:
                bad = ", ".join(html.escape(u) for u in unresolved)
                await message.reply(
                    f"⚠️ Could not resolve: {bad}\n\n"
                    "Send numeric Telegram user IDs (e.g. <code>123456789</code>) or ensure those @usernames have chatted in a connected group first."
                )
                return
            if not resolved:
                await message.reply("Send at least one valid @username or numeric user ID.")
                return
            if len(resolved) > 100:
                await message.reply("Maximum 100 recipients per batch.")
                return

            wiz_sg["resolved_targets"] = resolved
            wiz_sg["targets_text"] = raw
            wiz_sg["recipients_count"] = len(resolved)
            wiz_sg["step"] = "ready"

            gifts_each = int(wiz_sg.get("gifts_per_recipient", 1))
            cost = int(wiz_sg.get("gift_cost", 15))
            total_stars = len(resolved) * gifts_each * cost
            gift_label = str(wiz_sg.get("gift_label", "Teddy"))
            comment = str(wiz_sg.get("comment") or "").strip()
            recipients_preview = ", ".join(html.escape(lbl) for _, lbl in resolved[:10])
            if len(resolved) > 10:
                recipients_preview += f" (+{len(resolved) - 10} more)"
            comment_line = f"• <b>Comment:</b> <code>{html.escape(comment)}</code>\n" if comment else ""

            await message.reply(
                f"⭐ <b>Confirm Gift Order — Send Gifts</b>\n\n"
                f"• <b>Gift:</b> {html.escape(gift_label)} ({cost}⭐ each)\n"
                f"• <b>Recipients ({len(resolved)}):</b> {recipients_preview}\n"
                f"• <b>Gifts Each:</b> {gifts_each}\n"
                f"{comment_line}"
                f"• <b>Total Required:</b> <b>{total_stars} Telegram Stars</b>\n\n"
                f"<i>Tap below to generate the Stars invoice and dispatch the gifts after payment.</i>",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text=f"💳 Pay {total_stars} ⭐ & Send Gifts", callback_data="sg:dispatch")],
                        [
                            InlineKeyboardButton(text="« Edit Recipients", callback_data="sg:step_targets"),
                            InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
                        ],
                    ]
                ),
            )
            return
        return

    # 2. /giveaway wizard
    wiz_gw = GIVEAWAY_WIZARD.get(user_id)
    if wiz_gw:
        gw_step = str(wiz_gw.get("step"))
        group_id = int(wiz_gw["group_id"])  # type: ignore[arg-type]
        title = str(wiz_gw.get("group_title") or "Group")

        if gw_step == "dur":
            parsed = parse_duration(raw)
            if not parsed or parsed < 10:
                await message.reply("Enter a valid duration (e.g. 45s, 90s, 2m, 1h, 3h).")
                return
            wiz_gw["duration_sec"] = parsed
            wiz_gw["step"] = "prize"
            mode_label = "⏳ Staying Still" if wiz_gw.get("mode") == "still" else "🏁 Chat Race"
            await message.reply(
                f"🎁 <b>Step 3/3 — Choose Prize</b> ({html.escape(title)})\n"
                f"<b>Mode:</b> {mode_label}\n"
                f"<b>Duration:</b> {format_short(parsed)}\n\n"
                f"Select a Star prize below, or tap <b>Custom Prize</b> / type your prize text:",
                reply_markup=_giveaway_prize_keyboard(group_id),
            )
            return

        if gw_step in {"prize", "prize_custom"}:
            prize_text = raw[:128]
            wiz_gw["prize"] = prize_text
            wiz_gw["step"] = "confirm"
            mode_label = (
                "⏳ Staying Still (Hold the Lead)"
                if wiz_gw.get("mode") == "still"
                else "🏁 Chat Race (Most Messages)"
            )
            dur_label = format_short(int(wiz_gw.get("duration_sec", 120)))
            await message.reply(
                f"🚀 <b>Confirm &amp; Launch Giveaway</b>\n\n"
                f"• <b>Group:</b> {html.escape(title)}\n"
                f"• <b>Mode:</b> {mode_label}\n"
                f"• <b>Duration:</b> {dur_label}\n"
                f"• <b>Prize:</b> {html.escape(prize_text)}\n\n"
                f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {html.escape(title)}.</i>\n"
                f"<i>Admins and owners will not be counted.</i>",
                reply_markup=_giveaway_confirm_keyboard(group_id),
            )
            return
        return

    # 3. /startdaily wizard
    wiz = DAILY_WIZARD.get(user_id)
    if not wiz:
        return
    step = str(wiz.get("step"))
    group_id = int(wiz["group_id"])  # type: ignore[arg-type]
    title = str(wiz.get("group_title") or "Group")

    if step == "winners":
        if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_DAILY_WINNERS:
            await message.reply(f"Enter a number between 1 and {MAX_DAILY_WINNERS}.")
            return
        top_n = int(raw)
        wiz["top_n"] = top_n
        wiz["step"] = "gift"
        await message.reply(
            f"🎁 <b>Step 2/4 — Select Gift</b> ({html.escape(title)})\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\n\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=_gifts_keyboard(group_id),
        )
        return

    if step == "gift":
        label, cost, gift_id, err = resolve_gift_spec(raw)
        if err or not label:
            await message.reply(err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        await message.reply(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({html.escape(title)})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(label)}\n\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        return

    if step == "comment_text":
        wiz["comment"] = "" if raw.lower() in {"none", "no", "-"} else raw[:256]
        wiz["step"] = "deposit"
        repo = GuardianRepository(session)
        cfg = await repo.get_or_create_group_settings(group_id, title, None)
        text, markup = _format_deposit_step(title, wiz, cfg.star_balance)
        await message.reply(text, reply_markup=markup)
