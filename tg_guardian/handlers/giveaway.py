from __future__ import annotations

import asyncio
import html
import json
import logging
import re
import secrets
import time
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from aiogram import Bot, F, Router
from aiogram.exceptions import TelegramAPIError, TelegramRetryAfter
from aiogram.filters import Command
from aiogram.types import (
    BufferedInputFile,
    CallbackQuery,
    ChosenInlineResult,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    InlineQuery,
    InlineQueryResultArticle,
    InputTextMessageContent,
    LinkPreviewOptions,
    Message,
    MessageOriginChannel,
    MessageOriginChat,
    ReplyKeyboardRemove,
)

from sqlalchemy.ext.asyncio import AsyncSession

from database.models import GiftAirdrop, GiftAirdropClaim, Group, GroupSettings
from database.repositories import GuardianRepository
from modules.giveaway.daily_stars import (
    DAILY_RACE_DURATION_SEC,
    MAX_DAILY_WINNERS,
    MAX_GIFT_COMMENT_LEN,
    deliver_daily_payout,
    format_race_remaining,
    make_race_marker,
    preferred_emoji_from_label,
    utc_day_key,
)
from modules.giveaway.service import (
    GiveawayEvent,
    format_short,
    giveaway_service,
    owner_end_keyboard,
    render_banner,
)
from services.duration_parser import parse_duration
from utils.auto_delete import (
    AUTO_DELETE_DELAY_SEC,
    LOSER_DM_DELETE_DELAY_SEC,
    schedule_auto_delete,
)
from utils.ephemeral import send_ephemeral_message
from utils.permissions import is_group_owner

logger = logging.getLogger("elitemoderationbot.giveaway")
router = Router(name="giveaway")

MAX_SENDGIFT_RECIPIENTS = 100
_NO_LINK_PREVIEW = LinkPreviewOptions(is_disabled=True)

DAILY_PRIZE_PRESETS: list[tuple[str, str]] = [
    ("100stars", "⭐ 100 Stars"),
    ("250stars", "⭐ 250 Stars"),
    ("500stars", "⭐ 500 Stars"),
    ("1000stars", "⭐ 1,000 Stars"),
    ("premium", "💎 TG Premium"),
    ("1ton", "🪙 1 TON"),
]


def _is_bot_owner(user_id: int | None) -> bool:
    if user_id is None:
        return False
    from config import get_settings

    return user_id in get_settings().super_admin_ids


# {owner_user_id: group_id}
OWNER_SELECTED_GROUP: dict[int, int] = {}
# {owner_user_id: state_dict}
DAILY_WIZARD: dict[int, dict[str, object]] = {}
# {owner_user_id: state_dict}
GIVEAWAY_WIZARD: dict[int, dict[str, object]] = {}
# {user_id: state_dict}
AIRDROP_WIZARD: dict[int, dict[str, object]] = {}
AIRDROP_POST_WIZARD: dict[int, str] = {}
# {(airdrop_code, user_id): referrer_id} — preserves referrer across Must-Join retry
_PENDING_REFERRERS: dict[tuple[str, int], int] = {}
MAX_EXTRA_JOIN_CHATS = 4
MAX_BONUS_CHANNELS = 2
MAX_AIRDROP_POST_TARGETS = 5
_REF_BONUS_OPTIONS: tuple[int, ...] = (0, 3, 5, 10, 20)
# {user_id: [message_id, ...]} — tracks active wizard messages for /cancel cleanup
USER_FLOW_MESSAGES: dict[int, list[int]] = {}
# Airdrop flood-safety & concurrency state
_BOT_USERNAME_CACHE: str | None = None
_AIRDROP_MAX_CONCURRENT_SENDS = 15
_AIRDROP_SEND_SEMAPHORES: dict[int, asyncio.Semaphore] = {}
_AIRDROP_GIFT_ID_CACHE: dict[str, str] = {}
_AIRDROP_LOCKS: dict[str, asyncio.Lock] = {}
_AIRDROP_CLOSED_CODES: set[str] = set()
_AIRDROP_FINALIZED_CODES: set[str] = set()
_AIRDROP_INFLIGHT: dict[str, int] = {}
_AIRDROP_BROADCAST_HOLD_SEC = 60.0
_DRAW_RUNNING_CODES: set[str] = set()
_AIRDROP_BROADCAST_MSGS: dict[str, list[tuple[int, int]]] = {}
_BACKGROUND_TASKS: set[asyncio.Task[object]] = set()
_ACTIVE_DRAW_TASKS: set[asyncio.Task[object]] = set()
AIRDROP_DURATIONS: tuple[int, ...] = (120, 300, 600, 900)
MIN_AIRDROP_DURATION_SEC = 30
MAX_AIRDROP_DURATION_SEC = 7 * 86400
_AIRDROP_CARD_REFRESH_INTERVAL_SEC = 30.0
_AIRDROP_LAST_CARD_REFRESH: dict[str, float] = {}
_AIRDROP_LAST_RENDERED: dict[str, str] = {}
_AIRDROP_REFRESH_SWEEP_AT: float = 0.0


def _track_bg_task(coro, *, is_draw: bool = False) -> asyncio.Task[object] | None:
    try:
        task = asyncio.create_task(coro)
    except RuntimeError:
        return None
    _BACKGROUND_TASKS.add(task)
    task.add_done_callback(_BACKGROUND_TASKS.discard)
    if is_draw:
        _ACTIVE_DRAW_TASKS.add(task)
        task.add_done_callback(_ACTIVE_DRAW_TASKS.discard)
    return task


async def cancel_background_tasks() -> None:
    draw_tasks = [t for t in _ACTIVE_DRAW_TASKS if not t.done()]
    if draw_tasks:
        with suppress(Exception):
            await asyncio.wait(draw_tasks, timeout=8.0)

    tasks = list(_BACKGROUND_TASKS)
    for task in tasks:
        if not task.done():
            task.cancel()
    for task in tasks:
        with suppress(asyncio.CancelledError):
            await task
    _BACKGROUND_TASKS.clear()
    _ACTIVE_DRAW_TASKS.clear()


async def _ensure_dm_user(session: AsyncSession | None, user) -> None:
    if session is None or user is None or getattr(user, "is_bot", False):
        return
    repo = GuardianRepository(session)
    await repo.upsert_user(
        user_id=user.id,
        first_name=getattr(user, "first_name", None) or f"User {user.id}",
        username=getattr(user, "username", None),
        last_name=getattr(user, "last_name", None),
        has_dm=True,
    )


def _normalize_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _parse_airdrop_duration(raw: str) -> int | None:
    tok = raw.strip()
    if not tok:
        return None
    if tok.isdigit():
        sec = int(tok) * 60
    else:
        parsed = parse_duration(tok)
        sec = parsed if parsed is not None else -1
    if sec < MIN_AIRDROP_DURATION_SEC or sec > MAX_AIRDROP_DURATION_SEC:
        return None
    return sec


def _format_duration_label(seconds: int) -> str:
    sec = max(0, int(seconds))
    if sec >= 86400:
        days, rem_s = divmod(sec, 86400)
        hrs = rem_s // 3600
        return f"{days}d {hrs}h" if hrs > 0 else f"{days}d"
    if sec >= 3600:
        hrs, rem_s = divmod(sec, 3600)
        mins = rem_s // 60
        return f"{hrs}h {mins}m" if mins > 0 else f"{hrs}h"
    if sec >= 60 and sec % 60 == 0:
        mins = sec // 60
        return f"{mins} min"
    if sec >= 60:
        mins, rem = divmod(sec, 60)
        return f"{mins}m {rem}s"
    return f"{sec}s"


def _format_time_remaining(ends_at: datetime | None, now: datetime | None = None) -> str:
    target = _normalize_utc(ends_at)
    if target is None:
        return "—"
    cur = _normalize_utc(now) or datetime.now(timezone.utc)
    rem = int((target - cur).total_seconds())
    if rem <= 0:
        return "Ending now"
    return _format_duration_label(rem)


def _format_tg_time_relative(ends_at: datetime | None, fallback: str | None = None) -> str:
    """Renders Telegram's native live clickable relative timestamp (<tg-time format='r'>)."""
    target = _normalize_utc(ends_at)
    if target is None:
        return html.escape(fallback or "—")
    unix_ts = int(target.timestamp())
    fb_text = fallback if fallback is not None else _format_time_remaining(target)
    return f'<tg-time unix="{unix_ts}" format="r">{html.escape(fb_text)}</tg-time>'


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
        schedule_auto_delete(
            message.bot,
            message.chat.id,
            message.message_id,
            sent.message_id,
            delay_sec=AUTO_DELETE_DELAY_SEC,
        )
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
        try:
            await asyncio.sleep(delay_sec)
            await bot.delete_message(chat_id=chat_id, message_id=msg_id)
        except asyncio.CancelledError:
            return
        except TelegramAPIError:
            pass

    _track_bg_task(_worker())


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

    if DAILY_WIZARD.pop(user_id, None) is not None:
        had_wizard = True
    if GIVEAWAY_WIZARD.pop(user_id, None) is not None:
        had_wizard = True
    if AIRDROP_WIZARD.pop(user_id, None) is not None:
        had_wizard = True
    if AIRDROP_POST_WIZARD.pop(user_id, None) is not None:
        had_wizard = True
    from handlers.owner import clear_owner_broadcast

    if clear_owner_broadcast(user_id):
        had_wizard = True

    deleted = 0
    if dm_chat_id is not None and to_delete:
        deleted = await _delete_messages_safe(bot, dm_chat_id, to_delete)
    return (had_wizard or deleted > 0), deleted


def _clear_other_wizards(user_id: int, keep: str | None = None) -> None:
    from handlers.owner import clear_owner_broadcast

    clear_owner_broadcast(user_id)
    if keep != "daily":
        DAILY_WIZARD.pop(user_id, None)
    if keep != "giveaway":
        GIVEAWAY_WIZARD.pop(user_id, None)
    if keep != "airdrop":
        AIRDROP_WIZARD.pop(user_id, None)
    if keep != "airdrop_post":
        AIRDROP_POST_WIZARD.pop(user_id, None)


def _prune_stale_orders() -> None:
    if len(_PENDING_REFERRERS) > 5000:
        for k in list(_PENDING_REFERRERS.keys())[:2500]:
            _PENDING_REFERRERS.pop(k, None)


def _parse_extra_required_chats(raw: object) -> list[dict[str, object]]:
    if not raw:
        return []
    items = raw
    if isinstance(raw, str):
        try:
            items = json.loads(raw)
        except Exception:
            return []
    if not isinstance(items, list):
        return []
    out: list[dict[str, object]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        cid = item.get("id")
        if cid is None:
            continue
        try:
            cid_int = int(cid)
        except (TypeError, ValueError):
            continue
        out.append(
            {
                "id": cid_int,
                "title": str(item.get("title") or cid_int)[:255],
                "url": str(item.get("url")).strip()[:255] if item.get("url") else None,
            }
        )
        if len(out) >= MAX_EXTRA_JOIN_CHATS:
            break
    return out


def _parse_bonus_channels(raw: object) -> list[dict[str, object]]:
    if not raw:
        return []
    items = raw
    if isinstance(raw, str):
        try:
            items = json.loads(raw)
        except Exception:
            return []
    if not isinstance(items, list):
        return []
    out: list[dict[str, object]] = []
    seen: set[int] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        cid = item.get("id")
        if cid is None:
            continue
        try:
            cid_int = int(cid)
        except (TypeError, ValueError):
            continue
        if cid_int in seen:
            continue
        seen.add(cid_int)
        out.append(
            {
                "id": cid_int,
                "title": str(item.get("title") or cid_int)[:255],
                "url": str(item.get("url")).strip()[:255] if item.get("url") else None,
            }
        )
        if len(out) >= MAX_BONUS_CHANNELS:
            break
    return out


_CHAT_META_CACHE: dict[int, tuple[float, dict[str, object]]] = {}
_CHAT_META_TTL_SEC = 300.0


def _apply_cached_chat_meta(chat_meta: dict[str, object]) -> dict[str, object]:
    try:
        cid = int(chat_meta["id"])
    except (TypeError, ValueError, KeyError):
        return chat_meta
    cached = _CHAT_META_CACHE.get(cid)
    if cached and (time.monotonic() - cached[0]) < _CHAT_META_TTL_SEC:
        live = cached[1]
        return {
            **chat_meta,
            "title": live.get("title") or chat_meta.get("title") or str(cid),
            "url": live.get("url") or chat_meta.get("url"),
        }
    return chat_meta


async def _refresh_drop_chat_metadata(bot: Bot, drop: GiftAirdrop) -> None:
    """Refresh title & @username link from Telegram by numeric ID so renames never break links."""
    cids: list[int] = []
    if drop.required_chat_id is not None:
        cids.append(int(drop.required_chat_id))
    for item in _parse_extra_required_chats(getattr(drop, "extra_required_chats", None)):
        cids.append(int(item["id"]))
    for item in _parse_bonus_channels(getattr(drop, "bonus_channels", None)):
        cids.append(int(item["id"]))
    msg_cid = getattr(drop, "msg_chat_id", None)
    if msg_cid is not None:
        cids.append(int(msg_cid))

    now_mono = time.monotonic()
    for cid in dict.fromkeys(cids):
        cached = _CHAT_META_CACHE.get(cid)
        if cached and (now_mono - cached[0]) < _CHAT_META_TTL_SEC:
            continue
        try:
            chat = await bot.get_chat(cid)
            title = str(getattr(chat, "title", None) or cid)[:255]
            uname = getattr(chat, "username", None)
            url = f"https://t.me/{uname}" if uname else getattr(chat, "invite_link", None)
            _CHAT_META_CACHE[cid] = (now_mono, {"title": title, "url": url})
            if len(_CHAT_META_CACHE) > 400:
                oldest = sorted(_CHAT_META_CACHE.items(), key=lambda kv: kv[1][0])[:100]
                for k, _ in oldest:
                    _CHAT_META_CACHE.pop(k, None)
        except TelegramAPIError:
            continue


def _filter_bonus_channels(
    bonus_channels: list[dict[str, object]],
    required_ids: set[int],
) -> list[dict[str, object]]:
    return [ch for ch in bonus_channels if int(ch["id"]) not in required_ids][:MAX_BONUS_CHANNELS]


def _get_drop_bonus_channels(drop: GiftAirdrop) -> list[dict[str, object]]:
    req_ids = {int(ch["id"]) for ch in _get_all_required_chats(drop)}
    filtered = _filter_bonus_channels(
        _parse_bonus_channels(getattr(drop, "bonus_channels", None)),
        req_ids,
    )
    return [_apply_cached_chat_meta(ch) for ch in filtered]


def _get_all_required_chats(drop: GiftAirdrop) -> list[dict[str, object]]:
    chats: list[dict[str, object]] = []
    seen: set[int] = set()
    if drop.required_chat_id is not None:
        cid = int(drop.required_chat_id)
        seen.add(cid)
        chats.append(
            _apply_cached_chat_meta(
                {
                    "id": cid,
                    "title": (drop.required_chat_title or str(cid)).strip()[:255],
                    "url": (drop.required_chat_url or "").strip() or None,
                }
            )
        )
    for extra in _parse_extra_required_chats(getattr(drop, "extra_required_chats", None)):
        cid = int(extra["id"])
        if cid in seen:
            continue
        seen.add(cid)
        chats.append(_apply_cached_chat_meta(extra))
    return chats


def _format_single_chat_ref(chat_meta: dict[str, object]) -> str:
    url = str(chat_meta.get("url") or "").strip()
    title = str(chat_meta.get("title") or "").strip()
    if url.startswith("https://t.me/"):
        slug = url[len("https://t.me/") :].split("?", 1)[0].strip("/")
        if slug and not slug.startswith("+") and not slug.startswith("joinchat") and "/" not in slug:
            return f"@{html.escape(slug)}"
    if title.startswith("@"):
        return html.escape(title)
    if url:
        return f'<a href="{html.escape(url, quote=True)}">{html.escape(title or "Channel")}</a>'
    return html.escape(title or "Required Chat")


def _extract_chat_refs_from_message(message: Message) -> list[int | str]:
    """Extracts 1 or multiple unique chat references (@username, t.me link, chat ID, or forwarded chat)."""
    origin = getattr(message, "forward_origin", None)
    if isinstance(origin, MessageOriginChannel) and origin.chat:
        return [origin.chat.id]
    if isinstance(origin, MessageOriginChat) and origin.sender_chat:
        return [origin.sender_chat.id]
    raw_text = (message.text or "").strip()
    if not raw_text:
        return []
    refs: list[int | str] = []
    seen: set[str] = set()
    for tok in re.split(r"[\s,;]+", raw_text):
        cand = tok.strip()
        if not cand:
            continue
        parsed: int | str | None = None
        if cand.startswith("https://t.me/") or cand.startswith("http://t.me/") or cand.startswith("t.me/"):
            rest = cand.split("t.me/", 1)[1].split("?", 1)[0].strip("/")
            if rest.startswith("c/"):
                inner = rest[2:].split("/", 1)[0].strip()
                if inner.isdigit():
                    parsed = int(f"-100{inner}")
            else:
                slug = rest
                if slug and not slug.startswith("+") and not slug.startswith("joinchat") and "/" not in slug:
                    parsed = f"@{slug}"
        elif cand.startswith("@") and len(cand) > 1:
            parsed = cand
        elif cand.lstrip("-").isdigit():
            parsed = int(cand)
        if parsed is None:
            continue
        key = str(parsed).lower()
        if key in seen:
            continue
        seen.add(key)
        refs.append(parsed)
    return refs


def _build_airdrop_post_markup(
    code: str,
    owned_groups: list[tuple[Group, GroupSettings]],
    posted_chat_ids: set[int] | None = None,
) -> InlineKeyboardMarkup:
    posted_set = posted_chat_ids or set()
    count = len(posted_set)
    rows: list[list[InlineKeyboardButton]] = []
    for grp, _ in owned_groups[:5]:
        short_name = (grp.title or "Group")[:24]
        is_posted = int(grp.group_id) in posted_set
        btn_text = f"✅ Posted to {short_name}" if is_posted else f"📢 Post to {short_name}"
        rows.append(
            [
                InlineKeyboardButton(
                    text=btn_text,
                    callback_data=f"adpost:{code}:{grp.group_id}",
                )
            ]
        )
    if count < MAX_AIRDROP_POST_TARGETS:
        rows.append(
            [
                InlineKeyboardButton(
                    text=f"📢 Post to Channel / Group ({count}/{MAX_AIRDROP_POST_TARGETS})",
                    callback_data=f"adchan:{code}",
                )
            ]
        )
    return InlineKeyboardMarkup(inline_keyboard=rows)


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
            "🔒 Giveaway &amp; daily race commands work <b>only in my DM</b>.\n"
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
                    text="🚀 Start 1-Day Race (Free)", callback_data=f"sd:begin:{group_id}"
                ),
            ],
            [
                InlineKeyboardButton(
                    text="🏁 End Active Race", callback_data=f"vault:payout:{group_id}"
                ),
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


def _daily_prize_keyboard(group_id: int) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = []
    for i in range(0, len(DAILY_PRIZE_PRESETS), 2):
        row = [
            InlineKeyboardButton(text=label, callback_data=f"sd:gift:{group_id}:{key}")
            for key, label in DAILY_PRIZE_PRESETS[i : i + 2]
        ]
        rows.append(row)
    rows.append(
        [
            InlineKeyboardButton(text="✍️ Custom Prize", callback_data=f"sd:gift:{group_id}:custom"),
        ]
    )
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
                InlineKeyboardButton(text="💬 Winner Note", callback_data=f"sd:cmt:{group_id}:yes"),
                InlineKeyboardButton(text="Not Required", callback_data=f"sd:cmt:{group_id}:no"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data=f"sd:step_gift:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
            ],
        ]
    )


def _format_daily_confirm_step(
    group_display: str, state: dict[str, object]
) -> tuple[str, InlineKeyboardMarkup]:
    group_id = int(state["group_id"])  # type: ignore[arg-type]
    top_n = int(state["top_n"])  # type: ignore[arg-type]
    gift_label = str(state["gift_label"])
    comment = str(state.get("comment") or "").strip()
    comment_display = (
        f"<code>{html.escape(comment)}</code>"
        if comment
        else "<i>(none)</i>"
    )

    text = (
        f"🚀 <b>Step 4/4 — Launch 24-Hour Daily Race</b>\n"
        f"<b>Connected:</b> {group_display}\n"
        f"<b>Winners:</b> Top <b>{top_n}</b> chatters\n"
        f"<b>Prize:</b> {html.escape(gift_label)} <i>(Host delivers)</i>\n"
        f"<b>Winner Note:</b> {comment_display}\n"
        f"<b>Duration:</b> <b>24 hours</b> <i>(auto-announces winners &amp; stops)</i>\n"
        f"<b>Cost:</b> <b>Free (0⭐)</b>"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="✨ Preview Post", callback_data=f"sd:preview:{group_id}"
                ),
            ],
            [
                InlineKeyboardButton(
                    text="🚀 Start 1-Day Race (Free)", callback_data=f"sd:confirm:{group_id}"
                ),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data=f"sd:step_cmt:{group_id}"),
                InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
            ],
        ]
    )
    return text, markup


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
    is_24h_race = cfg.daily_giveaway_enabled and (cfg.daily_last_payout_day or "").startswith("t:")
    board_key = cfg.daily_last_payout_day if is_24h_race else utc_day_key()
    leaders = await repo.get_top_chatters(group_id, board_key or utc_day_key(), limit=5)
    if leaders:
        board = "\n".join(
            f"{idx}. @{html.escape(r.username) if r.username else html.escape(r.first_name)} — <b>{r.message_count}</b> msgs"
            for idx, r in enumerate(leaders, start=1)
        )
    else:
        board = "No clean chat messages recorded in this race yet." if is_24h_race else "No clean chat messages recorded today yet."

    if cfg.daily_giveaway_enabled:
        comment_display = (
            f"<code>{html.escape(cfg.daily_gift_comment)}</code>"
            if (cfg.daily_gift_comment or "").strip()
            else "<i>(none)</i>"
        )
        ends_txt = html.escape(format_race_remaining(cfg.daily_last_payout_day))
        daily = (
            f"<b>Status:</b> Active <i>(24-hour race · {ends_txt})</i>\n"
            f"<b>Prize:</b> Top <b>{cfg.daily_top_n}</b> (1–20) · {html.escape(cfg.daily_gift_label)}\n"
            f"<b>Note:</b> {comment_display}\n"
            f"<b>Cost:</b> <b>Free (Host delivers)</b>"
        )
    else:
        daily = "<b>Status:</b> Inactive <i>(tap Start 1-Day Race below)</i>"

    board_title = "24-Hour Race Leaderboard:" if is_24h_race else "Today's Top Chatters:"
    return (
        f"🏆 <b>24-Hour Daily Chatter Race</b>\n"
        f"<b>Connected:</b> {group_display}\n"
        f"{daily}\n\n"
        f"<b>{board_title}</b>\n{board}"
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
        "<b>Select a connected group/channel</b> to manage giveaways &amp; daily races:",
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
        "<b>Select a connected group/channel</b> to manage giveaways &amp; daily races:",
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
                    text="🎁 Timed Giveaway",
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
                InlineKeyboardButton(text="✨ Preview Post", callback_data=f"gw:preview:{group_id}"),
            ],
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
        f"<i>Admins and owners are excluded from Chat Races &amp; Hold Still.</i>"
    )
    return True, confirm_text, ev


