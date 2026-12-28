from __future__ import annotations

import asyncio
import html
import logging
import re
import secrets
import time
from urllib.parse import quote
from aiogram import Bot, F, Router
from aiogram.exceptions import TelegramAPIError, TelegramRetryAfter
from aiogram.filters import Command
from aiogram.types import (
    CallbackQuery,
    ChosenInlineResult,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    InlineQuery,
    InlineQueryResultArticle,
    InputTextMessageContent,
    KeyboardButton,
    KeyboardButtonRequestUsers,
    LabeledPrice,
    Message,
    MessageOriginChannel,
    MessageOriginHiddenUser,
    MessageOriginUser,
    PreCheckoutQuery,
    ReplyKeyboardMarkup,
    ReplyKeyboardRemove,
)
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import GiftAirdrop, GiftAirdropClaim, Group, GroupSettings
from database.repositories import GuardianRepository
from modules.giveaway.daily_stars import (
    GIFT_PRESETS,
    MAX_DAILY_WINNERS,
    MAX_GIFT_COMMENT_LEN,
    MAX_GIFT_STARS,
    deliver_daily_payout,
    get_gift_menu_items,
    pick_available_gift_id,
    preferred_emoji_from_label,
    resolve_gift_choice,
    resolve_gift_spec,
    send_gift_with_retry,
    utc_day_key,
)
from modules.giveaway.service import (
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

MAX_SENDGIFT_RECIPIENTS = 100
MAX_SENDGIFT_PER_USER = 20
SENDGIFT_FEE_THRESHOLD_STARS = 100
SENDGIFT_FEE_PERCENT = 10
PENDING_ORDER_TTL_SEC = 86400


def _is_bot_owner(user_id: int | None) -> bool:
    if user_id is None:
        return False
    from config import get_settings

    return user_id in get_settings().super_admin_ids


def _calculate_sendgifts_pricing(
    subtotal_stars: int, user_id: int | None = None
) -> tuple[int, int]:
    """Returns (fee_stars, total_stars). 10% fee when subtotal >= 100⭐; 0 fee below or for bot owner."""
    subtotal = max(0, int(subtotal_stars))
    if _is_bot_owner(user_id):
        return 0, subtotal
    fee = (subtotal * SENDGIFT_FEE_PERCENT) // 100 if subtotal >= SENDGIFT_FEE_THRESHOLD_STARS else 0
    return fee, subtotal + fee

# {owner_user_id: group_id}
OWNER_SELECTED_GROUP: dict[int, int] = {}
# {owner_user_id: state_dict}
DAILY_WIZARD: dict[int, dict[str, object]] = {}
# {owner_user_id: state_dict}
GIVEAWAY_WIZARD: dict[int, dict[str, object]] = {}
# {user_id: state_dict}
SEND_GIFTS_WIZARD: dict[int, dict[str, object]] = {}
# {user_id: state_dict}
AIRDROP_WIZARD: dict[int, dict[str, object]] = {}
AIRDROP_POST_WIZARD: dict[int, str] = {}
# {payload: order_dict}
PENDING_SEND_GIFTS: dict[str, dict[str, object]] = {}
# {payload: order_dict}
PENDING_AIRDROPS: dict[str, dict[str, object]] = {}
# {payload: order_dict}
PENDING_VAULT_DEPOSITS: dict[str, dict[str, object]] = {}
# {user_id: [message_id, ...]} — tracks active wizard/invoice messages for /cancel cleanup
USER_FLOW_MESSAGES: dict[int, list[int]] = {}
# Airdrop flood-safety & concurrency state
_BOT_USERNAME_CACHE: str | None = None
_AIRDROP_LOCKS: dict[str, asyncio.Lock] = {}
_AIRDROP_CLOSED_CODES: set[str] = set()
_AIRDROP_FINALIZED_CODES: set[str] = set()
_AIRDROP_PAUSED_UNTIL: dict[str, float] = {}
_AIRDROP_LOW_BAL_ALERT_TS: dict[str, float] = {}
_AIRDROP_GIFT_ID_CACHE: dict[str, str] = {}
_AIRDROP_INFLIGHT: dict[str, int] = {}
_AIRDROP_SEND_SEMAPHORES: dict[int, asyncio.Semaphore] = {}
_AIRDROP_MAX_CONCURRENT_SENDS = 8
_AIRDROP_LOW_BAL_PAUSE_SEC = 20.0
_AIRDROP_ALERT_COOLDOWN_SEC = 300.0


def _get_airdrop_send_sem() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    key = id(loop)
    sem = _AIRDROP_SEND_SEMAPHORES.get(key)
    if sem is None:
        sem = asyncio.Semaphore(_AIRDROP_MAX_CONCURRENT_SENDS)
        _AIRDROP_SEND_SEMAPHORES[key] = sem
        if len(_AIRDROP_SEND_SEMAPHORES) > 8:
            for old_key in list(_AIRDROP_SEND_SEMAPHORES.keys())[:-4]:
                _AIRDROP_SEND_SEMAPHORES.pop(old_key, None)
    return sem


def _get_airdrop_lock(code: str) -> asyncio.Lock:
    lock = _AIRDROP_LOCKS.get(code)
    if lock is None:
        lock = asyncio.Lock()
        _AIRDROP_LOCKS[code] = lock
        if len(_AIRDROP_LOCKS) > 500:
            for k in list(_AIRDROP_LOCKS.keys())[:250]:
                if (
                    k in _AIRDROP_CLOSED_CODES
                    and _AIRDROP_INFLIGHT.get(k, 0) == 0
                    and not _AIRDROP_LOCKS[k].locked()
                ):
                    _AIRDROP_LOCKS.pop(k, None)
                    _AIRDROP_GIFT_ID_CACHE.pop(k, None)
    return lock


async def _get_bot_username(bot: Bot) -> str | None:
    global _BOT_USERNAME_CACHE
    if _BOT_USERNAME_CACHE:
        return _BOT_USERNAME_CACHE
    try:
        me = await bot.get_me()
        if getattr(me, "username", None):
            _BOT_USERNAME_CACHE = me.username
    except TelegramAPIError:
        pass
    return _BOT_USERNAME_CACHE


def _is_balance_low_error(exc: Exception) -> bool:
    err_l = str(exc).lower()
    return (
        "balance_too_low" in err_l
        or "not enough stars" in err_l
        or "insufficient balance" in err_l
    )


def _is_start_required_error(exc: Exception) -> bool:
    err_l = str(exc).lower()
    return (
        "user not found" in err_l
        or "can't initiate" in err_l
        or "bot was blocked" in err_l
        or "user is deactivated" in err_l
    )


async def _retry_telegram_call(factory, *, retries: int = 3):
    last_exc: Exception | None = None
    for attempt in range(retries):
        try:
            return await factory()
        except TelegramRetryAfter as exc:
            last_exc = exc
            if attempt + 1 >= retries:
                break
            await asyncio.sleep(min(float(exc.retry_after) + 0.3, 12.0))
        except TelegramAPIError as exc:
            if "message is not modified" in str(exc).lower():
                return None
            raise
    if last_exc:
        raise last_exc
    return None


def _track_msg(user_id: int, *msg_ids: int | None) -> None:
    bucket = USER_FLOW_MESSAGES.setdefault(user_id, [])
    for mid in msg_ids:
        if isinstance(mid, int) and mid not in bucket:
            bucket.append(mid)
    if len(bucket) > 100:
        del bucket[:-100]


async def _reply_tracked(message: Message, text: str, **kwargs) -> Message:
    sent = await message.reply(text, **kwargs)
    if message.from_user and message.chat.type == "private":
        _track_msg(message.from_user.id, message.message_id, sent.message_id)
    return sent


async def _delete_messages_safe(bot: Bot, chat_id: int, msg_ids: list[int]) -> int:
    deleted = 0
    seen: set[int] = set()
    for mid in msg_ids:
        if mid in seen:
            continue
        seen.add(mid)
        try:
            await bot.delete_message(chat_id=chat_id, message_id=mid)
            deleted += 1
        except TelegramAPIError:
            try:
                await bot.edit_message_reply_markup(
                    chat_id=chat_id, message_id=mid, reply_markup=None
                )
            except TelegramAPIError:
                pass
    return deleted


def _schedule_delete_after(bot: Bot, chat_id: int, msg_id: int, delay_sec: float = 4.0) -> None:
    async def _worker() -> None:
        await asyncio.sleep(delay_sec)
        try:
            await bot.delete_message(chat_id=chat_id, message_id=msg_id)
        except TelegramAPIError:
            pass

    asyncio.create_task(_worker())


def _cancel_user_pending_orders(user_id: int) -> tuple[int, list[int]]:
    removed = 0
    invoice_msg_ids: list[int] = []
    for store in (PENDING_SEND_GIFTS, PENDING_AIRDROPS, PENDING_VAULT_DEPOSITS):
        for payload, order in list(store.items()):
            if int(order.get("sender_id", 0)) == user_id:
                store.pop(payload, None)
                removed += 1
                inv_mid = order.get("invoice_msg_id")
                if isinstance(inv_mid, int):
                    invoice_msg_ids.append(inv_mid)
    return removed, invoice_msg_ids


async def _cancel_all_for_user(
    bot: Bot,
    user_id: int,
    dm_chat_id: int | None = None,
    extra_msg_ids: list[int] | None = None,
) -> tuple[bool, int]:
    had_wizard = False
    to_delete: list[int] = list(USER_FLOW_MESSAGES.pop(user_id, ()))
    if extra_msg_ids:
        to_delete.extend(extra_msg_ids)

    sg = SEND_GIFTS_WIZARD.pop(user_id, None)
    if sg is not None:
        had_wizard = True
        picker_id = sg.pop("picker_msg_id", None)
        if isinstance(picker_id, int):
            to_delete.append(picker_id)
    if DAILY_WIZARD.pop(user_id, None) is not None:
        had_wizard = True
    if GIVEAWAY_WIZARD.pop(user_id, None) is not None:
        had_wizard = True
    if AIRDROP_WIZARD.pop(user_id, None) is not None:
        had_wizard = True
    if AIRDROP_POST_WIZARD.pop(user_id, None) is not None:
        had_wizard = True

    cancelled_orders, inv_msg_ids = _cancel_user_pending_orders(user_id)
    to_delete.extend(inv_msg_ids)
    deleted = 0
    if dm_chat_id is not None and to_delete:
        deleted = await _delete_messages_safe(bot, dm_chat_id, to_delete)
    return (had_wizard or cancelled_orders > 0 or deleted > 0), deleted


def _clear_other_wizards(user_id: int, keep: str | None = None) -> None:
    if keep != "daily":
        DAILY_WIZARD.pop(user_id, None)
    if keep != "giveaway":
        GIVEAWAY_WIZARD.pop(user_id, None)
    if keep != "sendgifts":
        SEND_GIFTS_WIZARD.pop(user_id, None)
    if keep != "airdrop":
        AIRDROP_WIZARD.pop(user_id, None)
    if keep != "airdrop_post":
        AIRDROP_POST_WIZARD.pop(user_id, None)


def _prune_stale_orders() -> None:
    now = time.time()
    for store in (PENDING_SEND_GIFTS, PENDING_AIRDROPS, PENDING_VAULT_DEPOSITS):
        stale = [
            k
            for k, v in store.items()
            if now - float(v.get("created_at", 0.0)) > PENDING_ORDER_TTL_SEC
        ]
        for k in stale:
            store.pop(k, None)


def _format_group_display(group: Group | None, fallback_title: str = "Group") -> str:
    if group is None:
        return f"<b>{html.escape(fallback_title)}</b>"
    safe_title = html.escape(group.title or fallback_title)
    if group.username:
        return f"@{html.escape(group.username)} (<b>{safe_title}</b>)"
    return f"<b>{safe_title}</b> (<code>{group.group_id}</code>)"


def _format_group_short(group: Group | None, fallback_title: str = "Group") -> str:
    if group is None:
        return html.escape(fallback_title)
    if group.username:
        return f"@{html.escape(group.username)}"
    return f"<b>{html.escape(group.title or fallback_title)}</b>"


async def _refresh_group_record(
    bot: Bot, session: AsyncSession, group_id: int
) -> tuple[Group, GroupSettings] | None:
    repo = GuardianRepository(session)
    pair = await repo.get_group_with_settings(group_id)
    if not pair:
        return None
    group, cfg = pair
    if not group.username:
        try:
            chat = await bot.get_chat(group_id)
            if chat.username or (chat.title and chat.title != group.title):
                await repo.get_or_create_group_settings(
                    group_id,
                    chat.title or group.title,
                    chat.username,
                    sync_username=True,
                )
                refreshed = await repo.get_group_with_settings(group_id)
                if refreshed:
                    return refreshed
        except TelegramAPIError:
            pass
    return group, cfg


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
    rows = []
    for group, _ in owned:
        label = (
            f"📢 @{group.username} · {group.title}"[:42]
            if group.username
            else f"📢 {group.title}"[:42]
        )
        rows.append(
            [InlineKeyboardButton(text=label, callback_data=f"gvpick:{group.group_id}")]
        )
    return InlineKeyboardMarkup(inline_keyboard=rows)


async def _notify_dm_only(message: Message) -> None:
    """In group chats: delete owner's command and show an ephemeral DM button."""
    if not message.from_user:
        return
    if not await is_group_owner(message.bot, message.chat.id, message.from_user.id):
        return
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
            "🔒 Giveaway &amp; Star Vault commands work <b>only in my DM</b>.\n"
            "Open our private chat to manage your group."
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
                refreshed = await _refresh_group_record(message.bot, session, group.group_id)
                return refreshed or (group, settings)
    await message.reply(
        "<b>Select a connected group/channel first:</b>",
        reply_markup=_group_picker_keyboard(owned),
    )
    return None


def _vault_keyboard(group_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="🚀 Start 1-Day Giveaway", callback_data=f"sd:begin:{group_id}"
                ),
            ],
            [
                InlineKeyboardButton(
                    text="+100 ⭐ Deposit", callback_data=f"vault:fund:{group_id}:100"
                ),
                InlineKeyboardButton(
                    text="🏁 End This Giveaway", callback_data=f"vault:payout:{group_id}"
                ),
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


async def _gifts_keyboard(bot: Bot, group_id: int) -> InlineKeyboardMarkup:
    items = await get_gift_menu_items(bot)
    rows: list[list[InlineKeyboardButton]] = []
    for i in range(0, len(items), 2):
        row = [
            InlineKeyboardButton(text=label, callback_data=f"sd:gift:{group_id}:{key}")
            for key, label in items[i : i + 2]
        ]
        rows.append(row)
    rows.append(
        [
            InlineKeyboardButton(text="« Back", callback_data=f"sd:begin:{group_id}"),
            InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
        ]
    )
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
    group_display: str, state: dict[str, object], star_balance: int
) -> tuple[str, InlineKeyboardMarkup]:
    group_id = int(state["group_id"])  # type: ignore[arg-type]
    top_n = int(state["top_n"])  # type: ignore[arg-type]
    gift_label = str(state["gift_label"])
    gift_cost = int(state["gift_cost"])  # type: ignore[arg-type]
    comment = str(state.get("comment") or "").strip()
    required = top_n * gift_cost
    shortfall = max(0, required - star_balance)
    comment_display = (
        f"<code>{html.escape(comment)}</code>"
        if comment
        else "<i>(none — normal gift)</i>"
    )

    if shortfall > 0:
        status_line = f"⚠️ <b>Deposit needed:</b> <b>{shortfall} Stars</b> to launch this 1-day giveaway."
        primary_row = [
            InlineKeyboardButton(
                text=f"💳 Deposit {shortfall} ⭐",
                callback_data=f"vault:fund:{group_id}:{shortfall}",
            ),
            InlineKeyboardButton(text="🔄 Refresh", callback_data=f"sd:review:{group_id}"),
        ]
    else:
        status_line = "✅ <b>Vault balance covers this giveaway!</b> Ready to launch."
        primary_row = [
            InlineKeyboardButton(
                text="🚀 Start 1-Day Giveaway", callback_data=f"sd:confirm:{group_id}"
            ),
        ]

    text = (
        f"⭐ <b>Step 4/4 — Star Balance Deposit</b>\n"
        f"<b>Connected:</b> {group_display}\n"
        f"<b>Winners:</b> Top <b>{top_n}</b> chatters\n"
        f"<b>Gift:</b> {html.escape(gift_label)} <i>(max {MAX_GIFT_STARS}⭐)</i>\n"
        f"<b>Comment:</b> {comment_display}\n"
        f"<b>Duration:</b> <b>1 day only</b> <i>(auto-stops after payout)</i>\n\n"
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


async def _send_stars_invoice(
    bot: Bot,
    chat_id: int,
    user_id: int,
    group_display_plain: str,
    group_id: int,
    amount: int,
) -> None:
    _prune_stale_orders()
    payload = f"starvault:{group_id}:{amount}:{secrets.token_hex(3)}"
    PENDING_VAULT_DEPOSITS[payload] = {
        "sender_id": user_id,
        "group_id": group_id,
        "amount": amount,
        "created_at": time.time(),
    }
    try:
        invoice_msg = await bot.send_invoice(
            chat_id=chat_id,
            title=f"Daily Giveaway Balance (+{amount} Stars)",
            description=f"Deposit {amount} Telegram Stars for {group_display_plain}.",
            payload=payload,
            provider_token="",
            currency="XTR",
            prices=[LabeledPrice(label=f"{amount} Stars Deposit", amount=amount)],
        )
        PENDING_VAULT_DEPOSITS[payload]["invoice_msg_id"] = invoice_msg.message_id
        _track_msg(user_id, invoice_msg.message_id)
    except TelegramAPIError:
        PENDING_VAULT_DEPOSITS.pop(payload, None)
        raise


async def _format_vault_text(
    bot: Bot, session: AsyncSession, group_id: int, fallback_title: str = "Group"
) -> str:
    pair = await _refresh_group_record(bot, session, group_id)
    if pair:
        group, cfg = pair
        group_display = _format_group_display(group, fallback_title)
    else:
        repo = GuardianRepository(session)
        cfg = await repo.get_or_create_group_settings(group_id, fallback_title)
        group_display = html.escape(fallback_title)

    repo = GuardianRepository(session)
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
            f"<b>Status:</b> Active today <i>(1-day run)</i>\n"
            f"<b>Prize:</b> Top <b>{cfg.daily_top_n}</b> (1–20) · {html.escape(cfg.daily_gift_label)}\n"
            f"<b>Comment:</b> {comment_display}\n"
            f"<b>Required:</b> <b>{cfg.daily_top_n * cfg.daily_gift_cost} Stars</b>"
        )
    else:
        daily = "<b>Status:</b> Inactive <i>(tap Start 1-Day Giveaway below)</i>"

    return (
        f"⭐ <b>Daily Top-Chatter Giveaway</b>\n"
        f"<b>Connected:</b> {group_display}\n"
        f"💰 <b>Stored Balance:</b> <b>{cfg.star_balance} Stars</b>\n"
        f"{daily}\n\n"
        f"<b>Today's Top Chatters:</b>\n{board}"
    )


