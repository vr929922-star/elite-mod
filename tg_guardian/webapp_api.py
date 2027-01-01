from __future__ import annotations

import hashlib
import hmac
import html
import json
import logging
import mimetypes
import os
import secrets
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl

from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from aiohttp import web

from config import get_settings
from database.engine import get_session_factory
from database.models import GiftAirdrop
from database.repositories import GuardianRepository
from utils.rank_cards import (
    fetch_user_avatar_bytes,
    render_eligibility_card_png,
    render_no_active_giveaway_png,
)

logger = logging.getLogger("elitemoderationbot.webapp_api")

_INIT_DATA_MAX_AGE_SEC = 86400
_ADMIN_GROUPS_CACHE: dict[int, tuple[float, list[dict[str, Any]]]] = {}
_ADMIN_CACHE_TTL_SEC = 60.0
_MAX_REQUIRED_CHANNELS = 5
_MAX_BONUS_CHANNELS = 2
_MAX_CROSS_POST_CHATS = 4
_DM_PREVIEW_TTL_SEC = 7200.0
_DM_PREVIEW_DRAFTS: dict[str, dict[str, Any]] = {}
_CHAT_AVATAR_CACHE: dict[int, tuple[float, bytes | None]] = {}
_CHAT_AVATAR_TTL_SEC = 600.0
_LIVE_CHAT_META_CACHE: dict[int, tuple[float, dict[str, Any]]] = {}
_LIVE_CHAT_META_TTL_SEC = 300.0


def _prune_dm_preview_drafts() -> None:
    now = time.monotonic()
    stale = [k for k, v in _DM_PREVIEW_DRAFTS.items() if now - float(v.get("created_mono", 0)) > _DM_PREVIEW_TTL_SEC]
    for k in stale:
        _DM_PREVIEW_DRAFTS.pop(k, None)


def peek_dm_preview_draft(token: str) -> dict[str, Any] | None:
    _prune_dm_preview_drafts()
    return _DM_PREVIEW_DRAFTS.get((token or "").strip())


def consume_dm_preview_draft(token: str) -> dict[str, Any] | None:
    _prune_dm_preview_drafts()
    return _DM_PREVIEW_DRAFTS.pop((token or "").strip(), None)