@router.message(Command("giveaway"))
async def cmd_giveaway(message: Message, session: AsyncSession) -> None:
    if not message.from_user:
        return
    if message.chat.type != "private":
        await _notify_dm_only(message)
        return

    parts = (message.text or "").split()[1:]
    if not parts:
        user_id = message.from_user.id
        await _ensure_dm_user(session, message.from_user)
        _clear_other_wizards(user_id)
        sent = await _reply_tracked(
            message,
            "🎉 <b>Free Giveaways Hub</b>\n\n"
            "Choose the type of free giveaway you want to launch:\n"
            "• 🎉 <b>Giveaway</b> — Timed giveaway with Must-Join gate, ref bonus &amp; Reroll\n"
            "• 🏁 <b>Chat Race</b> — Most messages sent before the timer ends\n"
            "• ⏳ <b>Hold Still</b> — Last member to message before silence timer wins\n\n"
            "<i>Quick command format: <code>/giveaway 2m 300 stars</code></i>",
            reply_markup=InlineKeyboardMarkup(
                inline_keyboard=[
                    [InlineKeyboardButton(text="🎉 Giveaway", callback_data="start:giveaway_raffle")],
                    [
                        InlineKeyboardButton(text="🏁 Chat Race", callback_data="start:race"),
                        InlineKeyboardButton(text="⏳ Hold Still", callback_data="start:holdstill"),
                    ],
                    [InlineKeyboardButton(text="« Close", callback_data="start:close")],
                ]
            ),
        )
        _track_msg(user_id, sent.message_id)
        return

    target = await _resolve_dm_group(message, session)
    if not target:
        return
    group, _ = target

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
            f"<i>Admins and owners are excluded from Chat Races &amp; Hold Still (they can still win timed giveaways).</i>",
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

    if action == "step_confirm":
        wiz["step"] = "confirm"
        mode_label = "⏳ Staying Still (Hold the Lead)" if wiz.get("mode") == "still" else "🏁 Chat Race (Most Messages)"
        dur_label = format_short(int(wiz.get("duration_sec", 120)))
        await callback.message.edit_text(
            f"🚀 <b>Confirm &amp; Launch Giveaway</b>\n\n"
            f"• <b>Connected:</b> {group_display}\n"
            f"• <b>Mode:</b> {mode_label}\n"
            f"• <b>Duration:</b> {dur_label}\n"
            f"• <b>Prize:</b> {html.escape(str(wiz.get('prize', '300 stars')))}\n\n"
            f"📢 <i>When launched, the bot will broadcast and <b>PIN</b> the banner in {group_display}.</i>\n"
            f"<i>Admins and owners will not be counted.</i>",
            reply_markup=_giveaway_confirm_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "preview":
        mode = str(wiz.get("mode", "still"))
        dur_sec = int(wiz.get("duration_sec", 120))
        prize = str(wiz.get("prize", "300 stars"))
        preview_ev = GiveawayEvent(
            event_id="preview",
            group_id=group_id,
            mode=mode,
            prize=prize,
            duration_sec=dur_sec,
            ends_at=time.time() + dur_sec,
            started_by=user_id,
            race_counts={} if mode == "race" else None,
        )
        await callback.message.edit_text(
            render_banner(preview_ev),
            reply_markup=InlineKeyboardMarkup(
                inline_keyboard=[
                    [
                        InlineKeyboardButton(
                            text="End Event (Owner)",
                            callback_data=f"gw:preview_noop:{group_id}",
                        )
                    ],
                    [
                        InlineKeyboardButton(
                            text="🚀 Launch Giveaway",
                            callback_data=f"gw:launch:{group_id}",
                        )
                    ],
                    [
                        InlineKeyboardButton(
                            text="« Back to Review",
                            callback_data=f"gw:step_confirm:{group_id}",
                        ),
                        InlineKeyboardButton(text="Cancel", callback_data="gw:cancel"),
                    ],
                ]
            ),
        )
        await callback.answer("Preview — this is how your group post will look!")
        return

    if action == "preview_noop":
        await callback.answer("Preview only — tap 🚀 Launch Giveaway below to publish!", show_alert=True)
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
    if not message.from_user:
        return
    if message.chat.type != "private":
        await _notify_dm_only(message)
        return

    user_id = message.from_user.id
    is_owner = _is_bot_owner(user_id)
    repo = GuardianRepository(session)
    parts = (message.text or "").split(maxsplit=1)
    code_arg = parts[1].strip() if len(parts) > 1 else ""

    if code_arg:
        drop = await repo.get_gift_airdrop_by_code(code_arg)
        if drop is None:
            await message.reply(f"⚠️ No giveaway found with code <code>{html.escape(code_arg)}</code>.")
            return
        if drop.creator_id != user_id and not is_owner:
            await message.reply("🚫 Only the giveaway host (or bot owner) can end this giveaway.")
            return
        if not drop.is_active:
            await message.reply("🏁 That giveaway has already ended.")
            return
        _, resp_html = await _trigger_airdrop_end_now(message.bot, session, drop)
        await message.reply(resp_html)
        return

    active = await repo.list_active_airdrops()
    manageable_drops = [d for d in active if d.creator_id == user_id or is_owner]

    ended_live_labels: list[str] = []
    if not manageable_drops or OWNER_SELECTED_GROUP.get(user_id) is not None:
        owned = await _get_owned_groups(message.bot, session, user_id)
        for grp, _ in owned:
            if giveaway_service.get_active(grp.group_id) is None:
                continue
            ev = giveaway_service.cancel_event(grp.group_id)
            if ev:
                if ev.banner_message_id:
                    with suppress(Exception):
                        await message.bot.unpin_chat_message(
                            chat_id=grp.group_id, message_id=ev.banner_message_id
                        )
                    with suppress(Exception):
                        await message.bot.edit_message_text(
                            chat_id=grp.group_id,
                            message_id=ev.banner_message_id,
                            text=(
                                f"🏁 <b>Event Ended</b> by group owner.\n"
                                f"🎁 <b>Prize:</b> {html.escape(ev.prize)}"
                            ),
                            reply_markup=None,
                        )
                ended_live_labels.append(_format_group_display(grp))

    if ended_live_labels and not manageable_drops:
        await message.reply(f"🏁 Ended active live giveaway in {', '.join(ended_live_labels)}.")
        return

    if not manageable_drops:
        await message.reply("No active timed giveaways or live events found for you right now.")
        return

    live_prefix = (
        f"🏁 Ended live giveaway in {', '.join(ended_live_labels)}.\n\n"
        if ended_live_labels
        else ""
    )
    if len(manageable_drops) == 1:
        d = manageable_drops[0]
        target_name = html.escape(d.required_chat_title or f"Code {d.code}")
        await message.reply(
            f"{live_prefix}🏁 <b>End this giveaway right now?</b>\n\n"
            f"• <b>Prize:</b> {d.total_slots}× {html.escape(d.gift_label)}\n"
            f"• <b>Chat:</b> {target_name}\n"
            f"• <b>Entries:</b> {d.claimed_slots}\n"
            f"• <b>Code:</b> <code>{html.escape(d.code)}</code>\n\n"
            f"<i>This will immediately close entries and draw the random winner(s).</i>",
            reply_markup=InlineKeyboardMarkup(
                inline_keyboard=[
                    [
                        InlineKeyboardButton(
                            text="🏁 End & Draw Winners Now",
                            callback_data=f"adend:go:{d.code}",
                        )
                    ],
                    [InlineKeyboardButton(text="Cancel", callback_data="adend:cancel")],
                ]
            ),
        )
        return

    rows: list[list[InlineKeyboardButton]] = []
    for d in manageable_drops[:10]:
        chat_short = (d.required_chat_title or d.code)[:18]
        rows.append(
            [
                InlineKeyboardButton(
                    text=f"🏁 {d.total_slots}× · {chat_short} ({d.claimed_slots})",
                    callback_data=f"adend:go:{d.code}",
                )
            ]
        )
    rows.append([InlineKeyboardButton(text="Cancel", callback_data="adend:cancel")])
    await message.reply(
        f"{live_prefix}🏁 <b>Pick an active giveaway to end &amp; draw immediately:</b>",
        reply_markup=InlineKeyboardMarkup(inline_keyboard=rows),
    )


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
            text="✅ Daily race setup cancelled.",
            reply_markup=ReplyKeyboardRemove(),
        )
        _schedule_delete_after(callback.bot, callback.message.chat.id, note.message_id)
        await callback.answer("Cancelled.")
        return

    try:
        group_id = int(parts[2])
    except (IndexError, ValueError):
        await callback.answer("Invalid daily race request.", show_alert=True)
        return

    if not await is_group_owner(callback.bot, group_id, user_id):
        await callback.answer("Only the group owner can configure this race.", show_alert=True)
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
            "gift_label": "⭐ 250 Stars",
            "comment": "",
        },
    )
    wiz["group_id"] = group_id
    wiz["group_display"] = group_display

    if action == "begin":
        wiz["step"] = "winners"
        await callback.message.edit_text(
            f"🏆 <b>Step 1/4 — Winners</b> ({group_display})\n"
            f"How many <b>top chatters</b> should win today's free 24-hour race?\n"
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
            f"🎁 <b>Step 2/4 — Select Prize</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\n\n"
            f"Pick a prize below or type any custom prize text (100% free):",
            reply_markup=_daily_prize_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "step_gift":
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Step 2/4 — Select Prize</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> chatters\n\n"
            f"Pick a prize below or type any custom prize text (100% free):",
            reply_markup=_daily_prize_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "gift":
        key = parts[3]
        if key == "custom":
            wiz["step"] = "gift_custom"
            await callback.message.edit_text(
                f"✍️ <b>Custom Daily Race Prize</b> ({group_display})\n\n"
                f"Send the prize name now (e.g. <code>500 Stars</code>, <code>5 TON</code>, <code>Telegram Premium</code>):",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="« Back", callback_data=f"sd:step_gift:{group_id}")],
                        [InlineKeyboardButton(text="Cancel", callback_data="sd:cancel")],
                    ]
                ),
            )
            await callback.answer()
            return
        preset_map = dict(DAILY_PRIZE_PRESETS)
        label = preset_map.get(key)
        if not label:
            await callback.answer("Invalid prize option.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["step"] = "comment"
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Winner Note</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Prize:</b> {html.escape(label)}\n\n"
            f"Would you like to include a short note in the winners announcement?",
            reply_markup=_comment_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "step_cmt":
        wiz["step"] = "comment"
        await callback.message.edit_text(
            f"💬 <b>Step 3/4 — Winner Note</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Prize:</b> {html.escape(str(wiz['gift_label']))}\n\n"
            f"Would you like to include a short note in the winners announcement?",
            reply_markup=_comment_keyboard(group_id),
        )
        await callback.answer()
        return

    if action == "cmt":
        mode = parts[3]
        if mode == "yes":
            wiz["step"] = "comment_text"
            await callback.message.edit_text(
                f"✍️ Send your <b>winner note</b> now (max {MAX_GIFT_COMMENT_LEN} chars):",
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
        wiz["step"] = "confirm"
        text, markup = _format_daily_confirm_step(group_display, wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "review":
        wiz["step"] = "confirm"
        text, markup = _format_daily_confirm_step(group_display, wiz)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "preview":
        top_n = int(wiz["top_n"])  # type: ignore[arg-type]
        gift_label = str(wiz["gift_label"])[:64]
        end_dt = datetime.now(timezone.utc) + timedelta(seconds=DAILY_RACE_DURATION_SEC)
        prize_txt = f"{html.escape(gift_label)} × Top {top_n} Chatter" + (
            "s" if top_n != 1 else ""
        )
        await callback.message.edit_text(
            f"🏁 <b>Daily Race Started! (24 Hours)</b>\n\n"
            f"🎁 <b>Prize:</b> {prize_txt}\n"
            f"⏳ <b>Ends:</b> In 24 hours ({end_dt.strftime('%b %d at %H:%M UTC')})\n\n"
            f"<i>Keep chatting to climb the leaderboard! Admins and owners are excluded.</i>",
            reply_markup=InlineKeyboardMarkup(
                inline_keyboard=[
                    [
                        InlineKeyboardButton(
                            text="🚀 Start 1-Day Race (Free)",
                            callback_data=f"sd:confirm:{group_id}",
                        )
                    ],
                    [
                        InlineKeyboardButton(
                            text="« Back to Review",
                            callback_data=f"sd:review:{group_id}",
                        ),
                        InlineKeyboardButton(text="Cancel", callback_data="sd:cancel"),
                    ],
                ]
            ),
        )
        await callback.answer("Preview — this is how your race announcement will look!")
        return

    if action == "confirm":
        top_n = int(wiz["top_n"])  # type: ignore[arg-type]
        now_utc = datetime.now(timezone.utc)
        end_dt = now_utc + timedelta(seconds=DAILY_RACE_DURATION_SEC)
        cfg.daily_giveaway_enabled = True
        cfg.daily_top_n = top_n
        cfg.daily_gift_label = str(wiz["gift_label"])[:64]
        cfg.daily_gift_cost = 0
        cfg.daily_gift_id = None
        cfg.daily_gift_comment = str(wiz.get("comment") or "")[:MAX_GIFT_COMMENT_LEN]
        cfg.daily_last_payout_day = make_race_marker(now_utc)
        await session.flush()
        DAILY_WIZARD.pop(user_id, None)
        USER_FLOW_MESSAGES.pop(user_id, None)

        pin_note = ""
        try:
            prize_txt = f"{html.escape(cfg.daily_gift_label)} × Top {cfg.daily_top_n} Chatter" + (
                "s" if cfg.daily_top_n != 1 else ""
            )
            announce = await callback.bot.send_message(
                chat_id=group_id,
                text=(
                    f"🏁 <b>Daily Race Started! (24 Hours)</b>\n\n"
                    f"🎁 <b>Prize:</b> {prize_txt}\n"
                    f"⏳ <b>Ends:</b> In 24 hours ({end_dt.strftime('%b %d at %H:%M UTC')})\n\n"
                    f"<i>Keep chatting to climb the leaderboard! Admins and owners are excluded.</i>"
                ),
            )
            try:
                await callback.bot.pin_chat_message(
                    chat_id=group_id,
                    message_id=announce.message_id,
                    disable_notification=True,
                )
                pin_note = "\n📌 <i>Announcement posted and pinned in the group.</i>"
            except TelegramAPIError as pin_exc:
                logger.warning("Could not pin daily race announcement in %s: %s", group_id, pin_exc)
                pin_note = "\n📌 <i>Announcement posted in the group (grant Pin Messages permission to auto-pin).</i>"
        except TelegramAPIError as send_exc:
            logger.warning("Could not post daily race announcement in %s: %s", group_id, send_exc)

        text = await _format_vault_text(callback.bot, session, group_id)
        await callback.message.edit_text(
            f"🚀 <b>24-Hour Daily Race Launched!</b>\n"
            f"It will run for <b>24 hours</b> from now (ends {end_dt.strftime('%b %d at %H:%M UTC')}), announce winners automatically, and <b>stop</b> until you run /daily again.{pin_note}\n\n{text}",
            reply_markup=_vault_keyboard(group_id),
        )
        await callback.answer("24-hour daily race active!")


@router.callback_query(F.data.startswith("vault:"))
async def cb_vault_action(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Manage daily race in bot DM.", show_alert=True)
        return
    parts = callback.data.split(":")
    if len(parts) < 3 or not parts[2].lstrip("-").isdigit():
        await callback.answer("Invalid daily race action.", show_alert=True)
        return
    action = parts[1]
    group_id = int(parts[2])
    if not await is_group_owner(callback.bot, group_id, callback.from_user.id):
        await callback.answer("Only the group owner can manage this race.", show_alert=True)
        return
    OWNER_SELECTED_GROUP[callback.from_user.id] = group_id
    pair = await _refresh_group_record(callback.bot, session, group_id)
    group = pair[0] if pair else None
    group_display = _format_group_display(group)
    plain_group_name = f"@{group.username}" if group and group.username else (group.title if group else f"Group {group_id}")

    repo = GuardianRepository(session)
    cfg = pair[1] if pair else await repo.get_or_create_group_settings(group_id, "Group")

    if action == "payout":
        if not cfg.daily_giveaway_enabled:
            await callback.answer(
                f"No active 1-day race for {plain_group_name}.",
                show_alert=True,
            )
            return
        marker = cfg.daily_last_payout_day or ""
        if marker.startswith("t:"):
            payout_key = marker
        elif marker.startswith("r:") and len(marker) > 2:
            payout_key = marker[2:]
        else:
            payout_key = utc_day_key()
        result = await deliver_daily_payout(
            callback.bot,
            session,
            cfg,
            payout_key,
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
        await callback.answer("Race ended.")
        return
    await callback.answer()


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


@router.message(F.chat.type == "private", F.forward_origin)
async def handle_private_wizard_forwarded(message: Message, session: AsyncSession) -> None:
    if not message.from_user or not message.forward_origin:
        return
    if AIRDROP_POST_WIZARD.get(message.from_user.id):
        await handle_private_wizard_text(message, session)
        return
    wiz_ad_fwd = AIRDROP_WIZARD.get(message.from_user.id)
    if wiz_ad_fwd and wiz_ad_fwd.get("step") in {"required_chat", "extra_required_chat", "bonus_channel"}:
        await handle_private_wizard_text(message, session)
        return


@router.message(F.chat.type == "private", F.photo)
async def handle_private_wizard_photo(message: Message) -> None:
    if not message.from_user or not message.photo:
        return
    user_id = message.from_user.id
    wiz_ad = AIRDROP_WIZARD.get(user_id)
    if not wiz_ad or str(wiz_ad.get("step")) != "banner":
        return
    wiz_ad["banner_file_id"] = message.photo[-1].file_id
    wiz_ad["step"] = "ready"
    text, markup = _airdrop_payment_prompt(wiz_ad, user_id=user_id)
    await _reply_tracked(message, f"✅ Banner saved!\n\n{text}", reply_markup=markup)


@router.message(F.chat.type == "private", F.text, ~F.text.startswith("/"))
async def handle_private_wizard_text(message: Message, session: AsyncSession) -> None:
    if not message.from_user:
        return
    user_id = message.from_user.id

    # 0. /airdrop Post to Channel target input (accepts 1 or up to 5 channels/groups, forwarded post, @username, or -100... ID)
    pending_drop_code = AIRDROP_POST_WIZARD.get(user_id)
    if pending_drop_code:
        target_refs = _extract_chat_refs_from_message(message)
        if not target_refs:
            await _reply_tracked(
                message,
                "Please send 1 or more channel/group <code>@username</code>s (space or new-line separated), "
                "chat IDs (like <code>-100...</code>), or <b>forward</b> any post from a channel. (Or type /cancel)",
            )
            return

        repo = GuardianRepository(session)
        drop = await repo.get_gift_airdrop_by_code(pending_drop_code)
        if drop is None or drop.creator_id != user_id:
            AIRDROP_POST_WIZARD.pop(user_id, None)
            await message.reply("⚠️ That giveaway could not be found.")
            return
        if not drop.is_active:
            AIRDROP_POST_WIZARD.pop(user_id, None)
            await message.reply("🏁 That giveaway has already ended and can no longer be posted.")
            return

        existing_posts = await repo.list_airdrop_post_targets(drop.id)
        posted_ids = {cid for cid, _, _ in existing_posts}
        if len(posted_ids) >= MAX_AIRDROP_POST_TARGETS:
            AIRDROP_POST_WIZARD.pop(user_id, None)
            await message.reply(
                f"⚠️ Maximum of <b>{MAX_AIRDROP_POST_TARGETS}</b> channels/groups already posted for this giveaway."
            )
            return

        claims = await repo.list_airdrop_claims(drop.id)
        bot_username = await _get_bot_username(message.bot)
        text, markup = _build_airdrop_card(drop, claims, bot_username=bot_username)

        posted_labels: list[str] = []
        skipped_notes: list[str] = []
        auto_locked_note = ""
        should_broadcast = False

        for target_ref in target_refs:
            if len(posted_ids) >= MAX_AIRDROP_POST_TARGETS:
                skipped_notes.append(f"Skipped {html.escape(str(target_ref))} (limit {MAX_AIRDROP_POST_TARGETS}/{MAX_AIRDROP_POST_TARGETS} reached).")
                break

            chat_id_ok, _, _, err_html = await _resolve_required_chat(
                message.bot, target_ref, host_user_id=user_id
            )
            if err_html or chat_id_ok is None:
                skipped_notes.append(err_html or f"⚠️ Could not verify admin access for {html.escape(str(target_ref))}.")
                continue
            if chat_id_ok in posted_ids:
                skipped_notes.append(f"📌 Already posted in {html.escape(str(target_ref))}.")
                continue

            chat = await message.bot.get_chat(chat_id_ok)
            try:
                posted = await _send_airdrop_card_message(
                    message.bot,
                    chat.id,
                    drop,
                    text,
                    markup,
                )
            except TelegramAPIError as exc:
                skipped_notes.append(
                    f"⚠️ Could not post in <b>{html.escape(chat.title or str(target_ref))}</b> "
                    f"({html.escape(str(exc)[:100])}). Check <b>Post Messages</b> permission."
                )
                continue

            posted_ids.add(posted.chat.id)
            await repo.upsert_airdrop_post_target(
                drop.id,
                posted.chat.id,
                posted.message_id,
                title=chat.title or chat.username,
            )
            if drop.card_chat_id is None or drop.card_chat_id == drop.creator_id:
                await repo.set_airdrop_card_target(
                    drop.id,
                    card_chat_id=posted.chat.id,
                    card_message_id=posted.message_id,
                )
                drop.card_chat_id = posted.chat.id
                drop.card_message_id = posted.message_id

            if drop.required_chat_id is None:
                req_id, req_title, req_url = await _chat_info_to_required_meta(message.bot, chat)
                await repo.set_airdrop_required_chat(
                    drop.id,
                    required_chat_id=req_id,
                    required_chat_title=req_title,
                    required_chat_url=req_url,
                )
                drop.required_chat_id = req_id
                drop.required_chat_title = req_title
                drop.required_chat_url = req_url
                should_broadcast = True
                auto_locked_note = (
                    f"\n🔒 <b>Member Gate Locked:</b> Only members of <b>{html.escape(req_title)}</b> can win."
                )

            ch_name = f"@{html.escape(chat.username)}" if getattr(chat, "username", None) else html.escape(chat.title or "channel")
            posted_labels.append(f"<b>{ch_name}</b>")

        _AIRDROP_LAST_CARD_REFRESH[drop.code] = time.monotonic()
        _AIRDROP_LAST_RENDERED[drop.code] = text
        await session.commit()
        if should_broadcast or not drop.broadcast_sent:
            _spawn_airdrop_broadcast(message.bot, drop.id)

        if not posted_labels:
            await _reply_tracked(message, "\n".join(skipped_notes) or "⚠️ Could not post to any target.")
            return

        dur_label = _format_duration_label(drop.duration_sec)
        count_now = len(posted_ids)
        owned_groups = await _get_owned_groups(message.bot, session, user_id)
        if count_now >= MAX_AIRDROP_POST_TARGETS:
            AIRDROP_POST_WIZARD.pop(user_id, None)
            extra_hint = f"\n<i>Reached {MAX_AIRDROP_POST_TARGETS}/{MAX_AIRDROP_POST_TARGETS} posted channels/groups.</i>"
            reply_kb = None
        else:
            extra_hint = f"\n\n<i>Send another channel/group (or tap below) — <b>{count_now}/{MAX_AIRDROP_POST_TARGETS}</b> posted. Type /cancel when done.</i>"
            reply_kb = _build_airdrop_post_markup(drop.code, owned_groups, posted_ids)

        skip_block = ("\n\n" + "\n".join(skipped_notes)) if skipped_notes else ""
        await message.reply(
            f"✅ Posted the <b>Giveaway</b> card for <b>{html.escape(drop.gift_label)}</b> in "
            f"{', '.join(posted_labels)}! (<b>{count_now}/{MAX_AIRDROP_POST_TARGETS}</b>){auto_locked_note}{skip_block}\n"
            f"<i>All posted cards sync live entries &amp; countdown ({dur_label}) and update with winners automatically.</i>{extra_hint}",
            reply_markup=reply_kb,
        )
        return

    # 0b. /airdrop required_chat step accepts forwarded channel/group post or 1–5 handles at once
    wiz_ad_pre = AIRDROP_WIZARD.get(user_id)
    if wiz_ad_pre and str(wiz_ad_pre.get("step")) == "required_chat":
        if message.text and message.text.strip().lower() in {"skip", "none", "no"}:
            await _reply_tracked(
                message,
                "⚠️ A target channel or group is required. Send a chat where <b>you are an admin/owner</b> "
                "and <b>I am added</b> (<code>@username</code>, <code>t.me/</code> link, ID, or forwarded post).",
            )
            return
        req_refs = _extract_chat_refs_from_message(message)
        if not req_refs:
            await _reply_tracked(
                message,
                "Please send a channel/group <code>@username</code>, public <code>t.me/</code> link, "
                "chat ID (like <code>-100...</code>), or <b>forward</b> a message from that channel/group.\n"
                "<i>You must be an admin/owner there and I must be added!</i>",
            )
            return

        req_id, req_title, req_url, err_html = await _resolve_required_chat(
            message.bot, req_refs[0], host_user_id=user_id
        )
        if err_html or req_id is None:
            await _reply_tracked(message, err_html or "⚠️ Could not access that channel/group.")
            return
        wiz_ad_pre["required_chat_id"] = req_id
        wiz_ad_pre["required_chat_title"] = req_title
        wiz_ad_pre["required_chat_url"] = req_url

        extras: list[dict[str, object]] = []
        extra_errs: list[str] = []
        for extra_ref in req_refs[1 : 1 + MAX_EXTRA_JOIN_CHATS]:
            ex_id, ex_title, ex_url, ex_err = await _resolve_extra_join_chat(message.bot, extra_ref)
            if ex_err or ex_id is None:
                extra_errs.append(ex_err or f"⚠️ Could not access {html.escape(str(extra_ref))}.")
                continue
            if ex_id == req_id or any(int(x["id"]) == ex_id for x in extras):
                continue
            extras.append({"id": ex_id, "title": ex_title, "url": ex_url})
        wiz_ad_pre["extra_required_chats"] = extras
        req_ids = {int(req_id)} | {int(x["id"]) for x in extras}
        wiz_ad_pre["bonus_channels"] = _filter_bonus_channels(
            _parse_bonus_channels(wiz_ad_pre.get("bonus_channels")),
            req_ids,
        )
        wiz_ad_pre["step"] = "ready"
        text, markup = _airdrop_payment_prompt(wiz_ad_pre, user_id=user_id)
        prefix = ("\n".join(extra_errs) + "\n\n") if extra_errs else ""
        await _reply_tracked(message, f"{prefix}{text}", reply_markup=markup)
        return

    # 0c. /airdrop extra_required_chat step (2nd to 5th join requirements — 1 or multiple at once)
    if wiz_ad_pre and str(wiz_ad_pre.get("step")) == "extra_required_chat":
        req_refs = _extract_chat_refs_from_message(message)
        if not req_refs:
            await _reply_tracked(
                message,
                "Please send 1 or more extra channel/group <code>@username</code>s, public <code>t.me/</code> links, "
                "chat IDs (<code>-100...</code>), or <b>forward</b> a message from it.",
            )
            return

        extras = _parse_extra_required_chats(wiz_ad_pre.get("extra_required_chats"))
        primary_id = int(wiz_ad_pre["required_chat_id"]) if wiz_ad_pre.get("required_chat_id") is not None else None
        if len(extras) >= MAX_EXTRA_JOIN_CHATS:
            await _reply_tracked(message, f"⚠️ Maximum of {1 + MAX_EXTRA_JOIN_CHATS} required channels/groups reached.")
            return

        added_any = False
        notes: list[str] = []
        for req_ref in req_refs:
            if len(extras) >= MAX_EXTRA_JOIN_CHATS:
                notes.append(f"📌 Limit of {1 + MAX_EXTRA_JOIN_CHATS} required channels/groups reached.")
                break
            req_id, req_title, req_url, err_html = await _resolve_extra_join_chat(message.bot, req_ref)
            if err_html or req_id is None:
                notes.append(err_html or f"⚠️ Could not access {html.escape(str(req_ref))}.")
                continue
            if req_id == primary_id or any(int(x["id"]) == req_id for x in extras):
                notes.append(f"📌 {html.escape(req_title or str(req_ref))} is already added.")
                continue
            extras.append({"id": req_id, "title": req_title, "url": req_url})
            added_any = True

        if not added_any:
            await _reply_tracked(message, "\n".join(notes) or "⚠️ Could not add those channels/groups.")
            return

        wiz_ad_pre["extra_required_chats"] = extras
        req_ids = ({primary_id} if primary_id is not None else set()) | {int(x["id"]) for x in extras}
        wiz_ad_pre["bonus_channels"] = _filter_bonus_channels(
            _parse_bonus_channels(wiz_ad_pre.get("bonus_channels")),
            req_ids,
        )
        wiz_ad_pre["step"] = "ready"
        text, markup = _airdrop_payment_prompt(wiz_ad_pre, user_id=user_id)
        prefix = ("\n".join(notes) + "\n\n") if notes else ""
        await _reply_tracked(message, f"{prefix}{text}", reply_markup=markup)
        return

    # 0d. /airdrop bonus_channel step (up to 2 optional channels granting +1 bonus entry each)
    if wiz_ad_pre and str(wiz_ad_pre.get("step")) == "bonus_channel":
        req_refs = _extract_chat_refs_from_message(message)
        if not req_refs:
            await _reply_tracked(
                message,
                "Please send 1 or 2 channel/group <code>@username</code>s, public <code>t.me/</code> links, "
                "chat IDs (<code>-100...</code>), or <b>forward</b> a message from the bonus channel.",
            )
            return

        bchans = _parse_bonus_channels(wiz_ad_pre.get("bonus_channels"))
        primary_id = int(wiz_ad_pre["required_chat_id"]) if wiz_ad_pre.get("required_chat_id") is not None else None
        extras = _parse_extra_required_chats(wiz_ad_pre.get("extra_required_chats"))
        req_ids = ({primary_id} if primary_id is not None else set()) | {int(x["id"]) for x in extras}
        if len(bchans) >= MAX_BONUS_CHANNELS:
            await _reply_tracked(message, f"⚠️ Maximum of {MAX_BONUS_CHANNELS} bonus channels reached.")
            return

        added_any = False
        notes = []
        for req_ref in req_refs:
            if len(bchans) >= MAX_BONUS_CHANNELS:
                notes.append(f"📌 Limit of {MAX_BONUS_CHANNELS} bonus channels reached.")
                break
            ch_id, ch_title, ch_url, err_html = await _resolve_extra_join_chat(message.bot, req_ref)
            if err_html or ch_id is None:
                notes.append(err_html or f"⚠️ Could not access {html.escape(str(req_ref))}.")
                continue
            if ch_id in req_ids:
                notes.append(f"📌 {html.escape(ch_title or str(req_ref))} is already a required Must-Join gate.")
                continue
            if any(int(x["id"]) == ch_id for x in bchans):
                notes.append(f"📌 {html.escape(ch_title or str(req_ref))} is already added as a bonus channel.")
                continue
            bchans.append({"id": ch_id, "title": ch_title, "url": ch_url})
            added_any = True

        if not added_any:
            await _reply_tracked(message, "\n".join(notes) or "⚠️ Could not add those bonus channels.")
            return

        wiz_ad_pre["bonus_channels"] = bchans
        wiz_ad_pre["step"] = "ready"
        text, markup = _airdrop_payment_prompt(wiz_ad_pre, user_id=user_id)
        prefix = ("\n".join(notes) + "\n\n") if notes else ""
        await _reply_tracked(message, f"{prefix}{text}", reply_markup=markup)
        return

    if not message.text:
        return
    raw = message.text.strip()

    # 1b. /airdrop wizard (Timed Raffle Giveaway — 100% Free)
    wiz_ad = AIRDROP_WIZARD.get(user_id)
    if wiz_ad:
        ad_step = str(wiz_ad.get("step"))
        if ad_step == "slots":
            if not raw.isdigit() or int(raw) < 1 or int(raw) > MAX_SENDGIFT_RECIPIENTS:
                await _reply_tracked(message, f"Enter a number between 1 and {MAX_SENDGIFT_RECIPIENTS}.")
                return
            wiz_ad["total_slots"] = int(raw)
            wiz_ad["step"] = "duration"
            await _reply_tracked(
                message,
                f"⏳ <b>Giveaway — Step 2/6: Duration</b>\n"
                f"• <b>Winners:</b> <b>{wiz_ad['total_slots']}</b> random lucky winner(s)\n\n"
                f"Pick a duration below or tap <b>⏱ Custom Time</b> (e.g. <code>30s</code>, <code>20m</code>, <code>2h</code>, <code>1d</code>):",
                reply_markup=_airdrop_duration_keyboard(),
            )
            return

        if ad_step in {"duration", "dur_custom"}:
            parsed_sec = _parse_airdrop_duration(raw)
            if parsed_sec is None:
                await _reply_tracked(
                    message,
                    "⚠️ Enter a valid duration between <b>30s</b> and <b>7d</b> "
                    "(e.g. <code>45s</code>, <code>15m</code>, <code>2h</code>, <code>1d</code>, or plain minutes like <code>20</code>).",
                )
                return
            wiz_ad["duration_sec"] = parsed_sec
            wiz_ad["step"] = "gift"
            await _reply_tracked(
                message,
                f"🎁 <b>Giveaway — Step 3/6: Choose Prize</b>\n"
                f"• <b>Winners:</b> <b>{wiz_ad['total_slots']}</b> · <b>Duration:</b> <b>{_format_duration_label(parsed_sec)}</b>\n\n"
                f"Pick a prize below, tap <b>✍️ Custom Prize</b>, or type any prize name (100% free):",
                reply_markup=_airdrop_gift_keyboard(),
            )
            return

        if ad_step in {"gift", "custom_prize"}:
            prize_txt = raw.strip()[:64]
            if not prize_txt:
                await _reply_tracked(message, "⚠️ Please enter a prize name (e.g. <code>100 Stars</code>, <code>50 USDT</code>, or <code>Nitro 1 Month</code>).")
                return
            wiz_ad["gift_label"] = prize_txt
            wiz_ad["gift_cost"] = 0
            wiz_ad["gift_id"] = None
            wiz_ad["is_custom_prize"] = True
            wiz_ad["step"] = "host"
            text, markup = _airdrop_host_prompt(wiz_ad, fallback_user=message.from_user)
            await _reply_tracked(message, text, reply_markup=markup)
            return

        if ad_step == "host":
            wiz_ad["host_name"] = raw[:64]
            wiz_ad["step"] = "comment"
            text, markup = _airdrop_comment_prompt(wiz_ad)
            await _reply_tracked(message, text, reply_markup=markup)
            return

        if ad_step == "comment_text":
            wiz_ad["comment"] = (
                "" if raw.lower() in {"none", "no", "-"} else raw[:MAX_GIFT_COMMENT_LEN]
            )
            wiz_ad["step"] = "required_chat"
            text, markup = _airdrop_required_chat_prompt(wiz_ad)
            await _reply_tracked(message, text, reply_markup=markup)
            return

        if ad_step == "banner":
            if raw.lower() in {"skip", "none", "no", "no need", "-"}:
                wiz_ad["banner_file_id"] = None
                wiz_ad["step"] = "ready"
                text, markup = _airdrop_payment_prompt(wiz_ad, user_id=user_id)
                await _reply_tracked(message, text, reply_markup=markup)
                return
            await _reply_tracked(
                message,
                "⚠️ Please send a <b>photo</b> to use as the giveaway banner, or tap <b>No Banner / Not Needed</b>.",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="No Banner / Not Needed", callback_data="ad:banner:skip")],
                        [InlineKeyboardButton(text="« Back to Review", callback_data="ad:step_ready")],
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
            f"🎁 <b>Step 2/4 — Select Prize</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{top_n}</b> chatters\n\n"
            f"Pick a prize below or type any custom prize text (100% free):",
            reply_markup=_daily_prize_keyboard(group_id),
        )
        return

    if step in {"gift", "gift_custom"}:
        prize_label = raw.strip()[:64]
        if not prize_label:
            await _reply_tracked(message, "Enter a prize name (e.g. <code>500 Stars</code>, <code>5 TON</code>).")
            return
        wiz["gift_label"] = prize_label
        wiz["step"] = "comment"
        await _reply_tracked(
            message,
            f"💬 <b>Step 3/4 — Winner Note</b> ({group_display})\n"
            f"<b>Winners:</b> Top <b>{wiz['top_n']}</b> · <b>Prize:</b> {html.escape(prize_label)}\n\n"
            f"Would you like to include a short note in the winners announcement?",
            reply_markup=_comment_keyboard(group_id),
        )
        return

    if step == "comment_text":
        wiz["comment"] = (
            "" if raw.lower() in {"none", "no", "-"} else raw[:MAX_GIFT_COMMENT_LEN]
        )
        wiz["step"] = "confirm"
        text, markup = _format_daily_confirm_step(group_display, wiz)
        await _reply_tracked(message, text, reply_markup=markup)


# ---------------------------------------------------------------------------
# /airdrop — Timed Raffle Star Gift Airdrops (2, 5, 10, 15 min)
# Users enter via DM (1 entry per account) with optional Must-Join channel/group
# verification. When the timer expires, pure cryptographic randomness picks N
# winners, delivers gifts (auto-rerolling delivery failures), posts results, and
# DMs every entrant (winners + "try again next time" for non-winners).
# ---------------------------------------------------------------------------


def _default_user_host_name(user) -> str:
    if user is None:
        return "Community Host"
    username = getattr(user, "username", None)
    if username:
        return f"@{str(username).strip()[:62]}"
    first = (getattr(user, "first_name", None) or "").strip()
    if first:
        return first[:64]
    uid = getattr(user, "id", None)
    return f"User {uid}" if uid else "Community Host"


def _airdrop_default_state(host_name: str | None = None) -> dict[str, object]:
    return {
        "step": "slots",
        "total_slots": 10,
        "duration_sec": 300,
        "gift_label": "⭐ 250 Stars",
        "gift_cost": 0,
        "gift_id": None,
        "is_custom_prize": True,
        "banner_file_id": None,
        "host_name": (host_name or "").strip()[:64],
        "comment": "",
        "required_chat_id": None,
        "required_chat_title": None,
        "required_chat_url": None,
        "extra_required_chats": [],
        "bonus_channels": [],
        "min_messages": 0,
        "msg_bonus_per": 0,
        "msg_bonus_max": 0,
        "ref_bonus_max": 0,
    }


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


def _airdrop_duration_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="2 min", callback_data="ad:dur:120"),
                InlineKeyboardButton(text="5 min", callback_data="ad:dur:300"),
            ],
            [
                InlineKeyboardButton(text="10 min", callback_data="ad:dur:600"),
                InlineKeyboardButton(text="15 min", callback_data="ad:dur:900"),
            ],
            [
                InlineKeyboardButton(text="⏱ Custom Time", callback_data="ad:dur:custom"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="ad:step_slots"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )


def _airdrop_gift_keyboard() -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = []
    for i in range(0, len(DAILY_PRIZE_PRESETS), 2):
        rows.append(
            [
                InlineKeyboardButton(text=label, callback_data=f"ad:gift:{key}")
                for key, label in DAILY_PRIZE_PRESETS[i : i + 2]
            ]
        )
    rows.append(
        [
            InlineKeyboardButton(
                text="✍️ Custom Prize",
                callback_data="ad:gift:custom",
            )
        ]
    )
    rows.append(
        [
            InlineKeyboardButton(text="« Back", callback_data="ad:step_dur"),
            InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _airdrop_host_prompt(
    wiz: dict[str, object], fallback_user=None
) -> tuple[str, InlineKeyboardMarkup]:
    slots = int(wiz.get("total_slots", 5))
    dur_label = _format_duration_label(int(wiz.get("duration_sec", 300)))
    gift_label = html.escape(str(wiz.get("gift_label", "⭐ 250 Stars")))
    cur_host = str(wiz.get("host_name") or "").strip() or _default_user_host_name(fallback_user)
    wiz["host_name"] = cur_host[:64]
    text = (
        f"👤 <b>Giveaway — Step 4/6: Host Name</b>\n"
        f"• <b>Winners:</b> {slots} random · <b>Duration:</b> {dur_label} · <b>Prize:</b> {gift_label}\n"
        f"• <b>Current Host:</b> <code>{html.escape(cur_host[:64])}</code>\n\n"
        f"Tap below to keep this host name, or type any custom host name / brand to show on the giveaway card:"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text=f"✅ Use {cur_host[:28]}",
                    callback_data="ad:host:keep",
                )
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="ad:step_gift"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )
    return text, markup


def _airdrop_comment_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    slots = int(wiz.get("total_slots", 5))
    dur_label = _format_duration_label(int(wiz.get("duration_sec", 300)))
    gift_label = html.escape(str(wiz.get("gift_label", "⭐ 250 Stars")))
    host_name = html.escape(str(wiz.get("host_name") or "Community Host"))
    text = (
        f"💬 <b>Giveaway — Step 5/6: Winner Note</b>\n"
        f"• <b>Winners:</b> {slots} random · <b>Duration:</b> {dur_label} · <b>Prize:</b> {gift_label}\n"
        f"• <b>Host:</b> {host_name}\n\n"
        f"Would you like to attach a short message for the winner(s)?"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="💬 Add Comment", callback_data="ad:cmt:yes"),
                InlineKeyboardButton(text="Not Required", callback_data="ad:cmt:no"),
            ],
            [
                InlineKeyboardButton(text="« Back", callback_data="ad:step_host"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )
    return text, markup


def _airdrop_required_chat_prompt(wiz: dict[str, object]) -> tuple[str, InlineKeyboardMarkup]:
    slots = int(wiz.get("total_slots", 5))
    dur_label = _format_duration_label(int(wiz.get("duration_sec", 300)))
    gift_label = html.escape(str(wiz.get("gift_label", "⭐ 250 Stars")))
    host_name = html.escape(str(wiz.get("host_name") or "Community Host"))
    text = (
        f"📌 <b>Giveaway — Step 6/6: Hosting Channel / Group</b>\n"
        f"• <b>Winners:</b> {slots} random · <b>Duration:</b> {dur_label} · <b>Prize:</b> {gift_label}\n"
        f"• <b>Host:</b> {host_name}\n\n"
        f"Choose the channel or group where you're hosting this giveaway (users must join it to enter):\n\n"
        f"Send 1 or up to <b>{1 + MAX_EXTRA_JOIN_CHATS}</b> chat <code>@username</code>s (space or new-line separated), "
        f"public <code>t.me/</code> links, chat IDs (<code>-100...</code>), "
        f"or <b>forward</b> any message from your main channel/group.\n"
        f"<i>Required: <b>you must be an admin/owner</b> in the primary chat, and <b>I must be added</b> there as an admin.</i>"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(text="« Back", callback_data="ad:step_cmt"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )
    return text, markup


def _airdrop_payment_prompt(
    wiz: dict[str, object], user_id: int | None = None
) -> tuple[str, InlineKeyboardMarkup]:
    del user_id
    slots = int(wiz.get("total_slots", 5))
    duration_sec = int(wiz.get("duration_sec", 300))
    dur_label = _format_duration_label(duration_sec)
    gift_label = html.escape(str(wiz.get("gift_label", "⭐ 250 Stars")))
    host_name = html.escape(str(wiz.get("host_name") or "Community Host"))
    comment = str(wiz.get("comment") or "").strip()
    comment_line = f"<code>{html.escape(comment)}</code>" if comment else "<i>(none)</i>"
    has_banner = bool(str(wiz.get("banner_file_id") or "").strip())
    banner_line = "✅ <b>Custom banner attached</b>" if has_banner else "<i>None (optional — no need)</i>"
    req_title = str(wiz.get("required_chat_title") or "").strip()
    extras = _parse_extra_required_chats(wiz.get("extra_required_chats"))
    total_gates = (1 if wiz.get("required_chat_id") else 0) + len(extras)
    if wiz.get("required_chat_id"):
        all_labels = [html.escape(req_title or str(wiz["required_chat_id"]))] + [
            html.escape(str(x.get("title") or x["id"])) for x in extras
        ]
        req_line = " · ".join(f"<b>{lbl}</b>" for lbl in all_labels) + f" <i>({total_gates}/{1 + MAX_EXTRA_JOIN_CHATS})</i>"
    else:
        req_line = "<i>⚠️ Required — tap Edit Gate to select your channel/group</i>"
    req_ids = (
        {int(wiz["required_chat_id"])} if wiz.get("required_chat_id") is not None else set()
    ) | {int(x["id"]) for x in extras}
    bchans = _filter_bonus_channels(_parse_bonus_channels(wiz.get("bonus_channels")), req_ids)
    if bchans:
        bchan_labels = [html.escape(str(x.get("title") or x["id"])) for x in bchans]
        bchan_line = (
            " · ".join(f"<b>+1: {lbl}</b>" for lbl in bchan_labels)
            + f" <i>({len(bchans)}/{MAX_BONUS_CHANNELS})</i>"
        )
    else:
        bchan_line = "<i>None (optional — join for +1 entry)</i>"
    ref_max = max(0, int(wiz.get("ref_bonus_max", 0) or 0))
    ref_line = (
        f"🎁 <b>+1 entry per friend invited</b> <i>(max {ref_max})</i>"
        if ref_max > 0
        else "<i>Off (tap button below to enable)</i>"
    )
    win_word = "winner" if slots == 1 else "winners"
    cost_block = (
        "• <b>Delivery:</b> <i>Host delivers prize directly</i>\n"
        "• <b>Cost:</b> <b>Free (0⭐)</b>\n\n"
    )
    preview_btn = InlineKeyboardButton(
        text="✨ Preview Giveaway",
        callback_data="ad:preview",
    )
    cta_btn = InlineKeyboardButton(
        text="🚀 Launch Free Giveaway",
        callback_data="ad:dispatch",
    )
    footer_note = (
        f"<i>Entries stay open for {dur_label}. When time runs out, I'll pick {slots} random {win_word}, "
        f"post the winners list, DM every entrant, and give you a <b>Reroll</b> button if needed.</i>"
    )
    text = (
        f"🚀 <b>Giveaway — Review &amp; Launch</b>\n\n"
        f"• <b>Host:</b> {host_name}\n"
        f"• <b>Winners:</b> <b>{slots}</b> random lucky {win_word}\n"
        f"• <b>Duration:</b> <b>{dur_label}</b>\n"
        f"• <b>Prize:</b> {gift_label}\n"
        f"• <b>Banner:</b> {banner_line}\n"
        f"• <b>Comment:</b> {comment_line}\n"
        f"• <b>Must Join:</b> {req_line}\n"
        f"• <b>Bonus Chans:</b> {bchan_line}\n"
        f"• <b>Ref Bonus:</b> {ref_line}\n"
        f"{cost_block}"
        f"{footer_note}"
    )
    addon_rows: list[list[InlineKeyboardButton]] = []
    gate_row: list[InlineKeyboardButton] = []
    if wiz.get("required_chat_id") and len(extras) < MAX_EXTRA_JOIN_CHATS:
        gate_row.append(
            InlineKeyboardButton(
                text=f"✨ Add Join Gate ({total_gates}/{1 + MAX_EXTRA_JOIN_CHATS})",
                callback_data="ad:add_gate",
            )
        )
    if extras:
        gate_row.append(
            InlineKeyboardButton(text="🗑 Clear Extra Gates", callback_data="ad:clr_gates")
        )
    if gate_row:
        addon_rows.append(gate_row)
    bchan_row: list[InlineKeyboardButton] = []
    if len(bchans) < MAX_BONUS_CHANNELS:
        bchan_row.append(
            InlineKeyboardButton(
                text=f"✨ Add Bonus Channel ({len(bchans)}/{MAX_BONUS_CHANNELS})",
                callback_data="ad:add_bchan",
            )
        )
    if bchans:
        bchan_row.append(
            InlineKeyboardButton(text="🗑 Clear Bonus Channels", callback_data="ad:clr_bchans")
        )
    if bchan_row:
        addon_rows.append(bchan_row)
    banner_row: list[InlineKeyboardButton] = [
        InlineKeyboardButton(
            text="🔄 Change Banner" if has_banner else "✨ Add Banner",
            callback_data="ad:step_banner",
        )
    ]
    if has_banner:
        banner_row.append(
            InlineKeyboardButton(text="🗑 No Banner", callback_data="ad:clr_banner")
        )
    addon_rows.append(banner_row)
    addon_rows.append(
        [
            InlineKeyboardButton(
                text=(
                    f"🎁 Ref Bonus: +1 (max {ref_max})"
                    if ref_max > 0
                    else "🎁 Ref Bonus: Off"
                ),
                callback_data="ad:ref_toggle",
            )
        ]
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [preview_btn],
            [cta_btn],
            *addon_rows,
            [
                InlineKeyboardButton(text="✍️ Edit Host", callback_data="ad:step_host"),
                InlineKeyboardButton(text="« Edit Gate", callback_data="ad:step_req"),
            ],
            [
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )
    return text, markup


def _build_airdrop_preview_drop(wiz: dict[str, object], user) -> SimpleNamespace:
    slots = max(1, min(MAX_SENDGIFT_RECIPIENTS, int(wiz.get("total_slots", 10))))
    duration_sec = max(
        MIN_AIRDROP_DURATION_SEC,
        min(MAX_AIRDROP_DURATION_SEC, int(wiz.get("duration_sec", 300))),
    )
    extras = _parse_extra_required_chats(wiz.get("extra_required_chats"))
    extra_json = json.dumps(extras, ensure_ascii=False) if extras else None
    req_ids = (
        {int(wiz["required_chat_id"])} if wiz.get("required_chat_id") is not None else set()
    ) | {int(x["id"]) for x in extras}
    bchans = _filter_bonus_channels(_parse_bonus_channels(wiz.get("bonus_channels")), req_ids)
    bchans_json = json.dumps(bchans, ensure_ascii=False) if bchans else None
    host_name = str(wiz.get("host_name") or _default_user_host_name(user)).strip()[:64] or None
    banner_id = str(wiz.get("banner_file_id") or "").strip() or None
    return SimpleNamespace(
        code="PREVIEW",
        creator_id=getattr(user, "id", 0),
        creator_username=getattr(user, "username", None),
        host_name=host_name,
        gift_label=str(wiz.get("gift_label", "⭐ 250 Stars")),
        total_slots=slots,
        claimed_slots=0,
        duration_sec=duration_sec,
        ends_at=datetime.now(timezone.utc) + timedelta(seconds=duration_sec),
        required_chat_id=wiz.get("required_chat_id"),
        required_chat_title=wiz.get("required_chat_title"),
        required_chat_url=wiz.get("required_chat_url"),
        extra_required_chats=extra_json,
        bonus_channels=bchans_json,
        min_messages=max(0, int(wiz.get("min_messages", 0) or 0)),
        msg_bonus_per=max(0, int(wiz.get("msg_bonus_per", 0) or 0)),
        msg_bonus_max=max(0, min(5, int(wiz.get("msg_bonus_max", 0) or 0))),
        ref_bonus_max=max(0, min(50, int(wiz.get("ref_bonus_max", 0) or 0))),
        banner_file_id=banner_id,
        is_active=True,
    )


def _build_airdrop_preview_markup() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="🎉 Enter the Giveaway",
                    callback_data="ad:preview_entry",
                )
            ],
            [
                InlineKeyboardButton(
                    text="🚀 Launch Free Giveaway",
                    callback_data="ad:dispatch",
                )
            ],
            [
                InlineKeyboardButton(text="« Back to Review", callback_data="ad:step_ready"),
                InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
            ],
        ]
    )


async def _edit_or_replace_wizard_msg(
    callback: CallbackQuery,
    user_id: int,
    text: str,
    reply_markup: InlineKeyboardMarkup | None,
) -> None:
    if not callback.message:
        return
    if getattr(callback.message, "photo", None):
        with suppress(TelegramAPIError):
            await callback.message.delete()
        sent = await callback.bot.send_message(
            chat_id=callback.message.chat.id,
            text=text,
            reply_markup=reply_markup,
            link_preview_options=_NO_LINK_PREVIEW,
        )
        _track_msg(user_id, sent.message_id)
        return
    await callback.message.edit_text(
        text,
        reply_markup=reply_markup,
        link_preview_options=_NO_LINK_PREVIEW,
    )


async def _resolve_extra_join_chat(
    bot: Bot, ref: int | str
) -> tuple[int | None, str | None, str | None, str | None]:
    """Validates an extra Must-Join channel/group (bot must be able to verify membership)."""
    try:
        chat = await bot.get_chat(ref)
    except TelegramAPIError as exc:
        return (
            None,
            None,
            None,
            f"⚠️ I can't access that channel/group ({html.escape(str(exc)[:100])}). Make sure I'm added there!",
        )
    if chat.type not in {"channel", "group", "supergroup"}:
        return None, None, None, "⚠️ Only channels, groups, or supergroups can be added as join requirements."
    try:
        me = await bot.get_me()
        bot_member = await bot.get_chat_member(chat.id, me.id)
        if getattr(bot_member, "status", None) in {"left", "kicked"}:
            return None, None, None, "⚠️ Please add me to that channel/group first so I can verify joins."
        if chat.type == "channel" and getattr(bot_member, "status", None) not in {"administrator", "creator"}:
            return None, None, None, "⚠️ For a channel join requirement, make me an <b>admin</b> there first."
    except TelegramAPIError:
        return None, None, None, "⚠️ Add me to that channel/group (as admin for channels) so I can verify member joins."
    cid, title, url = await _chat_info_to_required_meta(bot, chat)
    return cid, title, url, None


async def _chat_info_to_required_meta(bot: Bot, chat) -> tuple[int, str, str | None]:
    chat_id = int(chat.id)
    username = getattr(chat, "username", None)
    title = (getattr(chat, "title", None) or (f"@{username}" if username else f"Chat {chat_id}"))[:255]
    if username:
        return chat_id, title, f"https://t.me/{username}"
    invite_link = getattr(chat, "invite_link", None)
    if not invite_link:
        try:
            invite_link = await bot.export_chat_invite_link(chat_id)
        except TelegramAPIError:
            invite_link = None
    return chat_id, title, invite_link


async def _resolve_required_chat(
    bot: Bot,
    ref: int | str,
    *,
    host_user_id: int | None = None,
) -> tuple[int | None, str | None, str | None, str | None]:
    try:
        chat = await bot.get_chat(ref)
    except TelegramAPIError as exc:
        return (
            None,
            None,
            None,
            f"⚠️ Could not find that channel or group ({html.escape(str(exc)[:100])}). "
            "Make sure I'm added there first!",
        )
    chat_type = getattr(chat, "type", None)
    if chat_type not in {"channel", "supergroup", "group"}:
        return (
            None,
            None,
            None,
            "⚠️ Please pick a Telegram <b>channel</b> or <b>group</b> (not a private user chat).",
        )
    chat_label = html.escape(getattr(chat, "title", None) or str(ref))
    try:
        me = await bot.get_me()
        bot_member = await bot.get_chat_member(chat.id, me.id)
        bot_status = getattr(bot_member, "status", None)
        if bot_status in {"left", "kicked"}:
            return (
                None,
                None,
                None,
                f"⚠️ I need to be added in <b>{chat_label}</b> before you can host a giveaway there!",
            )
        if bot_status not in {"creator", "administrator"}:
            return (
                None,
                None,
                None,
                f"⚠️ Please make me an <b>admin</b> in <b>{chat_label}</b> so I can post and verify members!",
            )
    except TelegramAPIError as exc:
        return (
            None,
            None,
            None,
            f"⚠️ Please add me as an admin in <b>{chat_label}</b> "
            f"first so I can check membership ({html.escape(str(exc)[:90])}).",
        )
    if host_user_id is not None:
        try:
            host_member = await bot.get_chat_member(chat.id, host_user_id)
            if getattr(host_member, "status", None) not in {"creator", "administrator"}:
                return (
                    None,
                    None,
                    None,
                    f"🚫 You can only host a giveaway in <b>{chat_label}</b> if "
                    "<b>you are an admin or owner</b> there.",
                )
        except TelegramAPIError as exc:
            return (
                None,
                None,
                None,
                f"⚠️ Could not verify that you're an admin in <b>{chat_label}</b> "
                f"({html.escape(str(exc)[:90])}). Make sure I'm an admin there first!",
            )
    chat_id, title, url = await _chat_info_to_required_meta(bot, chat)
    return chat_id, title, url, None


async def _check_user_joined_chat(
    bot: Bot, required_chat_id: int, user_id: int
) -> bool:
    try:
        member = await bot.get_chat_member(required_chat_id, user_id)
    except TelegramAPIError as exc:
        logger.warning(
            "Membership check failed for chat=%s user=%s: %s",
            required_chat_id,
            user_id,
            exc,
        )
        return False
    status = getattr(member, "status", None)
    if status in {"creator", "administrator", "member"}:
        return True
    if status == "restricted":
        return bool(getattr(member, "is_member", False))
    return False


_DEFAULT_GIVEAWAYS_BROADCAST_ID = -1006063623344
_DEFAULT_GIVEAWAYS_BROADCAST_USERNAME = "@Giveawaysbroadcast"
# In-memory guard to prevent accidental duplicate owner-triggered DM broadcasts.
_OWNER_DM_BROADCAST_IN_FLIGHT: set[int] = set()
_OWNER_DM_BROADCAST_SENT_IDS: set[int] = set()


def _build_airdrop_enter_markup(
    drop: GiftAirdrop,
    bot_username: str | None,
) -> InlineKeyboardMarkup:
    if bot_username:
        btn = InlineKeyboardButton(
            text="🎉 Enter the Giveaway",
            url=f"https://t.me/{bot_username}?start=drop_{drop.code}",
        )
    else:
        btn = InlineKeyboardButton(
            text="🎉 Enter the Giveaway",
            callback_data=f"adclaim:{drop.code}",
        )
    return InlineKeyboardMarkup(inline_keyboard=[[btn]])


def _spawn_airdrop_broadcast(bot: Bot, airdrop_id: int) -> None:
    if _track_bg_task(_broadcast_airdrop_task(bot, airdrop_id)) is None:
        logger.warning("Could not schedule airdrop broadcast task for id=%s", airdrop_id)


def spawn_owner_bot_dm_broadcast(
    bot: Bot,
    airdrop_id: int,
    notify_owner_id: int | None = None,
) -> tuple[bool, str]:
    aid = int(airdrop_id)
    if aid in _OWNER_DM_BROADCAST_IN_FLIGHT:
        return False, "This giveaway is already being broadcast to bot users."
    if aid in _OWNER_DM_BROADCAST_SENT_IDS:
        return False, "This giveaway was already broadcast to bot users."
    task = _track_bg_task(
        _owner_dm_broadcast_airdrop_task(bot, aid, notify_owner_id=notify_owner_id)
    )
    if task is None:
        return False, "Could not start the bot broadcast right now. Please try again."
    return True, "Broadcast started."


async def _flush_broadcast_targets(
    airdrop_id: int, batch: list[tuple[int, int]]
) -> None:
    if not batch:
        return
    from database.engine import get_session_factory

    session_factory = get_session_factory()
    try:
        async with session_factory() as session:
            repo = GuardianRepository(session)
            await repo.add_airdrop_broadcast_messages(airdrop_id, batch)
            await session.commit()
    except Exception:
        logger.exception("Failed persisting broadcast targets for airdrop %s", airdrop_id)


async def _notify_owners_of_new_giveaway(
    bot: Bot,
    drop: GiftAirdrop,
    *,
    owner_ids: list[int],
    channel_status_line: str,
    bot_username: str | None,
) -> None:
    if not owner_ids:
        return
    prize = html.escape(str(drop.gift_label or "Giveaway"))
    code = html.escape(str(drop.code))
    host_label = html.escape(str(drop.creator_name or f"User {drop.creator_id}"))
    winners_n = int(drop.total_slots or 1)
    link_line = (
        f"\n• <b>Link:</b> https://t.me/{html.escape(bot_username)}?start=drop_{code}"
        if bot_username
        else ""
    )
    text = (
        "📢 <b>New Giveaway Launched</b>\n\n"
        f"• <b>Prize:</b> {prize}\n"
        f"• <b>Code:</b> <code>{code}</code>\n"
        f"• <b>Host:</b> {host_label}\n"
        f"• <b>Winners:</b> {winners_n}"
        f"{link_line}\n"
        f"• <b>Channel Broadcast:</b> {channel_status_line}\n\n"
        "Do you also want to broadcast this giveaway to bot users in DM?"
    )
    markup = InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="📢 Broadcast in Bot",
                    callback_data=f"owner:gw_bcast:{drop.code}",
                ),
                InlineKeyboardButton(
                    text="Skip",
                    callback_data="owner:gw_bcast_skip",
                ),
            ]
        ]
    )
    for oid in dict.fromkeys(owner_ids):
        try:
            await bot.send_message(
                chat_id=int(oid),
                text=text,
                reply_markup=markup,
                link_preview_options=_NO_LINK_PREVIEW,
            )
        except TelegramAPIError as exc:
            logger.info("Could not DM owner %s for giveaway %s: %s", oid, drop.code, exc)