async def start_pickgc_flow(message: Message, session: AsyncSession) -> None:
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
        "<b>Choose a connected group/channel</b> to manage giveaways &amp; Stars:",
        reply_markup=_group_picker_keyboard(owned),
    )


@router.message(Command("pickgc"))
async def cmd_pick_gc(message: Message, session: AsyncSession) -> None:
    if message.chat.type != "private":
        await _notify_dm_only(message)
        return
    await start_pickgc_flow(message, session)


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
        "<b>Choose a connected group/channel</b> to manage giveaways &amp; Stars:",
        reply_markup=_group_picker_keyboard(owned),
    )
    await callback.answer()


@router.callback_query(F.data.startswith("gvpick:"))
async def cb_pick_group(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to select a group.", show_alert=True)
        return
    try:
        group_id = int(callback.data.split(":", 1)[1])
    except ValueError:
        await callback.answer("Invalid group selection.", show_alert=True)
        return
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can manage this group.", show_alert=True)
        return
    OWNER_SELECTED_GROUP[callback.from_user.id] = group_id
    pair = await _refresh_group_record(callback.bot, session, group_id)
    group = pair[0] if pair else None
    text = await _format_vault_text(callback.bot, session, group_id)
    await callback.message.edit_text(
        f"Selected {_format_group_display(group)} for giveaways.\n\n{text}",
        reply_markup=_vault_keyboard(group_id),
    )
    await callback.answer(
        f"Selected @{group.username}" if group and group.username else f"Selected {group.title if group else 'Group'}"
    )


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
            [
                InlineKeyboardButton(
                    text="⭐ Daily Giveaway",
                    callback_data=f"sd:begin:{group_id}",
                ),
                InlineKeyboardButton(
                    text="🎁 Gift Airdrop",
                    callback_data="ad:start",
                ),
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
    group_display = _format_group_display(group)
    if giveaway_service.get_active(group.group_id):
        return False, f"An event is already live in {group_display}. Use /endgiveaway first.", None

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
        return False, f"Could not post giveaway banner in {group_display}: {html.escape(str(exc))}", None

    ev.banner_message_id = banner_msg.message_id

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
        f"🚀 <b>Live Giveaway Started in {group_display}!</b>\n\n"
        f"• <b>Mode:</b> {mode_label}\n"
        f"• <b>Prize:</b> {html.escape(ev.prize)}\n"
        f"• <b>Duration:</b> {format_short(duration_sec)}\n"
        f"📌 <i>Banner broadcasted and pinned in group chat.</i>\n"
        f"<i>Admins and owners are excluded from winning.</i>"
    )
    return True, confirm_text, ev


@router.message(Command("giveaway"))
async def cmd_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target or not message.from_user:
        return
    group, _ = target
    group_display = _format_group_display(group)

    parts = (message.text or "").split()[1:]
    if not parts:
        _clear_other_wizards(message.from_user.id, keep="giveaway")
        GIVEAWAY_WIZARD[message.from_user.id] = {
            "group_id": group.group_id,
            "group_display": group_display,
            "step": "mode",
            "mode": "still",
            "duration_sec": 120,
            "prize": "300 stars",
        }
        await _reply_tracked(
            message,
            f"🎁 <b>Launch a Live Giveaway</b> — {group_display}\n\n"
            f"Choose the giveaway competition mode:\n\n"
            f"• ⏳ <b>Staying Still:</b> Members message to take the lead. Hold without interruption to win!\n"
            f"• 🏁 <b>Chat Race:</b> Members race to send the most messages before timer expires!\n\n"
            f"<i>Admins and owners are automatically excluded from participating.</i>",
            reply_markup=_giveaway_mode_keyboard(group.group_id),
        )
        return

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

    prize = " ".join(prize_tokens).strip()[:128] or "300 stars"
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
        await _cancel_all_for_user(
            callback.bot,
            user_id,
            dm_chat_id=callback.message.chat.id,
            extra_msg_ids=[callback.message.message_id],
        )
        note = await callback.bot.send_message(
            chat_id=callback.message.chat.id,
            text="✅ Giveaway setup cancelled.",
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(callback.bot, callback.message.chat.id, note.message_id)
        await callback.answer("Cancelled.")
        return

    try:
        group_id = int(parts[2])
    except (IndexError, ValueError):
        await callback.answer("Invalid giveaway request.", show_alert=True)
        return

    if not await is_group_owner(callback.bot, group_id, user_id):
        await callback.answer("Only the group owner can manage giveaways.", show_alert=True)
        return

    pair = await _refresh_group_record(callback.bot, session, group_id)
    target_group = pair[0] if pair else None
    group_display = _format_group_display(target_group)

    wiz = GIVEAWAY_WIZARD.setdefault(
        user_id,
        {
            "group_id": group_id,
            "group_display": group_display,
            "step": "mode",
            "mode": "still",
            "duration_sec": 120,
            "prize": "300 stars",
        },
    )
    wiz["group_id"] = group_id
    wiz["group_display"] = group_display

    if action == "step_mode":
        wiz["step"] = "mode"
        await callback.message.edit_text(
            f"🎁 <b>Launch a Live Giveaway</b> — {group_display}\n\n"
            f"Choose the giveaway competition mode:\n\n"
            f"• ⏳ <b>Staying Still:</b> Members message to take the lead. Hold without interruption to win!\n"
            f"• 🏁 <b>Chat Race:</b> Members race to send the most messages before timer expires!\n\n"
            f"<i>Admins and owners are automatically excluded from participating.</i>",
            reply_markup=_giveaway_mode_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "mode":
        mode = parts[3] if len(parts) > 3 and parts[3] in {"still", "race"} else "still"
        wiz["mode"] = mode
        wiz["step"] = "dur"
        if mode == "still":
            wiz["duration_sec"] = 120
            prompt = (
                f"⏱ <b>Step 2/3 — Hold Timer</b> ({group_display})\n"
                f"<b>Mode:</b> ⏳ Staying Still\n\n"
                f"How long must a member hold the lead without interruption to win?\n"
                f"<i>Tap a button below or type a custom duration (e.g. 45s, 90s, 4m):</i>"
            )
        else:
            wiz["duration_sec"] = 7200
            prompt = (
                f"⏱ <b>Step 2/3 — Race Duration</b> ({group_display})\n"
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
            f"⏱ <b>Step 2/3 — Hold Timer</b> ({group_display})\nTap a button or type duration:"
            if mode == "still"
            else f"⏱ <b>Step 2/3 — Race Duration</b> ({group_display})\nTap a button or type duration:"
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
            f"🎁 <b>Step 3/3 — Choose Prize</b> ({group_display})\n"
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
            f"🎁 <b>Step 3/3 — Choose Prize</b> ({group_display})\n"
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
                f"✍️ <b>Custom Prize Text</b> ({group_display})\n\n"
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
            f"• <b>Connected:</b> {group_display}\n"
            f"• <b>Mode:</b> {mode_label}\n"
            f"• <b>Duration:</b> {dur_label}\n"
            f"• <b>Prize:</b> {html.escape(str(wiz.get('prize')))}\n\n"
            f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {group_display}.</i>\n"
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
            await callback.answer(re.sub(r"<[^>]+>", "", text)[:190], show_alert=True)
            return
        GIVEAWAY_WIZARD.pop(user_id, None)
        USER_FLOW_MESSAGES.pop(user_id, None)
        markup = owner_end_keyboard(ev.event_id) if ev else None
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer("Giveaway launched!")


@router.message(Command("endgiveaway"))
async def cmd_end_giveaway(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, _ = target
    group_display = _format_group_display(group)
    ev = giveaway_service.cancel_event(group.group_id)
    if not ev:
        await message.reply(f"No active live giveaway event in {group_display}.")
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
                    f"🏁 <b>Event Ended</b> by group owner.\n"
                    f"🎁 <b>Prize:</b> {html.escape(ev.prize)}"
                ),
                reply_markup=None,
            )
        except Exception:
            pass
    await message.reply(f"🏁 Ended active live giveaway in {group_display}.")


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
                text=f"🏁 <b>Event Ended</b> by group owner.\n🎁 <b>Prize:</b> {html.escape(ev.prize)}",
                reply_markup=None,
            )
        except Exception:
            pass
    await callback.answer("Event ended.")


@router.pre_checkout_query()
async def handle_star_pre_checkout(query: PreCheckoutQuery) -> None:
    _prune_stale_orders()
    payload = query.invoice_payload or ""
    if payload.startswith("starvault:"):
        order = PENDING_VAULT_DEPOSITS.get(payload)
        if not order or int(order.get("sender_id", 0)) != query.from_user.id:
            await query.answer(
                ok=False,
                error_message="This deposit was cancelled or expired. Run /daily again.",
            )
            return
        group_id = int(order["group_id"])  # type: ignore[arg-type]
        if query.total_amount != int(order["amount"]):  # type: ignore[arg-type]
            await query.answer(ok=False, error_message="Invoice amount mismatch.")
            return
        if not await is_group_owner(query.bot, group_id, query.from_user.id):
            await query.answer(ok=False, error_message="Only the group owner can fund this vault.")
            return
        await query.answer(ok=True)
        return

    if payload.startswith("sendgifts:"):
        order = PENDING_SEND_GIFTS.get(payload)
        if not order or int(order.get("sender_id", 0)) != query.from_user.id:
            await query.answer(
                ok=False,
                error_message="Gift order cancelled or expired. Run /sendgifts again.",
            )
            return
        expected_total = order.get("total_stars")
        if isinstance(expected_total, int) and query.total_amount != expected_total:
            await query.answer(ok=False, error_message="Invoice amount mismatch. Run /sendgifts again.")
            return
        await query.answer(ok=True)
        return

    if payload.startswith("airdrop:"):
        order = PENDING_AIRDROPS.get(payload)
        if not order or int(order.get("sender_id", 0)) != query.from_user.id:
            await query.answer(
                ok=False,
                error_message="Airdrop cancelled or expired. Run /airdrop again.",
            )
            return
        expected_total = order.get("total_stars")
        if isinstance(expected_total, int) and query.total_amount != expected_total:
            await query.answer(ok=False, error_message="Invoice amount mismatch. Run /airdrop again.")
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
    repo = GuardianRepository(session)
    payer_id = message.from_user.id if message.from_user else 0
    payer_uname = message.from_user.username if message.from_user else None

    if payload.startswith("airdrop:"):
        order = PENDING_AIRDROPS.pop(payload, None)
        if payer_id:
            USER_FLOW_MESSAGES.pop(payer_id, None)
        if not order:
            await message.reply(
                "⭐ Payment received, but this /airdrop session expired or was cancelled. Contact the bot owner."
            )
            return
        total_slots = max(1, int(order.get("total_slots", 1)))
        cost = max(1, min(int(order.get("gift_cost", 15)), MAX_GIFT_STARS))
        gift_label = str(order.get("gift_label", "🧸 Teddy (15⭐)"))
        explicit_gift_id = order.get("gift_id")
        subtotal_stars = int(order.get("subtotal_stars", total_slots * cost))
        fee_stars = int(order.get("fee_stars", 0))
        total_stars = int(order.get("total_stars", payment.total_amount))
        comment = str(order.get("comment") or "").strip()[:MAX_GIFT_COMMENT_LEN]

        gift_id = await pick_available_gift_id(
            message.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
            preferred_emoji=preferred_emoji_from_label(gift_label),
        )
        if not gift_id:
            refunded = False
            if payer_id and payment.telegram_payment_charge_id:
                try:
                    await message.bot.refund_star_payment(
                        user_id=payer_id,
                        telegram_payment_charge_id=payment.telegram_payment_charge_id,
                    )
                    refunded = True
                except TelegramAPIError as exc:
                    logger.warning("Airdrop auto-refund failed: %s", exc)
            await repo.record_star_payment(
                user_id=payer_id,
                username=payer_uname,
                payment_type="airdrop",
                subtotal_stars=subtotal_stars,
                fee_stars=fee_stars,
                total_stars=total_stars,
                details=f"{total_slots}× {gift_label} (no gift found)",
                status="refunded" if refunded else "paid",
                charge_id=payment.telegram_payment_charge_id,
            )
            refund_note = " Your Stars were automatically refunded." if refunded else " Contact the bot owner for a refund."
            await message.reply(
                f"⚠️ Could not find a matching Telegram Star gift for <b>{cost}⭐</b> right now.{refund_note}"
            )
            return

        code = secrets.token_urlsafe(6).replace("-", "").replace("_", "")[:10]
        drop = await repo.create_gift_airdrop(
            code=code,
            creator_id=payer_id,
            creator_username=payer_uname,
            gift_id=gift_id,
            gift_label=gift_label,
            gift_cost=cost,
            comment=comment,
            total_slots=total_slots,
            subtotal_stars=subtotal_stars,
            fee_stars=fee_stars,
            total_stars=total_stars,
            charge_id=payment.telegram_payment_charge_id,
        )
        await repo.record_star_payment(
            user_id=payer_id,
            username=payer_uname,
            payment_type="airdrop",
            subtotal_stars=subtotal_stars,
            fee_stars=fee_stars,
            total_stars=total_stars,
            details=f"Airdrop {code}: {total_slots}× {gift_label}",
            status="paid",
            charge_id=payment.telegram_payment_charge_id,
        )

        # Send the clean static airdrop card with a DM URL button (zero mid-airdrop edits!)
        bot_username = await _get_bot_username(message.bot)
        card_text, claim_markup = _build_airdrop_card(drop, [], bot_username=bot_username)
        sent_card = await message.answer(card_text, reply_markup=claim_markup)
        await repo.set_airdrop_card_target(
            drop.id,
            card_chat_id=sent_card.chat.id,
            card_message_id=sent_card.message_id,
        )

        # Offer one-tap posting into any group or channel so the button closes & winners post there
        owned_groups = await _get_owned_groups(message.bot, session, payer_id) if payer_id else []
        post_rows: list[list[InlineKeyboardButton]] = []
        for grp, _ in owned_groups[:4]:
            short_name = (grp.title or "Group")[:24]
            post_rows.append(
                [
                    InlineKeyboardButton(
                        text=f"📢 Post to {short_name}",
                        callback_data=f"adpost:{code}:{grp.group_id}",
                    )
                ]
            )
        post_rows.append(
            [
                InlineKeyboardButton(
                    text="📢 Post to Channel",
                    callback_data=f"adchan:{code}",
                )
            ]
        )
        post_rows.append(
            [
                InlineKeyboardButton(
                    text="📢 Post Anywhere (Inline)",
                    switch_inline_query=f"drop_{code}",
                )
            ]
        )
        link_line = (
            f"\n<b>Direct Claim Link:</b> https://t.me/{html.escape(bot_username)}?start=drop_{code}\n"
            if bot_username
            else ""
        )
        await message.reply(
            f"✅ <b>Airdrop Created!</b>{link_line}\n"
            f"Tap a button below to post it to a channel or group.\n"
            f"<i>Everyone goes to my DM to claim, the first <b>{total_slots}</b> unique accounts get the gift "
            f"(1 per account), and once all <b>{total_slots}</b> are claimed I'll close the button automatically "
            f"and post the winners list.</i>",
            reply_markup=InlineKeyboardMarkup(inline_keyboard=post_rows),
        )
        return

    if payload.startswith("sendgifts:"):
        order = PENDING_SEND_GIFTS.pop(payload, None)
        if payer_id:
            USER_FLOW_MESSAGES.pop(payer_id, None)
        if not order:
            await message.reply(
                "⭐ Payment received, but this /sendgifts session expired. Contact the bot owner."
            )
            return
        targets: list[tuple[int | str, str]] = list(order.get("targets", []))  # type: ignore[arg-type]
        gifts_each = max(1, int(order.get("gifts_each", 1)))
        cost = max(1, min(int(order.get("gift_cost", 15)), MAX_GIFT_STARS))
        gift_label = str(order.get("gift_label", "🧸 Teddy (15⭐)"))
        explicit_gift_id = order.get("gift_id")
        subtotal_stars = int(order.get("subtotal_stars", len(targets) * gifts_each * cost))
        fee_stars = int(order.get("fee_stars", 0))
        total_stars = int(order.get("total_stars", payment.total_amount))
        comment = str(order.get("comment") or "").strip()[:MAX_GIFT_COMMENT_LEN]

        gift_id = await pick_available_gift_id(
            message.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
            preferred_emoji=preferred_emoji_from_label(gift_label),
        )
        if not gift_id:
            refunded = False
            if payer_id and payment.telegram_payment_charge_id:
                try:
                    await message.bot.refund_star_payment(
                        user_id=payer_id,
                        telegram_payment_charge_id=payment.telegram_payment_charge_id,
                    )
                    refunded = True
                except TelegramAPIError as exc:
                    logger.warning("Auto-refund failed after missing gift_id: %s", exc)
            await repo.record_star_payment(
                user_id=payer_id,
                username=payer_uname,
                payment_type="sendgifts",
                subtotal_stars=subtotal_stars,
                fee_stars=fee_stars,
                total_stars=total_stars,
                details=f"{len(targets) * gifts_each}× {gift_label} (no gift found)",
                status="refunded" if refunded else "paid",
                charge_id=payment.telegram_payment_charge_id,
            )
            refund_note = (
                " Your Stars were automatically refunded."
                if refunded
                else " Contact the bot owner for a refund."
            )
            await message.reply(
                f"⚠️ Could not locate a matching Telegram Star gift for <b>{cost}⭐</b> right now.{refund_note}"
            )
            return

        sent_lines: list[str] = []
        failed_lines: list[str] = []
        total_sent = 0
        balance_exhausted = False
        for uid, display in targets:
            if balance_exhausted:
                failed_lines.append(f"• {html.escape(display)} (paused — bot Star balance too low)")
                continue
            user_sent = 0
            last_err = ""
            for _ in range(gifts_each):
                try:
                    await send_gift_with_retry(
                        message.bot,
                        user_id=uid,
                        gift_id=gift_id,
                        comment=comment,
                    )
                    user_sent += 1
                    total_sent += 1
                except TelegramAPIError as exc:
                    last_err = str(exc)
                    logger.warning("send_gift failed for user %s: %s", uid, exc)
                    if _is_balance_low_error(exc):
                        balance_exhausted = True
                        last_err = "bot Star balance too low — contact owner"
                    break
            if user_sent > 0:
                sent_lines.append(f"• {html.escape(display)} × {user_sent}")
            if user_sent < gifts_each:
                failed_lines.append(
                    f"• {html.escape(display)} ({html.escape(last_err or 'delivery failed')})"
                )

        refunded = False
        if total_sent == 0 and payer_id and payment.telegram_payment_charge_id:
            try:
                await message.bot.refund_star_payment(
                    user_id=payer_id,
                    telegram_payment_charge_id=payment.telegram_payment_charge_id,
                )
                refunded = True
            except TelegramAPIError as exc:
                logger.warning("Auto-refund failed after 0 delivered gifts: %s", exc)
            if refunded:
                failed_lines.append("• <i>0 gifts delivered — your Stars have been refunded.</i>")

        total_planned = len(targets) * gifts_each
        pay_status = "refunded" if refunded else ("paid" if total_sent == total_planned else "partial")
        await repo.record_star_payment(
            user_id=payer_id,
            username=payer_uname,
            payment_type="sendgifts",
            subtotal_stars=subtotal_stars,
            fee_stars=fee_stars,
            total_stars=total_stars,
            details=f"{total_sent}/{total_planned}× {gift_label}",
            status=pay_status,
            charge_id=payment.telegram_payment_charge_id,
        )

        summary_parts = [
            "🎉 <b>Star Gift Delivery Complete</b>",
            f"<b>Gift:</b> {html.escape(gift_label)} · <b>Delivered:</b> {total_sent}/{total_planned}",
        ]
        if sent_lines:
            summary_parts.append("<b>Delivered to:</b>\n" + "\n".join(sent_lines))
        if failed_lines:
            summary_parts.append("<b>Failed:</b>\n" + "\n".join(failed_lines))
        await message.reply("\n\n".join(summary_parts))
        return

    if not payload.startswith("starvault:"):
        return
    PENDING_VAULT_DEPOSITS.pop(payload, None)
    if payer_id:
        USER_FLOW_MESSAGES.pop(payer_id, None)
    parts = payload.split(":", 3)
    if len(parts) < 3 or not parts[1].lstrip("-").isdigit():
        return
    group_id = int(parts[1])
    stars = int(payment.total_amount)
    pair = await _refresh_group_record(message.bot, session, group_id)
    group = pair[0] if pair else None
    group_display = _format_group_display(group)

    new_balance = await repo.add_stars(group_id, stars)
    await repo.record_star_payment(
        user_id=payer_id,
        username=payer_uname,
        payment_type="daily_deposit",
        group_id=group_id,
        subtotal_stars=stars,
        fee_stars=0,
        total_stars=stars,
        details=f"Deposit for {group.title if group else group_id}",
        status="paid",
        charge_id=payment.telegram_payment_charge_id,
    )
    wiz = DAILY_WIZARD.get(payer_id)
    if wiz and int(wiz.get("group_id", 0)) == group_id and wiz.get("step") == "deposit":
        text, markup = _format_deposit_step(group_display, wiz, new_balance)
        await message.reply(
            f"⭐ <b>Deposited {stars} Stars!</b>\n\n{text}",
            reply_markup=markup,
        )
        return

    await message.reply(
        f"⭐ <b>Stars Stored!</b>\n"
        f"Added <b>{stars} Stars</b> for {group_display}.\n"
        f"💰 <b>Total Balance:</b> <b>{new_balance} Stars</b>",
        reply_markup=_vault_keyboard(group_id),
    )


@router.message(Command("daily"))
async def cmd_daily(message: Message, session: AsyncSession) -> None:
    target = await _resolve_dm_group(message, session)
    if not target or not message.from_user:
        return
    group, _ = target
    text = await _format_vault_text(message.bot, session, group.group_id, group.title)
    await message.reply(text, reply_markup=_vault_keyboard(group.group_id))


@router.callback_query(F.data.startswith("sd:"))
async def cb_start_daily_wizard(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use /daily in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    _clear_other_wizards(user_id, keep="daily")
    parts = callback.data.split(":", 3)
    action = parts[1]

    if action == "cancel":
        await _cancel_all_for_user(
            callback.bot,
            user_id,
            dm_chat_id=callback.message.chat.id,
            extra_msg_ids=[callback.message.message_id],
        )
        note = await callback.bot.send_message(
            chat_id=callback.message.chat.id,
            text="✅ Daily giveaway setup cancelled.",
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(callback.bot, callback.message.chat.id, note.message_id)
        await callback.answer("Cancelled.")
        return

    try:
        group_id = int(parts[2])
    except (IndexError, ValueError):
        await callback.answer("Invalid giveaway request.", show_alert=True)
        return

    if not await is_group_owner(callback.bot, group_id, user_id):
        await callback.answer("Only the group owner can configure this giveaway.", show_alert=True)
        return

    pair = await _refresh_group_record(callback.bot, session, group_id)
    repo = GuardianRepository(session)
    if pair:
        group, cfg = pair
    else:
        cfg = await repo.get_or_create_group_settings(group_id, "Group")
        group = None
    group_display = _format_group_display(group)

    wiz = DAILY_WIZARD.setdefault(
        user_id,
        {
            "group_id": group_id,
            "group_display": group_display,
            "step": "winners",
            "top_n": 5,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
        },
    )
    wiz["group_id"] = group_id
    wiz["group_display"] = group_display

    if action == "begin":
        wiz["step"] = "winners"
        await callback.message.edit_text(
            f"🎁 <b>Step 1/4 — Winners</b> ({group_display})\n"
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
            f"🎁 <b>Step 2/4 — Select Gift</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\n\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _gifts_keyboard(callback.bot, group_id),
        )
        await callback.answer()
        return

    if action == "step_gift":
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/4 — Select Gift</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> chatters\n\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _gifts_keyboard(callback.bot, group_id),
        )
        await callback.answer()
        return

    if action == "gift":
        key = parts[3]
        label, cost, gift_id, err = await resolve_gift_choice(callback.bot, key)
        if err or not label:
            await callback.answer(err or "Invalid gift.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(label)}\n\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "step_cmt":
        wiz["step"] = "comment"
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Gift Comment</b> ({group_display})\n"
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
                f"✍️ Send your <b>custom gift comment</b> now (max {MAX_GIFT_COMMENT_LEN} chars, attached to each gift):",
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
        text, markup = _format_deposit_step(group_display, wiz, cfg.star_balance)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "review":
        wiz["step"] = "deposit"
        text, markup = _format_deposit_step(group_display, wiz, cfg.star_balance)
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
        cfg.daily_gift_comment = str(wiz.get("comment") or "")[:MAX_GIFT_COMMENT_LEN]
        cfg.daily_last_payout_day = f"r:{utc_day_key()}"
        await session.flush()
        DAILY_WIZARD.pop(user_id, None)
        USER_FLOW_MESSAGES.pop(user_id, None)
        text = await _format_vault_text(callback.bot, session, group_id)
        await callback.message.edit_text(
            f"🚀 <b>1-Day Giveaway Launched!</b>\n"
            f"It will deliver at the end of today and <b>stop automatically</b> until you run /daily again.\n\n{text}",
            reply_markup=_vault_keyboard(group_id),
        )
        await callback.answer("1-day giveaway active!")


@router.callback_query(F.data.startswith("vault:"))
async def cb_vault_action(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Manage daily giveaway in bot DM.", show_alert=True)
        return
    parts = callback.data.split(":")
    if len(parts) < 3 or not parts[2].lstrip("-").isdigit():
        await callback.answer("Invalid daily giveaway action.", show_alert=True)
        return
    action = parts[1]
    group_id = int(parts[2])
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can manage this balance.", show_alert=True)
        return
    OWNER_SELECTED_GROUP[callback.from_user.id] = group_id
    pair = await _refresh_group_record(callback.bot, session, group_id)
    group = pair[0] if pair else None
    group_display = _format_group_display(group)
    plain_group_name = f"@{group.username}" if group and group.username else (group.title if group else f"Group {group_id}")

    if action == "fund":
        amount = max(1, int(parts[3]) if len(parts) > 3 and parts[3].isdigit() else 100)
        try:
            await _send_stars_invoice(
                callback.bot,
                callback.message.chat.id,
                callback.from_user.id,
                plain_group_name,
                group_id,
                amount,
            )
            await callback.answer("Invoice sent.")
        except TelegramAPIError as exc:
            await callback.answer(f"Could not create invoice: {str(exc)[:120]}", show_alert=True)
        return

    repo = GuardianRepository(session)
    cfg = pair[1] if pair else await repo.get_or_create_group_settings(group_id, "Group")

    if action == "payout":
        if not cfg.daily_giveaway_enabled:
            await callback.answer(
                f"No active 1-day giveaway for {plain_group_name}.",
                show_alert=True,
            )
            return
        marker = cfg.daily_last_payout_day or ""
        payout_day = marker[2:] if marker.startswith("r:") and len(marker) > 2 else utc_day_key()
        result = await deliver_daily_payout(
            callback.bot,
            session,
            cfg,
            payout_day,
            group_display=group_display,
        )
        updated_vault = await _format_vault_text(callback.bot, session, group_id)
        try:
            await callback.message.edit_text(
                f"{result}\n\n{updated_vault}",
                reply_markup=_vault_keyboard(group_id),
            )
        except TelegramAPIError:
            await callback.message.answer(result)
        try:
            await callback.bot.send_message(chat_id=group_id, text=result)
        except TelegramAPIError:
            pass
        await callback.answer("Giveaway ended.")
        return
    await callback.answer()


# ---------------------------------------------------------------------------
# /sendgifts — Open to ANYONE in Bot DM (up to 100⭐ per gift, 1-100 recipients)
# Exact flow:
#   1. /sendgifts -> Choose how many recipients (1-100)
#   2. Number of gifts for each recipient (1-20)
#   3. Choose Star gift (up to 100⭐)
#   4. Enter recipients (@username or user_id)
#   5. Comment (Add Comment or Not Required)
#   6. Stars required & Telegram Stars Payment (XTR)
# ---------------------------------------------------------------------------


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


async def _sendgifts_gift_keyboard(bot: Bot) -> InlineKeyboardMarkup:
    items = await get_gift_menu_items(bot)
    rows: list[list[InlineKeyboardButton]] = []
    for i in range(0, len(items), 2):
        row = [
            InlineKeyboardButton(text=label, callback_data=f"sg:gift:{key}")
            for key, label in items[i : i + 2]
        ]
        rows.append(row)
    rows.append(
        [
            InlineKeyboardButton(text="« Back", callback_data="sg:step_cnt"),
            InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _sendgifts_pick_users_keyboard(planned_count: int) -> ReplyKeyboardMarkup:
    qty = max(1, min(10, int(planned_count)))
    return ReplyKeyboardMarkup(
        keyboard=[
            [
                KeyboardButton(
                    text="👤 Pick Any Telegram User(s)",
                    request_users=KeyboardButtonRequestUsers(
                        request_id=7001,
                        user_is_bot=False,
                        max_quantity=qty,
                        request_name=True,
                        request_username=True,
                    ),
                )
            ]
        ],
        resize_keyboard=True,
        one_time_keyboard=False,
    )


async def _send_picker_helper(
    bot: Bot, chat_id: int, wiz: dict[str, object]
) -> None:
    old_id = wiz.get("picker_msg_id")
    if isinstance(old_id, int):
        try:
            await bot.delete_message(chat_id=chat_id, message_id=old_id)
        except TelegramAPIError:
            pass
        wiz.pop("picker_msg_id", None)
    rec_count = int(wiz.get("recipients_count", 1))
    try:
        helper = await bot.send_message(
            chat_id=chat_id,
            text=(
                "👇 Tap <b>👤 Pick Any Telegram User(s)</b> to choose anyone across Telegram "
                "(no shared group needed), or forward a message / send numeric IDs."
            ),
            reply_markup=_sendgifts_pick_users_keyboard(rec_count),
        )
        wiz["picker_msg_id"] = helper.message_id
        _track_msg(chat_id, helper.message_id)
    except TelegramAPIError:
        pass


async def _clear_picker_helper(
    bot: Bot, chat_id: int, wiz: dict[str, object]
) -> None:
    old_id = wiz.pop("picker_msg_id", None)
    if isinstance(old_id, int):
        try:
            await bot.delete_message(chat_id=chat_id, message_id=old_id)
        except TelegramAPIError:
            pass


def _sendgifts_targets_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    rec_count = int(wiz.get("recipients_count", 1))
    gifts_each = int(wiz.get("gifts_per_recipient", 1))
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    existing: list[tuple[int | str, str]] = list(wiz.get("resolved_targets") or [])  # type: ignore[arg-type]
    selected_line = ""
    rows: list[list[InlineKeyboardButton]] = []
    if existing:
        preview = ", ".join(html.escape(lbl) for _, lbl in existing[:8])
        if len(existing) > 8:
            preview += f" (+{len(existing) - 8} more)"
        selected_line = f"• <b>Selected ({len(existing)}/{rec_count}):</b> {preview}\n\n"
        rows.append(
            [
                InlineKeyboardButton(
                    text=f"➡️ Continue with {len(existing)} Recipient(s)",
                    callback_data="sg:step_cmt",
                ),
                InlineKeyboardButton(text="🗑 Clear", callback_data="sg:clear_targets"),
            ]
        )
    text = (
        f"👤 <b>Step 4/6 — Recipients (Anyone in Telegram)</b>\n\n"
        f"• <b>Gift:</b> {gift_label}\n"
        f"• <b>Recipients Planned:</b> {rec_count} · <b>Gifts Each:</b> {gifts_each}\n"
        f"{selected_line}\n"
        f"You can add <b>anyone on Telegram</b> using any method:\n"
        f"• Tap <b>👤 Pick Any Telegram User(s)</b> at the bottom to search globally\n"
        f"• <b>Forward</b> any message or share a <b>Contact</b> from them\n"
        f"• Send numeric <b>User ID(s)</b> (e.g. <code>123456789</code>) or public <code>@username</code> / <code>@channel</code>:"
    )
    rows.append([InlineKeyboardButton(text="« Back", callback_data="sg:step_gift")])
    rows.append([InlineKeyboardButton(text="Cancel", callback_data="sg:cancel")])
    return text, InlineKeyboardMarkup(inline_keyboard=rows)


def _sendgifts_comment_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    resolved = list(wiz.get("resolved_targets") or [])  # type: ignore[arg-type]
    rec_count = len(resolved)
    gifts_each = int(wiz.get("gifts_per_recipient", 1))
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    cost = int(wiz.get("gift_cost", 15))
    preview = ", ".join(html.escape(lbl) for _, lbl in resolved[:6])
    if rec_count > 6:
        preview += f" (+{rec_count - 6} more)"
    text = (
        f"💬 <b>Step 5/6 — Gift Comment</b>\n\n"
        f"• <b>Recipients ({rec_count}):</b> {preview}\n"
        f"• <b>Gift:</b> {gift_label} × {gifts_each} each ({cost}⭐/gift)\n\n"
        f"Would you like to include a comment with each gift?"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="💬 Add Comment", callback_data="sg:cmt:yes"),
                InlineKeyboardButton(text="Not Required", callback_data="sg:cmt:no"),
            ],
            [
                InlineKeyboardButton(text="« Edit Recipients", callback_data="sg:step_targets"),
                InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
            ],
        ]
    )
    return text, markup


def _sendgifts_payment_prompt(
    wiz: dict[str, object], user_id: int | None = None
) -> tuple[str, InlineKeyboardMarkup]:
    resolved: list[tuple[int | str, str]] = list(wiz.get("resolved_targets") or [])  # type: ignore[arg-type]
    rec_count = len(resolved)
    gifts_each = int(wiz.get("gifts_per_recipient", 1))
    cost = int(wiz.get("gift_cost", 15))
    subtotal_stars = rec_count * gifts_each * cost
    fee_stars, total_stars = _calculate_sendgifts_pricing(subtotal_stars, user_id=user_id)
    gift_label = str(wiz.get("gift_label", "🧸 Teddy (15⭐)"))
    comment = str(wiz.get("comment") or "").strip()

    recipients_preview = ", ".join(html.escape(lbl) for _, lbl in resolved[:10])
    if rec_count > 10:
        recipients_preview += f" (+{rec_count - 10} more)"
    comment_display = (
        f"<code>{html.escape(comment)}</code>"
        if comment
        else "<i>Not required (no comment)</i>"
    )
    if fee_stars > 0:
        fee_line = f"• <b>Service Fee ({SENDGIFT_FEE_PERCENT}%):</b> +{fee_stars} ⭐\n"
    elif _is_bot_owner(user_id):
        fee_line = "• <b>Service Fee:</b> 0 ⭐ (owner exempt)\n"
    else:
        fee_line = f"• <b>Service Fee:</b> 0 ⭐ (free under {SENDGIFT_FEE_THRESHOLD_STARS}⭐)\n"
    text = (
        f"⭐ <b>Step 6/6 — Stars Required &amp; Payment</b>\n\n"
        f"• <b>Gift:</b> {html.escape(gift_label)} ({cost}⭐ each)\n"
        f"• <b>Recipients ({rec_count}):</b> {recipients_preview}\n"
        f"• <b>Gifts Each:</b> {gifts_each} (Total gifts: {rec_count * gifts_each})\n"
        f"• <b>Comment:</b> {comment_display}\n"
        f"• <b>Gifts Cost:</b> {subtotal_stars} ⭐\n"
        f"{fee_line}"
        f"• <b>Total Required:</b> <b>{total_stars} Telegram Stars</b>\n\n"
        f"<i>Tap below to pay {total_stars}⭐ via Telegram Stars and deliver your gifts automatically.</i>"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text=f"💳 Pay {total_stars} ⭐ & Send Gifts",
                    callback_data="sg:dispatch",
                )
            ],
            [
                InlineKeyboardButton(text="« Edit Comment", callback_data="sg:step_cmt"),
                InlineKeyboardButton(text="Cancel", callback_data="sg:cancel"),
            ],
        ]
    )
    return text, markup


def _merge_gift_targets(
    existing: list[tuple[int | str, str]],
    incoming: list[tuple[int | str, str]],
) -> list[tuple[int | str, str]]:
    merged: list[tuple[int | str, str]] = list(existing)
    seen = {
        str(item[0]).lower() if isinstance(item[0], str) else str(item[0])
        for item in existing
    }
    for target_id, label in incoming:
        key = str(target_id).lower() if isinstance(target_id, str) else str(target_id)
        if key not in seen:
            seen.add(key)
            merged.append((target_id, label))
    return merged


def _normalize_handle_token(raw_tok: str) -> str:
    tok = raw_tok.strip()
    m = re.match(r"^(?:https?://)?(?:t\.me|telegram\.me)/([a-zA-Z0-9_]{3,64})/?$", tok, re.IGNORECASE)
    if m:
        return f"@{m.group(1)}"
    return tok


async def _resolve_gift_targets(
    bot: Bot,
    session: AsyncSession,
    raw: str,
    entities: list[object] | None = None,
) -> tuple[list[tuple[int | str, str]], list[str]]:
    repo = GuardianRepository(session)
    resolved: list[tuple[int | str, str]] = []
    seen_keys: set[str] = set()
    unresolved: list[str] = []

    mention_ranges: list[tuple[int, int]] = []
    for ent in entities or ():
        if getattr(ent, "type", None) == "text_mention" and getattr(ent, "user", None):
            u = ent.user
            if getattr(u, "is_bot", False):
                continue
            await repo.upsert_user(
                user_id=u.id,
                first_name=u.first_name or f"User {u.id}",
                username=u.username,
                last_name=u.last_name,
            )
            key = str(u.id)
            if key not in seen_keys:
                lbl = f"@{u.username}" if u.username else (u.first_name or f"ID {u.id}")
                resolved.append((u.id, lbl))
                seen_keys.add(key)
            mention_ranges.append((int(ent.offset), int(ent.offset) + int(ent.length)))

    if mention_ranges:
        chars = list(raw)
        for start, end in sorted(mention_ranges, reverse=True):
            del chars[start:end]
        raw = "".join(chars)

    tokens = [
        _normalize_handle_token(t)
        for t in re.split(r"[\s,]+", raw.strip())
        if t.strip()
    ]

    for tok in tokens:
        if tok.lstrip("-").isdigit():
            uid = int(tok)
            if uid == 0:
                unresolved.append(tok)
                continue
            key = str(uid)
            if key not in seen_keys:
                db_user = await repo.get_user_by_id(uid) if uid > 0 else None
                if db_user:
                    if db_user.is_bot:
                        unresolved.append(tok)
                        continue
                    label = (
                        f"@{db_user.username}"
                        if db_user.username
                        else (db_user.first_name or f"ID {uid}")
                    )
                else:
                    label = f"ID {uid}"
                    try:
                        chat = await bot.get_chat(uid)
                        if getattr(chat, "type", None) == "private":
                            label = f"@{chat.username}" if chat.username else (chat.first_name or label)
                            await repo.upsert_user(
                                user_id=chat.id,
                                first_name=chat.first_name or f"User {uid}",
                                username=chat.username,
                                last_name=chat.last_name,
                            )
                        elif getattr(chat, "type", None) == "channel":
                            label = f"@{chat.username}" if chat.username else (chat.title or label)
                    except TelegramAPIError:
                        pass
                resolved.append((uid, label))
                seen_keys.add(key)
            continue

        uname = tok.lstrip("@")
        if not uname or not re.match(r"^[a-zA-Z0-9_]{3,64}$", uname):
            unresolved.append(tok)
            continue

        db_user = await repo.find_user_by_username(uname)
        if db_user:
            if db_user.is_bot:
                unresolved.append(f"@{uname}")
                continue
            key = str(db_user.user_id)
            if key not in seen_keys:
                resolved.append((db_user.user_id, f"@{db_user.username or uname}"))
                seen_keys.add(key)
            continue

        try:
            chat = await bot.get_chat(f"@{uname}")
            chat_type = getattr(chat, "type", None)
            if chat.id > 0 and chat_type == "private":
                await repo.upsert_user(
                    user_id=chat.id,
                    first_name=chat.first_name or uname,
                    username=chat.username or uname,
                    last_name=chat.last_name,
                )
                key = str(chat.id)
                if key not in seen_keys:
                    resolved.append((chat.id, f"@{chat.username or uname}"))
                    seen_keys.add(key)
                continue
            if chat_type == "channel":
                handle = f"@{chat.username or uname}"
                key = handle.lower()
                if key not in seen_keys:
                    resolved.append((handle, handle))
                    seen_keys.add(key)
                continue
        except TelegramAPIError:
            pass
        unresolved.append(f"@{uname}")

    return resolved, unresolved


async def start_sendgifts_flow(message: Message) -> None:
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
        "resolved_targets": [],
    }
    await _reply_tracked(
        message,
        f"🎁 <b>Send Telegram Star Gifts</b> (Up to {MAX_GIFT_STARS}⭐ per gift)\n\n"
        f"<b>Step 1/6 — How Many Recipients?</b> (1 to {MAX_SENDGIFT_RECIPIENTS})\n"
        f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
        reply_markup=_sendgifts_recipients_keyboard(),
    )