def verify_telegram_init_data(
    init_data: str,
    bot_token: str,
    *,
    max_age_sec: int = _INIT_DATA_MAX_AGE_SEC,
) -> dict[str, Any] | None:
    """Validates Telegram Mini App initData using official HMAC-SHA256 verification."""
    raw = (init_data or "").strip()
    if not raw or not bot_token:
        return None
    pairs = parse_qsl(raw, keep_blank_values=True)
    if not pairs:
        return None
    data: dict[str, str] = {}
    received_hash = ""
    for k, v in pairs:
        if k == "hash":
            received_hash = v
        else:
            data[k] = v
    if not received_hash:
        return None
    data_check_string = "\n".join(f"{k}={data[k]}" for k in sorted(data.keys()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode("utf-8"), hashlib.sha256).digest()
    computed_hash = hmac.new(
        secret_key, data_check_string.encode("utf-8"), hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(computed_hash, received_hash):
        return None

    try:
        auth_date = int(data.get("auth_date", "0"))
    except ValueError:
        return None
    now_ts = int(time.time())
    if auth_date <= 0 or (now_ts - auth_date) > max_age_sec or (auth_date - now_ts) > 300:
        return None

    user_raw = data.get("user")
    if not user_raw:
        return None
    try:
        user_obj = json.loads(user_raw)
    except (ValueError, TypeError):
        return None
    if not isinstance(user_obj, dict) or not user_obj.get("id"):
        return None
    return user_obj


def _extract_verified_user(request: web.Request, bot_token: str) -> dict[str, Any] | None:
    init_data = (
        request.headers.get("X-Telegram-Init-Data")
        or request.query.get("initData")
        or ""
    )
    return verify_telegram_init_data(init_data, bot_token)


def _normalize_handle_ref(raw: str) -> str:
    txt = str(raw or "").strip()
    for prefix in ("https://t.me/", "http://t.me/", "t.me/"):
        if txt.lower().startswith(prefix):
            txt = txt[len(prefix) :]
            break
    if txt.startswith("c/"):
        inner_id = txt[2:].split("?", 1)[0].split("/", 1)[0].strip()
        if inner_id.isdigit():
            return f"-100{inner_id}"
    txt = txt.split("?", 1)[0].split("/", 1)[0].strip()
    if not txt:
        return ""
    if txt.lstrip("-").isdigit():
        return txt
    return txt if txt.startswith("@") else f"@{txt}"


def _parse_json_list(raw: str | None) -> list[dict[str, Any]]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [item for item in parsed if isinstance(item, dict)]
    except (ValueError, TypeError):
        pass
    return []


def _initials(title: str) -> str:
    parts = [p for p in (title or "G").strip().split() if p]
    if not parts:
        return "G"
    if len(parts) == 1:
        return parts[0][:2].upper()
    return (parts[0][0] + parts[1][0]).upper()


async def _is_user_member(bot: Bot, chat_id: int, user_id: int) -> bool:
    try:
        member = await bot.get_chat_member(chat_id, user_id)
        status = getattr(member, "status", None)
        if status in {"creator", "administrator", "member"}:
            return True
        if status == "restricted":
            return bool(getattr(member, "is_member", False))
        return False
    except TelegramAPIError:
        return False


async def _is_user_admin(bot: Bot, chat_id: int, user_id: int) -> str | None:
    try:
        member = await bot.get_chat_member(chat_id, user_id)
        status = getattr(member, "status", None)
        if status == "creator":
            return "Owner"
        if status == "administrator":
            return "Admin"
    except TelegramAPIError:
        return None
    return None


async def _can_bot_verify_joins(bot: Bot, chat: Any, bot_id: int, ref: str) -> str | None:
    """Return an error string if the bot cannot verify joins in chat, else None.

    Matches the bot DM wizard: host admin is NOT required for bonus join entries.
    For channels, Telegram requires the bot to be admin; for groups/supergroups,
    being a member is enough.
    """
    chat_type = getattr(chat, "type", None)
    if chat_type not in {"channel", "group", "supergroup"}:
        return f"{ref} must be a Telegram channel or group."
    try:
        member = await bot.get_chat_member(int(chat.id), bot_id)
        status = getattr(member, "status", None)
        if status in {"left", "kicked"}:
            return f"Add the bot to {ref} first so it can verify joins."
        if chat_type == "channel" and status not in {"administrator", "creator"}:
            return f"Bot must be an admin in {ref} to verify channel joins."
    except TelegramAPIError:
        return f"Add the bot to {ref} (as admin for channels) so it can verify joins."
    return None


def _get_all_required_chats(drop: GiftAirdrop) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if drop.required_chat_id:
        out.append(
            {
                "id": int(drop.required_chat_id),
                "title": str(drop.required_chat_title or f"Chat {drop.required_chat_id}"),
                "url": drop.required_chat_url,
            }
        )
    seen = {int(c["id"]) for c in out}
    for item in _parse_json_list(getattr(drop, "extra_required_chats", None)):
        try:
            cid = int(item.get("id"))
        except (TypeError, ValueError):
            continue
        if cid in seen:
            continue
        seen.add(cid)
        out.append(
            {
                "id": cid,
                "title": str(item.get("title") or f"Chat {cid}"),
                "url": item.get("url"),
            }
        )
    return out


def _get_bonus_channels(drop: GiftAirdrop) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in _parse_json_list(getattr(drop, "bonus_channels", None)):
        try:
            cid = int(item.get("id"))
        except (TypeError, ValueError):
            continue
        out.append(
            {
                "id": cid,
                "title": str(item.get("title") or f"Chat {cid}"),
                "url": item.get("url"),
            }
        )
    return out[:_MAX_BONUS_CHANNELS]


def _get_msg_chat_info(drop: GiftAirdrop) -> tuple[int | None, str, str]:
    msg_cid = getattr(drop, "msg_chat_id", None)
    if msg_cid:
        title = str(
            getattr(drop, "msg_chat_title", None)
            or drop.required_chat_title
            or f"Chat {msg_cid}"
        )
        url = str(getattr(drop, "msg_chat_url", None) or "")
        handle = _chat_handle_display({"id": int(msg_cid), "title": title, "url": url})
        return int(msg_cid), title, handle
    fallback_cid = drop.card_chat_id or drop.required_chat_id
    if not fallback_cid:
        return None, "the group", "the group"
    title = str(drop.required_chat_title or f"Chat {fallback_cid}")
    url = str(drop.required_chat_url or "")
    handle = _chat_handle_display({"id": int(fallback_cid), "title": title, "url": url})
    return int(fallback_cid), title, handle


async def _resolve_msg_chat_for_giveaway(
    bot: Bot,
    me_id: int,
    raw_ref: Any,
    target_group_id: int,
    *,
    required: bool,
) -> tuple[dict[str, Any] | None, str | None]:
    ref = _normalize_handle_ref(str(raw_ref or ""))
    if not ref:
        if not required:
            return None, None
        ref = str(target_group_id)
    try:
        chat = await bot.get_chat(ref)
    except TelegramAPIError:
        if not required and not str(raw_ref or "").strip():
            return None, None
        return None, f"Could not access {ref}. Add the bot to that group first."

    chat_type = getattr(chat, "type", None)
    if chat_type == "channel":
        if not required and not str(raw_ref or "").strip():
            return None, None
        return (
            None,
            f"{ref} is a channel where members cannot send messages. Pick a group chat for Required Messages.",
        )
    if chat_type not in {"group", "supergroup"}:
        return None, f"{ref} must be a Telegram group chat for Required Messages."

    cid = int(chat.id)
    try:
        member = await bot.get_chat_member(cid, me_id)
        status = getattr(member, "status", None)
        if status in {"left", "kicked"}:
            return None, f"Add the bot to {ref} first so it can count messages."
    except TelegramAPIError:
        return None, f"Add the bot to {ref} first so it can count messages."

    uname = getattr(chat, "username", None)
    url = f"https://t.me/{uname}" if uname else getattr(chat, "invite_link", None)
    title = str(getattr(chat, "title", None) or ref)[:255]
    return {"id": cid, "title": title, "url": url}, None


async def _hydrate_chat_meta_by_id(bot: Bot, item: dict[str, Any]) -> dict[str, Any]:
    """Always resolve live title & @username from Telegram by permanent numeric chat ID."""
    try:
        cid = int(item["id"])
    except (TypeError, ValueError, KeyError):
        return item
    now_mono = time.monotonic()
    cached = _LIVE_CHAT_META_CACHE.get(cid)
    if cached and (now_mono - cached[0]) < _LIVE_CHAT_META_TTL_SEC:
        meta = cached[1]
        return {**item, "title": meta["title"], "url": meta["url"] or item.get("url")}
    try:
        chat = await bot.get_chat(cid)
        title = str(getattr(chat, "title", None) or item.get("title") or cid)[:255]
        uname = getattr(chat, "username", None)
        url = f"https://t.me/{uname}" if uname else (getattr(chat, "invite_link", None) or item.get("url"))
        meta = {"title": title, "url": url}
        _LIVE_CHAT_META_CACHE[cid] = (now_mono, meta)
        if len(_LIVE_CHAT_META_CACHE) > 400:
            oldest = sorted(_LIVE_CHAT_META_CACHE.items(), key=lambda kv: kv[1][0])[:100]
            for k, _ in oldest:
                _LIVE_CHAT_META_CACHE.pop(k, None)
        return {**item, "title": title, "url": url}
    except TelegramAPIError:
        return item


def _chat_handle_display(item: dict[str, Any]) -> str:
    url = str(item.get("url") or "")
    if "t.me/" in url and "/+" not in url and "joinchat" not in url:
        slug = url.split("t.me/", 1)[1].split("?", 1)[0].split("/", 1)[0].strip()
        if slug:
            return f"@{slug}"
    return str(item.get("title") or item.get("id") or "Channel")


def _normalize_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


async def _serialize_giveaway(
    bot: Bot,
    repo: GuardianRepository,
    drop: GiftAirdrop,
    user_id: int,
    group_username_map: dict[int, str | None],
    *,
    member_cache: dict[int, bool] | None = None,
) -> dict[str, Any]:
    raw_req_chats = _get_all_required_chats(drop)
    raw_bonus_chats = _get_bonus_channels(drop)
    req_chats = [await _hydrate_chat_meta_by_id(bot, ch) for ch in raw_req_chats]
    bonus_chats = [await _hydrate_chat_meta_by_id(bot, bch) for bch in raw_bonus_chats]

    async def _check_member(cid: int) -> bool:
        if member_cache is not None and cid in member_cache:
            return member_cache[cid]
        ok = await _is_user_member(bot, cid, user_id)
        if member_cache is not None:
            member_cache[cid] = ok
        return ok

    now_utc = datetime.now(timezone.utc)
    ends_utc = _normalize_utc(drop.ends_at)
    created_utc = _normalize_utc(drop.created_at)
    is_actually_active = bool(drop.is_active) and (ends_utc is None or ends_utc > now_utc)

    joined_handles: list[str] = []
    joined_channel_ids: list[str] = []
    if is_actually_active:
        for ch in req_chats:
            if await _check_member(int(ch["id"])):
                joined_handles.append(_chat_handle_display(ch).lower())
                if ch.get("id") is not None:
                    joined_channel_ids.append(str(ch["id"]))

    joined_bonus_handles: list[str] = []
    if is_actually_active:
        for bch in bonus_chats:
            if await _check_member(int(bch["id"])):
                joined_bonus_handles.append(_chat_handle_display(bch).lower())

    msgs_done = 0
    msg_chat_id, msg_chat_title, msg_chat_handle = _get_msg_chat_info(drop)
    if msg_chat_id:
        live_msg_meta = await _hydrate_chat_meta_by_id(
            bot,
            {
                "id": msg_chat_id,
                "title": msg_chat_title,
                "url": getattr(drop, "msg_chat_url", None) or drop.required_chat_url,
            },
        )
        msg_chat_title = str(live_msg_meta.get("title") or msg_chat_title)
        msg_chat_handle = _chat_handle_display(live_msg_meta)
        msgs_done = await repo.get_user_airdrop_message_count(
            msg_chat_id, drop.code, user_id
        )

    claim = await repo.get_airdrop_claim(drop.id, user_id)
    inv_bonus = int(getattr(claim, "bonus_entries", 0) or 0) if claim else 0
    winners_list: list[str] = []
    user_won = False
    if not is_actually_active:
        claims = await repo.list_airdrop_claims(drop.id)
        for c in claims:
            if bool(getattr(c, "is_winner", False)):
                if int(c.user_id) == user_id:
                    user_won = True
                uname = (getattr(c, "username", None) or "").strip().lstrip("@")
                if uname:
                    winners_list.append(f"@{uname}")
                else:
                    fname = (getattr(c, "first_name", None) or "").strip()
                    winners_list.append(fname or f"User {c.user_id}")
    req_handles = [_chat_handle_display(ch) for ch in req_chats]
    msg_per = max(0, int(getattr(drop, "msg_bonus_per", 0) or 0))
    msg_max = max(0, min(5, int(getattr(drop, "msg_bonus_max", 0) or 0)))
    ref_max = max(0, int(getattr(drop, "ref_bonus_max", 0) or 0))

    gid = int(drop.required_chat_id or 0)
    primary_req = req_chats[0] if req_chats else None
    guname = group_username_map.get(gid)
    if primary_req:
        primary_disp = _chat_handle_display(primary_req)
        group_handle = primary_disp if primary_disp.startswith("@") else (f"@{guname.lstrip('@')}" if guname else primary_disp)
        group_title = str(primary_req.get("title") or drop.required_chat_title or "Giveaway")
    else:
        group_handle = f"@{guname.lstrip('@')}" if guname else ""
        group_title = str(drop.required_chat_title or "Giveaway")
    ends_at_ms = int(ends_utc.timestamp() * 1000) if ends_utc else int(time.time() * 1000)
    created_at_ms = int(created_utc.timestamp() * 1000) if created_utc else int(time.time() * 1000)
    host_display = (
        f"@{drop.creator_username.lstrip('@')}"
        if drop.creator_username
        else (drop.host_name or f"User {drop.creator_id}")
    )

    return {
        "id": drop.code,
        "code": drop.code,
        "mode": "giveaway",
        "groupId": str(gid),
        "groupTitle": group_title,
        "groupHandle": group_handle,
        "prize": str(drop.gift_label or "Giveaway"),
        "winners": int(drop.total_slots or 1),
        "hostHandle": host_display,
        "note": str(drop.comment or ""),
        "durationSec": int(drop.duration_sec or 3600),
        "endsAt": ends_at_ms,
        "createdAt": created_at_ms,
        "status": "active" if is_actually_active else "ended",
        "requiredChannels": req_handles,
        "requiredChannelIds": [str(ch["id"]) for ch in req_chats if ch.get("id") is not None],
        "minMessages": max(0, int(getattr(drop, "min_messages", 0) or 0)),
        "minMessagesChat": msg_chat_handle,
        "minMessagesChatId": str(msg_chat_id) if msg_chat_id else "",
        "bonusChannels": [
            {
                "id": str(b["id"]) if b.get("id") is not None else "",
                "handle": _chat_handle_display(b),
                "entries": 1,
            }
            for b in bonus_chats
        ],
        "messageBonus": {
            "enabled": msg_max > 0 and msg_per > 0,
            "messagesPerEntry": msg_per or 5,
            "maxBonusEntries": msg_max or 3,
        },
        "inviteBonus": {
            "enabled": ref_max > 0,
            "maxBonusEntries": ref_max or 5,
        },
        "participants": int(drop.claimed_slots or 0),
        "userEntered": claim is not None,
        "userMessagesCompleted": int(msgs_done),
        "userJoinedChannels": joined_handles,
        "userJoinedChannelIds": joined_channel_ids,
        "userJoinedBonusChannels": joined_bonus_handles,
        "userInvitesCompleted": inv_bonus,
        "winnersList": winners_list,
        "userWon": user_won,
    }


def _build_airdrop_card_fallback_html(
    drop: GiftAirdrop,
    bot_username: str | None,
    *,
    is_preview: bool = False,
) -> str:
    req_chats = _get_all_required_chats(drop)
    bonus_chats = _get_bonus_channels(drop)
    host = html.escape(
        drop.host_name
        or (
            f"@{drop.creator_username.lstrip('@')}"
            if drop.creator_username
            else "Host"
        )
    )
    prize_raw = str(drop.gift_label or "Giveaway").strip()
    winners = max(1, int(drop.total_slots or 1))
    prize_display = f"{winners}× {prize_raw}" if winners > 1 else prize_raw
    prize_html = html.escape(prize_display)
    group_html = html.escape(str(drop.required_chat_title or "the group"))
    # Always lead with 🎉 ... 🎉 so CustomEmojiRequestMiddleware maps premium emojis automatically
    lines = [
        f"<b>🎉 {prize_html} 🎉</b>",
        "",
        f"<b>Hosted By:</b> {host}",
        "",
        "<b>Giveaway Conditions:</b>",
    ]
    for ch in req_chats:
        lines.append(f"• Join {html.escape(_chat_handle_display(ch))}")
    min_msgs = max(0, int(getattr(drop, "min_messages", 0) or 0))
    if min_msgs > 0:
        _, msg_ctitle, msg_chandle = _get_msg_chat_info(drop)
        msg_target_label = msg_chandle if msg_chandle.startswith("@") else msg_ctitle
        lines.append(f"• Send <b>{min_msgs}</b> messages in {html.escape(msg_target_label)}")

    msg_per = max(0, int(getattr(drop, "msg_bonus_per", 0) or 0))
    msg_max = max(0, min(5, int(getattr(drop, "msg_bonus_max", 0) or 0)))
    ref_max = max(0, int(getattr(drop, "ref_bonus_max", 0) or 0))
    if bonus_chats or (msg_max > 0 and msg_per > 0) or ref_max > 0:
        lines.append("")
        lines.append("<b>Bonus Entries:</b>")
        for bch in bonus_chats:
            lines.append(f"• +1 entry: Join {html.escape(_chat_handle_display(bch))}")
        if msg_max > 0 and msg_per > 0:
            lines.append(f"• +1 per {msg_per} messages (max +{msg_max})")
        if ref_max > 0:
            lines.append(f"• +1 per friend invited (max +{ref_max})")
    if drop.comment:
        lines.append(f"\n<i>{html.escape(str(drop.comment))}</i>")

    dur_sec = max(60, int(drop.duration_sec or 3600))
    if is_preview:
        mins = max(1, round(dur_sec / 60))
        dur_label = f"{mins} min" if mins < 60 else (f"{round(dur_sec / 3600)}h" if dur_sec < 86400 else f"{round(dur_sec / 86400)}d")
        lines.append(f"\n<b>Entries:</b> 0\n<b>Giveaway ends in:</b> {dur_label}")
    elif drop.ends_at:
        ends_utc = _normalize_utc(drop.ends_at)
        unix_ts = int(ends_utc.timestamp()) if ends_utc else int(time.time())
        lines.append(f'\n<b>Entries:</b> {int(drop.claimed_slots or 0)}\n<b>Giveaway ends in:</b> <tg-time unix="{unix_ts}" format="r">soon</tg-time>')
    del bot_username
    lines.append("\nClick the button below to enter the giveaway 👇")
    return "\n".join(lines)


async def post_webapp_giveaway_card(
    bot: Bot,
    drop: GiftAirdrop,
    *,
    chat_id: int,
    bot_username: str | None,
    banner_bytes: bytes | None = None,
    banner_ext: str = "png",
):
    from aiogram.types import BufferedInputFile, InlineKeyboardButton, InlineKeyboardMarkup

    join_url = f"https://t.me/{bot_username}?start=drop_{drop.code}" if bot_username else None
    entry_btn = (
        InlineKeyboardButton(text="🎉 Enter the Giveaway", url=join_url)
        if join_url
        else InlineKeyboardButton(text="🎉 Enter the Giveaway", callback_data=f"adclaim:{drop.code}")
    )
    kb = InlineKeyboardMarkup(inline_keyboard=[[entry_btn]])
    card_html = _build_airdrop_card_fallback_html(drop, bot_username)
    if banner_bytes:
        return await bot.send_photo(
            chat_id=chat_id,
            photo=BufferedInputFile(banner_bytes, filename=f"banner.{banner_ext}"),
            caption=card_html,
            reply_markup=kb,
        )
    return await bot.send_message(
        chat_id=chat_id,
        text=card_html,
        reply_markup=kb,
    )


def register_webapp_routes(
    app: web.Application,
    bot: Bot,
    *,
    dist_dir: Path | None = None,
) -> None:
    """Mounts authenticated Telegram Mini App API endpoints and optional static dist/ serving."""
    cfg = get_settings()
    bot_token = cfg.bot_token.get_secret_value()

    async def api_bootstrap(request: web.Request) -> web.Response:
        tg_user = _extract_verified_user(request, bot_token)
        if tg_user is None:
            return web.json_response({"error": "Invalid Telegram initData"}, status=401)
        user_id = int(tg_user["id"])
        first_name = str(tg_user.get("first_name") or "User")
        username_raw = str(tg_user.get("username") or "").strip()
        username = f"@{username_raw}" if username_raw else f"ID {user_id}"

        me = await bot.get_me()
        bot_username = me.username or ""
        member_cache: dict[int, bool] = {}

        session_factory = get_session_factory()
        async with session_factory() as session:
            repo = GuardianRepository(session)
            groups_rows = await repo.list_groups_with_settings()
            group_username_map: dict[int, str | None] = {
                int(grp.group_id): grp.username for grp, _ in groups_rows
            }

            # Cache dual-admin group verification per user for 60s to keep API fast
            now_mono = time.monotonic()
            cached = _ADMIN_GROUPS_CACHE.get(user_id)
            if cached and (now_mono - cached[0]) < _ADMIN_CACHE_TTL_SEC:
                admin_groups = cached[1]
            else:
                admin_groups = []
                for grp, _ in groups_rows:
                    gid = int(grp.group_id)
                    bot_role = await _is_user_admin(bot, gid, me.id)
                    if not bot_role:
                        continue
                    user_role = await _is_user_admin(bot, gid, user_id)
                    if not user_role:
                        continue
                    title = str(grp.title or f"Chat {gid}")
                    uname = grp.username
                    chat_type = "group"
                    try:
                        cinfo = await bot.get_chat(gid)
                        live_title = str(getattr(cinfo, "title", None) or title)[:255]
                        live_uname = getattr(cinfo, "username", None)
                        ctype = getattr(cinfo, "type", None)
                        if ctype in {"group", "supergroup", "channel"}:
                            chat_type = ctype
                        if live_title != grp.title or live_uname != grp.username:
                            await repo.get_or_create_group_settings(
                                gid, live_title, live_uname, sync_username=True
                            )
                            await session.commit()
                        title = live_title
                        uname = live_uname
                        group_username_map[gid] = live_uname
                    except TelegramAPIError:
                        pass
                    handle = f"@{uname.lstrip('@')}" if uname else str(gid)
                    admin_groups.append(
                        {
                            "id": str(gid),
                            "title": title,
                            "handle": handle,
                            "initials": _initials(title),
                            "role": user_role,
                            "chatType": chat_type,
                            "botIsAdmin": True,
                            "members": 0,
                        }
                    )
                _ADMIN_GROUPS_CACHE[user_id] = (now_mono, admin_groups)

            recent_drops = await repo.list_recent_airdrops(limit=25)

            # Auto-discover channels already referenced in giveaways so they appear in the picker too
            known_group_ids = {int(grp.group_id) for grp, _ in groups_rows}
            discovered_ids: set[int] = set()
            for drop in recent_drops:
                for ch in _get_all_required_chats(drop) + _get_bonus_channels(drop):
                    cid = int(ch["id"])
                    if cid and cid not in known_group_ids:
                        discovered_ids.add(cid)
                if drop.card_chat_id and int(drop.card_chat_id) not in known_group_ids:
                    discovered_ids.add(int(drop.card_chat_id))
            if discovered_ids:
                for cid in list(discovered_ids)[:15]:
                    bot_role = await _is_user_admin(bot, cid, me.id)
                    if not bot_role:
                        continue
                    user_role = await _is_user_admin(bot, cid, user_id)
                    if not user_role:
                        continue
                    try:
                        chat_obj = await bot.get_chat(cid)
                        title = str(getattr(chat_obj, "title", None) or f"Channel {cid}")
                        uname = getattr(chat_obj, "username", None)
                        ctype = getattr(chat_obj, "type", None)
                        chat_type = ctype if ctype in {"group", "supergroup", "channel"} else "group"
                        await repo.get_or_create_group_settings(cid, title, uname, sync_username=True)
                        await session.commit()
                        handle = f"@{uname.lstrip('@')}" if uname else str(cid)
                        if all(int(g["id"]) != cid for g in admin_groups):
                            admin_groups.append(
                                {
                                    "id": str(cid),
                                    "title": title,
                                    "handle": handle,
                                    "initials": _initials(title),
                                    "role": user_role,
                                    "chatType": chat_type,
                                    "botIsAdmin": True,
                                    "members": 0,
                                }
                            )
                        group_username_map[cid] = uname
                        known_group_ids.add(cid)
                    except TelegramAPIError:
                        continue
                _ADMIN_GROUPS_CACHE[user_id] = (now_mono, admin_groups)

            admin_group_ids = {int(g["id"]) for g in admin_groups}
            serialized: list[dict[str, Any]] = []
            for drop in recent_drops:
                # Scope visibility for public hosting: creator, admin of hosted group, entered user, or member
                is_creator = int(drop.creator_id) == user_id
                host_chat_id = int(drop.card_chat_id or drop.required_chat_id or 0)
                is_group_admin = host_chat_id in admin_group_ids
                visible = is_creator or is_group_admin
                if not visible:
                    claim = await repo.get_airdrop_claim(drop.id, user_id)
                    if claim is not None:
                        visible = True
                if not visible and host_chat_id:
                    if host_chat_id in member_cache:
                        visible = member_cache[host_chat_id]
                    else:
                        visible = await _is_user_member(bot, host_chat_id, user_id)
                        member_cache[host_chat_id] = visible
                if not visible:
                    continue
                serialized.append(
                    await _serialize_giveaway(
                        bot,
                        repo,
                        drop,
                        user_id,
                        group_username_map,
                        member_cache=member_cache,
                    )
                )

            host_stats = await repo.get_user_host_stats(user_id)

        return web.json_response(
            {
                "botUsername": bot_username,
                "profile": {
                    "id": user_id,
                    "firstName": first_name,
                    "username": username,
                    "hostedCount": int(host_stats.get("airdrops_hosted", 0)),
                    "joinedCount": sum(1 for g in serialized if g["userEntered"]),
                    "winsCount": int(host_stats.get("winners_picked", 0)),
                    "totalMessages": sum(int(g["userMessagesCompleted"]) for g in serialized),
                    "totalInvites": sum(int(g["userInvitesCompleted"]) for g in serialized),
                },
                "groups": admin_groups,
                "giveaways": serialized,
            },
            headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
        )

    async def api_eligibility_png(request: web.Request) -> web.Response:
        tg_user = _extract_verified_user(request, bot_token)
        if tg_user is None:
            return web.json_response({"error": "Invalid Telegram initData"}, status=401)
        code = request.match_info.get("code", "").strip()
        if not code:
            return web.json_response({"error": "Missing giveaway code"}, status=400)
        me = await bot.get_me()
        bot_username = getattr(me, "username", None)
        if code.lower() in {"empty", "none"}:
            empty_png = render_no_active_giveaway_png(bot_username=bot_username)
            return web.Response(
                body=empty_png,
                content_type="image/png",
                headers={"Cache-Control": "no-store"},
            )
        user_id = int(tg_user["id"])

        session_factory = get_session_factory()
        async with session_factory() as session:
            repo = GuardianRepository(session)
            drop = await repo.get_gift_airdrop_by_code(code)
            if drop is None:
                return web.json_response({"error": "Giveaway not found"}, status=404)
            req_chats = _get_all_required_chats(drop)
            joined_req = 0
            for ch in req_chats:
                if await _is_user_member(bot, int(ch["id"]), user_id):
                    joined_req += 1
            bchans = _get_bonus_channels(drop)
            ch_bonus = 0
            for bch in bchans:
                if await _is_user_member(bot, int(bch["id"]), user_id):
                    ch_bonus += 1
            msgs_done = 0
            msg_chat_id, _, _ = _get_msg_chat_info(drop)
            if msg_chat_id:
                msgs_done = await repo.get_user_airdrop_message_count(
                    msg_chat_id, drop.code, user_id
                )
            msgs_req = max(0, int(getattr(drop, "min_messages", 0) or 0))
            msg_per = max(0, int(getattr(drop, "msg_bonus_per", 0) or 0))
            msg_max = max(0, min(5, int(getattr(drop, "msg_bonus_max", 0) or 0)))
            msg_bonus = min(msg_max, msgs_done // msg_per) if (msg_max > 0 and msg_per > 0) else 0
            claim = await repo.get_airdrop_claim(drop.id, user_id)
            inv_bonus = int(getattr(claim, "bonus_entries", 0) or 0) if claim else 0

        primary_req_hydrated = (
            await _hydrate_chat_meta_by_id(bot, req_chats[0]) if req_chats else None
        )
        req_url = str(
            (primary_req_hydrated or {}).get("url")
            or getattr(drop, "required_chat_url", None)
            or ""
        )
        grp_uname: str | None = None
        if req_url.startswith("https://t.me/") and not req_url.startswith("https://t.me/+"):
            grp_uname = req_url.split("https://t.me/", 1)[1].split("/", 1)[0].split("?", 1)[0] or None

        avatar_bytes = await fetch_user_avatar_bytes(bot, user_id)
        png_bytes = render_eligibility_card_png(
            user_id=user_id,
            first_name=str(tg_user.get("first_name") or f"User {user_id}"),
            username=tg_user.get("username"),
            group_title=str((primary_req_hydrated or {}).get("title") or drop.required_chat_title or "Giveaway"),
            group_username=grp_uname,
            prize_label=str(drop.gift_label or "Giveaway"),
            messages_completed=msgs_done,
            messages_required=msgs_req,
            joined_required=joined_req,
            total_required=len(req_chats),
            channel_bonus=ch_bonus,
            msg_bonus=msg_bonus,
            invite_bonus=inv_bonus,
            avatar_bytes=avatar_bytes,
            bot_username=bot_username,
        )
        return web.Response(
            body=png_bytes,
            content_type="image/png",
            headers={"Cache-Control": "no-store"},
        )

    async def api_participate(request: web.Request) -> web.Response:
        tg_user = _extract_verified_user(request, bot_token)
        if tg_user is None:
            return web.json_response({"error": "Invalid Telegram initData"}, status=401)
        code = request.match_info.get("code", "").strip()
        user_id = int(tg_user["id"])

        session_factory = get_session_factory()
        async with session_factory() as session:
            repo = GuardianRepository(session)
            drop = await repo.get_gift_airdrop_by_code(code)
            ends_utc = _normalize_utc(drop.ends_at) if drop is not None else None
            if drop is None or not drop.is_active or (ends_utc is not None and ends_utc <= datetime.now(timezone.utc)):
                return web.json_response({"error": "Giveaway is no longer active."}, status=404)

            req_chats = _get_all_required_chats(drop)
            missing: list[str] = []
            for ch in req_chats:
                if not await _is_user_member(bot, int(ch["id"]), user_id):
                    missing.append(_chat_handle_display(ch))
            if missing:
                return web.json_response(
                    {"error": f"Join required channels first: {', '.join(missing)}"},
                    status=400,
                )

            msgs_req = max(0, int(getattr(drop, "min_messages", 0) or 0))
            msgs_done = 0
            msg_chat_id, msg_ctitle, _ = _get_msg_chat_info(drop)
            if msg_chat_id:
                msgs_done = await repo.get_user_airdrop_message_count(
                    msg_chat_id, drop.code, user_id
                )
            if msgs_done < msgs_req:
                rem = msgs_req - msgs_done
                return web.json_response(
                    {"error": f"Send {rem} more message{'s' if rem != 1 else ''} in {msg_ctitle} to qualify."},
                    status=400,
                )

            bchans = _get_bonus_channels(drop)
            ch_bonus = 0
            for bch in bchans:
                if await _is_user_member(bot, int(bch["id"]), user_id):
                    ch_bonus += 1
            msg_per = max(0, int(getattr(drop, "msg_bonus_per", 0) or 0))
            msg_max = max(0, min(5, int(getattr(drop, "msg_bonus_max", 0) or 0)))
            msg_bonus = min(msg_max, msgs_done // msg_per) if (msg_max > 0 and msg_per > 0) else 0

            status, total_entries = await repo.enter_airdrop_raffle(
                drop.id,
                user_id,
                username=tg_user.get("username"),
                first_name=tg_user.get("first_name"),
                channel_bonus=ch_bonus,
                msg_bonus=msg_bonus,
            )
            await session.commit()

        return web.json_response(
            {"status": status, "participants": total_entries, "msgBonus": msg_bonus, "channelBonus": ch_bonus}
        )

    async def api_chat_avatar(request: web.Request) -> web.Response:
        """Returns the real Telegram avatar photo for a group/channel (cached in memory)."""
        tg_user = _extract_verified_user(request, bot_token)
        if tg_user is None:
            return web.json_response({"error": "Invalid Telegram initData"}, status=401)
        raw_id = request.match_info.get("chat_id", "").strip()
        try:
            cid = int(raw_id)
        except ValueError:
            return web.Response(status=400)

        now_mono = time.monotonic()
        cached = _CHAT_AVATAR_CACHE.get(cid)
        if cached and (now_mono - cached[0]) < _CHAT_AVATAR_TTL_SEC:
            if not cached[1]:
                return web.Response(status=404)
            return web.Response(
                body=cached[1],
                content_type="image/jpeg",
                headers={"Cache-Control": "private, max-age=600"},
            )

        data: bytes | None = None
        try:
            chat_obj = await bot.get_chat(cid)
            photo = getattr(chat_obj, "photo", None)
            file_id = getattr(photo, "small_file_id", None) if photo else None
            if file_id:
                tg_file = await bot.get_file(file_id)
                if tg_file.file_path:
                    from io import BytesIO

                    buf = BytesIO()
                    await bot.download_file(tg_file.file_path, destination=buf)
                    data = buf.getvalue() or None
        except TelegramAPIError:
            data = None

        _CHAT_AVATAR_CACHE[cid] = (now_mono, data)
        if len(_CHAT_AVATAR_CACHE) > 200:
            oldest = sorted(_CHAT_AVATAR_CACHE.items(), key=lambda kv: kv[1][0])[:50]
            for k, _ in oldest:
                _CHAT_AVATAR_CACHE.pop(k, None)
        if not data:
            return web.Response(status=404)
        return web.Response(
            body=data,
            content_type="image/jpeg",
            headers={"Cache-Control": "private, max-age=600"},
        )

    async def api_create_giveaway(request: web.Request) -> web.Response:
        tg_user = _extract_verified_user(request, bot_token)
        if tg_user is None:
            return web.json_response({"error": "Invalid Telegram initData"}, status=401)
        user_id = int(tg_user["id"])
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)

        mode = str(body.get("mode") or "giveaway").strip().lower()
        if mode != "giveaway":
            return web.json_response(
                {"error": "Chat Race & Hold Still launches are started via /daily or /giveaway in bot DM."},
                status=400,
            )

        try:
            target_group_id = int(body.get("groupId"))
        except (TypeError, ValueError):
            return web.json_response({"error": "Invalid target group"}, status=400)

        me = await bot.get_me()
        bot_role = await _is_user_admin(bot, target_group_id, me.id)
        user_role = await _is_user_admin(bot, target_group_id, user_id)
        if not bot_role or not user_role:
            return web.json_response(
                {"error": "Bot/host is not an admin in that channel."},
                status=403,
            )

        def _safe_int(val: Any, default: int) -> int:
            try:
                return int(val)
            except (TypeError, ValueError):
                return default

        prize = str(body.get("prize") or "").strip()[:64]
        if not prize:
            return web.json_response({"error": "Prize title is required."}, status=400)
        winners = max(1, min(100, _safe_int(body.get("winners"), 1)))
        duration_sec = max(60, min(604800, _safe_int(body.get("durationSec"), 3600)))
        note = str(body.get("note") or "").strip()[:128]
        min_messages = max(0, min(500, _safe_int(body.get("minMessages"), 0)))

        raw_req = body.get("requiredChannelIds") or body.get("requiredChannels") or []
        req_refs = [_normalize_handle_ref(x) for x in raw_req if _normalize_handle_ref(x)]
        req_refs = req_refs[:_MAX_REQUIRED_CHANNELS]

        resolved_req: list[dict[str, Any]] = []
        seen_ids: set[int] = set()
        if not req_refs:
            req_refs = [str(target_group_id)]
        for ref in req_refs:
            try:
                chat = await bot.get_chat(ref)
                cid = int(chat.id)
                if cid in seen_ids:
                    continue
                if not await _is_user_admin(bot, cid, me.id) or not await _is_user_admin(bot, cid, user_id):
                    return web.json_response(
                        {"error": f"Bot/host is not an admin in {ref}."},
                        status=403,
                    )
                seen_ids.add(cid)
                uname = getattr(chat, "username", None)
                url = f"https://t.me/{uname}" if uname else getattr(chat, "invite_link", None)
                resolved_req.append(
                    {"id": cid, "title": str(getattr(chat, "title", None) or ref)[:255], "url": url}
                )
            except TelegramAPIError:
                return web.json_response(
                    {"error": f"Bot/host is not an admin in {ref}."},
                    status=400,
                )

        if not resolved_req:
            return web.json_response({"error": "Add at least one valid required channel."}, status=400)

        # Keep the target group first when included so primary metadata matches the host group
        resolved_req.sort(key=lambda item: 0 if int(item["id"]) == target_group_id else 1)

        raw_bonus = body.get("bonusChannels") or []
        resolved_bonus: list[dict[str, Any]] = []
        for entry in raw_bonus[:_MAX_BONUS_CHANNELS]:
            raw_h = (entry.get("id") or entry.get("handle")) if isinstance(entry, dict) else entry
            ref = _normalize_handle_ref(str(raw_h or ""))
            if not ref:
                continue
            try:
                chat = await bot.get_chat(ref)
                cid = int(chat.id)
                if cid in seen_ids:
                    continue
                verify_err = await _can_bot_verify_joins(bot, chat, me.id, ref)
                if verify_err:
                    return web.json_response({"error": verify_err}, status=403)
                seen_ids.add(cid)
                uname = getattr(chat, "username", None)
                url = f"https://t.me/{uname}" if uname else getattr(chat, "invite_link", None)
                resolved_bonus.append(
                    {"id": cid, "title": str(getattr(chat, "title", None) or ref)[:255], "url": url}
                )
            except TelegramAPIError:
                return web.json_response(
                    {"error": f"Could not access {ref}. Add the bot there first."},
                    status=400,
                )

        # Validate optional cross-post destinations (up to 4 extra dual-admin chats)
        raw_cross = body.get("crossPostChatIds") or []
        resolved_cross: list[dict[str, Any]] = []
        cross_seen: set[int] = {target_group_id}
        for raw_cid in raw_cross[:_MAX_CROSS_POST_CHATS]:
            try:
                xcid = int(raw_cid)
            except (TypeError, ValueError):
                continue
            if xcid in cross_seen:
                continue
            if not await _is_user_admin(bot, xcid, me.id) or not await _is_user_admin(bot, xcid, user_id):
                return web.json_response(
                    {"error": "Bot/host is not an admin in that channel."},
                    status=403,
                )
            cross_seen.add(xcid)
            try:
                xchat = await bot.get_chat(xcid)
                xtitle = str(getattr(xchat, "title", None) or xcid)[:255]
            except TelegramAPIError:
                return web.json_response(
                    {"error": "Bot/host is not an admin in that channel."},
                    status=400,
                )
            resolved_cross.append({"id": xcid, "title": xtitle})

        msg_bonus_cfg = body.get("messageBonus") or {}
        if msg_bonus_cfg.get("enabled"):
            msg_per = max(1, min(100, _safe_int(msg_bonus_cfg.get("messagesPerEntry"), 5)))
            msg_max = max(1, min(5, _safe_int(msg_bonus_cfg.get("maxBonusEntries"), 3)))
        else:
            msg_per, msg_max = 0, 0

        inv_bonus_cfg = body.get("inviteBonus") or {}
        ref_max = (
            max(0, min(20, _safe_int(inv_bonus_cfg.get("maxBonusEntries"), 0)))
            if inv_bonus_cfg.get("enabled")
            else 0
        )

        msg_chat_needed = min_messages > 0 or (msg_max > 0 and msg_per > 0)
        resolved_msg_chat, msg_chat_err = await _resolve_msg_chat_for_giveaway(
            bot,
            me.id,
            body.get("minMessagesChatId") or body.get("minMessagesChat"),
            target_group_id,
            required=msg_chat_needed,
        )
        if msg_chat_err:
            return web.json_response({"error": msg_chat_err}, status=400)

        # Decode optional banner data URL safely (PNG/JPEG/WEBP, max 5 MB)
        banner_bytes: bytes | None = None
        banner_ext = "png"
        raw_banner = body.get("bannerDataUrl")
        if isinstance(raw_banner, str) and raw_banner.startswith("data:image/"):
            import base64

            header, _, b64_data = raw_banner.partition(",")
            header_l = header.lower()
            if "image/jpeg" in header_l or "image/jpg" in header_l:
                banner_ext = "jpg"
            elif "image/webp" in header_l:
                banner_ext = "webp"
            elif "image/png" in header_l:
                banner_ext = "png"
            else:
                return web.json_response({"error": "Unsupported banner image format."}, status=400)
            if ";base64" in header_l and b64_data:
                try:
                    decoded = base64.b64decode(b64_data, validate=True)
                except Exception:
                    return web.json_response({"error": "Invalid banner image data."}, status=400)
                if len(decoded) > 5 * 1024 * 1024:
                    return web.json_response({"error": "Banner image must be 5 MB or smaller."}, status=400)
                banner_bytes = decoded

        code = f"wa{secrets.token_hex(4)}"
        ends_at = datetime.now(timezone.utc) + timedelta(seconds=duration_sec)
        primary = resolved_req[0]
        extras = resolved_req[1:]

        session_factory = get_session_factory()
        async with session_factory() as session:
            repo = GuardianRepository(session)
            drop = await repo.create_gift_airdrop(
                code=code,
                creator_id=user_id,
                creator_username=tg_user.get("username"),
                host_name=(
                    str(body.get("hostHandle") or "").strip()[:64]
                    or (f"@{tg_user['username']}" if tg_user.get("username") else str(tg_user.get("first_name") or "").strip()[:64] or None)
                ),
                gift_id=None,
                gift_label=prize,
                gift_cost=0,
                comment=note,
                total_slots=winners,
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
                min_messages=min_messages,
                msg_chat_id=int(resolved_msg_chat["id"]) if resolved_msg_chat else None,
                msg_chat_title=str(resolved_msg_chat["title"]) if resolved_msg_chat else None,
                msg_chat_url=resolved_msg_chat.get("url") if resolved_msg_chat else None,
                msg_bonus_per=msg_per,
                msg_bonus_max=msg_max,
                ref_bonus_max=ref_max,
                is_custom_prize=True,
            )
            await session.commit()

            # Post giveaway card into target group and persist target so live ticker updates it
            try:
                posted = await post_webapp_giveaway_card(
                    bot,
                    drop,
                    chat_id=target_group_id,
                    bot_username=me.username,
                    banner_bytes=banner_bytes,
                    banner_ext=banner_ext,
                )
                target_chat_title = str(body.get("groupTitle") or primary["title"])[:255]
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
                logger.warning("Could not post giveaway card to %s: %s", target_group_id, exc)
                await session.delete(drop)
                await session.commit()
                return web.json_response(
                    {"error": "Could not post the giveaway card in that group. Give the bot permission to post messages and try again."},
                    status=400,
                )

            # Cross-post to selected extra dual-admin groups/channels
            for xdest in resolved_cross:
                try:
                    xposted = await post_webapp_giveaway_card(
                        bot,
                        drop,
                        chat_id=int(xdest["id"]),
                        bot_username=me.username,
                        banner_bytes=banner_bytes,
                        banner_ext=banner_ext,
                    )
                    await repo.upsert_airdrop_post_target(
                        drop.id,
                        xposted.chat.id,
                        xposted.message_id,
                        title=str(xdest["title"])[:255],
                    )
                except TelegramAPIError as exc:
                    logger.warning("Cross-post failed in %s: %s", xdest["id"], exc)
            if resolved_cross:
                await session.commit()

            # Broadcast live giveaway alert to reachable bot DM users (auto-cleaned after end)
            try:
                from handlers.giveaway import _spawn_airdrop_broadcast

                _spawn_airdrop_broadcast(bot, drop.id)
            except Exception as exc:
                logger.warning("Could not trigger airdrop broadcast for %s: %s", drop.id, exc)

            groups_rows = await repo.list_groups_with_settings()
            group_username_map = {int(g.group_id): g.username for g, _ in groups_rows}
            payload = await _serialize_giveaway(bot, repo, drop, user_id, group_username_map)

        return web.json_response({"giveaway": payload}, status=201)

    async def api_connect_group(request: web.Request) -> web.Response:
        """Connects an existing channel or group where both the bot and caller are admins."""
        tg_user = _extract_verified_user(request, bot_token)
        if tg_user is None:
            return web.json_response({"error": "Invalid Telegram initData"}, status=401)
        user_id = int(tg_user["id"])
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        ref = _normalize_handle_ref(str(body.get("handle") or ""))
        if not ref:
            return web.json_response({"error": "Enter a @channel handle or chat ID."}, status=400)
        try:
            chat = await bot.get_chat(ref)
        except TelegramAPIError:
            return web.json_response(
                {"error": f"Bot/host is not an admin in {ref}."},
                status=400,
            )
        chat_type = getattr(chat, "type", "")
        if chat_type not in {"group", "supergroup", "channel"}:
            return web.json_response({"error": "Enter a group, supergroup, or channel."}, status=400)
        cid = int(chat.id)
        me = await bot.get_me()
        bot_role = await _is_user_admin(bot, cid, me.id)
        user_role = await _is_user_admin(bot, cid, user_id)
        if not bot_role or not user_role:
            return web.json_response({"error": f"Bot/host is not an admin in {ref}."}, status=403)
        title = str(getattr(chat, "title", None) or ref)[:255]
        uname = getattr(chat, "username", None)
        session_factory = get_session_factory()
        async with session_factory() as session:
            repo = GuardianRepository(session)
            await repo.get_or_create_group_settings(cid, title, uname, sync_username=True)
            await session.commit()
        _ADMIN_GROUPS_CACHE.pop(user_id, None)
        handle = f"@{uname.lstrip('@')}" if uname else str(cid)
        return web.json_response(
            {
                "group": {
                    "id": str(cid),
                    "title": title,
                    "handle": handle,
                    "initials": _initials(title),
                    "role": user_role,
                    "chatType": chat_type,
                    "botIsAdmin": True,
                    "members": 0,
                }
            }
        )

    async def api_preview_dm(request: web.Request) -> web.Response:
        """Sends an exact giveaway preview card to the host's bot DM without launching yet."""
        tg_user = _extract_verified_user(request, bot_token)
        if tg_user is None:
            return web.json_response({"error": "Invalid Telegram initData"}, status=401)
        user_id = int(tg_user["id"])
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        try:
            target_group_id = int(body.get("groupId"))
        except (TypeError, ValueError):
            return web.json_response({"error": "Invalid target group"}, status=400)

        me = await bot.get_me()
        if not await _is_user_admin(bot, target_group_id, me.id) or not await _is_user_admin(bot, target_group_id, user_id):
            return web.json_response({"error": "Bot/host is not an admin in that channel."}, status=403)

        def _safe_int(val: Any, default: int) -> int:
            try:
                return int(val)
            except (TypeError, ValueError):
                return default

        prize = str(body.get("prize") or "").strip()[:64]
        if not prize:
            return web.json_response({"error": "Prize title is required."}, status=400)
        winners = max(1, min(100, _safe_int(body.get("winners"), 1)))
        duration_sec = max(60, min(604800, _safe_int(body.get("durationSec"), 3600)))
        note = str(body.get("note") or "").strip()[:128]
        min_messages = max(0, min(500, _safe_int(body.get("minMessages"), 0)))

        raw_req = body.get("requiredChannelIds") or body.get("requiredChannels") or []
        req_refs = [_normalize_handle_ref(x) for x in raw_req if _normalize_handle_ref(x)][:_MAX_REQUIRED_CHANNELS]
        if not req_refs:
            req_refs = [str(target_group_id)]
        resolved_req: list[dict[str, Any]] = []
        seen_ids: set[int] = set()
        for ref in req_refs:
            try:
                chat = await bot.get_chat(ref)
                cid = int(chat.id)
                if cid in seen_ids:
                    continue
                if not await _is_user_admin(bot, cid, me.id) or not await _is_user_admin(bot, cid, user_id):
                    return web.json_response({"error": f"Bot/host is not an admin in {ref}."}, status=403)
                seen_ids.add(cid)
                uname = getattr(chat, "username", None)
                url = f"https://t.me/{uname}" if uname else getattr(chat, "invite_link", None)
                resolved_req.append({"id": cid, "title": str(getattr(chat, "title", None) or ref)[:255], "url": url})
            except TelegramAPIError:
                return web.json_response({"error": f"Bot/host is not an admin in {ref}."}, status=400)
        resolved_req.sort(key=lambda item: 0 if int(item["id"]) == target_group_id else 1)

        raw_bonus = body.get("bonusChannels") or []
        resolved_bonus: list[dict[str, Any]] = []
        for entry in raw_bonus[:_MAX_BONUS_CHANNELS]:
            raw_h = (entry.get("id") or entry.get("handle")) if isinstance(entry, dict) else entry
            ref = _normalize_handle_ref(str(raw_h or ""))
            if not ref:
                continue
            try:
                chat = await bot.get_chat(ref)
                cid = int(chat.id)
                if cid in seen_ids:
                    continue
                verify_err = await _can_bot_verify_joins(bot, chat, me.id, ref)
                if verify_err:
                    return web.json_response({"error": verify_err}, status=403)
                seen_ids.add(cid)
                uname = getattr(chat, "username", None)
                url = f"https://t.me/{uname}" if uname else getattr(chat, "invite_link", None)
                resolved_bonus.append({"id": cid, "title": str(getattr(chat, "title", None) or ref)[:255], "url": url})
            except TelegramAPIError:
                return web.json_response({"error": f"Could not access {ref}. Add the bot there first."}, status=400)

        raw_cross = body.get("crossPostChatIds") or []
        resolved_cross: list[dict[str, Any]] = []
        cross_seen: set[int] = {target_group_id}
        for raw_cid in raw_cross[:_MAX_CROSS_POST_CHATS]:
            try:
                xcid = int(raw_cid)
            except (TypeError, ValueError):
                continue
            if xcid in cross_seen:
                continue
            if not await _is_user_admin(bot, xcid, me.id) or not await _is_user_admin(bot, xcid, user_id):
                return web.json_response({"error": "Bot/host is not an admin in that channel."}, status=403)
            cross_seen.add(xcid)
            try:
                xchat = await bot.get_chat(xcid)
                resolved_cross.append({"id": xcid, "title": str(getattr(xchat, "title", None) or xcid)[:255]})
            except TelegramAPIError:
                return web.json_response({"error": "Bot/host is not an admin in that channel."}, status=400)

        msg_bonus_cfg = body.get("messageBonus") or {}
        if msg_bonus_cfg.get("enabled"):
            msg_per = max(1, min(100, _safe_int(msg_bonus_cfg.get("messagesPerEntry"), 5)))
            msg_max = max(1, min(5, _safe_int(msg_bonus_cfg.get("maxBonusEntries"), 3)))
        else:
            msg_per, msg_max = 0, 0

        inv_bonus_cfg = body.get("inviteBonus") or {}
        ref_max = max(0, min(20, _safe_int(inv_bonus_cfg.get("maxBonusEntries"), 0))) if inv_bonus_cfg.get("enabled") else 0

        msg_chat_needed = min_messages > 0 or (msg_max > 0 and msg_per > 0)
        resolved_msg_chat, msg_chat_err = await _resolve_msg_chat_for_giveaway(
            bot,
            me.id,
            body.get("minMessagesChatId") or body.get("minMessagesChat"),
            target_group_id,
            required=msg_chat_needed,
        )
        if msg_chat_err:
            return web.json_response({"error": msg_chat_err}, status=400)

        banner_bytes: bytes | None = None
        banner_ext = "png"
        raw_banner = body.get("bannerDataUrl")
        if isinstance(raw_banner, str) and raw_banner.startswith("data:image/"):
            import base64

            header, _, b64_data = raw_banner.partition(",")
            header_l = header.lower()
            if "image/jpeg" in header_l or "image/jpg" in header_l:
                banner_ext = "jpg"
            elif "image/webp" in header_l:
                banner_ext = "webp"
            elif "image/png" in header_l:
                banner_ext = "png"
            else:
                return web.json_response({"error": "Unsupported banner image format."}, status=400)
            if ";base64" in header_l and b64_data:
                try:
                    decoded = base64.b64decode(b64_data, validate=True)
                except Exception:
                    return web.json_response({"error": "Invalid banner image data."}, status=400)
                if len(decoded) > 5 * 1024 * 1024:
                    return web.json_response({"error": "Banner image must be 5 MB or smaller."}, status=400)
                banner_bytes = decoded

        _prune_dm_preview_drafts()
        token = secrets.token_hex(6)
        primary = resolved_req[0]
        extras = resolved_req[1:]
        target_chat_title = str(body.get("groupTitle") or primary["title"])[:255]
        host_name = (
            str(body.get("hostHandle") or "").strip()[:64]
            or (f"@{tg_user['username']}" if tg_user.get("username") else str(tg_user.get("first_name") or "").strip()[:64] or None)
        )
        _DM_PREVIEW_DRAFTS[token] = {
            "created_mono": time.monotonic(),
            "user_id": user_id,
            "target_group_id": target_group_id,
            "target_chat_title": target_chat_title,
            "prize": prize,
            "winners": winners,
            "duration_sec": duration_sec,
            "note": note,
            "host_name": host_name,
            "min_messages": min_messages,
            "msg_chat_id": int(resolved_msg_chat["id"]) if resolved_msg_chat else None,
            "msg_chat_title": str(resolved_msg_chat["title"]) if resolved_msg_chat else None,
            "msg_chat_url": resolved_msg_chat.get("url") if resolved_msg_chat else None,
            "msg_per": msg_per,
            "msg_max": msg_max,
            "ref_max": ref_max,
            "primary": primary,
            "extras": extras,
            "bonus": resolved_bonus,
            "cross_post": resolved_cross,
            "banner_bytes": banner_bytes,
            "banner_ext": banner_ext,
        }

        preview_drop = GiftAirdrop(
            code="preview",
            creator_id=user_id,
            creator_username=tg_user.get("username"),
            host_name=host_name,
            gift_label=prize,
            comment=note,
            total_slots=winners,
            duration_sec=duration_sec,
            required_chat_id=int(primary["id"]),
            required_chat_title=str(primary["title"]),
            required_chat_url=primary.get("url"),
            extra_required_chats=json.dumps(extras) if extras else None,
            bonus_channels=json.dumps(resolved_bonus) if resolved_bonus else None,
            min_messages=min_messages,
            msg_chat_id=int(resolved_msg_chat["id"]) if resolved_msg_chat else None,
            msg_chat_title=str(resolved_msg_chat["title"]) if resolved_msg_chat else None,
            msg_chat_url=resolved_msg_chat.get("url") if resolved_msg_chat else None,
            msg_bonus_per=msg_per,
            msg_bonus_max=msg_max,
            ref_bonus_max=ref_max,
        )
        all_dest_titles = [target_chat_title] + [x["title"] for x in resolved_cross]
        preview_html = (
            f"<i>Preview for {html.escape(', '.join(all_dest_titles))} — not launched yet</i>\n\n"
            + _build_airdrop_card_fallback_html(preview_drop, me.username, is_preview=True)
        )
        try:
            from aiogram.types import BufferedInputFile, InlineKeyboardButton, InlineKeyboardMarkup

            kb = InlineKeyboardMarkup(
                inline_keyboard=[
                    [InlineKeyboardButton(text="🎉 Enter the Giveaway", callback_data="ad:preview_entry")],
                    [InlineKeyboardButton(text="🚀 Launch Giveaway in Group", callback_data=f"wadm:launch:{token}")],
                    [InlineKeyboardButton(text="🗑 Discard Preview", callback_data=f"wadm:discard:{token}")],
                ]
            )
            if banner_bytes:
                await bot.send_photo(
                    chat_id=user_id,
                    photo=BufferedInputFile(banner_bytes, filename=f"preview.{banner_ext}"),
                    caption=preview_html,
                    reply_markup=kb,
                )
            else:
                await bot.send_message(chat_id=user_id, text=preview_html, reply_markup=kb)
        except TelegramAPIError:
            _DM_PREVIEW_DRAFTS.pop(token, None)
            return web.json_response(
                {"error": "Open the bot DM and press /start first so the bot can message you the preview."},
                status=400,
            )

        return web.json_response({"ok": True, "token": token})

    app.router.add_get("/api/bootstrap", api_bootstrap)
    app.router.add_get("/api/chat-avatar/{chat_id}", api_chat_avatar)
    app.router.add_get("/api/eligibility/{code}.png", api_eligibility_png)
    app.router.add_post("/api/groups/connect", api_connect_group)
    app.router.add_post("/api/giveaways/preview-dm", api_preview_dm)
    app.router.add_post("/api/giveaways", api_create_giveaway)
    app.router.add_post("/api/giveaways/{code}/participate", api_participate)

    # Safe static serving of built Vite dist/ with SPA fallback
    if dist_dir is not None and dist_dir.is_dir():
        resolved_dist = dist_dir.resolve()
        index_html = resolved_dist / "index.html"

        async def serve_spa(request: web.Request) -> web.StreamResponse:
            rel_path = request.match_info.get("path", "").lstrip("/")
            if rel_path.startswith("api/"):
                return web.json_response({"error": "Not found"}, status=404)
            if rel_path:
                candidate = (resolved_dist / rel_path).resolve()
                if str(candidate).startswith(str(resolved_dist) + os.sep) and candidate.is_file():
                    mime, _ = mimetypes.guess_type(str(candidate))
                    cache_ctrl = (
                        "public, max-age=31536000, immutable"
                        if rel_path.startswith("assets/") and "-" in Path(rel_path).stem
                        else "public, max-age=3600"
                    )
                    return web.FileResponse(
                        candidate,
                        headers={
                            "Content-Type": mime or "application/octet-stream",
                            "Cache-Control": cache_ctrl,
                        },
                    )
            if index_html.is_file():
                return web.Response(
                    body=index_html.read_bytes(),
                    content_type="text/html",
                    charset="utf-8",
                    headers={
                        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
                        "Pragma": "no-cache",
                        "Expires": "0",
                    },
                )
            return web.Response(text="Web App build not found.", status=404)

        app.router.add_get("/", serve_spa)
        app.router.add_get("/{path:.*}", serve_spa)