async def _post_giveaway_to_broadcast_channel(
    bot: Bot,
    drop: GiftAirdrop,
    *,
    target_channel_id: int,
    text: str,
    markup: InlineKeyboardMarkup,
) -> tuple[bool, str, int | None, int | None, str | None]:
    candidates: list[int | str] = [int(target_channel_id)]
    if int(target_channel_id) == _DEFAULT_GIVEAWAYS_BROADCAST_ID:
        candidates.append(_DEFAULT_GIVEAWAYS_BROADCAST_USERNAME)

    last_err = ""
    for idx, target in enumerate(candidates):
        for attempt in range(2):
            try:
                sent_msg = await _send_airdrop_card_message(
                    bot,
                    target,
                    drop,
                    text,
                    markup,
                )
                mid = getattr(sent_msg, "message_id", None)
                chat_obj = getattr(sent_msg, "chat", None)
                actual_cid = int(getattr(chat_obj, "id", target_channel_id))
                chat_title = (
                    getattr(chat_obj, "title", None)
                    or getattr(chat_obj, "username", None)
                    or _DEFAULT_GIVEAWAYS_BROADCAST_USERNAME
                )
                if getattr(chat_obj, "username", None) and not getattr(chat_obj, "title", None):
                    chat_title = f"@{chat_obj.username}"
                label = (
                    f"Sent to {html.escape(str(chat_title))}"
                    if str(chat_title).startswith("@")
                    else f"Sent to <b>{html.escape(str(chat_title))}</b>"
                )
                return True, label, actual_cid, (int(mid) if isinstance(mid, int) else None), str(chat_title)
            except TelegramRetryAfter as exc:
                if attempt == 0:
                    await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                else:
                    last_err = str(exc)
                    break
            except TelegramAPIError as exc:
                last_err = str(exc)
                err_l = last_err.lower()
                if (
                    "chat not found" in err_l
                    and idx + 1 < len(candidates)
                ):
                    break
                logger.warning(
                    "Failed broadcasting giveaway %s to channel %s: %s",
                    drop.code,
                    target,
                    last_err,
                )
                return (
                    False,
                    f"Failed ({html.escape(last_err[:100])}) — make sure bot is admin in {_DEFAULT_GIVEAWAYS_BROADCAST_USERNAME}",
                    None,
                    None,
                    None,
                )
    return (
        False,
        f"Failed ({html.escape(last_err[:100] or 'chat not found')}) — make sure bot is admin in {_DEFAULT_GIVEAWAYS_BROADCAST_USERNAME}",
        None,
        None,
        None,
    )