@router.message(Command("cancel"))
async def cmd_cancel(message: Message) -> None:
    if not message.from_user:
        return
    user_id = message.from_user.id
    if message.chat.type == "private":
        had_active, _ = await _cancel_all_for_user(
            message.bot,
            user_id,
            dm_chat_id=message.chat.id,
            extra_msg_ids=[message.message_id],
        )
        text = (
            "✅ Cancelled and cleared all messages."
            if had_active
            else "Nothing active to cancel."
        )
        note = await message.bot.send_message(
            chat_id=message.chat.id,
            text=text,
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(message.bot, message.chat.id, note.message_id, 4.0)
        return

    had_dm_wizard, _ = await _cancel_all_for_user(
        message.bot,
        user_id,
        dm_chat_id=user_id,
    )
    try:
        await message.delete()
    except TelegramAPIError:
        pass
    note = await message.answer(
        "✅ Cancelled your active bot DM setup."
        if had_dm_wizard
        else "Nothing active to cancel."
    )
    _schedule_delete_after(message.bot, message.chat.id, note.message_id, 4.0)


@router.message(Command("sendgifts"))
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
            text="🔒 /sendgifts works in <b>my DM</b> so your payment stays private.\nTap below to continue.",
            reply_markup=markup,
        )
        return
    await start_sendgifts_flow(message)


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
        await _cancel_all_for_user(
            callback.bot,
            user_id,
            dm_chat_id=callback.message.chat.id,
            extra_msg_ids=[callback.message.message_id],
        )
        note = await callback.bot.send_message(
            chat_id=callback.message.chat.id,
            text="✅ Gift sending cancelled.",
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(callback.bot, callback.message.chat.id, note.message_id)
        await callback.answer("Cancelled.")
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
            "resolved_targets": [],
        },
    )

    if action == "step_rec":
        wiz["step"] = "recipients"
        await callback.message.edit_text(
            f"🎁 <b>Send Telegram Star Gifts</b> (Up to {MAX_GIFT_STARS}⭐ per gift)\n\n"
            f"<b>Step 1/6 — How Many Recipients?</b> (1 to {MAX_SENDGIFT_RECIPIENTS})\n"
            f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
            reply_markup=_sendgifts_recipients_keyboard(),
        )
        await callback.answer()
        return

    if action == "rec":
        count = max(1, min(MAX_SENDGIFT_RECIPIENTS, int(parts[2])))
        wiz["recipients_count"] = count
        wiz["step"] = "count"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/6 — Gifts per Recipient</b>\n\n"
            f"• <b>Recipients:</b> {count}\n"
            f"How many gifts should each recipient get? (Tap or type 1–{MAX_SENDGIFT_PER_USER})",
            reply_markup=_sendgifts_count_keyboard(),
        )
        await callback.answer()
        return

    if action == "step_cnt":
        wiz["step"] = "count"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/6 — Gifts per Recipient</b>\n\n"
            f"• <b>Recipients:</b> {wiz.get('recipients_count', 1)}\n"
            f"How many gifts should each recipient get? (Tap or type 1–{MAX_SENDGIFT_PER_USER})",
            reply_markup=_sendgifts_count_keyboard(),
        )
        await callback.answer()
        return

    if action in {"cnt", "step_gift"}:
        if action == "cnt":
            cnt = max(1, min(MAX_SENDGIFT_PER_USER, int(parts[2])))
            wiz["gifts_per_recipient"] = cnt
        else:
            cnt = int(wiz.get("gifts_per_recipient", 1))
            await _clear_picker_helper(callback.bot, callback.message.chat.id, wiz)
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Step 3/6 — Choose Star Gift</b>\n\n"
            f"• <b>Recipients:</b> {wiz.get('recipients_count', 1)} · <b>Gifts Each:</b> {cnt}\n\n"
            f"Select a gift below (up to <b>{MAX_GIFT_STARS}⭐</b>) or type a custom Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _sendgifts_gift_keyboard(callback.bot),
        )
        await callback.answer()
        return

    if action == "gift":
        key = parts[2]
        label, cost, gift_id, err = await resolve_gift_choice(callback.bot, key)
        if err or not label:
            await callback.answer(err or "Invalid gift.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "targets"
        text, markup = _sendgifts_targets_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await _send_picker_helper(callback.bot, callback.message.chat.id, wiz)
        await callback.answer()
        return

    if action == "clear_targets":
        wiz["resolved_targets"] = []
        wiz["step"] = "targets"
        text, markup = _sendgifts_targets_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer("Cleared recipient list.")
        return

    if action == "step_targets":
        wiz["step"] = "targets"
        text, markup = _sendgifts_targets_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await _send_picker_helper(callback.bot, callback.message.chat.id, wiz)
        await callback.answer()
        return

    if action == "step_cmt":
        existing = list(wiz.get("resolved_targets") or [])  # type: ignore[arg-type]
        if not existing:
            wiz["step"] = "targets"
            text, markup = _sendgifts_targets_prompt(wiz)
            await callback.message.edit_text(text, reply_markup=markup)
            await _send_picker_helper(callback.bot, callback.message.chat.id, wiz)
            await callback.answer()
            return
        await _clear_picker_helper(callback.bot, callback.message.chat.id, wiz)
        wiz["recipients_count"] = len(existing)
        wiz["step"] = "comment"
        text, markup = _sendgifts_comment_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "cmt":
        if not list(wiz.get("resolved_targets") or []):  # type: ignore[arg-type]
            wiz["step"] = "targets"
            text, markup = _sendgifts_targets_prompt(wiz)
            await callback.message.edit_text(text, reply_markup=markup)
            await _send_picker_helper(callback.bot, callback.message.chat.id, wiz)
            await callback.answer("Enter recipients first.")
            return
        mode = parts[2]
        if mode == "yes":
            wiz["step"] = "comment_text"
            await callback.message.edit_text(
                f"✍️ Send your <b>gift comment</b> now (max {MAX_GIFT_COMMENT_LEN} chars, attached to each gift):",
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
        wiz["step"] = "ready"
        text, markup = _sendgifts_payment_prompt(wiz, user_id=user_id)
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
        subtotal_stars = rec_count * gifts_each * cost
        fee_stars, total_stars = _calculate_sendgifts_pricing(subtotal_stars, user_id=user_id)
        gift_label = str(wiz.get("gift_label", "🧸 Teddy (15⭐)"))
        explicit_gift_id = wiz.get("gift_id")

        available_id = await pick_available_gift_id(
            callback.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
            preferred_emoji=preferred_emoji_from_label(gift_label),
        )
        if available_id is None:
            await callback.answer(
                f"No Telegram gift found in catalog for {cost}⭐ right now.",
                show_alert=True,
            )
            return

        _prune_stale_orders()
        payload = f"sendgifts:{user_id}:{secrets.token_hex(4)}"
        PENDING_SEND_GIFTS[payload] = {
            "sender_id": user_id,
            "targets": resolved_targets,
            "gifts_each": gifts_each,
            "gift_cost": cost,
            "gift_label": gift_label,
            "gift_id": available_id,
            "subtotal_stars": subtotal_stars,
            "fee_stars": fee_stars,
            "total_stars": total_stars,
            "comment": str(wiz.get("comment") or "")[:MAX_GIFT_COMMENT_LEN],
            "created_at": time.time(),
        }
        fee_desc = f" (incl. {fee_stars}⭐ fee)" if fee_stars > 0 else " (no fee)"
        try:
            invoice_msg = await callback.bot.send_invoice(
                chat_id=callback.message.chat.id,
                title=f"Send {rec_count * gifts_each}× {gift_label}",
                description=f"Send {gifts_each}× {gift_label} to {rec_count} recipient(s){fee_desc} via @elitemoderationbot.",
                payload=payload,
                provider_token="",
                currency="XTR",
                prices=[
                    LabeledPrice(
                        label=f"{rec_count * gifts_each}× {gift_label}{fee_desc}",
                        amount=total_stars,
                    )
                ],
            )
            _track_msg(user_id, invoice_msg.message_id)
            PENDING_SEND_GIFTS[payload]["invoice_msg_id"] = invoice_msg.message_id
        except TelegramAPIError as exc:
            PENDING_SEND_GIFTS.pop(payload, None)
            await callback.answer(f"Invoice failed: {str(exc)[:120]}", show_alert=True)
            return

        SEND_GIFTS_WIZARD.pop(user_id, None)
        await callback.answer("Telegram Stars invoice sent!")
        return

    await callback.answer()


async def _accept_sendgifts_batch(
    message: Message,
    wiz_sg: dict[str, object],
    batch: list[tuple[int | str, str]],
    *,
    single_shot_text: bool = False,
) -> None:
    planned = max(1, int(wiz_sg.get("recipients_count", 1)))
    existing: list[tuple[int | str, str]] = list(wiz_sg.get("resolved_targets") or [])  # type: ignore[arg-type]
    merged = _merge_gift_targets(existing, batch) if not single_shot_text else (
        _merge_gift_targets(existing, batch) if existing else batch
    )
    if len(merged) > MAX_SENDGIFT_RECIPIENTS:
        await _reply_tracked(message, f"Maximum {MAX_SENDGIFT_RECIPIENTS} recipients per batch.")
        return

    wiz_sg["resolved_targets"] = merged
    if len(merged) >= planned or (single_shot_text and not existing):
        wiz_sg["recipients_count"] = len(merged)
        wiz_sg["step"] = "comment"
        await _clear_picker_helper(message.bot, message.chat.id, wiz_sg)
        text, markup = _sendgifts_comment_prompt(wiz_sg)
        await _reply_tracked(message, text, reply_markup=markup)
        return

    text, markup = _sendgifts_targets_prompt(wiz_sg)
    await _reply_tracked(message, text, reply_markup=markup)


@router.message(F.chat.type == "private", F.users_shared)
async def handle_sendgifts_users_shared(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.users_shared:
        return
    wiz_sg = SEND_GIFTS_WIZARD.get(message.from_user.id)
    if not wiz_sg or wiz_sg.get("step") != "targets":
        return
    repo = GuardianRepository(session)
    batch: list[tuple[int | str, str]] = []
    for u in message.users_shared.users:
        if u.user_id <= 0:
            continue
        uname = getattr(u, "username", None)
        fname = getattr(u, "first_name", None) or getattr(u, "last_name", None) or f"User {u.user_id}"
        await repo.upsert_user(
            user_id=u.user_id,
            first_name=fname,
            username=uname,
            last_name=getattr(u, "last_name", None),
        )
        label = f"@{uname}" if uname else (fname or f"ID {u.user_id}")
        batch.append((u.user_id, label))
    if not batch:
        await _reply_tracked(message, "Select at least one Telegram user.")
        return
    await _accept_sendgifts_batch(message, wiz_sg, batch)


@router.message(F.chat.type == "private", F.forward_origin)
async def handle_sendgifts_forwarded(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.forward_origin:
        return
    if AIRDROP_POST_WIZARD.get(message.from_user.id):
        await handle_private_wizard_text(message, session)
        return
    wiz_sg = SEND_GIFTS_WIZARD.get(message.from_user.id)
    if not wiz_sg or wiz_sg.get("step") != "targets":
        return
    _track_msg(message.from_user.id, message.message_id)
    repo = GuardianRepository(session)
    origin = message.forward_origin
    if isinstance(origin, MessageOriginUser):
        u = origin.sender_user
        if u.is_bot:
            await _reply_tracked(message, "Bots cannot receive Telegram Star gifts. Pick a regular user.")
            return
        await repo.upsert_user(
            user_id=u.id,
            first_name=u.first_name or f"User {u.id}",
            username=u.username,
            last_name=u.last_name,
        )
        label = f"@{u.username}" if u.username else (u.first_name or f"ID {u.id}")
        await _accept_sendgifts_batch(message, wiz_sg, [(u.id, label)])
        return
    if isinstance(origin, MessageOriginChannel):
        c = origin.chat
        target_id: int | str = f"@{c.username}" if c.username else c.id
        label = f"@{c.username}" if c.username else (c.title or f"Channel {c.id}")
        await _accept_sendgifts_batch(message, wiz_sg, [(target_id, label)])
        return
    if isinstance(origin, MessageOriginHiddenUser):
        await _reply_tracked(
            message,
            "That user hides forwarded profile links in Privacy Settings.\n"
            "Tap <b>👤 Pick Any Telegram User(s)</b> below or paste their numeric user ID."
        )
        return
    await _reply_tracked(message, "Forward a message from a Telegram user or channel to add them as a recipient.")


@router.message(F.chat.type == "private", F.contact)
async def handle_sendgifts_contact(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.contact:
        return
    wiz_sg = SEND_GIFTS_WIZARD.get(message.from_user.id)
    if not wiz_sg or wiz_sg.get("step") != "targets":
        return
    _track_msg(message.from_user.id, message.message_id)
    c = message.contact
    if not c.user_id:
        await _reply_tracked(
            message,
            "That contact does not include a Telegram user ID.\n"
            "Tap <b>👤 Pick Any Telegram User(s)</b> below to select them."
        )
        return
    repo = GuardianRepository(session)
    await repo.upsert_user(
        user_id=c.user_id,
        first_name=c.first_name or f"User {c.user_id}",
        last_name=c.last_name,
    )
    label = c.first_name or f"ID {c.user_id}"
    await _accept_sendgifts_batch(message, wiz_sg, [(c.user_id, label)])


@router.message(F.chat.type == "private", F.text, ~F.text.startswith("/"))
async def handle_private_wizard_text(message: Message, session: AsyncSession) -> None:
    if not message.from_user:
        return
    user_id = message.from_user.id

    # 0. /airdrop Post to Channel target input (accepts forwarded channel post, @username, or -100... ID)
    pending_drop_code = AIRDROP_POST_WIZARD.get(user_id)
    if pending_drop_code:
        target_ref: int | str | None = None
        origin = getattr(message, "forward_origin", None)
        if isinstance(origin, MessageOriginChannel) and origin.chat:
            target_ref = origin.chat.id
        elif message.text:
            cand = message.text.strip()
            if cand.startswith("https://t.me/") or cand.startswith("http://t.me/") or cand.startswith("t.me/"):
                slug = cand.split("t.me/", 1)[1].split("?", 1)[0].strip("/")
                if slug and not slug.startswith("+") and not slug.startswith("joinchat") and "/" not in slug:
                    target_ref = f"@{slug}"
            elif cand.startswith("@") and len(cand) > 1:
                target_ref = cand.split()[0]
            elif cand.lstrip("-").isdigit():
                target_ref = int(cand)

        if target_ref is None:
            await _reply_tracked(
                message,
                "Please send the channel's <code>@username</code>, channel ID (like <code>-100...</code>), "
                "or <b>forward</b> any post from that channel. (Or type /cancel)",
            )
            return

        repo = GuardianRepository(session)
        drop = await repo.get_gift_airdrop_by_code(pending_drop_code)
        if drop is None or drop.creator_id != user_id:
            AIRDROP_POST_WIZARD.pop(user_id, None)
            await message.reply("⚠️ That airdrop could not be found.")
            return

        try:
            chat = await message.bot.get_chat(target_ref)
        except TelegramAPIError as exc:
            await _reply_tracked(
                message,
                f"⚠️ Could not find that channel ({html.escape(str(exc)[:100])}). "
                "Make sure I'm added as an admin in the channel first!",
            )
            return

        try:
            member = await message.bot.get_chat_member(chat.id, user_id)
            if member.status not in {"creator", "administrator"}:
                await _reply_tracked(
                    message,
                    "⚠️ You must be an admin or owner of that channel to post there.",
                )
                return
        except TelegramAPIError as exc:
            await _reply_tracked(
                message,
                f"⚠️ Could not verify your admin status ({html.escape(str(exc)[:100])}). "
                "Add me as an admin in that channel first.",
            )
            return

        claims = await repo.list_airdrop_claims(drop.id)
        bot_username = await _get_bot_username(message.bot)
        text, markup = _build_airdrop_card(drop, claims, bot_username=bot_username)
        try:
            posted = await message.bot.send_message(
                chat_id=chat.id,
                text=text,
                reply_markup=markup,
            )
        except TelegramAPIError as exc:
            await _reply_tracked(
                message,
                f"⚠️ Could not post in <b>{html.escape(chat.title or str(target_ref))}</b> "
                f"({html.escape(str(exc)[:120])}). Make sure I have <b>Post Messages</b> permission!",
            )
            return

        await repo.set_airdrop_card_target(
            drop.id,
            card_chat_id=posted.chat.id,
            card_message_id=posted.message_id,
        )
        AIRDROP_POST_WIZARD.pop(user_id, None)
        ch_name = f"@{html.escape(chat.username)}" if getattr(chat, "username", None) else html.escape(chat.title or "your channel")
        await message.reply(
            f"✅ Posted the <b>Claim Gift</b> card for <b>{html.escape(drop.gift_label)}</b> in <b>{ch_name}</b>!\n"
            f"<i>Everyone goes to my DM to claim (1 per account). Once all {drop.total_slots} gifts are claimed, "
            f"I'll close the button automatically and post the winners list in {ch_name}.</i>"
        )
        return

    if not message.text:
        return
    raw = message.text.strip()

    # 1. /sendgifts wizard
    wiz_sg = SEND_GIFTS_WIZARD.get(user_id)
    if wiz_sg:
        sg_step = str(wiz_sg.get("step"))
        if sg_step == "recipients":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_SENDGIFT_RECIPIENTS:
                await _reply_tracked(
                    message,
                    f"Enter a valid number of recipients between 1 and {MAX_SENDGIFT_RECIPIENTS}."
                )
                return
            count = int(raw)
            wiz_sg["recipients_count"] = count
            wiz_sg["step"] = "count"
            await _reply_tracked(
                message,
                f"🎁 <b>Step 2/6 — Gifts per Recipient</b>\n\n"
                f"• <b>Recipients:</b> {count}\n"
                f"How many gifts should each recipient get? (Tap or type 1–{MAX_SENDGIFT_PER_USER})",
                reply_markup=_sendgifts_count_keyboard(),
            )
            return

        if sg_step == "count":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_SENDGIFT_PER_USER:
                await _reply_tracked(
                    message,
                    f"Enter a valid number of gifts per recipient between 1 and {MAX_SENDGIFT_PER_USER}."
                )
                return
            cnt = int(raw)
            wiz_sg["gifts_per_recipient"] = cnt
            wiz_sg["step"] = "gift"
            await _reply_tracked(
                message,
                f"🎁 <b>Step 3/6 — Choose Star Gift</b>\n\n"
                f"• <b>Recipients:</b> {wiz_sg.get('recipients_count')} · <b>Gifts Each:</b> {cnt}\n\n"
                f"Select a gift below (up to <b>{MAX_GIFT_STARS}⭐</b>) or type a custom Star amount (1–{MAX_GIFT_STARS}):",
                reply_markup=await _sendgifts_gift_keyboard(message.bot),
            )
            return

        if sg_step == "gift":
            label, cost, gift_id, err = resolve_gift_spec(raw)
            if err or not label:
                await _reply_tracked(message, err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
                return
            wiz_sg["gift_label"] = label
            wiz_sg["gift_cost"] = cost
            wiz_sg["gift_id"] = gift_id
            wiz_sg["step"] = "targets"
            text, markup = _sendgifts_targets_prompt(wiz_sg)
            await _reply_tracked(message, text, reply_markup=markup)
            await _send_picker_helper(message.bot, message.chat.id, wiz_sg)
            return

        if sg_step == "targets":
            resolved, unresolved = await _resolve_gift_targets(
                message.bot, session, raw, entities=list(message.entities or ())
            )
            if unresolved:
                bad = ", ".join(html.escape(u) for u in unresolved)
                if resolved:
                    wiz_sg["resolved_targets"] = _merge_gift_targets(
                        list(wiz_sg.get("resolved_targets") or []), resolved  # type: ignore[arg-type]
                    )
                await _reply_tracked(
                    message,
                    f"⚠️ Telegram didn't expose user ID for: {bad}\n\n"
                    "Tap <b>👤 Pick Any Telegram User(s)</b> at the bottom to pick them directly from anywhere on Telegram, "
                    "forward any message from them, share their contact, or paste their numeric user ID.",
                )
                await _send_picker_helper(message.bot, message.chat.id, wiz_sg)
                return
            if not resolved:
                await _reply_tracked(
                    message,
                    "Send at least one numeric user ID / @username, forward a message, "
                    "or tap <b>👤 Pick Any Telegram User(s)</b> below."
                )
                return
            await _accept_sendgifts_batch(message, wiz_sg, resolved, single_shot_text=True)
            return

        if sg_step == "comment_text":
            wiz_sg["comment"] = (
                "" if raw.lower() in {"none", "no", "-"} else raw[:MAX_GIFT_COMMENT_LEN]
            )
            wiz_sg["step"] = "ready"
            text, markup = _sendgifts_payment_prompt(wiz_sg, user_id=user_id)
            await _reply_tracked(message, text, reply_markup=markup)
            return
        return

    # 1b. /airdrop wizard
    wiz_ad = AIRDROP_WIZARD.get(user_id)
    if wiz_ad:
        ad_step = str(wiz_ad.get("step"))
        if ad_step == "slots":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_SENDGIFT_RECIPIENTS:
                await _reply_tracked(message, f"Enter a number between 1 and {MAX_SENDGIFT_RECIPIENTS}.")
                return
            wiz_ad["total_slots"] = int(raw)
            wiz_ad["step"] = "gift"
            await _reply_tracked(
                message,
                f"🎁 <b>Airdrop Step 2/4 — Choose Gift</b>\n"
                f"<b>Claim Slots:</b> <b>{wiz_ad['total_slots']}</b>\n\n"
                f"Choose any gift up to <b>{MAX_GIFT_STARS}⭐</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
                reply_markup=await _airdrop_gift_keyboard(message.bot),
            )
            return

        if ad_step == "gift":
            label, cost, gift_id, err = resolve_gift_spec(raw)
            if err or not label:
                await _reply_tracked(message, err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
                return
            wiz_ad["gift_label"] = label
            wiz_ad["gift_cost"] = cost
            wiz_ad["gift_id"] = gift_id
            wiz_ad["step"] = "comment"
            text, markup = _airdrop_comment_prompt(wiz_ad)
            await _reply_tracked(message, text, reply_markup=markup)
            return

        if ad_step == "comment_text":
            wiz_ad["comment"] = (
                "" if raw.lower() in {"none", "no", "-"} else raw[:MAX_GIFT_COMMENT_LEN]
            )
            wiz_ad["step"] = "ready"
            text, markup = _airdrop_payment_prompt(wiz_ad, user_id=user_id)
            await _reply_tracked(message, text, reply_markup=markup)
            return
        return

    # 2. /giveaway wizard
    wiz_gw = GIVEAWAY_WIZARD.get(user_id)
    if wiz_gw:
        gw_step = str(wiz_gw.get("step"))
        group_id = int(wiz_gw["group_id"])  # type: ignore[arg-type]
        group_display = str(wiz_gw.get("group_display") or "Group")

        if gw_step == "dur":
            parsed = parse_duration(raw)
            if not parsed or parsed < 10:
                await _reply_tracked(message, "Enter a valid duration (e.g. 45s, 90s, 2m, 1h, 3h).")
                return
            wiz_gw["duration_sec"] = parsed
            wiz_gw["step"] = "prize"
            mode_label = "⏳ Staying Still" if wiz_gw.get("mode") == "still" else "🏁 Chat Race"
            await _reply_tracked(
                message,
                f"🎁 <b>Step 3/3 — Choose Prize</b> ({group_display})\n"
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
            await _reply_tracked(
                message,
                f"🚀 <b>Confirm &amp; Launch Giveaway</b>\n\n"
                f"• <b>Connected:</b> {group_display}\n"
                f"• <b>Mode:</b> {mode_label}\n"
                f"• <b>Duration:</b> {dur_label}\n"
                f"• <b>Prize:</b> {html.escape(prize_text)}\n\n"
                f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {group_display}.</i>\n"
                f"<i>Admins and owners will not be counted.</i>",
                reply_markup=_giveaway_confirm_keyboard(group_id),
            )
            return
        return

    # 3. /daily wizard
    wiz = DAILY_WIZARD.get(user_id)
    if not wiz:
        return
    step = str(wiz.get("step"))
    group_id = int(wiz["group_id"])  # type: ignore[arg-type]
    group_display = str(wiz.get("group_display") or "Group")

    if step == "winners":
        if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_DAILY_WINNERS:
            await _reply_tracked(message, f"Enter a number between 1 and {MAX_DAILY_WINNERS}.")
            return
        top_n = int(raw)
        wiz["top_n"] = top_n
        wiz["step"] = "gift"
        await _reply_tracked(
            message,
            f"🎁 <b>Step 2/4 — Select Gift</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\n\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS} Stars</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _gifts_keyboard(message.bot, group_id),
        )
        return

    if step == "gift":
        label, cost, gift_id, err = resolve_gift_spec(raw)
        if err or not label:
            await _reply_tracked(message, err or f"Pick a gift or enter 1–{MAX_GIFT_STARS}.")
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        await _reply_tracked(
            message,
            f"💬 <b>Step 3/4 — Gift Comment</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Gift:</b> {html.escape(label)}\n\n"
            f"Would you like to include a custom message with each delivered gift?",
            reply_markup=_comment_keyboard(group_id),
        )
        return

    if step == "comment_text":
        wiz["comment"] = (
            "" if raw.lower() in {"none", "no", "-"} else raw[:MAX_GIFT_COMMENT_LEN]
        )
        wiz["step"] = "deposit"
        repo = GuardianRepository(session)
        pair = await repo.get_group_with_settings(group_id)
        bal = pair[1].star_balance if pair else 0
        text, markup = _format_deposit_step(group_display, wiz, bal)
        await _reply_tracked(message, text, reply_markup=markup)


# ---------------------------------------------------------------------------
# /airdrop — Promo Star Gift Drop Links (DM, open to anyone)
# First N unique users who open t.me/<bot>?start=drop_<code> receive 1 gift
# automatically. Uses same 10% service fee rule when subtotal >= 100 Stars.
# ---------------------------------------------------------------------------


def _airdrop_slots_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="5", callback_data="ad:slots:5"),
                InlineKeyboardButton(text="10", callback_data="ad:slots:10"),
                InlineKeyboardButton(text="25", callback_data="ad:slots:25"),
                InlineKeyboardButton(text="50", callback_data="ad:slots:50"),
            ],
            [
                InlineKeyboardButton(text="100", callback_data="ad:slots:100"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )


async def _airdrop_gift_keyboard(bot: Bot) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = []
    items = await get_gift_menu_items(bot)
    for i in range(0, len(items), 2):
        rows.append(
            [
                InlineKeyboardButton(text=label, callback_data=f"ad:gift:{key}")
                for key, label in items[i : i + 2]
            ]
        )
    rows.append(
        [
            InlineKeyboardButton(text="« Back", callback_data="ad:step_slots"),
            InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _airdrop_comment_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    slots = int(wiz.get("total_slots", 5))
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    text = (
        f"💬 <b>Airdrop Step 3/4 — Gift Comment</b>\n"
        f"• <b>Slots:</b> {slots} unique claims · <b>Gift:</b> {gift_label}\n\n"
        f"Would you like to attach a short message to every claimed gift?"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="💬 Add Comment", callback_data="ad:cmt:yes"),
                InlineKeyboardButton(text="Not Required", callback_data="ad:cmt:no"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="ad:step_gift"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )
    return text, markup


def _airdrop_payment_prompt(
    wiz: dict[str, object], user_id: int | None = None
) -> tuple[str, InlineKeyboardMarkup]:
    slots = int(wiz.get("total_slots", 5))
    cost = int(wiz.get("gift_cost", 15))
    subtotal = slots * cost
    fee, total = _calculate_sendgifts_pricing(subtotal, user_id=user_id)
    gift_label = html.escape(str(wiz.get("gift_label", "🧸 Teddy (15⭐)")))
    comment = str(wiz.get("comment") or "").strip()
    comment_line = f"<code>{html.escape(comment)}</code>" if comment else "<i>(none)</i>"
    if fee > 0:
        fee_line = f"• <b>Service Fee ({SENDGIFT_FEE_PERCENT}%):</b> <b>{fee}⭐</b>\n"
    elif _is_bot_owner(user_id):
        fee_line = "• <b>Service Fee:</b> <b>0⭐</b> <i>(owner exempt)</i>\n"
    else:
        fee_line = "• <b>Service Fee:</b> <b>0⭐</b> <i>(free under 100⭐)</i>\n"
    text = (
        f"💳 <b>Airdrop Step 4/4 — Review &amp; Pay</b>\n\n"
        f"• <b>Claim Slots:</b> <b>{slots}</b> unique users\n"
        f"• <b>Gift Each:</b> {gift_label}\n"
        f"• <b>Comment:</b> {comment_line}\n"
        f"• <b>Subtotal:</b> {subtotal}⭐\n"
        f"{fee_line}"
        f"• <b>Total Required:</b> <b>{total}⭐</b>\n\n"
        f"<i>After payment you can post the Claim Gift card in any channel or group. Everyone taps through to my DM, "
        f"the first {slots} unique accounts get the gift automatically, and then the button closes and the winners list is posted.</i>"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text=f"💳 Pay {total}⭐ & Create Airdrop",
                    callback_data="ad:dispatch",
                )
            ],
            [
                InlineKeyboardButton(text="« Edit Comment", callback_data="ad:step_cmt"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )
    return text, markup


async def start_airdrop_flow(message: Message) -> None:
    if not message.from_user:
        return
    user_id = message.from_user.id
    _clear_other_wizards(user_id, keep="airdrop")
    AIRDROP_WIZARD[user_id] = {
        "step": "slots",
        "total_slots": 10,
        "gift_label": "🧸 Teddy (15⭐)",
        "gift_cost": 15,
        "gift_id": None,
        "comment": "",
    }
    await _reply_tracked(
        message,
        f"🎁 <b>Gift Airdrop — Step 1/4: Claim Slots</b>\n"
        f"Create a shareable promo drop link! The first N people who tap <b>Start</b> get a gift automatically.\n\n"
        f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
        reply_markup=_airdrop_slots_keyboard(),
    )


@router.message(Command("airdrop"))
async def cmd_airdrop(message: Message) -> None:
    if message.chat.type != "private":
        try:
            await message.delete()
        except TelegramAPIError:
            pass
        me = await message.bot.get_me()
        dm_url = f"https://t.me/{me.username}?start=airdrop" if me.username else None
        markup = (
            InlineKeyboardMarkup(
                inline_keyboard=[[InlineKeyboardButton(text="Open Bot DM for Airdrop", url=dm_url)]]
            )
            if dm_url
            else None
        )
        note = await message.answer(
            "🎁 Create Gift Airdrop links in my DM.",
            reply_markup=markup,
        )
        _schedule_delete_after(message.bot, message.chat.id, note.message_id, 15.0)
        return
    await start_airdrop_flow(message)


@router.callback_query(F.data.startswith("ad:"))
async def cb_airdrop_wizard(callback: CallbackQuery) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use /airdrop in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    parts = (callback.data or "").split(":", 2)
    action = parts[1]

    if action == "cancel":
        await _cancel_all_for_user(
            callback.bot,
            user_id,
            dm_chat_id=callback.message.chat.id,
            extra_msg_ids=[callback.message.message_id],
        )
        note = await callback.bot.send_message(
            chat_id=callback.message.chat.id,
            text="✅ Airdrop setup cancelled.",
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(callback.bot, callback.message.chat.id, note.message_id)
        await callback.answer("Cancelled.")
        return

    _clear_other_wizards(user_id, keep="airdrop")
    if action == "start":
        AIRDROP_WIZARD[user_id] = {
            "step": "slots",
            "total_slots": 10,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
        }
        _track_msg(user_id, callback.message.message_id)
        await callback.message.edit_text(
            f"🎁 <b>Gift Airdrop — Step 1/4: Claim Slots</b>\n"
            f"Create a shareable promo drop link! The first N people who tap <b>Start</b> get a gift automatically.\n\n"
            f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
            reply_markup=_airdrop_slots_keyboard(),
        )
        await callback.answer()
        return

    wiz = AIRDROP_WIZARD.setdefault(
        user_id,
        {
            "step": "slots",
            "total_slots": 10,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
        },
    )
    _track_msg(user_id, callback.message.message_id)

    if action == "step_slots":
        wiz["step"] = "slots"
        await callback.message.edit_text(
            f"🎁 <b>Gift Airdrop — Step 1/4: Claim Slots</b>\n"
            f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
            reply_markup=_airdrop_slots_keyboard(),
        )
        await callback.answer()
        return

    if action == "slots":
        slots = max(1, min(MAX_SENDGIFT_RECIPIENTS, int(parts[2])))
        wiz["total_slots"] = slots
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Airdrop Step 2/4 — Choose Gift</b>\n"
            f"<b>Claim Slots:</b> <b>{slots}</b>\n\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS}⭐</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _airdrop_gift_keyboard(callback.bot),
        )
        await callback.answer()
        return

    if action == "step_gift":
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Airdrop Step 2/4 — Choose Gift</b>\n"
            f"<b>Claim Slots:</b> <b>{wiz['total_slots']}</b>\n\n"
            f"Choose any gift up to <b>{MAX_GIFT_STARS}⭐</b> below, or type a Star amount (1–{MAX_GIFT_STARS}):",
            reply_markup=await _airdrop_gift_keyboard(callback.bot),
        )
        await callback.answer()
        return

    if action == "gift":
        label, cost, gift_id, err = await resolve_gift_choice(callback.bot, parts[2])
        if err or not label:
            await callback.answer(err or "Invalid gift.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = cost
        wiz["gift_id"] = gift_id
        wiz["step"] = "comment"
        text, markup = _airdrop_comment_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "step_cmt":
        wiz["step"] = "comment"
        text, markup = _airdrop_comment_prompt(wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "cmt":
        if parts[2] == "yes":
            wiz["step"] = "comment_text"
            await callback.message.edit_text(
                f"✍️ Send your <b>airdrop gift comment</b> now (max {MAX_GIFT_COMMENT_LEN} chars):",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="Not Required", callback_data="ad:cmt:no")],
                        [InlineKeyboardButton(text="Cancel", callback_data="ad:cancel")],
                    ]
                ),
            )
            await callback.answer()
            return
        wiz["comment"] = ""
        wiz["step"] = "ready"
        text, markup = _airdrop_payment_prompt(wiz, user_id=user_id)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "dispatch":
        slots = max(1, min(MAX_SENDGIFT_RECIPIENTS, int(wiz.get("total_slots", 10))))
        cost = max(1, min(MAX_GIFT_STARS, int(wiz.get("gift_cost", 15))))
        subtotal = slots * cost
        fee, total = _calculate_sendgifts_pricing(subtotal, user_id=user_id)
        gift_label = str(wiz.get("gift_label", "🧸 Teddy (15⭐)"))
        explicit_gift_id = wiz.get("gift_id")

        available_id = await pick_available_gift_id(
            callback.bot,
            cost,
            str(explicit_gift_id) if explicit_gift_id else None,
            preferred_emoji=preferred_emoji_from_label(gift_label),
        )
        if available_id is None:
            await callback.answer(
                f"No Telegram gift found in catalog for {cost}⭐ right now.",
                show_alert=True,
            )
            return

        _prune_stale_orders()
        payload = f"airdrop:{user_id}:{secrets.token_hex(4)}"
        PENDING_AIRDROPS[payload] = {
            "sender_id": user_id,
            "total_slots": slots,
            "gift_cost": cost,
            "gift_label": gift_label,
            "gift_id": available_id,
            "subtotal_stars": subtotal,
            "fee_stars": fee,
            "total_stars": total,
            "comment": str(wiz.get("comment") or "")[:MAX_GIFT_COMMENT_LEN],
            "created_at": time.time(),
        }
        fee_desc = f" (incl. {fee}⭐ fee)" if fee > 0 else " (no fee)"
        try:
            invoice_msg = await callback.bot.send_invoice(
                chat_id=callback.message.chat.id,
                title=f"Gift Airdrop: {slots}× {gift_label}",
                description=f"Promo drop link for {slots} unique claims{fee_desc} via @elitemoderationbot.",
                payload=payload,
                provider_token="",
                currency="XTR",
                prices=[
                    LabeledPrice(
                        label=f"Airdrop {slots}× {gift_label}{fee_desc}",
                        amount=total,
                    )
                ],
            )
            _track_msg(user_id, invoice_msg.message_id)
            PENDING_AIRDROPS[payload]["invoice_msg_id"] = invoice_msg.message_id
        except TelegramAPIError as exc:
            PENDING_AIRDROPS.pop(payload, None)
            await callback.answer(f"Invoice failed: {str(exc)[:120]}", show_alert=True)
            return

        AIRDROP_WIZARD.pop(user_id, None)
        await callback.answer("Telegram Stars invoice sent!")
        return

    await callback.answer()


def _format_claimant(claim: GiftAirdropClaim) -> str:
    if claim.username:
        return f"@{html.escape(claim.username.strip())}"
    raw_name = (claim.first_name or "").strip() or f"User {claim.user_id}"
    return f'<a href="tg://user?id={claim.user_id}">{html.escape(raw_name[:40])}</a>'


def _format_airdrop_results_chunks(
    drop: GiftAirdrop, claims: list[GiftAirdropClaim]
) -> list[str]:
    gift_html = html.escape(drop.gift_label)
    total = int(drop.total_slots)
    header = (
        f"🎉 <b>Airdrop Complete — All {total} Gifts Claimed!</b>\n\n"
        f"🎁 <b>Gift:</b> {gift_html}\n"
        f"<b>Claimed by:</b>"
    )
    if not claims:
        return [f"{header}\n<i>Claimed: {max(int(drop.claimed_slots), 0)}/{total}</i>"]

    chunks: list[str] = []
    current_lines = [header]
    current_len = len(header)
    for idx, claim in enumerate(claims, start=1):
        line = f"{idx}. {_format_claimant(claim)}"
        if current_len + len(line) + 1 > 3800 and len(current_lines) > 1:
            chunks.append("\n".join(current_lines))
            current_lines = [f"<b>Claimed by (cont.):</b>", line]
            current_len = sum(len(x) + 1 for x in current_lines)
        else:
            current_lines.append(line)
            current_len += len(line) + 1
    chunks.append("\n".join(current_lines))
    return chunks


def _build_airdrop_card(
    drop: GiftAirdrop,
    claims: list[GiftAirdropClaim],
    *,
    bot_username: str | None = None,
) -> tuple[str, InlineKeyboardMarkup | None]:
    gift_html = html.escape(drop.gift_label)
    total = int(drop.total_slots)
    claimed = max(int(drop.claimed_slots), len(claims))
    completed = (not drop.is_active) or claimed >= total

    if completed:
        return _format_airdrop_results_chunks(drop, claims)[0], None

    person_word = "person" if total == 1 else "persons"
    text = (
        f"🎁 <b>First {total} {person_word} who claim will get the {gift_html}!</b>\n\n"
        f"<i>Tap the button below to open the bot in DM and claim your gift.</i>\n"
        f"<i>One claim per account · Closes automatically once all {total} are claimed.</i>"
    )
    resolved_username = bot_username or _BOT_USERNAME_CACHE
    if resolved_username:
        button = InlineKeyboardButton(
            text="🎁 Claim Gift",
            url=f"https://t.me/{resolved_username}?start=drop_{drop.code}",
        )
    else:
        button = InlineKeyboardButton(
            text="🎁 Claim Gift",
            callback_data=f"adclaim:{drop.code}",
        )
    return text, InlineKeyboardMarkup(inline_keyboard=[[button]])


async def _notify_low_balance(
    bot: Bot, drop: GiftAirdrop, remaining: int
) -> None:
    now = time.time()
    last = _AIRDROP_LOW_BAL_ALERT_TS.get(drop.code, 0.0)
    if now - last < _AIRDROP_ALERT_COOLDOWN_SEC:
        return
    _AIRDROP_LOW_BAL_ALERT_TS[drop.code] = now

    from config import get_settings

    recipients = {int(drop.creator_id)}
    for admin_id in get_settings().super_admin_ids:
        recipients.add(int(admin_id))

    alert_text = (
        f"⚠️ <b>Airdrop Paused — Bot Star Balance Too Low</b>\n\n"
        f"• <b>Airdrop Code:</b> <code>{html.escape(drop.code)}</code>\n"
        f"• <b>Gift:</b> {html.escape(drop.gift_label)}\n"
        f"• <b>Remaining Slots:</b> {max(0, remaining)}/{drop.total_slots}\n\n"
        f"Telegram returned <code>BALANCE_TOO_LOW</code> when trying to send the next gift. "
        f"Claims are safely paused and will resume automatically once the bot has enough Telegram Stars."
    )
    for uid in recipients:
        if uid <= 0:
            continue
        try:
            await bot.send_message(chat_id=uid, text=alert_text)
        except TelegramAPIError:
            pass


async def _finalize_airdrop_post(
    bot: Bot,
    drop: GiftAirdrop,
    claims: list[GiftAirdropClaim],
    *,
    fallback_chat_id: int | None = None,
    fallback_message_id: int | None = None,
    fallback_inline_id: str | None = None,
) -> None:
    """Called ONCE when all N gifts are claimed: closes the inline button and posts winners."""
    _AIRDROP_CLOSED_CODES.add(drop.code)
    if drop.code in _AIRDROP_FINALIZED_CODES:
        return
    _AIRDROP_FINALIZED_CODES.add(drop.code)

    chunks = _format_airdrop_results_chunks(drop, claims)

    # 1. Close inline buttons on posted channel/group/DM cards and send fresh winners message
    primary_chat_id = drop.card_chat_id
    primary_msg_id = drop.card_message_id
    closed_targets: set[tuple[int, int]] = set()
    notified_creator_dm = False

    for cid, mid in (
        (primary_chat_id, primary_msg_id),
        (fallback_chat_id, fallback_message_id),
    ):
        if cid is None or mid is None or (cid, mid) in closed_targets:
            continue
        closed_targets.add((cid, mid))
        try:
            await _retry_telegram_call(
                lambda c=cid, m=mid: bot.edit_message_reply_markup(
                    chat_id=c,
                    message_id=m,
                    reply_markup=None,
                )
            )
        except TelegramAPIError as exc:
            logger.warning("Could not close airdrop button in %s/%s: %s", cid, mid, exc)

    if primary_chat_id is not None:
        if primary_chat_id == drop.creator_id:
            notified_creator_dm = True
        for i, chunk in enumerate(chunks):
            reply_to = primary_msg_id if (i == 0 and primary_msg_id is not None) else None
            try:
                await _retry_telegram_call(
                    lambda c=primary_chat_id, t=chunk, r=reply_to: bot.send_message(
                        chat_id=c,
                        text=t,
                        reply_to_message_id=r,
                        disable_web_page_preview=True,
                    )
                )
            except TelegramAPIError:
                if reply_to is not None:
                    try:
                        await _retry_telegram_call(
                            lambda c=primary_chat_id, t=chunk: bot.send_message(
                                chat_id=c,
                                text=t,
                                disable_web_page_preview=True,
                            )
                        )
                    except TelegramAPIError as exc2:
                        logger.warning("Could not post airdrop results to %s: %s", primary_chat_id, exc2)
    elif fallback_chat_id is not None:
        if fallback_chat_id == drop.creator_id:
            notified_creator_dm = True
        for chunk in chunks:
            try:
                await _retry_telegram_call(
                    lambda c=fallback_chat_id, t=chunk: bot.send_message(
                        chat_id=c,
                        text=t,
                        disable_web_page_preview=True,
                    )
                )
            except TelegramAPIError:
                pass

    # 2. Inline-shared messages cannot receive a new send_message, so edit them once at completion
    edited_inline: set[str] = set()
    for inline_id in (drop.inline_message_id, fallback_inline_id):
        if not inline_id or inline_id in edited_inline:
            continue
        edited_inline.add(inline_id)
        try:
            await _retry_telegram_call(
                lambda iid=inline_id, t=chunks[0]: bot.edit_message_text(
                    text=t,
                    inline_message_id=iid,
                    reply_markup=None,
                    disable_web_page_preview=True,
                )
            )
        except TelegramAPIError as exc:
            logger.warning("Could not finalize inline airdrop card %s: %s", inline_id, exc)

    # 3. Always DM a copy of the final winner list to the airdrop creator if not already sent there
    if drop.creator_id > 0 and not notified_creator_dm:
        for chunk in chunks:
            try:
                await _retry_telegram_call(
                    lambda t=chunk: bot.send_message(
                        chat_id=drop.creator_id,
                        text=t,
                        disable_web_page_preview=True,
                    )
                )
            except TelegramAPIError:
                break


async def _process_airdrop_claim(
    bot: Bot,
    session: AsyncSession,
    code: str,
    user_id: int,
    username: str | None,
    first_name: str | None,
    *,
    fallback_chat_id: int | None = None,
    fallback_message_id: int | None = None,
    fallback_inline_id: str | None = None,
) -> tuple[str, str]:
    """Flood-proof, serialized claim logic for DM deep links and legacy Claim buttons.

    Returns (status, user_facing_message_html).
    """
    clean_code = code.strip()
    if not clean_code:
        return "not_found", "⚠️ This airdrop link is invalid."

    now = time.time()
    if now < _AIRDROP_PAUSED_UNTIL.get(clean_code, 0.0):
        return (
            "paused",
            "⚠️ Claims are briefly paused while the sponsor tops up Telegram Stars. Please try again in a minute!",
        )

    # Fast check for closed airdrops: still let previous winners see "already claimed" cleanly
    repo = GuardianRepository(session)
    if clean_code in _AIRDROP_CLOSED_CODES:
        drop_fast = await repo.get_gift_airdrop_by_code(clean_code)
        if drop_fast is None:
            return "not_found", "⚠️ This airdrop is invalid or no longer exists."
        prev = await repo.get_airdrop_claim(drop_fast.id, user_id)
        if prev is not None:
            return (
                "already_claimed",
                f"✅ You already claimed your <b>{html.escape(drop_fast.gift_label)}</b> from this airdrop! "
                f"(Only 1 claim per account.)",
            )
        return (
            "ended",
            f"🏁 All <b>{drop_fast.total_slots}</b> gifts for <b>{html.escape(drop_fast.gift_label)}</b> have already been claimed!",
        )

    # Phase 1: ultra-fast slot reservation under per-airdrop lock (releases in ~1-2ms).
    # Late clickers get instant "ended" replies without waiting for gift deliveries.
    lock = _get_airdrop_lock(clean_code)
    async with lock:
        if time.time() < _AIRDROP_PAUSED_UNTIL.get(clean_code, 0.0):
            return (
                "paused",
                "⚠️ Claims are briefly paused while the sponsor tops up Telegram Stars. Please try again in a minute!",
            )

        drop = await repo.get_gift_airdrop_by_code(clean_code)
        if drop is None:
            return "not_found", "⚠️ This airdrop is invalid or no longer exists."

        existing = await repo.get_airdrop_claim(drop.id, user_id)
        if existing is not None:
            return (
                "already_claimed",
                f"✅ You already claimed your <b>{html.escape(drop.gift_label)}</b> from this airdrop! "
                f"(Only 1 claim per account.)",
            )

        if not drop.is_active or drop.claimed_slots >= drop.total_slots:
            _AIRDROP_CLOSED_CODES.add(clean_code)
            if (
                _AIRDROP_INFLIGHT.get(clean_code, 0) == 0
                and clean_code not in _AIRDROP_FINALIZED_CODES
            ):
                claims = await repo.list_airdrop_claims(drop.id)
                await _finalize_airdrop_post(
                    bot,
                    drop,
                    claims,
                    fallback_chat_id=fallback_chat_id,
                    fallback_message_id=fallback_message_id,
                    fallback_inline_id=fallback_inline_id,
                )
            return (
                "ended",
                f"🏁 All <b>{drop.total_slots}</b> gifts for <b>{html.escape(drop.gift_label)}</b> have already been claimed!",
            )

        status, claimed, total = await repo.try_claim_airdrop_slot(
            drop.id, user_id, username, first_name=first_name
        )
        # Commit slot reservation immediately so SQLite never holds a write lock during send_gift
        await session.commit()

        if status == "already_claimed":
            return (
                "already_claimed",
                f"✅ You already claimed your <b>{html.escape(drop.gift_label)}</b> from this airdrop! "
                f"(Only 1 claim per account.)",
            )
        if status != "ok":
            _AIRDROP_CLOSED_CODES.add(clean_code)
            return (
                "ended",
                f"🏁 All <b>{total}</b> gifts in this airdrop have already been claimed!",
            )

        if claimed >= total:
            _AIRDROP_CLOSED_CODES.add(clean_code)

        # Track active parallel delivery so final button close & winners post wait for all winners
        _AIRDROP_INFLIGHT[clean_code] = _AIRDROP_INFLIGHT.get(clean_code, 0) + 1

    # Phase 2: parallel bounded gift delivery OUTSIDE the per-airdrop lock.
    send_ok = False
    try:
        async with _get_airdrop_send_sem():
            gift_id = _AIRDROP_GIFT_ID_CACHE.get(clean_code)
            if not gift_id:
                gift_id = await pick_available_gift_id(
                    bot,
                    drop.gift_cost,
                    drop.gift_id,
                    preferred_emoji=preferred_emoji_from_label(drop.gift_label),
                )
                if gift_id:
                    _AIRDROP_GIFT_ID_CACHE[clean_code] = gift_id

            if not gift_id:
                async with lock:
                    await repo.rollback_airdrop_claim(drop.id, user_id)
                    await session.commit()
                    _AIRDROP_CLOSED_CODES.discard(clean_code)
                return (
                    "error",
                    "⚠️ That gift is temporarily unavailable in Telegram's catalog. Please try again shortly.",
                )

            try:
                await send_gift_with_retry(
                    bot,
                    user_id=user_id,
                    gift_id=gift_id,
                    comment=drop.comment or "",
                )
                send_ok = True
            except TelegramAPIError as exc:
                err_l = str(exc).lower()
                if "stargift_usage_limited" in err_l or "gift_not_found" in err_l:
                    _AIRDROP_GIFT_ID_CACHE.pop(clean_code, None)
                async with lock:
                    await repo.rollback_airdrop_claim(drop.id, user_id)
                    await session.commit()
                    _AIRDROP_CLOSED_CODES.discard(clean_code)
                if _is_balance_low_error(exc):
                    _AIRDROP_PAUSED_UNTIL[clean_code] = time.time() + _AIRDROP_LOW_BAL_PAUSE_SEC
                    logger.warning(
                        "Airdrop %s paused due to BALANCE_TOO_LOW (remaining %d/%d)",
                        clean_code,
                        max(0, total - (claimed - 1)),
                        total,
                    )
                    await _notify_low_balance(bot, drop, max(0, total - (claimed - 1)))
                    return (
                        "paused",
                        "⚠️ Claims are briefly paused while the sponsor tops up Telegram Stars. "
                        "Your slot was released — please try again shortly!",
                    )
                logger.warning("Airdrop send_gift failed for %s: %s", user_id, exc)
                if _is_start_required_error(exc):
                    bot_username = await _get_bot_username(bot)
                    bot_ref = f"@{bot_username}" if bot_username else "this bot"
                    return (
                        "start_required",
                        f"⚠️ Open {bot_ref} in DM and tap Start first so Telegram can deliver your gift! Your slot was released.",
                    )
                return (
                    "error",
                    f"⚠️ Could not deliver your gift right now ({html.escape(str(exc)[:100])}). Your slot was released.",
                )
    finally:
        # Decrement inflight and finalize strictly ONCE when the last winner finishes
        should_finalize = False
        async with lock:
            remaining_inflight = max(0, _AIRDROP_INFLIGHT.get(clean_code, 1) - 1)
            if remaining_inflight == 0:
                _AIRDROP_INFLIGHT.pop(clean_code, None)
            else:
                _AIRDROP_INFLIGHT[clean_code] = remaining_inflight
            if send_ok and remaining_inflight == 0 and clean_code not in _AIRDROP_FINALIZED_CODES:
                drop_check = await repo.get_gift_airdrop_by_code(clean_code)
                if drop_check and (not drop_check.is_active or drop_check.claimed_slots >= drop_check.total_slots):
                    _AIRDROP_CLOSED_CODES.add(clean_code)
                    should_finalize = True
        if should_finalize:
            try:
                drop_fresh = await repo.get_gift_airdrop_by_code(clean_code) or drop
                claims = await repo.list_airdrop_claims(drop_fresh.id)
                await _finalize_airdrop_post(
                    bot,
                    drop_fresh,
                    claims,
                    fallback_chat_id=fallback_chat_id,
                    fallback_message_id=fallback_message_id,
                    fallback_inline_id=fallback_inline_id,
                )
            except Exception:
                logger.exception("Failed to finalize airdrop %s", clean_code)

    left = max(0, total - claimed)
    return (
        "ok",
        f"🎉 You claimed <b>{html.escape(drop.gift_label)}</b>! "
        f"Check your Telegram profile gifts. ({left}/{total} left)",
    )


@router.callback_query(F.data.startswith("adclaim:"))
async def cb_airdrop_claim(callback: CallbackQuery, session: AsyncSession) -> None:
    code = (callback.data or "").split(":", 1)[1].strip()
    user = callback.from_user
    status, msg = await _process_airdrop_claim(
        callback.bot,
        session,
        code,
        user.id,
        user.username,
        user.first_name,
        fallback_chat_id=callback.message.chat.id if callback.message else None,
        fallback_message_id=callback.message.message_id if callback.message else None,
        fallback_inline_id=callback.inline_message_id,
    )
    plain = re.sub(r"<[^>]+>", "", html.unescape(msg))
    await callback.answer(plain[:195], show_alert=True)


@router.callback_query(F.data.startswith("adpost:"))
async def cb_airdrop_post_to_group(callback: CallbackQuery, session: AsyncSession) -> None:
    parts = (callback.data or "").split(":", 2)
    if len(parts) < 3:
        await callback.answer("Invalid group selection.", show_alert=True)
        return
    code = parts[1].strip()
    try:
        group_id = int(parts[2])
    except ValueError:
        await callback.answer("Invalid group ID.", show_alert=True)
        return

    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None:
        await callback.answer("Airdrop not found.", show_alert=True)
        return
    if callback.from_user.id != drop.creator_id:
        await callback.answer("Only the creator can post this airdrop.", show_alert=True)
        return

    claims = await repo.list_airdrop_claims(drop.id)
    bot_username = await _get_bot_username(callback.bot)
    text, markup = _build_airdrop_card(drop, claims, bot_username=bot_username)
    try:
        posted = await callback.bot.send_message(
            chat_id=group_id,
            text=text,
            reply_markup=markup,
        )
    except TelegramAPIError as exc:
        await callback.answer(f"Could not post to group: {str(exc)[:120]}", show_alert=True)
        return

    await repo.set_airdrop_card_target(
        drop.id,
        card_chat_id=posted.chat.id,
        card_message_id=posted.message_id,
    )
    if callback.message:
        try:
            await callback.message.edit_text(
                f"✅ Posted the <b>Claim Gift</b> card for <b>{html.escape(drop.gift_label)}</b> "
                f"in <b>{html.escape(posted.chat.title or 'the group')}</b>!\n"
                f"<i>Once all {drop.total_slots} claim in my DM, the button closes automatically and the winners list is posted.</i>"
            )
        except TelegramAPIError:
            pass
    await callback.answer("Airdrop posted!")


@router.callback_query(F.data.startswith("adchan:"))
async def cb_airdrop_post_to_channel(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to post to a channel.", show_alert=True)
        return
    code = (callback.data or "").split(":", 1)[1].strip()
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None:
        await callback.answer("Airdrop not found.", show_alert=True)
        return
    if callback.from_user.id != drop.creator_id:
        await callback.answer("Only the creator can post this airdrop.", show_alert=True)
        return

    _clear_other_wizards(callback.from_user.id, keep="airdrop_post")
    AIRDROP_POST_WIZARD[callback.from_user.id] = code
    sent = await callback.message.answer(
        f"📢 <b>Post Airdrop to Channel</b>\n\n"
        f"Send your channel's <code>@username</code> (or ID like <code>-100...</code>), "
        f"or <b>forward</b> any post from your channel here.\n\n"
        f"<i>Make sure I'm added as an admin in the channel with Post Messages permission.</i>\n"
        f"<i>Type /cancel to stop.</i>"
    )
    _track_msg(callback.from_user.id, sent.message_id)
    await callback.answer()


@router.inline_query(F.query.startswith("drop_"))
async def inline_airdrop_query(inline_query: InlineQuery, session: AsyncSession) -> None:
    code = (inline_query.query or "")[5:].strip()
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None or drop.creator_id != inline_query.from_user.id:
        await inline_query.answer([], cache_time=1, is_personal=True)
        return
    claims = await repo.list_airdrop_claims(drop.id)
    bot_username = await _get_bot_username(inline_query.bot)
    card_text, markup = _build_airdrop_card(drop, claims, bot_username=bot_username)
    result = InlineQueryResultArticle(
        id=f"drop_{drop.code}",
        title=f"🎁 Post Airdrop: {drop.total_slots}× {drop.gift_label}",
        description="First people who open DM & claim receive the gift automatically!",
        input_message_content=InputTextMessageContent(
            message_text=card_text,
            parse_mode="HTML",
        ),
        reply_markup=markup,
    )
    await inline_query.answer([result], cache_time=1, is_personal=True)


@router.chosen_inline_result(F.result_id.startswith("drop_"))
async def on_airdrop_inline_chosen(chosen: ChosenInlineResult, session: AsyncSession) -> None:
    if not chosen.inline_message_id:
        return
    code = (chosen.result_id or "")[5:].strip()
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None or drop.creator_id != chosen.from_user.id:
        return
    await repo.set_airdrop_card_target(
        drop.id, inline_message_id=chosen.inline_message_id
    )


async def claim_airdrop_deep_link(
    message: Message, session: AsyncSession, code: str
) -> None:
    if not message.from_user:
        return
    _, reply_html = await _process_airdrop_claim(
        message.bot,
        session,
        code,
        message.from_user.id,
        message.from_user.username,
        message.from_user.first_name,
    )
    await message.reply(reply_html)


async def launch_start_action(
    callback: CallbackQuery, session: AsyncSession, action: str
) -> None:
    """Launch DM workflows from the /start inline menu without tracking the banner message."""
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to continue.", show_alert=True)
        return
    user_id = callback.from_user.id
    chat_id = callback.message.chat.id
    bot = callback.bot

    if action == "sendgifts":
        _clear_other_wizards(user_id, keep="sendgifts")
        SEND_GIFTS_WIZARD[user_id] = {
            "step": "recipients",
            "recipients_count": 1,
            "gifts_per_recipient": 1,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
            "resolved_targets": [],
        }
        sent = await bot.send_message(
            chat_id=chat_id,
            text=(
                f"🎁 <b>Send Telegram Star Gifts</b> (Up to {MAX_GIFT_STARS}⭐ per gift)\n\n"
                f"<b>Step 1/6 — How Many Recipients?</b> (1 to {MAX_SENDGIFT_RECIPIENTS})\n"
                f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>"
            ),
            reply_markup=_sendgifts_recipients_keyboard(),
        )
        _track_msg(user_id, sent.message_id)
        await callback.answer()
        return

    if action == "airdrop":
        _clear_other_wizards(user_id, keep="airdrop")
        AIRDROP_WIZARD[user_id] = {
            "step": "slots",
            "total_slots": 10,
            "gift_label": "🧸 Teddy (15⭐)",
            "gift_cost": 15,
            "gift_id": None,
            "comment": "",
        }
        sent = await bot.send_message(
            chat_id=chat_id,
            text=(
                f"🎁 <b>Gift Airdrop — Step 1/4: Claim Slots</b>\n"
                f"Create a shareable promo drop link! The first N people who tap <b>Start</b> get a gift automatically.\n\n"
                f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>"
            ),
            reply_markup=_airdrop_slots_keyboard(),
        )
        _track_msg(user_id, sent.message_id)
        await callback.answer()
        return

    owned = await _get_owned_groups(bot, session, user_id)
    if not owned:
        await bot.send_message(
            chat_id=chat_id,
            text=(
                "You don't own any connected groups yet.\n"
                "Add me as an admin in a group you own, then tap this button again."
            ),
        )
        await callback.answer()
        return

    if action == "pickgc":
        await bot.send_message(
            chat_id=chat_id,
            text="<b>Choose a connected group/channel</b> to manage giveaways &amp; Stars:",
            reply_markup=_group_picker_keyboard(owned),
        )
        await callback.answer()
        return

    selected_id = OWNER_SELECTED_GROUP.get(user_id)
    target = next((pair for pair in owned if pair[0].group_id == selected_id), None)
    if target is None:
        if len(owned) == 1:
            target = owned[0]
            OWNER_SELECTED_GROUP[user_id] = target[0].group_id
        else:
            await bot.send_message(
                chat_id=chat_id,
                text="<b>Choose a connected group/channel</b> first:",
                reply_markup=_group_picker_keyboard(owned),
            )
            await callback.answer()
            return

    refreshed = await _refresh_group_record(bot, session, target[0].group_id)
    group = refreshed[0] if refreshed else target[0]
    group_display = _format_group_display(group)

    if action == "daily":
        text = await _format_vault_text(bot, session, group.group_id, group.title)
        await bot.send_message(
            chat_id=chat_id,
            text=text,
            reply_markup=_vault_keyboard(group.group_id),
        )
        await callback.answer()
        return

    if action == "giveaway":
        _clear_other_wizards(user_id, keep="giveaway")
        GIVEAWAY_WIZARD[user_id] = {
            "group_id": group.group_id,
            "group_display": group_display,
            "step": "mode",
            "mode": "still",
            "duration_sec": 120,
            "prize": "300 stars",
        }
        sent = await bot.send_message(
            chat_id=chat_id,
            text=(
                f"🎁 <b>Launch a Live Giveaway</b> — {group_display}\n\n"
                f"Choose the giveaway competition mode:\n\n"
                f"• ⏳ <b>Staying Still:</b> Members message to take the lead. Hold without interruption to win!\n"
                f"• 🏁 <b>Chat Race:</b> Members race to send the most messages before timer expires!\n\n"
                f"<i>Admins and owners are automatically excluded from participating.</i>"
            ),
            reply_markup=_giveaway_mode_keyboard(group.group_id),
        )
        _track_msg(user_id, sent.message_id)
        await callback.answer()
        return