async def _broadcast_airdrop_task(bot: Bot, airdrop_id: int) -> None:
    """Auto-broadcast a new timed giveaway to the dedicated broadcast channel and prompt owners for optional bot DM broadcast."""
    from config import get_settings
    from database.engine import get_session_factory

    session_factory = get_session_factory()
    async with session_factory() as session:
        repo = GuardianRepository(session)
        drop = await session.get(GiftAirdrop, airdrop_id)
        if drop is None or not drop.is_active or drop.broadcast_sent:
            return
        ends_utc = _normalize_utc(drop.ends_at)
        if ends_utc and ends_utc <= datetime.now(timezone.utc):
            return
        claimed = await repo.mark_airdrop_broadcast_sent(airdrop_id)
        if not claimed:
            await session.commit()
            return
        existing_chat_ids: set[int] = set()
        if drop.card_chat_id is not None:
            existing_chat_ids.add(int(drop.card_chat_id))
        for cid, _, _ in await repo.list_airdrop_post_targets(drop.id):
            existing_chat_ids.add(int(cid))
        await session.commit()

    cfg = get_settings()
    bot_username = await _get_bot_username(bot)
    markup = _build_airdrop_enter_markup(drop, bot_username)
    text, _ = _build_airdrop_card(drop, [], bot_username=bot_username)

    target_channel_id = cfg.giveaways_broadcast_channel_id
    if target_channel_id is None:
        channel_status_line = "Not configured"
    elif int(target_channel_id) in existing_chat_ids:
        channel_status_line = f"Already posted in {_DEFAULT_GIVEAWAYS_BROADCAST_USERNAME}"
    else:
        ok, status_line, actual_cid, actual_mid, chat_title = (
            await _post_giveaway_to_broadcast_channel(
                bot,
                drop,
                target_channel_id=int(target_channel_id),
                text=text,
                markup=markup,
            )
        )
        channel_status_line = status_line
        if ok and actual_cid is not None and actual_mid is not None and actual_mid > 0:
            # Store in gift_airdrop_posts (NOT gift_airdrop_broadcasts) so live entry counts,
            # countdowns, winners, and rerolls stay permanently synced and are never auto-deleted.
            try:
                async with session_factory() as db_session:
                    repo = GuardianRepository(db_session)
                    await repo.upsert_airdrop_post_target(
                        drop.id,
                        int(actual_cid),
                        int(actual_mid),
                        title=chat_title,
                    )
                    await db_session.commit()
            except Exception:
                logger.exception(
                    "Failed saving broadcast channel post target for giveaway %s",
                    drop.code,
                )

    owner_ids = list(cfg.super_admin_ids or [])
    await _notify_owners_of_new_giveaway(
        bot,
        drop,
        owner_ids=owner_ids,
        channel_status_line=channel_status_line,
        bot_username=bot_username,
    )


async def _owner_dm_broadcast_airdrop_task(
    bot: Bot,
    airdrop_id: int,
    notify_owner_id: int | None = None,
) -> None:
    """Owner-triggered broadcast of an active timed giveaway to bot users in DM."""
    from database.engine import get_session_factory

    _OWNER_DM_BROADCAST_IN_FLIGHT.add(airdrop_id)
    sent_count = 0
    unreachable_count = 0
    drop_code = ""
    drop_label = ""
    try:
        session_factory = get_session_factory()
        async with session_factory() as session:
            repo = GuardianRepository(session)
            drop = await session.get(GiftAirdrop, airdrop_id)
            if drop is None or not drop.is_active:
                if notify_owner_id:
                    with suppress(TelegramAPIError):
                        await bot.send_message(
                            notify_owner_id,
                            "This giveaway is no longer active, so the bot broadcast was cancelled.",
                        )
                return
            ends_utc = _normalize_utc(drop.ends_at)
            if ends_utc and ends_utc <= datetime.now(timezone.utc):
                if notify_owner_id:
                    with suppress(TelegramAPIError):
                        await bot.send_message(
                            notify_owner_id,
                            "This giveaway has already ended, so the bot broadcast was cancelled.",
                        )
                return
            drop_code = str(drop.code)
            drop_label = str(drop.gift_label or "Giveaway")
            user_ids = await repo.list_broadcast_user_ids(
                exclude_user_id=drop.creator_id,
                limit=5000,
                respect_mute=True,
            )

        if not user_ids:
            if notify_owner_id:
                with suppress(TelegramAPIError):
                    await bot.send_message(
                        notify_owner_id,
                        f"No eligible bot users found to broadcast <code>{html.escape(drop_code)}</code>.",
                    )
            return

        bot_username = await _get_bot_username(bot)
        markup = _build_airdrop_enter_markup(drop, bot_username)
        text, _ = _build_airdrop_card(drop, [], bot_username=bot_username)

        ends_utc = _normalize_utc(drop.ends_at)
        sent_batch: list[tuple[int, int]] = []
        dm_reachable: list[int] = []
        dm_unreachable: list[int] = []
        mem_bucket = _AIRDROP_BROADCAST_MSGS.setdefault(drop.code, [])
        for uid in user_ids:
            if drop.code in _AIRDROP_CLOSED_CODES or (
                ends_utc is not None and datetime.now(timezone.utc) >= ends_utc
            ):
                break
            for attempt in range(2):
                try:
                    sent_msg = await _send_airdrop_card_message(
                        bot,
                        uid,
                        drop,
                        text,
                        markup,
                    )
                    sent_count += 1
                    if uid > 0:
                        dm_reachable.append(uid)
                    mid = getattr(sent_msg, "message_id", None)
                    chat_obj = getattr(sent_msg, "chat", None)
                    cid = getattr(chat_obj, "id", uid)
                    if isinstance(mid, int) and mid > 0:
                        pair = (int(cid), int(mid))
                        mem_bucket.append(pair)
                        sent_batch.append(pair)
                        if len(sent_batch) >= 100:
                            await _flush_broadcast_targets(drop.id, sent_batch)
                            sent_batch.clear()
                    break
                except TelegramRetryAfter as exc:
                    if attempt == 0:
                        await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                    else:
                        break
                except TelegramAPIError as exc:
                    unreachable_count += 1
                    err_l = str(exc).lower()
                    if uid > 0 and (
                        "can't initiate" in err_l
                        or "chat not found" in err_l
                        or "blocked" in err_l
                        or "user is deactivated" in err_l
                    ):
                        dm_unreachable.append(uid)
                    break
            await asyncio.sleep(0.05)

        if sent_batch:
            await _flush_broadcast_targets(drop.id, sent_batch)
        if dm_reachable or dm_unreachable:
            try:
                async with session_factory() as db_session:
                    repo = GuardianRepository(db_session)
                    if dm_reachable:
                        await repo.bulk_set_users_has_dm(dm_reachable, True)
                    if dm_unreachable:
                        await repo.bulk_set_users_has_dm(dm_unreachable, False)
                    await db_session.commit()
            except Exception:
                logger.exception("Failed updating has_dm status after owner DM broadcast %s", airdrop_id)

        _OWNER_DM_BROADCAST_SENT_IDS.add(airdrop_id)
        if notify_owner_id:
            with suppress(TelegramAPIError):
                await bot.send_message(
                    notify_owner_id,
                    "✅ <b>Bot Giveaway Broadcast Complete</b>\n\n"
                    f"• <b>Giveaway:</b> {html.escape(drop_label)} (<code>{html.escape(drop_code)}</code>)\n"
                    f"• <b>Delivered:</b> {sent_count}\n"
                    f"• <b>Skipped/Unreachable:</b> {unreachable_count}",
                )
    finally:
        _OWNER_DM_BROADCAST_IN_FLIGHT.discard(airdrop_id)


async def _cleanup_airdrop_broadcast_messages(
    bot: Bot,
    airdrop_id: int,
    drop_code: str,
    winners_html: str,
    targets: list[tuple[int, int]],
    *,
    hold_sec: float = _AIRDROP_BROADCAST_HOLD_SEC,
) -> None:
    """Shows the winners list on each auto-broadcast message, waits 1 minute, then deletes them."""
    unique_targets = list(dict.fromkeys(targets))
    if not unique_targets:
        return

    live_targets: list[tuple[int, int]] = []
    try:
        for cid, mid in unique_targets:
            edited_or_alive = False
            for attempt in range(2):
                try:
                    await bot.edit_message_text(
                        chat_id=cid,
                        message_id=mid,
                        text=winners_html,
                        reply_markup=None,
                        link_preview_options=_NO_LINK_PREVIEW,
                    )
                    edited_or_alive = True
                    break
                except TelegramRetryAfter as exc:
                    if attempt == 0:
                        await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                    else:
                        edited_or_alive = True
                        break
                except TelegramAPIError as exc:
                    err_l = str(exc).lower()
                    if "message is not modified" in err_l:
                        edited_or_alive = True
                        break
                    if "there is no text in the message to edit" in err_l or "can't edit" in err_l:
                        try:
                            await bot.edit_message_caption(
                                chat_id=cid,
                                message_id=mid,
                                caption=_safe_caption_html(winners_html, 1024),
                                reply_markup=None,
                            )
                            edited_or_alive = True
                        except TelegramAPIError:
                            pass
                    break
            if edited_or_alive:
                live_targets.append((cid, mid))
            await asyncio.sleep(0.05)

        if hold_sec > 0 and live_targets:
            await asyncio.sleep(hold_sec)

        for cid, mid in live_targets:
            for attempt in range(2):
                try:
                    await bot.delete_message(chat_id=cid, message_id=mid)
                    break
                except TelegramRetryAfter as exc:
                    if attempt == 0:
                        await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                    else:
                        break
                except TelegramAPIError:
                    break
            await asyncio.sleep(0.05)
    except asyncio.CancelledError:
        raise

    from database.engine import get_session_factory

    _AIRDROP_BROADCAST_MSGS.pop(drop_code, None)
    session_factory = get_session_factory()
    try:
        async with session_factory() as session:
            repo = GuardianRepository(session)
            await repo.clear_airdrop_broadcast_messages(airdrop_id)
            await session.commit()
    except Exception:
        logger.exception("Failed clearing broadcast targets for airdrop %s", airdrop_id)


async def _cleanup_stale_broadcasts_task(bot: Bot) -> None:
    """Deletes any ended airdrop broadcast alerts orphaned across an unexpected restart."""
    from database.engine import get_session_factory

    session_factory = get_session_factory()
    try:
        async with session_factory() as session:
            repo = GuardianRepository(session)
            cutoff = datetime.now(timezone.utc) - timedelta(
                seconds=_AIRDROP_BROADCAST_HOLD_SEC + 30.0
            )
            stale = await repo.list_stale_ended_airdrop_broadcasts(cutoff)
    except Exception:
        logger.exception("Failed querying stale ended airdrop broadcasts")
        return

    if not stale:
        return

    for airdrop_id, targets in stale.items():
        for cid, mid in targets:
            for attempt in range(2):
                try:
                    await bot.delete_message(chat_id=cid, message_id=mid)
                    break
                except TelegramRetryAfter as exc:
                    if attempt == 0:
                        await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                    else:
                        break
                except TelegramAPIError:
                    break
            await asyncio.sleep(0.05)

        try:
            async with session_factory() as session:
                repo = GuardianRepository(session)
                await repo.clear_airdrop_broadcast_messages(airdrop_id)
                await session.commit()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Failed clearing stale broadcast rows for airdrop %s", airdrop_id)


def schedule_stale_broadcast_cleanup(bot: Bot) -> None:
    if _track_bg_task(_cleanup_stale_broadcasts_task(bot)) is None:
        logger.warning("Could not schedule stale airdrop broadcast cleanup task")


@router.callback_query(F.data.startswith("adalerts:"))
async def cb_airdrop_alerts(callback: CallbackQuery, session: AsyncSession) -> None:
    action = (callback.data or "").split(":", 1)[1].strip()
    muted = action == "mute"
    await _ensure_dm_user(session, callback.from_user)
    repo = GuardianRepository(session)
    await repo.set_user_airdrop_alerts_muted(callback.from_user.id, muted)
    if muted:
        markup = InlineKeyboardMarkup(
            inline_keyboard=[
                [InlineKeyboardButton(text="📢 Unmute Extra Alerts", callback_data="adalerts:unmute")]
            ]
        )
        await callback.answer("Extra (>3/hr) giveaway alerts muted.", show_alert=True)
        if callback.message:
            try:
                await callback.message.answer(
                    "🔇 <b>Extra giveaway alerts muted.</b> You'll still receive normal drops (up to 3/hour), "
                    "but extra bursts over 3/hour are silenced.",
                    reply_markup=markup,
                )
            except TelegramAPIError:
                pass
    else:
        markup = InlineKeyboardMarkup(
            inline_keyboard=[
                [InlineKeyboardButton(text="🔇 Mute Extra Alerts (>3/hr)", callback_data="adalerts:mute")]
            ]
        )
        await callback.answer("Extra giveaway alerts re-enabled!", show_alert=True)
        if callback.message:
            try:
                await callback.message.edit_text(
                    "📢 <b>All giveaway alerts enabled!</b> You'll be notified when giveaways go live.",
                    reply_markup=markup,
                )
            except TelegramAPIError:
                pass


async def start_airdrop_flow(message: Message) -> None:
    if not message.from_user:
        return
    user_id = message.from_user.id
    _clear_other_wizards(user_id, keep="airdrop")
    AIRDROP_WIZARD[user_id] = _airdrop_default_state(_default_user_host_name(message.from_user))
    await _reply_tracked(
        message,
        f"🎉 <b>Giveaway — Step 1/6: Number of Winners</b>\n"
        f"Run a free timed giveaway for your channel or group! Everyone enters via DM and random winners are picked automatically.\n\n"
        f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
        reply_markup=_airdrop_slots_keyboard(),
    )


@router.callback_query(F.data.startswith("ad:"))
async def cb_airdrop_wizard(callback: CallbackQuery) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Use /giveaway in bot DM.", show_alert=True)
        return
    user_id = callback.from_user.id
    parts = (callback.data or "").split(":", 2)
    if len(parts) < 2:
        await callback.answer("Invalid action.", show_alert=True)
        return
    action = parts[1]
    arg = parts[2] if len(parts) >= 3 else ""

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

    _clear_other_wizards(user_id, keep="airdrop")
    default_host = _default_user_host_name(callback.from_user)
    if action == "start":
        AIRDROP_WIZARD[user_id] = _airdrop_default_state(default_host)
        _track_msg(user_id, callback.message.message_id)
        await callback.message.edit_text(
            f"🎉 <b>Giveaway — Step 1/6: Number of Winners</b>\n"
            f"Run a free timed giveaway for your channel or group! Everyone enters via DM and random winners are picked automatically.\n\n"
            f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
            reply_markup=_airdrop_slots_keyboard(),
        )
        await callback.answer()
        return

    wiz = AIRDROP_WIZARD.setdefault(user_id, _airdrop_default_state(default_host))
    if not str(wiz.get("host_name") or "").strip():
        wiz["host_name"] = default_host
    _track_msg(user_id, callback.message.message_id)

    if action == "step_slots":
        wiz["step"] = "slots"
        await callback.message.edit_text(
            f"🎁 <b>Giveaway — Step 1/6: Number of Winners</b>\n"
            f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>",
            reply_markup=_airdrop_slots_keyboard(),
        )
        await callback.answer()
        return

    if action == "slots":
        try:
            slots = max(1, min(MAX_SENDGIFT_RECIPIENTS, int(arg)))
        except ValueError:
            await callback.answer("Invalid winner count.", show_alert=True)
            return
        wiz["total_slots"] = slots
        wiz["step"] = "duration"
        await callback.message.edit_text(
            f"⏳ <b>Giveaway — Step 2/6: Duration</b>\n"
            f"• <b>Winners:</b> <b>{slots}</b> random lucky winner(s)\n\n"
            f"Pick a duration below or tap <b>⏱ Custom Time</b> (e.g. <code>30s</code>, <code>20m</code>, <code>2h</code>, <code>1d</code>):",
            reply_markup=_airdrop_duration_keyboard(),
        )
        await callback.answer()
        return

    if action == "step_dur":
        wiz["step"] = "duration"
        await callback.message.edit_text(
            f"⏳ <b>Giveaway — Step 2/6: Duration</b>\n"
            f"• <b>Winners:</b> <b>{wiz['total_slots']}</b> random lucky winner(s)\n\n"
            f"Pick a duration below or tap <b>⏱ Custom Time</b> (e.g. <code>30s</code>, <code>20m</code>, <code>2h</code>, <code>1d</code>):",
            reply_markup=_airdrop_duration_keyboard(),
        )
        await callback.answer()
        return

    if action == "dur":
        if arg == "custom":
            wiz["step"] = "dur_custom"
            await callback.message.edit_text(
                f"⏱ <b>Enter Custom Giveaway Duration</b>\n\n"
                f"Send your own duration between <b>30s</b> and <b>7d</b>:\n"
                f"• Examples: <code>45s</code>, <code>3m</code>, <code>20m</code>, <code>1h</code>, <code>6h</code>, <code>1d</code>\n"
                f"• Or send a plain number for minutes (e.g. <code>25</code> = 25 min)",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [
                            InlineKeyboardButton(text="« Back", callback_data="ad:step_dur"),
                            InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
                        ]
                    ]
                ),
            )
            await callback.answer()
            return
        try:
            dur = int(arg)
        except ValueError:
            await callback.answer("Invalid duration.", show_alert=True)
            return
        if dur < MIN_AIRDROP_DURATION_SEC or dur > MAX_AIRDROP_DURATION_SEC:
            await callback.answer("Duration must be between 30s and 7d.", show_alert=True)
            return
        wiz["duration_sec"] = dur
        wiz["step"] = "gift"
        await callback.message.edit_text(
            f"🎁 <b>Giveaway — Step 3/6: Choose Prize</b>\n"
            f"• <b>Winners:</b> <b>{wiz['total_slots']}</b> · <b>Duration:</b> <b>{_format_duration_label(dur)}</b>\n\n"
            f"Pick a prize below, tap <b>✍️ Custom Prize</b>, or type any prize name (100% free):",
            reply_markup=_airdrop_gift_keyboard(),
        )
        await callback.answer()
        return

    if action == "step_gift":
        wiz["step"] = "gift"
        dur_label = _format_duration_label(int(wiz.get("duration_sec", 300)))
        await callback.message.edit_text(
            f"🎁 <b>Giveaway — Step 3/6: Choose Prize</b>\n"
            f"• <b>Winners:</b> <b>{wiz['total_slots']}</b> · <b>Duration:</b> <b>{dur_label}</b>\n\n"
            f"Pick a prize below, tap <b>✍️ Custom Prize</b>, or type any prize name (100% free):",
            reply_markup=_airdrop_gift_keyboard(),
        )
        await callback.answer()
        return

    if action == "gift":
        if not arg:
            await callback.answer("Invalid prize.", show_alert=True)
            return
        if arg == "custom":
            wiz["step"] = "custom_prize"
            await callback.message.edit_text(
                "✍️ <b>Custom Giveaway Prize</b>\n\n"
                "Type the prize you are giving away (e.g. <code>50 USDT</code>, <code>Discord Nitro</code>, <code>1000 Stars</code>):\n\n"
                "<i>100% free — you deliver the prize personally and get a <b>🔄 Reroll</b> button after the draw.</i>",
                reply_markup=InlineKeyboardMarkup(
                    inline_keyboard=[
                        [
                            InlineKeyboardButton(text="« Back", callback_data="ad:step_gift"),
                            InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
                        ]
                    ]
                ),
            )
            await callback.answer()
            return
        preset_map = dict(DAILY_PRIZE_PRESETS)
        label = preset_map.get(arg)
        if not label:
            await callback.answer("Invalid prize option.", show_alert=True)
            return
        wiz["gift_label"] = label
        wiz["gift_cost"] = 0
        wiz["gift_id"] = None
        wiz["is_custom_prize"] = True
        wiz["step"] = "host"
        text, markup = _airdrop_host_prompt(wiz, fallback_user=callback.from_user)
        await callback.message.edit_text(text, reply_markup=markup)
        await callback.answer()
        return

    if action == "step_host":
        wiz["step"] = "host"
        wiz.pop("in_preview", None)
        text, markup = _airdrop_host_prompt(wiz, fallback_user=callback.from_user)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer()
        return

    if action == "host":
        if not str(wiz.get("host_name") or "").strip():
            wiz["host_name"] = default_host
        wiz["step"] = "comment"
        text, markup = _airdrop_comment_prompt(wiz)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer()
        return

    if action == "step_cmt":
        wiz["step"] = "comment"
        text, markup = _airdrop_comment_prompt(wiz)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer()
        return

    if action == "cmt":
        if arg == "yes":
            wiz["step"] = "comment_text"
            await _edit_or_replace_wizard_msg(
                callback,
                user_id,
                f"✍️ Send your <b>giveaway winner note</b> now (max {MAX_GIFT_COMMENT_LEN} chars):",
                InlineKeyboardMarkup(
                    inline_keyboard=[
                        [InlineKeyboardButton(text="Not Required", callback_data="ad:cmt:no")],
                        [InlineKeyboardButton(text="Cancel", callback_data="ad:cancel")],
                    ]
                ),
            )
            await callback.answer()
            return
        wiz["comment"] = ""
        wiz["step"] = "required_chat"
        text, markup = _airdrop_required_chat_prompt(wiz)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer()
        return

    if action == "step_req":
        wiz["step"] = "required_chat"
        wiz.pop("in_preview", None)
        text, markup = _airdrop_required_chat_prompt(wiz)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer()
        return

    if action == "step_banner":
        wiz["step"] = "banner"
        wiz.pop("in_preview", None)
        await _edit_or_replace_wizard_msg(
            callback,
            user_id,
            "✨ <b>Custom Giveaway Banner (Optional)</b>\n\n"
            "Send a <b>photo</b> to display above your giveaway post, or tap <b>No Banner / Not Needed</b> below:",
            InlineKeyboardMarkup(
                inline_keyboard=[
                    [InlineKeyboardButton(text="No Banner / Not Needed", callback_data="ad:banner:skip")],
                    [InlineKeyboardButton(text="« Back to Review", callback_data="ad:step_ready")],
                ]
            ),
        )
        await callback.answer()
        return

    if action == "banner" and arg == "skip":
        wiz["banner_file_id"] = None
        wiz["step"] = "ready"
        wiz.pop("in_preview", None)
        text, markup = _airdrop_payment_prompt(wiz, user_id=user_id)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer("No banner selected.")
        return

    if action == "clr_banner":
        wiz["banner_file_id"] = None
        wiz["step"] = "ready"
        wiz.pop("in_preview", None)
        text, markup = _airdrop_payment_prompt(wiz, user_id=user_id)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer("Banner removed.")
        return

    if action == "req" and arg == "skip":
        await callback.answer(
            "You must pick a channel/group where you're an admin and I'm added.",
            show_alert=True,
        )
        return

    if action == "add_gate":
        extras = _parse_extra_required_chats(wiz.get("extra_required_chats"))
        if len(extras) >= MAX_EXTRA_JOIN_CHATS:
            await callback.answer(f"Maximum of {1 + MAX_EXTRA_JOIN_CHATS} join gates allowed.", show_alert=True)
            return
        wiz["step"] = "extra_required_chat"
        wiz.pop("in_preview", None)
        await _edit_or_replace_wizard_msg(
            callback,
            user_id,
            f"✨ <b>Add Extra Join Gate ({1 + len(extras) + 1}/{1 + MAX_EXTRA_JOIN_CHATS})</b>\n\n"
            f"Send 1 or more channel/group <code>@username</code>s (separated by space or new line), "
            f"public <code>t.me/</code> links, chat IDs (<code>-100...</code>), or <b>forward</b> any post from it.\n\n"
            f"<i>I must be added there (as admin for channels) so I can verify member joins.</i>",
            InlineKeyboardMarkup(
                inline_keyboard=[
                    [
                        InlineKeyboardButton(text="« Back to Review", callback_data="ad:step_ready"),
                        InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
                    ]
                ]
            ),
        )
        await callback.answer()
        return

    if action == "clr_gates":
        wiz["extra_required_chats"] = []
        wiz["step"] = "ready"
        wiz.pop("in_preview", None)
        text, markup = _airdrop_payment_prompt(wiz, user_id=user_id)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer("Extra join gates cleared.")
        return

    if action == "add_bchan":
        req_ids = (
            {int(wiz["required_chat_id"])} if wiz.get("required_chat_id") is not None else set()
        ) | {int(x["id"]) for x in _parse_extra_required_chats(wiz.get("extra_required_chats"))}
        bchans = _filter_bonus_channels(_parse_bonus_channels(wiz.get("bonus_channels")), req_ids)
        wiz["bonus_channels"] = bchans
        if len(bchans) >= MAX_BONUS_CHANNELS:
            await callback.answer(
                f"Maximum of {MAX_BONUS_CHANNELS} bonus channels reached.",
                show_alert=True,
            )
            return
        wiz["step"] = "bonus_channel"
        wiz.pop("in_preview", None)
        await _edit_or_replace_wizard_msg(
            callback,
            user_id,
            f"✨ <b>Add Bonus Channel ({len(bchans) + 1}/{MAX_BONUS_CHANNELS})</b>\n\n"
            f"Send 1 or 2 channel/group <code>@username</code>s, public <code>t.me/</code> links, "
            f"chat IDs (<code>-100...</code>), or <b>forward</b> a post from it.\n\n"
            f"<i>Entrants who join earn <b>+1 bonus entry</b> per channel (optional, up to {MAX_BONUS_CHANNELS}). "
            f"I must be added there (as admin for channels) so I can verify joins.</i>",
            InlineKeyboardMarkup(
                inline_keyboard=[
                    [
                        InlineKeyboardButton(text="« Back to Review", callback_data="ad:step_ready"),
                        InlineKeyboardButton(text="Cancel", callback_data="ad:cancel"),
                    ]
                ]
            ),
        )
        await callback.answer()
        return

    if action == "clr_bchans":
        wiz["bonus_channels"] = []
        wiz["step"] = "ready"
        wiz.pop("in_preview", None)
        text, markup = _airdrop_payment_prompt(wiz, user_id=user_id)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer("Bonus channels cleared.")
        return

    if action == "ref_toggle":
        cur = int(wiz.get("ref_bonus_max", 0) or 0)
        try:
            idx = _REF_BONUS_OPTIONS.index(cur)
            nxt = _REF_BONUS_OPTIONS[(idx + 1) % len(_REF_BONUS_OPTIONS)]
        except ValueError:
            nxt = _REF_BONUS_OPTIONS[1]
        wiz["ref_bonus_max"] = nxt
        wiz["step"] = "ready"
        wiz.pop("in_preview", None)
        text, markup = _airdrop_payment_prompt(wiz, user_id=user_id)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer(f"Ref bonus set to max {nxt}" if nxt > 0 else "Ref bonus disabled.")
        return

    if action == "step_ready":
        wiz["step"] = "ready"
        wiz.pop("in_preview", None)
        text, markup = _airdrop_payment_prompt(wiz, user_id=user_id)
        await _edit_or_replace_wizard_msg(callback, user_id, text, markup)
        await callback.answer()
        return

    if action == "preview":
        wiz["step"] = "preview"
        wiz["in_preview"] = True
        preview_drop = _build_airdrop_preview_drop(wiz, callback.from_user)
        bot_username = await _get_bot_username(callback.bot)
        card_text, _ = _build_airdrop_card(preview_drop, [], bot_username=bot_username)
        preview_markup = _build_airdrop_preview_markup()
        if preview_drop.banner_file_id:
            with suppress(TelegramAPIError):
                await callback.message.delete()
            sent_preview = await _send_airdrop_card_message(
                callback.bot,
                callback.message.chat.id,
                preview_drop,
                card_text,
                preview_markup,
            )
            _track_msg(user_id, sent_preview.message_id)
        else:
            await _edit_or_replace_wizard_msg(callback, user_id, card_text, preview_markup)
        await callback.answer("Preview — this is how your giveaway will look!")
        return

    if action == "preview_entry":
        await callback.answer(
            "Preview only — tap 🚀 Launch Free Giveaway below to publish!",
            show_alert=True,
        )
        return

    if action == "dispatch":
        raw_req_id = wiz.get("required_chat_id")
        if raw_req_id is None:
            wiz["step"] = "required_chat"
            text, markup = _airdrop_required_chat_prompt(wiz)
            await callback.message.edit_text(text, reply_markup=markup)
            await callback.answer(
                "Pick a channel or group where you're an admin and I'm added first.",
                show_alert=True,
            )
            return
        req_id, req_title, req_url, err_html = await _resolve_required_chat(
            callback.bot, int(raw_req_id), host_user_id=user_id
        )
        if err_html or req_id is None:
            wiz["required_chat_id"] = None
            wiz["required_chat_title"] = None
            wiz["required_chat_url"] = None
            wiz["step"] = "required_chat"
            text, markup = _airdrop_required_chat_prompt(wiz)
            await callback.message.edit_text(f"{err_html or ''}\n\n{text}".strip(), reply_markup=markup)
            await callback.answer("Admin check failed for that channel/group.", show_alert=True)
            return
        wiz["required_chat_id"] = req_id
        wiz["required_chat_title"] = req_title
        wiz["required_chat_url"] = req_url

        slots = max(1, min(MAX_SENDGIFT_RECIPIENTS, int(wiz.get("total_slots", 10))))
        duration_sec = max(
            MIN_AIRDROP_DURATION_SEC,
            min(MAX_AIRDROP_DURATION_SEC, int(wiz.get("duration_sec", 300))),
        )
        dur_label = _format_duration_label(duration_sec)
        banner_file_id = str(wiz.get("banner_file_id") or "").strip() or None
        host_name = str(wiz.get("host_name") or default_host).strip()[:64]
        gift_label = str(wiz.get("gift_label", "⭐ 250 Stars"))

        from database.engine import get_session_factory

        extra_chats_list = _parse_extra_required_chats(wiz.get("extra_required_chats"))
        extra_chats_json = json.dumps(extra_chats_list, ensure_ascii=False) if extra_chats_list else None
        req_ids = {int(req_id)} | {int(x["id"]) for x in extra_chats_list}
        bonus_chats_list = _filter_bonus_channels(_parse_bonus_channels(wiz.get("bonus_channels")), req_ids)
        bonus_chats_json = json.dumps(bonus_chats_list, ensure_ascii=False) if bonus_chats_list else None
        ref_bonus_max = max(0, min(50, int(wiz.get("ref_bonus_max", 0) or 0)))
        ends_at = datetime.now(timezone.utc) + timedelta(seconds=duration_sec)
        code = secrets.token_urlsafe(6).replace("-", "").replace("_", "")[:10]
        payer_uname = callback.from_user.username if callback.from_user else None

        session_factory = get_session_factory()
        is_owner = _is_bot_owner(user_id)
        async with session_factory() as db_session:
            repo = GuardianRepository(db_session)
            if not is_owner:
                active_custom = await repo.count_active_custom_giveaways(user_id)
                if active_custom >= MAX_ACTIVE_CUSTOM_GIVEAWAYS_PER_HOST:
                    await callback.answer(
                        f"Limit reached: you can have at most {MAX_ACTIVE_CUSTOM_GIVEAWAYS_PER_HOST} active giveaways at once.",
                        show_alert=True,
                    )
                    return
                last_custom_at = await repo.get_last_custom_giveaway_created_at(user_id)
                if last_custom_at is not None:
                    last_utc = _normalize_utc(last_custom_at)
                    elapsed = (datetime.now(timezone.utc) - last_utc).total_seconds() if last_utc else CUSTOM_GIVEAWAY_COOLDOWN_SEC
                    if elapsed < CUSTOM_GIVEAWAY_COOLDOWN_SEC:
                        wait_min = max(1, int((CUSTOM_GIVEAWAY_COOLDOWN_SEC - elapsed + 59) // 60))
                        await callback.answer(
                            f"Please wait {wait_min} min before launching another giveaway.",
                            show_alert=True,
                        )
                        return

            drop = await repo.create_gift_airdrop(
                code=code,
                creator_id=user_id,
                creator_username=payer_uname,
                host_name=host_name,
                gift_id=None,
                gift_label=gift_label,
                gift_cost=0,
                comment=str(wiz.get("comment") or "")[:MAX_GIFT_COMMENT_LEN],
                total_slots=slots,
                subtotal_stars=0,
                fee_stars=0,
                total_stars=0,
                duration_sec=duration_sec,
                ends_at=ends_at,
                required_chat_id=req_id,
                required_chat_title=req_title,
                required_chat_url=req_url,
                extra_required_chats=extra_chats_json,
                bonus_channels=bonus_chats_json,
                min_messages=max(0, int(wiz.get("min_messages", 0) or 0)),
                msg_bonus_per=max(0, int(wiz.get("msg_bonus_per", 0) or 0)),
                msg_bonus_max=max(0, min(5, int(wiz.get("msg_bonus_max", 0) or 0))),
                ref_bonus_max=ref_bonus_max,
                is_custom_prize=True,
                banner_file_id=banner_file_id,
            )
            await db_session.commit()

            bot_username = await _get_bot_username(callback.bot)
            card_text, claim_markup = _build_airdrop_card(drop, [], bot_username=bot_username)
            sent_card = await _send_airdrop_card_message(
                callback.bot,
                callback.message.chat.id,
                drop,
                card_text,
                claim_markup,
            )
            _AIRDROP_LAST_CARD_REFRESH[drop.code] = time.monotonic()
            _AIRDROP_LAST_RENDERED[drop.code] = card_text
            await repo.set_airdrop_card_target(
                drop.id,
                card_chat_id=sent_card.chat.id,
                card_message_id=sent_card.message_id,
            )
            await db_session.commit()
            owned_groups = await _get_owned_groups(callback.bot, db_session, user_id)

        _spawn_airdrop_broadcast(callback.bot, drop.id)
        bcast_line = (
            f"📢 <b>Auto-Broadcast Started:</b> Sharing inside the bot so users can join <b>{html.escape(req_title or str(req_id))}</b> and enter!\n\n"
        )
        was_preview = bool(wiz.get("in_preview"))
        AIRDROP_WIZARD.pop(user_id, None)
        if was_preview:
            with suppress(TelegramAPIError):
                await callback.message.delete()

        post_markup = _build_airdrop_post_markup(code, owned_groups, set())
        link_line = (
            f"\n<b>Direct Entry Link:</b> https://t.me/{html.escape(bot_username)}?start=drop_{code}\n"
            if bot_username
            else ""
        )
        win_word = "winner" if slots == 1 else "winners"
        await callback.bot.send_message(
            chat_id=callback.message.chat.id,
            text=(
                f"✅ <b>Free Giveaway Launched!</b> ({dur_label}){link_line}\n"
                f"{bcast_line}"
                f"Tap a button below to post it to up to <b>{MAX_AIRDROP_POST_TARGETS}</b> channels or groups (<b>0/{MAX_AIRDROP_POST_TARGETS}</b> posted).\n"
                f"<i>When the <b>{dur_label}</b> timer ends, I'll pick <b>{slots}</b> random {win_word}, "
                f"give you <b>🔄 Reroll</b> buttons (single winner or all), and you deliver the prize personally.</i>"
            ),
            reply_markup=post_markup,
        )
        await callback.answer("Giveaway launched!")
        return

    await callback.answer()


def _format_claimant(claim: GiftAirdropClaim) -> str:
    if claim.username:
        return f"@{html.escape(claim.username.strip())}"
    raw_name = (claim.first_name or "").strip() or f"User {claim.user_id}"
    return f'<a href="tg://user?id={claim.user_id}">{html.escape(raw_name[:40])}</a>'


def _format_ended_item_name(
    gift_label: str, total_slots: int, *, is_custom_prize: bool = False
) -> str:
    clean = (gift_label or "").strip()
    if is_custom_prize:
        return f"{total_slots}× {clean}" if total_slots > 1 else clean
    clean = re.sub(r"\([^)]*⭐[^)]*\)", "", clean).strip()
    clean = re.sub(r"^[^\w]+", "", clean).strip()
    clean = re.sub(r"^\d+\s*⭐\s*", "", clean).strip()
    base = clean.upper() or "GIFT"
    if total_slots == 1:
        return f"1 {base}"
    if base.endswith("'S"):
        return f"{total_slots} {base}"
    return f"{total_slots} {base}'S"


def _format_airdrop_results_chunks(
    drop: GiftAirdrop,
    winners: list[GiftAirdropClaim],
    *,
    total_entries: int | None = None,
) -> list[str]:
    total_slots = int(drop.total_slots)
    entries_count = max(int(total_entries if total_entries is not None else drop.claimed_slots), len(winners))
    is_custom = bool(getattr(drop, "is_custom_prize", False))
    ended_item = _format_ended_item_name(
        drop.gift_label, total_slots, is_custom_prize=is_custom
    )
    host_html = html.escape(_format_airdrop_host(drop), quote=False)
    prefix = (
        f"Giveaway for <b>{html.escape(ended_item, quote=False)}</b> Ended!\n"
        f"<b>Hosted By:</b> {host_html}\n"
        f"<b>Entries:</b> {entries_count}\n"
        f"<b>Winners:</b> "
    )
    if not winners:
        return [f"{prefix}<i>No eligible entries</i>"]

    winner_tags = [_format_claimant(w) for w in winners]
    full_single = prefix + ", ".join(winner_tags)
    if len(full_single) <= 3900:
        return [full_single]

    chunks: list[str] = []
    cur_header = prefix
    cur_items: list[str] = []
    cur_len = len(cur_header)
    for tag in winner_tags:
        sep = ", " if cur_items else ""
        if cur_len + len(sep) + len(tag) > 3800 and cur_items:
            chunks.append(cur_header + ", ".join(cur_items))
            cur_header = "<b>Winners (cont.):</b> "
            cur_items = [tag]
            cur_len = len(cur_header) + len(tag)
        else:
            cur_items.append(tag)
            cur_len += len(sep) + len(tag)
    if cur_items:
        chunks.append(cur_header + ", ".join(cur_items))
    return chunks


def _extract_gift_badge(gift_label: str) -> str:
    emoji = preferred_emoji_from_label(gift_label)
    if emoji:
        return emoji
    first_tok = (gift_label or "").strip().split(" ")[0]
    if first_tok and any(ord(ch) > 127 for ch in first_tok):
        return first_tok
    return "🎁"


def _format_airdrop_host(drop: GiftAirdrop) -> str:
    custom = (getattr(drop, "host_name", None) or "").strip()
    if custom:
        return custom
    if drop.creator_username:
        return f"@{drop.creator_username.strip()}"
    return f"User {drop.creator_id}"


def _format_airdrop_condition(drop: GiftAirdrop) -> str:
    all_chats = _get_all_required_chats(drop)
    if not all_chats:
        return "• Open to everyone"
    return "\n".join(f"• Must be a member of {_format_single_chat_ref(ch)}" for ch in all_chats)


MAX_ACTIVE_CUSTOM_GIVEAWAYS_PER_HOST = 2
CUSTOM_GIVEAWAY_COOLDOWN_SEC = 600
CUSTOM_GLOBAL_BROADCAST_MAX_USERS = 1000


def _safe_caption_html(text: str, limit: int = 1024) -> str:
    """Truncates Telegram HTML safely without leaving broken tags or entities."""
    if len(text) <= limit:
        return text
    suffix = "…"
    budget = max(1, limit - len(suffix))
    cut = text[:budget]

    # Drop any partial trailing HTML tag or HTML entity
    last_lt = cut.rfind("<")
    last_gt = cut.rfind(">")
    if last_lt > last_gt:
        cut = cut[:last_lt]
    last_amp = cut.rfind("&")
    last_semi = cut.rfind(";")
    if last_amp > last_semi and len(cut) - last_amp <= 10:
        cut = cut[:last_amp]

    # Track unclosed non-void tags in order
    open_tags: list[str] = []
    for m in re.finditer(r"<(/?)([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?>", cut):
        is_close = bool(m.group(1))
        tag = m.group(2).lower()
        if is_close:
            if tag in open_tags:
                while open_tags:
                    popped = open_tags.pop()
                    if popped == tag:
                        break
        elif not m.group(0).endswith("/>"):
            open_tags.append(tag)

    closing = "".join(f"</{t}>" for t in reversed(open_tags))
    while len(cut) + len(suffix) + len(closing) > limit and cut:
        cut = cut[:-1]
        if cut.endswith("<"):
            cut = cut[:-1]
        open_tags = []
        for m in re.finditer(r"<(/?)([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?>", cut):
            is_close = bool(m.group(1))
            tag = m.group(2).lower()
            if is_close:
                if tag in open_tags:
                    while open_tags:
                        popped = open_tags.pop()
                        if popped == tag:
                            break
            elif not m.group(0).endswith("/>"):
                open_tags.append(tag)
        closing = "".join(f"</{t}>" for t in reversed(open_tags))
    return f"{cut.rstrip()}{suffix}{closing}"


def _build_reroll_markup(
    drop: GiftAirdrop, winners: list[GiftAirdropClaim]
) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = []
    if len(winners) > 1:
        for w in winners[:8]:
            uname = (w.username or "").lstrip("@")
            label = f"@{uname}" if uname else (w.first_name or f"User {w.user_id}")
            rows.append(
                [
                    InlineKeyboardButton(
                        text=f"🔄 Reroll {label[:20]}",
                        callback_data=f"adreroll1:{drop.code}:{w.user_id}",
                    )
                ]
            )
    all_label = "🔄 Reroll All Winner(s)" if len(winners) > 1 else "🔄 Reroll Winner(s)"
    rows.append(
        [
            InlineKeyboardButton(
                text=all_label,
                callback_data=f"adreroll:{drop.code}",
            )
        ]
    )
    rows.append(
        [
            InlineKeyboardButton(
                text="✅ No Rerolls — End Giveaway",
                callback_data=f"adnoreroll:{drop.code}",
            )
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


async def _send_airdrop_card_message(
    bot: Bot,
    chat_id: int | str,
    drop: GiftAirdrop,
    text: str,
    markup: InlineKeyboardMarkup | None,
) -> Message:
    banner_id = str(getattr(drop, "banner_file_id", None) or "").strip()
    if banner_id:
        return await bot.send_photo(
            chat_id=chat_id,
            photo=banner_id,
            caption=_safe_caption_html(text, 1024),
            reply_markup=markup,
        )
    return await bot.send_message(
        chat_id=chat_id,
        text=text,
        reply_markup=markup,
        link_preview_options=_NO_LINK_PREVIEW,
    )


def _get_drop_msg_chat(drop: GiftAirdrop) -> tuple[int | None, str, str | None]:
    msg_cid = getattr(drop, "msg_chat_id", None)
    if msg_cid:
        meta = _apply_cached_chat_meta(
            {
                "id": int(msg_cid),
                "title": str(
                    getattr(drop, "msg_chat_title", None)
                    or drop.required_chat_title
                    or f"Chat {msg_cid}"
                ),
                "url": getattr(drop, "msg_chat_url", None),
            }
        )
        return int(msg_cid), str(meta["title"]), meta.get("url")  # type: ignore[return-value]
    fallback_cid = getattr(drop, "card_chat_id", None) or drop.required_chat_id
    if not fallback_cid:
        return None, str(drop.required_chat_title or "the group"), drop.required_chat_url
    meta = _apply_cached_chat_meta(
        {
            "id": int(fallback_cid),
            "title": str(drop.required_chat_title or "the group"),
            "url": drop.required_chat_url,
        }
    )
    return int(fallback_cid), str(meta["title"]), meta.get("url")  # type: ignore[return-value]


def _format_msg_chat_ref(drop: GiftAirdrop) -> str:
    msg_cid, title, url = _get_drop_msg_chat(drop)
    if msg_cid is None:
        return "the group"
    return _format_single_chat_ref({"id": msg_cid, "title": title, "url": url})


def _build_airdrop_card(
    drop: GiftAirdrop,
    claims: list[GiftAirdropClaim],
    *,
    bot_username: str | None = None,
) -> tuple[str, InlineKeyboardMarkup | None]:
    total = int(drop.total_slots)
    completed = not drop.is_active

    if completed:
        winners = [c for c in claims if getattr(c, "is_winner", False)] or claims
        return _format_airdrop_results_chunks(drop, winners, total_entries=len(claims))[0], None

    prize_label = (drop.gift_label or "Giveaway").strip()
    prize_display = f"{total}× {prize_label}" if total > 1 else prize_label
    host_html = html.escape(_format_airdrop_host(drop))
    cond_html = _format_airdrop_condition(drop)
    entries_count = max(int(drop.claimed_slots), len(claims))
    time_left = (
        _format_tg_time_relative(drop.ends_at)
        if drop.ends_at
        else html.escape(_format_duration_label(drop.duration_sec))
    )

    min_msgs = max(0, int(getattr(drop, "min_messages", 0) or 0))
    if min_msgs > 0:
        target_ref = _format_msg_chat_ref(drop)
        cond_html = f"{cond_html}\n• Send {min_msgs} messages in {target_ref}"

    ref_max = max(0, int(getattr(drop, "ref_bonus_max", 0) or 0))
    msg_per = max(0, int(getattr(drop, "msg_bonus_per", 0) or 0))
    msg_max = max(0, min(5, int(getattr(drop, "msg_bonus_max", 0) or 0)))
    bchans = _get_drop_bonus_channels(drop)
    bonus_lines: list[str] = []
    for bch in bchans:
        bonus_lines.append(f"• +1 entry: Join {_format_single_chat_ref(bch)}")
    if msg_max > 0 and msg_per > 0:
        bonus_lines.append(f"• +1 per {msg_per} messages (max +{msg_max})")
    if ref_max > 0:
        bonus_lines.append(f"• +1 per friend invited (max {ref_max})")
    bonus_block = (
        "\n\n<b>Bonus Entries:</b>\n" + "\n".join(bonus_lines)
        if bonus_lines
        else ""
    )

    text = (
        f"<b>🎉 {html.escape(prize_display)} 🎉</b>\n\n"
        f"<b>Hosted By:</b> {host_html}\n\n"
        f"<b>Giveaway Conditions:</b>\n"
        f"{cond_html}"
        f"{bonus_block}\n\n"
        f"<b>Entries:</b> {entries_count}\n\n"
        f"<b>Giveaway ends in:</b> {time_left}\n\n"
        f"Click the button below to enter the giveaway 👇"
    )
    resolved_username = bot_username or _BOT_USERNAME_CACHE
    if resolved_username:
        entry_btn = InlineKeyboardButton(
            text="🎉 Enter the Giveaway",
            url=f"https://t.me/{resolved_username}?start=drop_{drop.code}",
        )
    else:
        entry_btn = InlineKeyboardButton(
            text="🎉 Enter the Giveaway",
            callback_data=f"adclaim:{drop.code}",
        )
    return text, InlineKeyboardMarkup(inline_keyboard=[[entry_btn]])


async def _finalize_airdrop_post(
    bot: Bot,
    drop: GiftAirdrop,
    winners: list[GiftAirdropClaim],
    *,
    total_entries: int = 0,
    extra_targets: list[tuple[int, int]] | None = None,
    fallback_chat_id: int | None = None,
    fallback_message_id: int | None = None,
    fallback_inline_id: str | None = None,
) -> None:
    """Edits all posted raffle cards directly into the ended summary message and DMs the creator."""
    _AIRDROP_CLOSED_CODES.add(drop.code)
    if drop.code in _AIRDROP_FINALIZED_CODES:
        return
    _AIRDROP_FINALIZED_CODES.add(drop.code)

    chunks = _format_airdrop_results_chunks(drop, winners, total_entries=total_entries)
    reroll_markup = _build_reroll_markup(drop, winners) if winners else None

    primary_chat_id = drop.card_chat_id
    primary_msg_id = drop.card_message_id
    edited_targets: set[tuple[int, int]] = set()
    primary_edited = False
    notified_creator_dm = False

    all_card_targets: list[tuple[int | None, int | None]] = [
        (primary_chat_id, primary_msg_id),
        *(extra_targets or []),
        (fallback_chat_id, fallback_message_id),
    ]

    for cid, mid in all_card_targets:
        if cid is None or mid is None or (cid, mid) in edited_targets:
            continue
        card_markup = reroll_markup if cid == drop.creator_id else None
        try:
            await _retry_telegram_call(
                lambda c=cid, m=mid, t=chunks[0], rm=card_markup: bot.edit_message_text(
                    chat_id=c,
                    message_id=m,
                    text=t,
                    reply_markup=rm,
                    link_preview_options=_NO_LINK_PREVIEW,
                )
            )
            edited_targets.add((cid, mid))
            if cid == primary_chat_id and mid == primary_msg_id:
                primary_edited = True
            if cid == drop.creator_id:
                notified_creator_dm = True
        except TelegramAPIError as exc:
            err_l = str(exc).lower()
            if "message is not modified" in err_l:
                edited_targets.add((cid, mid))
                if cid == primary_chat_id and mid == primary_msg_id:
                    primary_edited = True
                if cid == drop.creator_id:
                    notified_creator_dm = True
            elif "there is no text in the message to edit" in err_l or "can't edit" in err_l:
                try:
                    await _retry_telegram_call(
                        lambda c=cid, m=mid, t=_safe_caption_html(chunks[0], 1024), rm=card_markup: bot.edit_message_caption(
                            chat_id=c,
                            message_id=m,
                            caption=t,
                            reply_markup=rm,
                        )
                    )
                    edited_targets.add((cid, mid))
                    if cid == primary_chat_id and mid == primary_msg_id:
                        primary_edited = True
                    if cid == drop.creator_id:
                        notified_creator_dm = True
                except TelegramAPIError as exc2:
                    logger.warning("Could not edit ended giveaway caption in %s/%s: %s", cid, mid, exc2)
            else:
                logger.warning("Could not edit ended giveaway message in %s/%s: %s", cid, mid, exc)

    if len(chunks) > 1:
        extra_chats_sent: set[int] = set()
        for cid, mid in edited_targets:
            if cid in extra_chats_sent:
                continue
            extra_chats_sent.add(cid)
            if cid == drop.creator_id:
                notified_creator_dm = True
            for i, chunk in enumerate(chunks[1:]):
                rm = reroll_markup if (cid == drop.creator_id and i == len(chunks[1:]) - 1) else None
                try:
                    await _retry_telegram_call(
                        lambda c=cid, t=chunk, r=rm: bot.send_message(
                            chat_id=c,
                            text=t,
                            reply_markup=r,
                            link_preview_options=_NO_LINK_PREVIEW,
                        )
                    )
                except TelegramAPIError as exc2:
                    logger.warning("Could not post overflow giveaway results to %s: %s", cid, exc2)
                    break

    if primary_chat_id is not None and not primary_edited:
        if primary_chat_id == drop.creator_id:
            notified_creator_dm = True
        for i, chunk in enumerate(chunks):
            reply_to = primary_msg_id if (i == 0 and primary_msg_id is not None) else None
            rm = reroll_markup if (primary_chat_id == drop.creator_id and i == len(chunks) - 1) else None
            try:
                await _retry_telegram_call(
                    lambda c=primary_chat_id, t=chunk, r=reply_to, k=rm: bot.send_message(
                        chat_id=c,
                        text=t,
                        reply_to_message_id=r,
                        reply_markup=k,
                        link_preview_options=_NO_LINK_PREVIEW,
                    )
                )
            except TelegramAPIError:
                if reply_to is not None:
                    try:
                        await _retry_telegram_call(
                            lambda c=primary_chat_id, t=chunk, k=rm: bot.send_message(
                                chat_id=c,
                                text=t,
                                reply_markup=k,
                                link_preview_options=_NO_LINK_PREVIEW,
                            )
                        )
                    except TelegramAPIError as exc2:
                        logger.warning("Could not post giveaway results to %s: %s", primary_chat_id, exc2)
    elif primary_chat_id is None and fallback_chat_id is not None:
        if fallback_chat_id == drop.creator_id:
            notified_creator_dm = True
        fallback_edited = (fallback_chat_id, fallback_message_id) in edited_targets if fallback_message_id else False
        extra_chunks = chunks[1:] if fallback_edited else chunks
        for chunk in extra_chunks:
            try:
                await _retry_telegram_call(
                    lambda c=fallback_chat_id, t=chunk: bot.send_message(
                        chat_id=c,
                        text=t,
                        link_preview_options=_NO_LINK_PREVIEW,
                    )
                )
            except TelegramAPIError:
                pass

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
                    link_preview_options=_NO_LINK_PREVIEW,
                )
            )
        except TelegramAPIError as exc:
            logger.warning("Could not finalize inline giveaway card %s: %s", inline_id, exc)

    if drop.creator_id > 0 and not notified_creator_dm:
        for i, chunk in enumerate(chunks):
            try:
                rm = reroll_markup if i == len(chunks) - 1 else None
                await _retry_telegram_call(
                    lambda t=chunk, r=rm: bot.send_message(
                        chat_id=drop.creator_id,
                        text=t,
                        reply_markup=r,
                        link_preview_options=_NO_LINK_PREVIEW,
                    )
                )
            except TelegramAPIError:
                break


def _build_join_gate_markup(
    drop: GiftAirdrop,
    missing_chats: list[dict[str, object]] | None = None,
) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = []
    chats_to_show = missing_chats if missing_chats is not None else _get_all_required_chats(drop)
    for ch in chats_to_show:
        if ch.get("url"):
            rows.append(
                [
                    InlineKeyboardButton(
                        text=f"📢 Join {str(ch.get('title') or 'Channel')[:28]}",
                        url=str(ch["url"]),
                    )
                ]
            )
    rows.append(
        [
            InlineKeyboardButton(
                text="✅ Joined — Enter Now",
                callback_data=f"adcheck:{drop.code}",
            )
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _format_ref_share_note(bot_username: str | None, drop: GiftAirdrop, user_id: int, cur_bonus: int = 0) -> str:
    ref_max = max(0, int(getattr(drop, "ref_bonus_max", 0) or 0))
    if ref_max <= 0 or not bot_username:
        return ""
    ref_link = f"https://t.me/{bot_username}?start=drop_{drop.code}_r{user_id}"
    return (
        f"\n\n🎁 <b>Earn Bonus Entries ({cur_bonus}/{ref_max}):</b>\n"
        f"Invite friends with your link for <b>+1 extra entry</b> each:\n"
        f"<code>{html.escape(ref_link)}</code>"
    )


async def _process_airdrop_entry(
    bot: Bot,
    session: AsyncSession,
    code: str,
    user_id: int,
    username: str | None,
    first_name: str | None,
    *,
    from_private: bool = False,
    referred_by: int | None = None,
    fallback_chat_id: int | None = None,
    fallback_message_id: int | None = None,
    fallback_inline_id: str | None = None,
) -> tuple[str, str, InlineKeyboardMarkup | None]:
    """Enters a user into a timed raffle airdrop with multi-chat Must-Join & referral bonus support."""
    clean_code = code.strip()
    if not clean_code:
        return "not_found", "⚠️ This giveaway link is invalid.", None

    if referred_by and int(referred_by) > 0 and int(referred_by) != int(user_id):
        _PENDING_REFERRERS[(clean_code, int(user_id))] = int(referred_by)
    effective_ref = _PENDING_REFERRERS.get((clean_code, int(user_id)))

    repo = GuardianRepository(session)
    if user_id > 0:
        await repo.upsert_user(
            user_id=user_id,
            first_name=first_name or f"User {user_id}",
            username=username,
            has_dm=True if from_private else None,
        )
    drop = await repo.get_gift_airdrop_by_code(clean_code)
    if drop is None:
        return "not_found", "⚠️ This giveaway is invalid or no longer exists.", None

    existing = await repo.get_airdrop_claim(drop.id, user_id)
    if not drop.is_active:
        if existing is not None:
            return (
                "ended",
                f"🏁 This giveaway for <b>{html.escape(drop.gift_label)}</b> has ended! Check your DM for the winners list.",
                None,
            )
        return (
            "ended",
            f"🏁 This giveaway for <b>{html.escape(drop.gift_label)}</b> has already ended!",
            None,
        )

    ends_utc = _normalize_utc(drop.ends_at)
    if ends_utc and ends_utc <= datetime.now(timezone.utc):
        return (
            "ended",
            "⏳ This giveaway just ended! Drawing winners now...",
            None,
        )

    await _refresh_drop_chat_metadata(bot, drop)
    bot_username = await _get_bot_username(bot)
    time_left = _format_tg_time_relative(drop.ends_at)
    bchans = _get_drop_bonus_channels(drop)
    min_msgs = max(0, int(getattr(drop, "min_messages", 0) or 0))
    msg_per = max(0, int(getattr(drop, "msg_bonus_per", 0) or 0))
    msg_max = max(0, min(5, int(getattr(drop, "msg_bonus_max", 0) or 0)))
    msg_cid, msg_ctitle, msg_curl = _get_drop_msg_chat(drop)
    user_msgs = (
        await repo.get_user_airdrop_message_count(msg_cid, drop.code, user_id)
        if (min_msgs > 0 or (msg_max > 0 and msg_per > 0))
        else 0
    )
    computed_msg_bonus = (
        min(msg_max, user_msgs // msg_per)
        if (msg_max > 0 and msg_per > 0)
        else 0
    )

    if existing is not None:
        cur_bonus = int(getattr(existing, "bonus_entries", 0) or 0)
        ch_bonus = int(getattr(existing, "channel_bonus", 0) or 0)
        cur_msg_bonus = int(getattr(existing, "msg_bonus", 0) or 0)
        dirty = False
        if bchans:
            verified_ch_bonus = 0
            for bch in bchans:
                if await _check_user_joined_chat(bot, int(bch["id"]), user_id):
                    verified_ch_bonus += 1
            if verified_ch_bonus != ch_bonus:
                ch_bonus = await repo.update_airdrop_claim_channel_bonus(
                    drop.id, user_id, verified_ch_bonus
                )
                dirty = True
        if msg_max > 0 and msg_per > 0 and computed_msg_bonus != cur_msg_bonus:
            cur_msg_bonus = await repo.update_airdrop_claim_msg_bonus(
                drop.id, user_id, computed_msg_bonus, max_cap=msg_max
            )
            dirty = True
        if dirty:
            await session.commit()
        ch_bonus_note = (
            f"\n• <b>Bonus Channel Entries:</b> <b>+{ch_bonus}/{len(bchans)}</b>"
            if bchans
            else ""
        )
        msg_bonus_note = (
            f"\n• <b>Message Bonus Entries:</b> <b>+{cur_msg_bonus}/{msg_max}</b>"
            if (msg_max > 0 and msg_per > 0)
            else ""
        )
        ref_note = _format_ref_share_note(bot_username, drop, user_id, cur_bonus)
        return (
            "already_entered",
            f"✅ You already entered this giveaway! Good luck! ✨\n"
            f"<i>Time left: {time_left} · Winners will be DMed when the timer ends.</i>{ch_bonus_note}{msg_bonus_note}{ref_note}",
            None,
        )

    all_chats = _get_all_required_chats(drop)
    if all_chats:
        missing_chats: list[dict[str, object]] = []
        for ch in all_chats:
            joined = await _check_user_joined_chat(bot, int(ch["id"]), user_id)
            if not joined:
                missing_chats.append(ch)
        if missing_chats:
            bullet_names = "\n".join(
                f"• <b>{html.escape(str(ch.get('title') or ch['id']))}</b>" for ch in missing_chats
            )
            return (
                "join_required",
                f"⚠️ You must join all required channel(s)/group(s) first to enter this giveaway:\n{bullet_names}\n\n"
                f"<i>Join using the button(s) below, then tap <b>✅ Joined — Enter Now</b>.</i>",
                _build_join_gate_markup(drop, missing_chats),
            )

    if min_msgs > 0 and user_msgs < min_msgs:
        remaining = min_msgs - user_msgs
        chat_title = html.escape(msg_ctitle)
        msg_buttons: list[list[InlineKeyboardButton]] = []
        if msg_curl and (msg_curl.startswith("https://") or msg_curl.startswith("http://")):
            msg_buttons.append(
                [InlineKeyboardButton(text=f"💬 Open {msg_ctitle[:28]}", url=msg_curl)]
            )
        msg_buttons.append(
            [InlineKeyboardButton(text="🔄 Check Messages & Enter", callback_data=f"adclaim:{drop.code}")]
        )
        return (
            "messages_required",
            f"⚠️ You need <b>{remaining} more message{'s' if remaining != 1 else ''}</b> in <b>{chat_title}</b> "
            f"(<b>{user_msgs}/{min_msgs}</b> completed) before entering.\n"
            f"<i>Send the messages in {chat_title}, then tap <b>🔄 Check Messages &amp; Enter</b>.</i>",
            InlineKeyboardMarkup(inline_keyboard=msg_buttons),
        )

    verified_ch_bonus = 0
    for bch in bchans:
        if await _check_user_joined_chat(bot, int(bch["id"]), user_id):
            verified_ch_bonus += 1

    lock = _get_airdrop_lock(clean_code)
    credited_info: tuple[int, int] | None = None
    ref_max = max(0, int(getattr(drop, "ref_bonus_max", 0) or 0))
    async with lock:
        status, total_entries = await repo.enter_airdrop_raffle(
            drop.id,
            user_id,
            username=username,
            first_name=first_name,
            referred_by=effective_ref,
            channel_bonus=verified_ch_bonus,
            msg_bonus=computed_msg_bonus,
        )
        if status == "ok" and effective_ref and ref_max > 0 and effective_ref != user_id:
            credited_info = await repo.credit_airdrop_referral_bonus(
                drop.id, effective_ref, ref_max
            )
        await session.commit()

    if status == "ok":
        _PENDING_REFERRERS.pop((clean_code, int(user_id)), None)

    if status == "already_entered":
        cur_bonus = int(getattr(existing, "bonus_entries", 0) or 0) if existing is not None else 0
        ch_bonus_note = (
            f"\n• <b>Bonus Channel Entries:</b> <b>+{verified_ch_bonus}/{len(bchans)}</b>"
            if bchans
            else ""
        )
        ref_note = _format_ref_share_note(bot_username, drop, user_id, cur_bonus)
        return (
            "already_entered",
            f"✅ You already entered this giveaway! Good luck! ✨\n"
            f"<i>Time left: {time_left} · Winners will be DMed when the timer ends.</i>{ch_bonus_note}{ref_note}",
            None,
        )
    if status != "ok":
        return (
            "ended",
            f"🏁 This giveaway for <b>{html.escape(drop.gift_label)}</b> has already ended!",
            None,
        )

    if credited_info is not None and effective_ref:
        new_bonus, cap = credited_info
        with suppress(TelegramAPIError):
            await bot.send_message(
                chat_id=effective_ref,
                text=(
                    f"🎉 <b>+1 Bonus Entry Earned!</b>\n"
                    f"A friend joined the <b>{html.escape(drop.gift_label)}</b> giveaway using your invite link.\n"
                    f"• <b>Your Bonus Entries:</b> <b>{new_bonus}/{cap}</b>"
                ),
            )

    win_word = "winner" if drop.total_slots == 1 else "winners"
    ch_bonus_note = (
        f"\n• <b>Bonus Channel Entries:</b> <b>+{verified_ch_bonus}/{len(bchans)}</b>"
        if bchans
        else ""
    )
    ref_note = _format_ref_share_note(bot_username, drop, user_id, 0)
    return (
        "ok",
        f"✅ <b>You entered the giveaway! Good luck! ✨</b>\n\n"
        f"• <b>Prize:</b> {drop.total_slots}× {html.escape(drop.gift_label)} ({drop.total_slots} random {win_word})\n"
        f"• <b>Total Entries:</b> {total_entries}\n"
        f"• <b>Time Left:</b> {time_left}{ch_bonus_note}\n\n"
        f"<i>Stay in all required channel(s)/group(s) until the draw finishes — I'll DM you the winners list as soon as the timer ends!</i>{ref_note}",
        None,
    )


def _weighted_shuffle_entrants(
    entrants: list[GiftAirdropClaim],
    ref_bonus_max: int,
    bonus_channel_count: int = 0,
    msg_bonus_max: int = 0,
) -> list[GiftAirdropClaim]:
    """Efraimidis-Spirakis weighted random ordering without duplicate winners."""
    if not entrants:
        return []
    cap = max(0, int(ref_bonus_max))
    ch_cap = max(0, min(MAX_BONUS_CHANNELS, int(bonus_channel_count)))
    m_cap = max(0, min(5, int(msg_bonus_max)))
    rng = secrets.SystemRandom()
    scored: list[tuple[float, GiftAirdropClaim]] = []
    for e in entrants:
        bonus = min(max(0, int(getattr(e, "bonus_entries", 0) or 0)), cap) if cap > 0 else 0
        ch_bonus = min(max(0, int(getattr(e, "channel_bonus", 0) or 0)), ch_cap) if ch_cap > 0 else 0
        m_bonus = min(max(0, int(getattr(e, "msg_bonus", 0) or 0)), m_cap) if m_cap > 0 else 0
        weight = 1 + bonus + ch_bonus + m_bonus
        u = max(rng.random(), 1e-12)
        key = u ** (1.0 / weight)
        scored.append((key, e))
    scored.sort(key=lambda pair: pair[0], reverse=True)
    return [pair[1] for pair in scored]


async def _execute_airdrop_raffle_draw(
    bot: Bot, session: AsyncSession, drop: GiftAirdrop
) -> None:
    repo = GuardianRepository(session)
    entrants = await repo.list_airdrop_claims(drop.id)
    ref_max = max(0, int(getattr(drop, "ref_bonus_max", 0) or 0))
    m_max = max(0, min(5, int(getattr(drop, "msg_bonus_max", 0) or 0)))
    bchans = _get_drop_bonus_channels(drop)
    pool = _weighted_shuffle_entrants(
        list(entrants), ref_max, bonus_channel_count=len(bchans), msg_bonus_max=m_max
    )
    all_chats = _get_all_required_chats(drop)

    winners: list[GiftAirdropClaim] = []
    target_winners = max(1, int(drop.total_slots))

    for entrant in pool:
        if len(winners) >= target_winners:
            break
        left_any = False
        for ch in all_chats:
            still_member = await _check_user_joined_chat(
                bot, int(ch["id"]), entrant.user_id
            )
            if not still_member:
                logger.info(
                    "Giveaway %s skipping user %s (left required chat %s)",
                    drop.code,
                    entrant.user_id,
                    ch["id"],
                )
                left_any = True
                break
        if left_any:
            continue
        entrant.is_winner = True
        winners.append(entrant)

    winner_ids = [w.user_id for w in winners]
    winner_id_set = set(winner_ids)
    await repo.mark_airdrop_winners(drop.id, winner_ids)
    await session.commit()

    post_targets = [(cid, mid) for cid, mid, _ in await repo.list_airdrop_post_targets(drop.id)]
    await _finalize_airdrop_post(
        bot,
        drop,
        winners,
        total_entries=len(entrants),
        extra_targets=post_targets,
    )

    # Send personalized DM results to EVERY entrant (~20 msgs/sec)
    result_chunks = _format_airdrop_results_chunks(drop, winners, total_entries=len(entrants))
    summary_text = result_chunks[0]
    gift_html = html.escape(drop.gift_label)
    host_html = html.escape(_format_airdrop_host(drop))
    for entrant in entrants:
        is_winner = entrant.user_id in winner_id_set
        if is_winner:
            prize_note = (
                f"The host (<b>{host_html}</b>) will deliver your <b>{gift_html}</b> prize directly!"
            )
            dm_text = (
                f"🎉 <b>Congratulations! You won the giveaway!</b>\n"
                f"{prize_note}\n\n"
                f"{summary_text}"
            )
        else:
            dm_text = (
                f"<b>Try again next time!</b>\n"
                f"Better luck in the next giveaway.\n\n"
                f"{summary_text}"
            )
        for attempt in range(2):
            try:
                sent_dm = await bot.send_message(
                    chat_id=entrant.user_id,
                    text=dm_text,
                    link_preview_options=_NO_LINK_PREVIEW,
                )
                if not is_winner and sent_dm is not None and getattr(sent_dm, "message_id", None):
                    schedule_auto_delete(
                        bot,
                        entrant.user_id,
                        int(sent_dm.message_id),
                        delay_sec=LOSER_DM_DELETE_DELAY_SEC,
                    )
                break
            except TelegramRetryAfter as exc:
                if attempt == 0:
                    await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                else:
                    break
            except TelegramAPIError:
                break
        await asyncio.sleep(0.05)

    # Update all auto-broadcast messages to show winners for 1 minute, then delete them
    db_bcast_targets = await repo.list_airdrop_broadcast_messages(drop.id)
    mem_bcast_targets = _AIRDROP_BROADCAST_MSGS.pop(drop.code, [])
    all_bcast_targets = list(dict.fromkeys([*db_bcast_targets, *mem_bcast_targets]))
    if all_bcast_targets:
        bcast_winners_text = (
            f"{summary_text}\n\n"
            f"<i>🗑 This broadcast alert will auto-delete in 1 minute.</i>"
        )
        _track_bg_task(
            _cleanup_airdrop_broadcast_messages(
                bot,
                drop.id,
                drop.code,
                bcast_winners_text,
                all_bcast_targets,
                hold_sec=_AIRDROP_BROADCAST_HOLD_SEC,
            )
        )


async def _run_airdrop_draw_job(bot: Bot, airdrop_id: int, drop_code: str) -> None:
    from database.engine import get_session_factory

    session_factory = get_session_factory()
    try:
        async with session_factory() as session:
            drop = await session.get(GiftAirdrop, airdrop_id)
            if drop is None:
                return
            await _execute_airdrop_raffle_draw(bot, session, drop)
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.exception("Failed drawing timed raffle airdrop %s", drop_code)
    finally:
        _DRAW_RUNNING_CODES.discard(drop_code)


async def _edit_airdrop_card_target(
    bot: Bot,
    drop: GiftAirdrop,
    bot_username: str | None,
    extra_targets: list[tuple[int, int]] | None = None,
) -> None:
    await _refresh_drop_chat_metadata(bot, drop)
    text, markup = _build_airdrop_card(drop, [], bot_username=bot_username)
    if _AIRDROP_LAST_RENDERED.get(drop.code) == text:
        return
    updated = False
    has_banner = bool(str(getattr(drop, "banner_file_id", None) or "").strip())
    targets: list[tuple[int, int]] = []
    seen_targets: set[tuple[int, int]] = set()
    for cid, mid in ((drop.card_chat_id, drop.card_message_id), *(extra_targets or [])):
        if cid is None or mid is None or (cid, mid) in seen_targets:
            continue
        seen_targets.add((cid, mid))
        targets.append((cid, mid))

    for cid, mid in targets:
        for attempt in range(2):
            try:
                if has_banner:
                    await bot.edit_message_caption(
                        chat_id=cid,
                        message_id=mid,
                        caption=_safe_caption_html(text, 1024),
                        reply_markup=markup,
                    )
                else:
                    await bot.edit_message_text(
                        chat_id=cid,
                        message_id=mid,
                        text=text,
                        reply_markup=markup,
                        link_preview_options=_NO_LINK_PREVIEW,
                    )
                updated = True
                break
            except TelegramRetryAfter as exc:
                if attempt == 0:
                    await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                else:
                    break
            except TelegramAPIError as exc:
                if "message is not modified" in str(exc).lower():
                    updated = True
                break
    if drop.inline_message_id:
        for attempt in range(2):
            try:
                await bot.edit_message_text(
                    text=text,
                    inline_message_id=drop.inline_message_id,
                    reply_markup=markup,
                    link_preview_options=_NO_LINK_PREVIEW,
                )
                updated = True
                break
            except TelegramRetryAfter as exc:
                if attempt == 0:
                    await asyncio.sleep(min(float(exc.retry_after) + 0.3, 10.0))
                else:
                    break
            except TelegramAPIError as exc:
                if "message is not modified" in str(exc).lower():
                    updated = True
                break
    if updated:
        _AIRDROP_LAST_RENDERED[drop.code] = text


async def refresh_active_airdrop_cards(bot: Bot) -> None:
    """Refreshes active airdrop participant counts and countdown (30s normally, 10s <5m, 5s <1m)."""
    global _AIRDROP_REFRESH_SWEEP_AT
    now_mono = time.monotonic()
    if now_mono - _AIRDROP_REFRESH_SWEEP_AT < 2.0:
        return
    _AIRDROP_REFRESH_SWEEP_AT = now_mono

    from database.engine import get_session_factory

    session_factory = get_session_factory()
    async with session_factory() as session:
        repo = GuardianRepository(session)
        active_drops = await repo.list_active_airdrops()
        list_map_fn = getattr(repo, "list_airdrop_post_targets_map", None)
        targets_map = (
            await list_map_fn([d.id for d in active_drops])
            if active_drops and callable(list_map_fn)
            else {}
        )
    if not active_drops:
        return

    now_utc = datetime.now(timezone.utc)
    bot_username = await _get_bot_username(bot)
    for drop in active_drops:
        ends_utc = _normalize_utc(drop.ends_at)
        remaining_sec: float | None = None
        if ends_utc:
            remaining_sec = (ends_utc - now_utc).total_seconds()
            if remaining_sec <= 0:
                continue
        extra_targets = targets_map.get(drop.id, [])
        has_target = bool(
            (drop.card_chat_id is not None and drop.card_message_id is not None)
            or extra_targets
            or drop.inline_message_id
        )
        if not has_target:
            continue
        if remaining_sec is not None and remaining_sec <= 60.0:
            interval = 5.0
        elif remaining_sec is not None and remaining_sec <= 300.0:
            interval = 10.0
        else:
            interval = _AIRDROP_CARD_REFRESH_INTERVAL_SEC
        last_ts = _AIRDROP_LAST_CARD_REFRESH.get(drop.code, 0.0)
        if now_mono - last_ts < interval:
            continue
        _AIRDROP_LAST_CARD_REFRESH[drop.code] = now_mono
        await _edit_airdrop_card_target(
            bot, drop, bot_username, extra_targets=extra_targets
        )


async def process_due_airdrop_raffles(bot: Bot) -> None:
    """Ticker entry point: draws any timed raffle airdrops whose timer expired."""
    from database.engine import get_session_factory

    now = datetime.now(timezone.utc)
    session_factory = get_session_factory()
    async with session_factory() as session:
        repo = GuardianRepository(session)
        due_drops = await repo.list_due_airdrops(now)
        if not due_drops:
            return
        for drop in due_drops:
            if drop.code in _DRAW_RUNNING_CODES:
                continue
            closed = await repo.close_airdrop_for_draw(drop.id)
            await session.commit()
            if not closed:
                continue
            _AIRDROP_CLOSED_CODES.add(drop.code)
            _AIRDROP_LAST_CARD_REFRESH.pop(drop.code, None)
            _AIRDROP_LAST_RENDERED.pop(drop.code, None)
            _DRAW_RUNNING_CODES.add(drop.code)
            task = _track_bg_task(
                _run_airdrop_draw_job(bot, drop.id, drop.code), is_draw=True
            )
            if task is None:
                try:
                    await _execute_airdrop_raffle_draw(bot, session, drop)
                except Exception:
                    logger.exception("Failed drawing timed raffle airdrop %s", drop.code)
                finally:
                    _DRAW_RUNNING_CODES.discard(drop.code)


@router.callback_query(F.data.startswith("adcheck:"))
async def cb_airdrop_check(callback: CallbackQuery, session: AsyncSession) -> None:
    code = (callback.data or "").split(":", 1)[1].strip()
    user = callback.from_user
    status, msg_html, markup = await _process_airdrop_entry(
        callback.bot,
        session,
        code,
        user.id,
        user.username,
        user.first_name,
        from_private=bool(callback.message and callback.message.chat.type == "private"),
    )
    if status == "join_required":
        plain = re.sub(r"<[^>]+>", "", html.unescape(msg_html))
        await callback.answer(plain[:195], show_alert=True)
        return
    if callback.message:
        try:
            await callback.message.edit_text(msg_html, reply_markup=markup)
        except TelegramAPIError:
            await callback.message.answer(msg_html, reply_markup=markup)
    await callback.answer("Entered! Good luck!" if status == "ok" else "")


@router.callback_query(F.data.startswith("adclaim:"))
async def cb_airdrop_claim(callback: CallbackQuery, session: AsyncSession) -> None:
    code = (callback.data or "").split(":", 1)[1].strip()
    user = callback.from_user
    status, msg_html, markup = await _process_airdrop_entry(
        callback.bot,
        session,
        code,
        user.id,
        user.username,
        user.first_name,
        from_private=bool(callback.message and callback.message.chat.type == "private"),
        fallback_chat_id=callback.message.chat.id if callback.message else None,
        fallback_message_id=callback.message.message_id if callback.message else None,
        fallback_inline_id=callback.inline_message_id,
    )
    plain = re.sub(r"<[^>]+>", "", html.unescape(msg_html))
    is_private = bool(callback.message and callback.message.chat.type == "private")
    if is_private and callback.message and status in {"ok", "already_entered", "messages_required"}:
        try:
            await callback.message.edit_text(msg_html, reply_markup=markup)
        except TelegramAPIError:
            pass
    elif status in {"join_required", "messages_required"} and callback.from_user:
        try:
            await callback.bot.send_message(
                chat_id=callback.from_user.id,
                text=msg_html,
                reply_markup=markup,
            )
        except TelegramAPIError:
            pass
    await callback.answer(plain[:195], show_alert=True)


@router.callback_query(F.data.startswith("adreroll:"))
async def cb_airdrop_reroll(callback: CallbackQuery, session: AsyncSession) -> None:
    code = (callback.data or "").split(":", 1)[1].strip()
    user_id = callback.from_user.id if callback.from_user else 0
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None:
        await callback.answer("Giveaway not found.", show_alert=True)
        return
    if drop.creator_id != user_id and not _is_bot_owner(user_id):
        await callback.answer("Only the giveaway host can reroll.", show_alert=True)
        return
    if drop.is_active:
        await callback.answer("Wait until this giveaway ends before rerolling.", show_alert=True)
        return

    entrants = await repo.list_airdrop_claims(drop.id)
    if not entrants:
        await callback.answer("No entrants to reroll from.", show_alert=True)
        return

    ref_max = max(0, int(getattr(drop, "ref_bonus_max", 0) or 0))
    m_max = max(0, min(5, int(getattr(drop, "msg_bonus_max", 0) or 0)))
    bchans = _get_drop_bonus_channels(drop)
    prev_winner_ids = {e.user_id for e in entrants if getattr(e, "is_winner", False)}
    fresh_pool = [e for e in entrants if e.user_id not in prev_winner_ids]
    ordered_pool = _weighted_shuffle_entrants(
        fresh_pool, ref_max, bonus_channel_count=len(bchans), msg_bonus_max=m_max
    ) + _weighted_shuffle_entrants(
        [e for e in entrants if e.user_id in prev_winner_ids],
        ref_max,
        bonus_channel_count=len(bchans),
        msg_bonus_max=m_max,
    )
    all_chats = _get_all_required_chats(drop)
    target_winners = max(1, int(drop.total_slots))
    new_winners: list[GiftAirdropClaim] = []
    for entrant in ordered_pool:
        if len(new_winners) >= target_winners:
            break
        left_any = False
        for ch in all_chats:
            if not await _check_user_joined_chat(callback.bot, int(ch["id"]), entrant.user_id):
                left_any = True
                break
        if left_any:
            continue
        new_winners.append(entrant)

    if not new_winners:
        await callback.answer("No eligible entrants remain in the required chat(s).", show_alert=True)
        return

    new_ids = [w.user_id for w in new_winners]
    await repo.reset_and_mark_airdrop_winners(drop.id, new_ids)
    await session.commit()

    chunks = _format_airdrop_results_chunks(drop, new_winners, total_entries=len(entrants))
    reroll_text = f"🔄 <b>Rerolled Results</b>\n\n{chunks[0]}"
    reroll_markup = _build_reroll_markup(drop, new_winners)

    # Update all posted giveaway cards across channels/groups & DM
    post_targets = [(cid, mid) for cid, mid, _ in await repo.list_airdrop_post_targets(drop.id)]
    edited_targets: set[tuple[int, int]] = set()
    cb_target = (callback.message.chat.id, callback.message.message_id) if callback.message else None
    has_banner = bool(str(getattr(drop, "banner_file_id", None) or "").strip())
    for cid, mid in ((drop.card_chat_id, drop.card_message_id), *post_targets):
        if cid is None or mid is None or (cid, mid) in edited_targets:
            continue
        edited_targets.add((cid, mid))
        with suppress(TelegramAPIError):
            if has_banner:
                await callback.bot.edit_message_caption(
                    chat_id=cid,
                    message_id=mid,
                    caption=_safe_caption_html(reroll_text, 1024),
                    reply_markup=reroll_markup if cid == drop.creator_id else None,
                )
            else:
                await callback.bot.edit_message_text(
                    chat_id=cid,
                    message_id=mid,
                    text=reroll_text,
                    reply_markup=reroll_markup if cid == drop.creator_id else None,
                    link_preview_options=_NO_LINK_PREVIEW,
                )

    if callback.message and cb_target not in edited_targets:
        with suppress(TelegramAPIError):
            await callback.message.edit_text(reroll_text, reply_markup=reroll_markup, link_preview_options=_NO_LINK_PREVIEW)

    # Notify newly drawn winners and any replaced previous winners
    gift_html = html.escape(drop.gift_label)
    host_html = html.escape(_format_airdrop_host(drop))
    new_id_set = set(new_ids)
    for w in new_winners:
        if w.user_id in prev_winner_ids:
            continue
        with suppress(TelegramAPIError):
            await callback.bot.send_message(
                chat_id=w.user_id,
                text=(
                    f"🎉 <b>Congratulations! You won the reroll!</b>\n"
                    f"The host (<b>{host_html}</b>) will deliver your <b>{gift_html}</b> prize directly!\n\n"
                    f"{chunks[0]}"
                ),
                link_preview_options=_NO_LINK_PREVIEW,
            )
    for old_uid in prev_winner_ids:
        if old_uid in new_id_set:
            continue
        with suppress(TelegramAPIError):
            await callback.bot.send_message(
                chat_id=old_uid,
                text=(
                    f"🔄 <b>Giveaway Reroll Notice</b>\n"
                    f"The host (<b>{host_html}</b>) has rerolled the <b>{gift_html}</b> giveaway, so your winner slot was reassigned.\n\n"
                    f"{chunks[0]}"
                ),
                link_preview_options=_NO_LINK_PREVIEW,
            )
    await callback.answer("Winner(s) rerolled!")


@router.callback_query(F.data.startswith("adreroll1:"))
async def cb_airdrop_reroll_one(callback: CallbackQuery, session: AsyncSession) -> None:
    parts = (callback.data or "").split(":", 2)
    if len(parts) < 3:
        await callback.answer("Invalid reroll target.", show_alert=True)
        return
    code = parts[1].strip()
    try:
        old_uid = int(parts[2])
    except ValueError:
        await callback.answer("Invalid winner ID.", show_alert=True)
        return

    user_id = callback.from_user.id if callback.from_user else 0
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None:
        await callback.answer("Giveaway not found.", show_alert=True)
        return
    if drop.creator_id != user_id and not _is_bot_owner(user_id):
        await callback.answer("Only the giveaway host can reroll.", show_alert=True)
        return
    if drop.is_active:
        await callback.answer("Wait until this giveaway ends before rerolling.", show_alert=True)
        return

    entrants = await repo.list_airdrop_claims(drop.id)
    if not entrants:
        await callback.answer("No entrants to reroll from.", show_alert=True)
        return

    ref_max = max(0, int(getattr(drop, "ref_bonus_max", 0) or 0))
    current_winners = [e for e in entrants if getattr(e, "is_winner", False)]
    current_winner_ids = {w.user_id for w in current_winners}
    if old_uid not in current_winner_ids:
        await callback.answer("That user is no longer a winner.", show_alert=True)
        return

    fresh_pool = [e for e in entrants if e.user_id not in current_winner_ids]
    if not fresh_pool:
        await callback.answer("No other entrants left to pick from.", show_alert=True)
        return

    all_chats = _get_all_required_chats(drop)
    bchans = _get_drop_bonus_channels(drop)
    m_max = max(0, min(5, int(getattr(drop, "msg_bonus_max", 0) or 0)))
    replacement: GiftAirdropClaim | None = None
    for candidate in _weighted_shuffle_entrants(
        fresh_pool, ref_max, bonus_channel_count=len(bchans), msg_bonus_max=m_max
    ):
        left_any = False
        for ch in all_chats:
            if not await _check_user_joined_chat(callback.bot, int(ch["id"]), candidate.user_id):
                left_any = True
                break
        if left_any:
            continue
        replacement = candidate
        break

    if replacement is None:
        await callback.answer("No eligible replacement remains in the required chat(s).", show_alert=True)
        return

    await repo.replace_airdrop_winner(drop.id, old_uid, replacement.user_id)
    await session.commit()

    new_winners = [replacement if w.user_id == old_uid else w for w in current_winners]
    chunks = _format_airdrop_results_chunks(drop, new_winners, total_entries=len(entrants))
    reroll_text = f"🔄 <b>Updated Winners (1 Slot Rerolled)</b>\n\n{chunks[0]}"
    reroll_markup = _build_reroll_markup(drop, new_winners)

    post_targets = [(cid, mid) for cid, mid, _ in await repo.list_airdrop_post_targets(drop.id)]
    edited_targets: set[tuple[int, int]] = set()
    cb_target = (callback.message.chat.id, callback.message.message_id) if callback.message else None
    has_banner = bool(str(getattr(drop, "banner_file_id", None) or "").strip())
    for cid, mid in ((drop.card_chat_id, drop.card_message_id), *post_targets):
        if cid is None or mid is None or (cid, mid) in edited_targets:
            continue
        edited_targets.add((cid, mid))
        with suppress(TelegramAPIError):
            if has_banner:
                await callback.bot.edit_message_caption(
                    chat_id=cid,
                    message_id=mid,
                    caption=_safe_caption_html(reroll_text, 1024),
                    reply_markup=reroll_markup if cid == drop.creator_id else None,
                )
            else:
                await callback.bot.edit_message_text(
                    chat_id=cid,
                    message_id=mid,
                    text=reroll_text,
                    reply_markup=reroll_markup if cid == drop.creator_id else None,
                    link_preview_options=_NO_LINK_PREVIEW,
                )

    if callback.message and cb_target not in edited_targets:
        with suppress(TelegramAPIError):
            await callback.message.edit_text(
                reroll_text,
                reply_markup=reroll_markup,
                link_preview_options=_NO_LINK_PREVIEW,
            )

    gift_html = html.escape(drop.gift_label)
    host_html = html.escape(_format_airdrop_host(drop))
    with suppress(TelegramAPIError):
        await callback.bot.send_message(
            chat_id=replacement.user_id,
            text=(
                f"🎉 <b>Congratulations! You won the reroll!</b>\n"
                f"The host (<b>{host_html}</b>) will deliver your <b>{gift_html}</b> prize directly!\n\n"
                f"{chunks[0]}"
            ),
            link_preview_options=_NO_LINK_PREVIEW,
        )
    with suppress(TelegramAPIError):
        await callback.bot.send_message(
            chat_id=old_uid,
            text=(
                f"🔄 <b>Giveaway Reroll Notice</b>\n"
                f"The host (<b>{host_html}</b>) has rerolled your slot for <b>{gift_html}</b>, so it was reassigned.\n\n"
                f"{chunks[0]}"
            ),
            link_preview_options=_NO_LINK_PREVIEW,
        )
    await callback.answer("Replaced 1 winner!")


@router.callback_query(F.data.startswith("adnoreroll:"))
async def cb_airdrop_no_reroll(callback: CallbackQuery, session: AsyncSession) -> None:
    code = (callback.data or "").split(":", 1)[1].strip()
    user_id = callback.from_user.id if callback.from_user else 0
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None:
        await callback.answer("Giveaway not found.", show_alert=True)
        return
    if drop.creator_id != user_id and not _is_bot_owner(user_id):
        await callback.answer("Only the giveaway host can finalize winners.", show_alert=True)
        return
    if drop.is_active:
        await callback.answer("Wait until this giveaway ends first.", show_alert=True)
        return

    entrants = await repo.list_airdrop_claims(drop.id)
    winners = [e for e in entrants if getattr(e, "is_winner", False)]
    chunks = _format_airdrop_results_chunks(drop, winners, total_entries=len(entrants))
    final_text = f"✅ <b>Final Winners Confirmed</b>\n\n{chunks[0]}"

    if callback.message:
        has_media = bool(
            getattr(callback.message, "photo", None)
            or getattr(callback.message, "animation", None)
            or getattr(callback.message, "video", None)
            or getattr(callback.message, "document", None)
        )
        with suppress(TelegramAPIError):
            if has_media:
                await callback.message.edit_caption(
                    caption=_safe_caption_html(final_text, 1024),
                    reply_markup=None,
                )
            else:
                await callback.message.edit_text(
                    final_text,
                    reply_markup=None,
                    link_preview_options=_NO_LINK_PREVIEW,
                )
    await callback.answer("Winners confirmed — giveaway closed.")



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
        await callback.answer("Giveaway not found.", show_alert=True)
        return
    if not drop.is_active:
        await callback.answer("This giveaway has already ended.", show_alert=True)
        return
    if callback.from_user.id != drop.creator_id:
        await callback.answer("Only the creator can post this giveaway.", show_alert=True)
        return

    existing_posts = await repo.list_airdrop_post_targets(drop.id)
    posted_ids = {cid for cid, _, _ in existing_posts}
    if group_id in posted_ids:
        await callback.answer("Already posted in that channel/group!", show_alert=True)
        return
    if len(posted_ids) >= MAX_AIRDROP_POST_TARGETS:
        await callback.answer(
            f"Maximum of {MAX_AIRDROP_POST_TARGETS} channels/groups already posted.",
            show_alert=True,
        )
        return

    ok_chat_id, _, _, err_html = await _resolve_required_chat(
        callback.bot, group_id, host_user_id=callback.from_user.id
    )
    if err_html or ok_chat_id is None:
        plain_err = re.sub(r"<[^>]+>", "", err_html or "You must be an admin in that group and I must be added there.")
        await callback.answer(plain_err[:190], show_alert=True)
        return

    claims = await repo.list_airdrop_claims(drop.id)
    bot_username = await _get_bot_username(callback.bot)
    text, markup = _build_airdrop_card(drop, claims, bot_username=bot_username)
    try:
        posted = await _send_airdrop_card_message(
            callback.bot,
            group_id,
            drop,
            text,
            markup,
        )
    except TelegramAPIError as exc:
        await callback.answer(f"Could not post to group: {str(exc)[:120]}", show_alert=True)
        return

    posted_ids.add(posted.chat.id)
    _AIRDROP_LAST_CARD_REFRESH[drop.code] = time.monotonic()
    _AIRDROP_LAST_RENDERED[drop.code] = text
    await repo.upsert_airdrop_post_target(
        drop.id,
        posted.chat.id,
        posted.message_id,
        title=posted.chat.title or getattr(posted.chat, "username", None),
    )
    if drop.card_chat_id is None or drop.card_chat_id == drop.creator_id:
        await repo.set_airdrop_card_target(
            drop.id,
            card_chat_id=posted.chat.id,
            card_message_id=posted.message_id,
        )
    auto_locked_note = ""
    should_broadcast = False
    if drop.required_chat_id is None:
        req_id, req_title, req_url = await _chat_info_to_required_meta(callback.bot, posted.chat)
        await repo.set_airdrop_required_chat(
            drop.id,
            required_chat_id=req_id,
            required_chat_title=req_title,
            required_chat_url=req_url,
        )
        should_broadcast = True
        auto_locked_note = (
            f"\n🔒 <b>Member Gate Locked:</b> Only members of <b>{html.escape(req_title)}</b> can win "
            f"(users joining from broadcast must join first)."
        )
    await session.commit()
    if should_broadcast or not drop.broadcast_sent:
        _spawn_airdrop_broadcast(callback.bot, drop.id)

    dur_label = _format_duration_label(drop.duration_sec)
    count_now = len(posted_ids)
    owned_groups = await _get_owned_groups(callback.bot, session, callback.from_user.id)
    next_markup = (
        _build_airdrop_post_markup(code, owned_groups, posted_ids)
        if count_now < MAX_AIRDROP_POST_TARGETS
        else None
    )
    more_line = (
        f"\n\nTap another channel/group below to post to more (<b>{count_now}/{MAX_AIRDROP_POST_TARGETS}</b> posted)."
        if count_now < MAX_AIRDROP_POST_TARGETS
        else f"\n\n✅ Reached the <b>{MAX_AIRDROP_POST_TARGETS}/{MAX_AIRDROP_POST_TARGETS}</b> posted channels/groups limit."
    )
    if callback.message:
        try:
            await callback.message.edit_text(
                f"✅ Posted the <b>Giveaway</b> card for <b>{html.escape(drop.gift_label)}</b> "
                f"in <b>{html.escape(posted.chat.title or 'the group')}</b>! (<b>{count_now}/{MAX_AIRDROP_POST_TARGETS}</b>){auto_locked_note}\n"
                f"<i>All posted cards stay synced for entries &amp; {dur_label} timer, and update automatically with {drop.total_slots} winner(s).</i>{more_line}",
                reply_markup=next_markup,
            )
        except TelegramAPIError:
            pass
    await callback.answer(f"Giveaway posted ({count_now}/{MAX_AIRDROP_POST_TARGETS})!")


@router.callback_query(F.data.startswith("adchan:"))
async def cb_airdrop_post_to_channel(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to post to a channel.", show_alert=True)
        return
    code = (callback.data or "").split(":", 1)[1].strip()
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None:
        await callback.answer("Giveaway not found.", show_alert=True)
        return
    if not drop.is_active:
        await callback.answer("This giveaway has already ended.", show_alert=True)
        return
    if callback.from_user.id != drop.creator_id:
        await callback.answer("Only the creator can post this giveaway.", show_alert=True)
        return

    existing_posts = await repo.list_airdrop_post_targets(drop.id)
    posted_ids = {cid for cid, _, _ in existing_posts}
    if len(posted_ids) >= MAX_AIRDROP_POST_TARGETS:
        await callback.answer(
            f"Maximum of {MAX_AIRDROP_POST_TARGETS}/{MAX_AIRDROP_POST_TARGETS} channels/groups already posted.",
            show_alert=True,
        )
        return

    remaining = MAX_AIRDROP_POST_TARGETS - len(posted_ids)
    _clear_other_wizards(callback.from_user.id, keep="airdrop_post")
    AIRDROP_POST_WIZARD[callback.from_user.id] = code
    sent = await callback.message.answer(
        f"📢 <b>Post Giveaway to Channel / Group ({len(posted_ids)}/{MAX_AIRDROP_POST_TARGETS} posted)</b>\n\n"
        f"Send 1 or up to <b>{remaining}</b> channel/group <code>@username</code>s (separated by space or new line), "
        f"public <code>t.me/</code> links, chat IDs (like <code>-100...</code>), "
        f"or <b>forward</b> any post from it here.\n\n"
        f"<i>Required: <b>you must be an admin/owner</b> there, and <b>I must be added</b> (as admin with Post Messages permission in channels).</i>\n"
        f"<i>Type /cancel to stop.</i>"
    )
    _track_msg(callback.from_user.id, sent.message_id)
    await callback.answer()


@router.inline_query(F.query.startswith("drop_"))
async def inline_airdrop_query(inline_query: InlineQuery, session: AsyncSession) -> None:
    code = (inline_query.query or "")[5:].strip()
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    # Telegram inline mode doesn't expose the target chat ID, so restrict inline cards
    # to the bot owner on airdrops whose hosting chat was already admin-verified.
    if (
        drop is None
        or drop.creator_id != inline_query.from_user.id
        or drop.required_chat_id is None
        or not _is_bot_owner(inline_query.from_user.id)
    ):
        await inline_query.answer([], cache_time=1, is_personal=True)
        return
    claims = await repo.list_airdrop_claims(drop.id)
    bot_username = await _get_bot_username(inline_query.bot)
    card_text, markup = _build_airdrop_card(drop, claims, bot_username=bot_username)
    result = InlineQueryResultArticle(
        id=f"drop_{drop.code}",
        title=f"🎁 Giveaway: {drop.total_slots}× {drop.gift_label}",
        description=f"{_format_duration_label(drop.duration_sec)} random giveaway — tap to post!",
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
    _AIRDROP_LAST_CARD_REFRESH[drop.code] = time.monotonic()
    await repo.set_airdrop_card_target(
        drop.id, inline_message_id=chosen.inline_message_id
    )


async def claim_airdrop_deep_link(
    message: Message,
    session: AsyncSession,
    code: str,
    *,
    referred_by: int | None = None,
) -> None:
    if not message.from_user:
        return
    _, reply_html, markup = await _process_airdrop_entry(
        message.bot,
        session,
        code,
        message.from_user.id,
        message.from_user.username,
        message.from_user.first_name,
        from_private=message.chat.type == "private",
        referred_by=referred_by,
    )
    await message.reply(reply_html, reply_markup=markup)



async def launch_start_action(
    callback: CallbackQuery, session: AsyncSession, action: str
) -> None:
    """Launch DM workflows from the /start inline menu without tracking the banner message."""
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to continue.", show_alert=True)
        return
    await _ensure_dm_user(session, callback.from_user)
    user_id = callback.from_user.id
    chat_id = callback.message.chat.id
    bot = callback.bot

    if action == "giveaways":
        sent = await bot.send_message(
            chat_id=chat_id,
            text=(
                "🎉 <b>Free Giveaways Hub</b>\n\n"
                "Choose the type of free giveaway you want to launch:\n"
                "• 🎉 <b>Giveaway</b> — Timed raffle with Must-Join gate, ref bonus &amp; Reroll\n"
                "• 🏁 <b>Chat Race</b> — Most messages sent before the timer ends\n"
                "• ⏳ <b>Hold Still</b> — Last member to message before silence timer wins"
            ),
            reply_markup=InlineKeyboardMarkup(
                inline_keyboard=[
                    [InlineKeyboardButton(text="🎉 Giveaway", callback_data="start:giveaway_raffle")],
                    [
                        InlineKeyboardButton(text="🏁 Chat Race", callback_data="start:race"),
                        InlineKeyboardButton(text="⏳ Hold Still", callback_data="start:holdstill"),
                    ],
                    [InlineKeyboardButton(text="« Close", callback_data="start:close")],
                ]
            ),
        )
        _track_msg(user_id, sent.message_id)
        schedule_auto_delete(bot, chat_id, sent.message_id, delay_sec=AUTO_DELETE_DELAY_SEC)
        await callback.answer()
        return

    if action in {"airdrop", "giveaway_raffle"}:
        _clear_other_wizards(user_id, keep="airdrop")
        AIRDROP_WIZARD[user_id] = _airdrop_default_state(_default_user_host_name(callback.from_user))
        sent = await bot.send_message(
            chat_id=chat_id,
            text=(
                f"🎉 <b>Giveaway — Step 1/6: Number of Winners</b>\n"
                f"Run a timed luck-based giveaway (Star gifts or your own custom prize)! Everyone enters via DM and random winners are drawn automatically.\n\n"
                f"<i>Tap a number below or type any number from 1 to {MAX_SENDGIFT_RECIPIENTS}:</i>"
            ),
            reply_markup=_airdrop_slots_keyboard(),
        )
        _track_msg(user_id, sent.message_id)
        schedule_auto_delete(bot, chat_id, sent.message_id, delay_sec=AUTO_DELETE_DELAY_SEC)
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

    if action in {"race", "holdstill"}:
        mode = "race" if action == "race" else "still"
        mode_title = "🏁 Chat Race" if mode == "race" else "⏳ Hold Still"
        _clear_other_wizards(user_id, keep="giveaway")
        GIVEAWAY_WIZARD[user_id] = {
            "group_id": group.group_id,
            "group_display": group_display,
            "step": "duration",
            "mode": mode,
            "duration_sec": 7200 if mode == "race" else 120,
            "prize": "300 stars",
        }
        sent = await bot.send_message(
            chat_id=chat_id,
            text=(
                f"{mode_title} — {group_display}\n\n"
                f"Pick how long the giveaway should run:"
            ),
            reply_markup=_giveaway_duration_keyboard(group.group_id, mode),
        )
        _track_msg(user_id, sent.message_id)
        schedule_auto_delete(bot, chat_id, sent.message_id, delay_sec=AUTO_DELETE_DELAY_SEC)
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
                f"<i>Admins and owners are excluded from Chat Races &amp; Hold Still (they can still win timed giveaways).</i>"
            ),
            reply_markup=_giveaway_mode_keyboard(group.group_id),
        )
        _track_msg(user_id, sent.message_id)
        schedule_auto_delete(bot, chat_id, sent.message_id, delay_sec=AUTO_DELETE_DELAY_SEC)
        await callback.answer()
        return


async def _trigger_airdrop_end_now(
    bot: Bot,
    session: AsyncSession,
    drop: GiftAirdrop,
) -> tuple[bool, str]:
    """Atomically closes an active airdrop and launches the winner draw immediately."""
    if drop.code in _DRAW_RUNNING_CODES:
        return False, "⏳ That giveaway is already drawing winners right now!"
    repo = GuardianRepository(session)
    closed = await repo.close_airdrop_for_draw(drop.id)
    await session.commit()
    if not closed:
        return False, "🏁 That giveaway has already ended."
    _AIRDROP_CLOSED_CODES.add(drop.code)
    _AIRDROP_LAST_CARD_REFRESH.pop(drop.code, None)
    _AIRDROP_LAST_RENDERED.pop(drop.code, None)
    _DRAW_RUNNING_CODES.add(drop.code)
    _track_bg_task(_run_airdrop_draw_job(bot, drop.id, drop.code), is_draw=True)
    return (
        True,
        f"🏁 <b>Ending giveaway now!</b>\n\n"
        f"• <b>Prize:</b> {drop.total_slots}× {html.escape(drop.gift_label)}\n"
        f"• <b>Entries:</b> {drop.claimed_slots}\n"
        f"• <b>Code:</b> <code>{html.escape(drop.code)}</code>\n\n"
        f"<i>Drawing random winner(s), updating the post, and DMing all entrants...</i>",
    )


@router.callback_query(F.data.startswith("adend:"))
async def cb_endairdrop_action(callback: CallbackQuery, session: AsyncSession) -> None:
    parts = (callback.data or "").split(":", 2)
    action = parts[1] if len(parts) > 1 else ""
    if action == "cancel":
        if callback.message:
            with suppress(TelegramAPIError):
                await callback.message.edit_text("Cancelled — giveaway continues running.", reply_markup=None)
        await callback.answer("Cancelled.")
        return

    if action != "go" or len(parts) < 3:
        await callback.answer()
        return

    code = parts[2].strip()
    user_id = callback.from_user.id
    repo = GuardianRepository(session)
    drop = await repo.get_gift_airdrop_by_code(code)
    if drop is None:
        await callback.answer("Giveaway not found.", show_alert=True)
        return
    if drop.creator_id != user_id and not _is_bot_owner(user_id):
        await callback.answer("Only the creator or bot owner can end this giveaway.", show_alert=True)
        return
    if not drop.is_active:
        await callback.answer("This giveaway has already ended.", show_alert=True)
        return

    ok, resp_html = await _trigger_airdrop_end_now(callback.bot, session, drop)
    if callback.message:
        with suppress(TelegramAPIError):
            await callback.message.edit_text(resp_html, reply_markup=None)
    await callback.answer("Drawing winners now!" if ok else "Already drawing.")


@router.message(Command("eligibility"))
async def cmd_eligibility(message: Message, session: AsyncSession) -> None:
    """Returns a minimal PNG eligibility card ONLY, or an empty-state PNG card with bot logo."""
    if not message.from_user:
        return
    from utils.rank_cards import (
        fetch_user_avatar_bytes,
        render_eligibility_card_png,
        render_no_active_giveaway_png,
    )

    user = message.from_user
    repo = GuardianRepository(session)
    parts = (message.text or "").split(maxsplit=1)
    arg_code = parts[1].strip() if len(parts) > 1 else ""

    drop: GiftAirdrop | None = None
    if arg_code:
        cand = await repo.get_gift_airdrop_by_code(arg_code)
        if cand is not None and bool(getattr(cand, "is_active", False)):
            drop = cand
    elif message.chat.type in {"group", "supergroup"}:
        drop = await repo.get_latest_active_airdrop_for_chat(message.chat.id)
    elif message.chat.type == "private":
        active_drops = await repo.list_active_airdrops()
        for cand in active_drops:
            if int(cand.creator_id) == user.id or await repo.get_airdrop_claim(cand.id, user.id) is not None:
                drop = cand
                break
        if drop is None and active_drops:
            drop = active_drops[0]

    bot_username = await _get_bot_username(message.bot)
    if drop is None:
        empty_png = render_no_active_giveaway_png(
            group_title=getattr(message.chat, "title", None)
            if message.chat.type in {"group", "supergroup", "channel"}
            else None,
            group_username=getattr(message.chat, "username", None)
            if message.chat.type in {"group", "supergroup", "channel"}
            else None,
            bot_username=bot_username,
        )
        await message.reply_photo(
            photo=BufferedInputFile(empty_png, filename="eligibility_none.png"),
        )
        return

    await _refresh_drop_chat_metadata(message.bot, drop)
    all_chats = _get_all_required_chats(drop)
    joined_req = 0
    for ch in all_chats:
        if await _check_user_joined_chat(message.bot, int(ch["id"]), user.id):
            joined_req += 1

    bchans = _get_drop_bonus_channels(drop)
    ch_bonus = 0
    for bch in bchans:
        if await _check_user_joined_chat(message.bot, int(bch["id"]), user.id):
            ch_bonus += 1

    msg_chat_id, msg_ctitle, _ = _get_drop_msg_chat(drop)
    msgs_done = await repo.get_user_airdrop_message_count(msg_chat_id, drop.code, user.id)
    if (
        getattr(drop, "msg_chat_id", None) is None
        and msgs_done == 0
        and message.chat.type in {"group", "supergroup"}
        and message.chat.id != msg_chat_id
    ):
        msgs_done = await repo.get_user_airdrop_message_count(message.chat.id, drop.code, user.id)
    msgs_req = max(0, int(getattr(drop, "min_messages", 0) or 0))
    msg_per = max(0, int(getattr(drop, "msg_bonus_per", 0) or 0))
    msg_max = max(0, min(5, int(getattr(drop, "msg_bonus_max", 0) or 0)))
    msg_bonus = min(msg_max, msgs_done // msg_per) if (msg_max > 0 and msg_per > 0) else 0

    existing_claim = await repo.get_airdrop_claim(drop.id, user.id)
    inv_bonus = int(getattr(existing_claim, "bonus_entries", 0) or 0) if existing_claim else 0

    avatar_bytes = await fetch_user_avatar_bytes(message.bot, user.id)
    png_bytes = render_eligibility_card_png(
        user_id=user.id,
        first_name=user.first_name or f"User {user.id}",
        username=user.username,
        group_title=str(drop.required_chat_title or message.chat.title or "Giveaway"),
        group_username=(
            getattr(message.chat, "username", None)
            if message.chat.id == drop.required_chat_id
            else None
        ),
        prize_label=drop.gift_label or "Giveaway",
        messages_completed=msgs_done,
        messages_required=msgs_req,
        joined_required=joined_req,
        total_required=len(all_chats),
        channel_bonus=ch_bonus,
        msg_bonus=msg_bonus,
        invite_bonus=inv_bonus,
        avatar_bytes=avatar_bytes,
        bot_username=bot_username,
    )
    await message.reply_photo(
        photo=BufferedInputFile(png_bytes, filename=f"eligibility_{drop.code}.png"),
    )


@router.callback_query(F.data.startswith("wadm:"))
async def cb_webapp_dm_preview_action(callback: CallbackQuery, session: AsyncSession) -> None:
    """Handles Launch / Discard buttons on giveaway previews sent from the Mini App to DM."""
    raw = (callback.data or "").split(":", 2)
    if len(raw) != 3:
        await callback.answer("Invalid preview action.", show_alert=True)
        return
    _, action, token = raw
    from webapp_api import consume_dm_preview_draft, peek_dm_preview_draft, post_webapp_giveaway_card

    draft = peek_dm_preview_draft(token)
    if draft is None:
        await callback.answer("This preview expired. Send a new preview from the Mini App.", show_alert=True)
        return
    if int(draft.get("user_id", 0)) != callback.from_user.id:
        await callback.answer("Only the host who created this preview can use it.", show_alert=True)
        return

    if action == "discard":
        consume_dm_preview_draft(token)
        with suppress(TelegramAPIError):
            if callback.message:
                await callback.message.delete()
        await callback.answer("Preview discarded.")
        return

    if action != "launch":
        await callback.answer("Unknown action.", show_alert=True)
        return

    draft = consume_dm_preview_draft(token)
    if draft is None:
        await callback.answer("Already launched or expired.", show_alert=True)
        return

    repo = GuardianRepository(session)
    me = await callback.bot.get_me()
    code = f"wa{secrets.token_hex(4)}"
    duration_sec = int(draft["duration_sec"])
    ends_at = datetime.now(timezone.utc) + timedelta(seconds=duration_sec)
    primary = draft["primary"]
    extras = draft["extras"]
    resolved_bonus = draft["bonus"]
    target_group_id = int(draft["target_group_id"])
    target_chat_title = str(draft.get("target_chat_title") or primary["title"])[:255]

    drop = await repo.create_gift_airdrop(
        code=code,
        creator_id=callback.from_user.id,
        creator_username=callback.from_user.username,
        host_name=draft.get("host_name"),
        gift_id=None,
        gift_label=draft["prize"],
        gift_cost=0,
        comment=draft["note"],
        total_slots=int(draft["winners"]),
        subtotal_stars=0,
        fee_stars=0,
        total_stars=0,
        duration_sec=duration_sec,
        ends_at=ends_at,
        required_chat_id=int(primary["id"]),
        required_chat_title=str(primary["title"]),
        required_chat_url=primary.get("url"),
        extra_required_chats=json.dumps(extras) if extras else None,
        bonus_channels=json.dumps(resolved_bonus) if resolved_bonus else None,
        min_messages=int(draft["min_messages"]),
        msg_chat_id=draft.get("msg_chat_id"),
        msg_chat_title=draft.get("msg_chat_title"),
        msg_chat_url=draft.get("msg_chat_url"),
        msg_bonus_per=int(draft["msg_per"]),
        msg_bonus_max=int(draft["msg_max"]),
        ref_bonus_max=int(draft["ref_max"]),
        is_custom_prize=True,
    )
    await session.commit()

    try:
        posted = await post_webapp_giveaway_card(
            callback.bot,
            drop,
            chat_id=target_group_id,
            bot_username=me.username,
            banner_bytes=draft.get("banner_bytes"),
            banner_ext=str(draft.get("banner_ext") or "png"),
        )
        await repo.set_airdrop_card_target(
            drop.id,
            card_chat_id=posted.chat.id,
            card_message_id=posted.message_id,
        )
        await repo.upsert_airdrop_post_target(
            drop.id,
            posted.chat.id,
            posted.message_id,
            title=target_chat_title,
        )
        drop.card_chat_id = posted.chat.id
        drop.card_message_id = posted.message_id
        if getattr(posted, "photo", None):
            drop.banner_file_id = posted.photo[-1].file_id
        await session.commit()
    except TelegramAPIError as exc:
        await session.delete(drop)
        await session.commit()
        await callback.answer(
            f"Could not post in {target_chat_title}. Check bot posting rights.",
            show_alert=True,
        )
        logger.warning("DM draft launch failed in %s: %s", target_group_id, exc)
        return

    cross_dests = draft.get("cross_post") or []
    posted_names = [target_chat_title]
    for xdest in cross_dests:
        try:
            xposted = await post_webapp_giveaway_card(
                callback.bot,
                drop,
                chat_id=int(xdest["id"]),
                bot_username=me.username,
                banner_bytes=draft.get("banner_bytes"),
                banner_ext=str(draft.get("banner_ext") or "png"),
            )
            await repo.upsert_airdrop_post_target(
                drop.id,
                xposted.chat.id,
                xposted.message_id,
                title=str(xdest["title"])[:255],
            )
            posted_names.append(str(xdest["title"]))
        except TelegramAPIError as exc:
            logger.warning("DM draft cross-post failed in %s: %s", xdest.get("id"), exc)
    if cross_dests:
        await session.commit()

    _spawn_airdrop_broadcast(callback.bot, drop.id)

    with suppress(TelegramAPIError):
        if callback.message:
            await callback.message.edit_reply_markup(reply_markup=None)
    entry_link = (
        f"\nEntry link: https://t.me/{html.escape(me.username)}?start=drop_{drop.code}"
        if me.username
        else ""
    )
    await callback.bot.send_message(
        chat_id=callback.from_user.id,
        text=(
            f"🚀 <b>Giveaway Launched!</b>\n"
            f"Posted to <b>{html.escape(', '.join(posted_names))}</b>.{entry_link}"
        ),
    )
    await callback.answer("Giveaway launched!")

