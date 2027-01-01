from __future__ import annotations

import asyncio
import html
import json
import logging
import time
from pathlib import Path
from aiogram import F, Router
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command
from aiogram.types import (
    BufferedInputFile,
    CallbackQuery,
    FSInputFile,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    InlineQuery,
    InlineQueryResultCachedPhoto,
    InlineQueryResultsButton,
    Message,
)
from sqlalchemy.ext.asyncio import AsyncSession

from config import get_settings
from database.repositories import GuardianRepository
from modules.giveaway.daily_stars import (
    format_race_remaining,
    parse_race_end_ts,
    utc_day_key,
)
from utils.auto_delete import schedule_auto_delete
from utils.rank_cards import (
    fetch_avatars_map,
    fetch_user_avatar_bytes,
    render_daily_race_top10_png,
    render_group_leaderboard_png,
    render_member_rank_card_png,
    render_no_active_daily_race_png,
    render_user_stats_card_png,
)

logger = logging.getLogger("elitemoderationbot.commands")
router = Router(name="commands")

START_BANNER_PATH = Path(__file__).resolve().parent.parent / "assets" / "start_banner.mp4"
_STATS_CARD_CACHE_PATH = Path(__file__).resolve().parent.parent / ".stats_card_cache.json"
_START_BANNER_FILE_ID: str | None = None
_CACHED_BOT_USERNAME: str | None = None
_STATS_CARD_CACHE: dict[str, dict[str, str]] | None = None


def _load_stats_cache() -> dict[str, dict[str, str]]:
    global _STATS_CARD_CACHE
    if _STATS_CARD_CACHE is not None:
        return _STATS_CARD_CACHE
    try:
        if _STATS_CARD_CACHE_PATH.is_file():
            data = json.loads(_STATS_CARD_CACHE_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                _STATS_CARD_CACHE = data
                return _STATS_CARD_CACHE
    except Exception:
        logger.debug("Ignoring unreadable stats card cache file", exc_info=True)
    _STATS_CARD_CACHE = {}
    return _STATS_CARD_CACHE


def _stats_signature(user, stats: dict[str, int]) -> str:
    display_name = getattr(user, "first_name", None) or f"User {user.id}"
    username = (getattr(user, "username", None) or "").strip().lstrip("@")
    return json.dumps(
        [
            display_name,
            username,
            int(stats.get("airdrops_hosted", 0)),
            int(stats.get("active_airdrops", 0)),
            int(stats.get("total_airdrop_entries", 0)),
            int(stats.get("winners_picked", 0)),
        ],
        ensure_ascii=False,
    )


def _save_stats_file_id(user_id: int, sig: str, file_id: str) -> None:
    if not file_id:
        return
    cache = _load_stats_cache()
    cache[str(int(user_id))] = {"sig": sig, "file_id": file_id}
    try:
        _STATS_CARD_CACHE_PATH.write_text(
            json.dumps(cache, ensure_ascii=False), encoding="utf-8"
        )
    except Exception:
        logger.debug("Could not persist stats card cache file", exc_info=True)


def _get_cached_stats_entry(user_id: int) -> tuple[str | None, str | None]:
    entry = _load_stats_cache().get(str(int(user_id)))
    if not isinstance(entry, dict):
        return None, None
    fid = entry.get("file_id")
    sig = entry.get("sig")
    if isinstance(fid, str) and fid:
        return (sig if isinstance(sig, str) else None), fid
    return None, None


async def _send_card_photo(
    message: Message,
    render_fn,
    filename: str,
    fallback_text: str,
) -> Message | None:
    try:
        png = await asyncio.to_thread(render_fn)
    except RuntimeError as exc:
        logger.warning("Card renderer unavailable (%s): %s", filename, exc)
        await message.reply(f"⚠️ Unable to render card right now ({exc}).\n{fallback_text}")
        return None
    except Exception:
        logger.exception("Unexpected error rendering %s", filename)
        await message.reply(f"⚠️ Failed to generate card image.\n{fallback_text}")
        return None

    try:
        return await message.reply_photo(BufferedInputFile(png, filename=filename))
    except TelegramAPIError as exc:
        logger.warning("Failed to send card photo %s in %s: %s", filename, message.chat.id, exc)
        await message.reply(
            f"⚠️ I couldn't send a photo in this group (check Send Photos permission).\n{fallback_text}"
        )
        return None


async def _reply_cmd(message: Message, text: str, is_admin: bool = False) -> Message:
    del is_admin
    sent = await message.reply(text)
    if message.chat.type in {"group", "supergroup", "private"}:
        schedule_auto_delete(message.bot, message.chat.id, message.message_id, sent.message_id)
    return sent


def _is_bot_owner(user_id: int | None) -> bool:
    if user_id is None:
        return False
    return user_id in get_settings().super_admin_ids


async def _get_bot_username(bot) -> str | None:
    global _CACHED_BOT_USERNAME
    if _CACHED_BOT_USERNAME:
        return _CACHED_BOT_USERNAME
    try:
        me = await bot.get_me()
        if me.username:
            _CACHED_BOT_USERNAME = me.username
    except TelegramAPIError:
        pass
    return _CACHED_BOT_USERNAME


def _build_start_caption() -> str:
    return (
        "<b>Welcome to Quick Giveaways</b>\n"
        "Everything in one place for free group giveaways &amp; 24h daily chat races\n\n"
        "<blockquote>🎉 <b>100% Free Giveaways</b> · 🏆 <b>24h Daily Races</b> · 🎟 <b>Auto Winner Draws</b>\n"
        "Sponsored by @comworldwide</blockquote>\n\n"
        "<i>Please choose an option below</i>"
    )


def _build_start_keyboard(
    user_id: int | None, bot_username: str | None = None
) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = [
        [
            InlineKeyboardButton(text="🎉 Host a Giveaway", callback_data="start:giveaways"),
        ],
        [
            InlineKeyboardButton(text="🏆 24h Daily Race", callback_data="start:daily"),
            InlineKeyboardButton(text="📌 Pick Group", callback_data="start:pickgc"),
        ],
        [
            InlineKeyboardButton(text="📊 Host Stats", callback_data="start:stats"),
            InlineKeyboardButton(text="💬 Commands", callback_data="start:help"),
        ],
    ]
    if bot_username:
        rows.append(
            [
                InlineKeyboardButton(
                    text="➕ Add to a Group",
                    url=f"https://t.me/{bot_username}?startgroup=true",
                )
            ]
        )
    if _is_bot_owner(user_id):
        rows.append(
            [
                InlineKeyboardButton(
                    text="👑 Owner Dashboard",
                    callback_data="owner:open",
                )
            ]
        )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _dm_help_text(bot_username: str | None = None) -> str:
    header = (
        f"@{html.escape(bot_username.strip().lstrip('@'))}"
        if bot_username and bot_username.strip()
        else "Quick Giveaways"
    )
    return (
        f"<b>{header} — Free Giveaways &amp; Daily Races</b>\n\n"
        "<b>100% Free to Host · Automated Draws · Custom Prizes &amp; Banners</b>\n\n"
        "<b>Giveaways Hub (Tap 🎉 Host a Giveaway)</b>\n"
        "/giveaway — Timed Giveaway, Staying Still, or Live Chat Race\n"
        "/endgiveaway — End an active giveaway or live event\n"
        "/daily — 24-hour top-chatter daily race (pick prize &amp; Top 1–20 winners)\n"
        "/pickgc — Select connected group/channel\n\n"
        "<b>In Any Group</b>\n"
        "/eligibility — Check your active giveaway eligibility card\n"
        "/dailyrace — Top 10 Daily Race PNG card (or inactive status)\n"
        "/leaderboard — Top 10 group chatters PNG card\n"
        "/rank — Member Rank Card PNG (yours or replied/tagged member)\n"
        "/stats — Your PNG Host Stats card (giveaways, entries &amp; winners)\n\n"
        "<b>Bot Owner</b>\n"
        "/dashboard — Live Giveaways, Groups, People &amp; History\n"
        "/broadcast — Send an update to all users or connected groups\n\n"
        "<b>General</b>\n"
        "/start /help /cancel /id"
    )


async def _send_start_card(message: Message, user_id: int | None) -> None:
    global _START_BANNER_FILE_ID
    bot_username = await _get_bot_username(message.bot)
    caption = _build_start_caption()
    markup = _build_start_keyboard(user_id, bot_username)

    if _START_BANNER_FILE_ID:
        try:
            await message.answer_animation(
                animation=_START_BANNER_FILE_ID,
                caption=caption,
                reply_markup=markup,
            )
            return
        except TelegramAPIError:
            _START_BANNER_FILE_ID = None

    if START_BANNER_PATH.is_file():
        try:
            sent = await message.answer_animation(
                animation=FSInputFile(START_BANNER_PATH),
                caption=caption,
                reply_markup=markup,
            )
            if sent.animation and sent.animation.file_id:
                _START_BANNER_FILE_ID = sent.animation.file_id
            return
        except TelegramAPIError:
            pass

    await message.answer(caption, reply_markup=markup)


@router.message(Command("start"))
async def cmd_start(
    message: Message, session: AsyncSession, is_admin: bool = False
) -> None:
    if message.chat.type == "private":
        if message.from_user and not message.from_user.is_bot:
            u = message.from_user
            await GuardianRepository(session).upsert_user(
                user_id=u.id,
                first_name=u.first_name or f"User {u.id}",
                username=u.username,
                last_name=u.last_name,
                is_bot=False,
                has_dm=True,
            )
        parts = (message.text or "").split(maxsplit=1)
        raw_payload = parts[1].strip() if len(parts) > 1 else ""
        payload = raw_payload.lower()
        if payload.startswith("drop_"):
            from handlers.giveaway import claim_airdrop_deep_link

            raw_drop = raw_payload[5:].strip()
            referred_by: int | None = None
            if "_r" in raw_drop:
                cand_code, cand_ref = raw_drop.rsplit("_r", 1)
                if cand_code and cand_ref.isdigit():
                    raw_drop = cand_code
                    referred_by = int(cand_ref)
            await claim_airdrop_deep_link(
                message, session, raw_drop, referred_by=referred_by
            )
            return
        if payload in {"buygift", "sendgifts"} or payload.startswith("buygift_"):
            await _send_start_card(message, message.from_user.id if message.from_user else None)
            return
        if payload in {"airdrop", "giveaway_raffle"}:
            from handlers.giveaway import start_airdrop_flow

            await start_airdrop_flow(message)
            return
        if payload == "giveaway":
            from handlers.giveaway import start_pickgc_flow

            await start_pickgc_flow(message, session)
            return
        if payload == "stats":
            await _send_user_stats_card(message, session, message.from_user)
            return
        await _send_start_card(message, message.from_user.id if message.from_user else None)
        return

    bot_username = await _get_bot_username(message.bot)
    dm_hint = (
        f"Open @{bot_username} in DM to launch free 24h daily races, timed giveaways, Hold Still games, or Chat Races."
        if bot_username
        else "Open my DM to launch free 24h daily races, timed giveaways, Hold Still games, or Chat Races."
    )
    await _reply_cmd(
        message,
        f"<b>Quick Giveaways</b>\n{dm_hint}\n\n<i>Admins and owners can win timed giveaways, but are excluded from Chat Races &amp; Hold Still.</i>",
        is_admin=is_admin,
    )


@router.callback_query(F.data.startswith("start:"))
async def cb_start_menu(callback: CallbackQuery, session: AsyncSession) -> None:
    if not callback.message or callback.message.chat.type != "private":
        await callback.answer("Open bot DM to use this menu.", show_alert=True)
        return
    if callback.from_user and not callback.from_user.is_bot:
        u = callback.from_user
        await GuardianRepository(session).upsert_user(
            user_id=u.id,
            first_name=u.first_name or f"User {u.id}",
            username=u.username,
            last_name=u.last_name,
            is_bot=False,
            has_dm=True,
        )
    action = (callback.data or "").split(":", 1)[1]
    if action == "close":
        try:
            await callback.message.delete()
        except TelegramAPIError:
            pass
        await callback.answer()
        return
    if action == "help":
        bot_username = await _get_bot_username(callback.bot)
        sent_help = await callback.message.answer(
            _dm_help_text(bot_username),
            reply_markup=InlineKeyboardMarkup(
                inline_keyboard=[
                    [InlineKeyboardButton(text="« Close", callback_data="start:close")]
                ]
            ),
        )
        schedule_auto_delete(callback.bot, callback.message.chat.id, sent_help.message_id)
        await callback.answer()
        return
    if action == "stats":
        await _send_user_stats_card(callback.message, session, callback.from_user)
        await callback.answer()
        return
    if action in {
        "giveaways",
        "giveaway_raffle",
        "race",
        "holdstill",
        "airdrop",
        "giveaway",
        "daily",
        "pickgc",
    }:
        from handlers.giveaway import launch_start_action

        await launch_start_action(callback, session, action)
        return
    await callback.answer()


@router.message(Command("help"))
async def cmd_help(message: Message, is_admin: bool = False) -> None:
    bot_username = await _get_bot_username(message.bot)
    if message.chat.type == "private":
        await _reply_cmd(message, _dm_help_text(bot_username))
        return
    header = (
        f"@{html.escape(bot_username.strip().lstrip('@'))}"
        if bot_username and bot_username.strip()
        else "Quick Giveaways"
    )
    await _reply_cmd(
        message,
        f"<b>{header} — Free Giveaways</b>\n\n"
        "<b>In Groups</b>\n"
        "/dailyrace — Top 10 Daily Race PNG card\n"
        "/leaderboard — Top 10 Group Leaderboard PNG card\n"
        "/rank — Member Rank Card PNG (or reply/tag a member)\n"
        "/stats — Your PNG Host Stats card\n"
        "/start /help /id — Show giveaway info or chat/user IDs\n\n"
        "<b>In Bot DM (100% Free)</b>\n"
        "/giveaway — Start a giveaway (Timed Giveaway, Hold Still, or Chat Race)\n"
        "/endgiveaway — End an active giveaway or live event\n"
        "/daily — Start 24-hour top-chatter giveaway\n"
        "/pickgc — Pick a connected group",
        is_admin=is_admin,
    )


async def _resolve_lookup_user(
    message: Message, session: AsyncSession
) -> tuple[int, str, str | None] | None:
    reply_msg = message.reply_to_message
    if (
        reply_msg
        and reply_msg.from_user
        and getattr(reply_msg, "forum_topic_created", None) is None
    ):
        u = reply_msg.from_user
        return u.id, u.first_name, u.username
    for ent in message.entities or ():
        if ent.type == "text_mention" and ent.user:
            return ent.user.id, ent.user.first_name, ent.user.username
    parts = (message.text or "").split(maxsplit=2)
    if len(parts) > 1:
        tok = parts[1].strip()
        repo = GuardianRepository(session)
        if tok.startswith("@") and len(tok) > 1:
            uname = tok[1:]
            db_user = await repo.find_user_by_username(uname)
            if db_user:
                return db_user.user_id, db_user.first_name, db_user.username
            try:
                chat = await message.bot.get_chat(tok)
                if chat.id > 0:
                    return chat.id, chat.first_name or uname, chat.username
            except TelegramAPIError:
                pass
            if message.chat.type in {"group", "supergroup"}:
                try:
                    admins = await message.bot.get_chat_administrators(message.chat.id)
                    for m in admins:
                        if m.user.username and m.user.username.lower() == uname.lower():
                            return m.user.id, m.user.first_name, m.user.username
                except TelegramAPIError:
                    pass
            return None
        if tok.isdigit():
            uid = int(tok)
            if uid > 0:
                if message.chat.type in {"group", "supergroup"}:
                    try:
                        member = await message.bot.get_chat_member(message.chat.id, uid)
                        return member.user.id, member.user.first_name, member.user.username
                    except TelegramAPIError:
                        pass
                db_user = await repo.get_user_by_id(uid)
                if db_user:
                    return db_user.user_id, db_user.first_name, db_user.username
                return uid, f"User {uid}", None
            return None
        return None
    if message.from_user:
        return message.from_user.id, message.from_user.first_name, message.from_user.username
    return None


@router.message(Command("id"))
async def cmd_id(
    message: Message, session: AsyncSession, is_admin: bool = False
) -> None:
    resolved = await _resolve_lookup_user(message, session)
    if not resolved:
        await _reply_cmd(
            message,
            f"<b>Chat ID:</b> <code>{message.chat.id}</code>\nCould not resolve that user.",
            is_admin=is_admin,
        )
        return
    await _reply_cmd(
        message,
        f"<b>Chat ID:</b> <code>{message.chat.id}</code>\n"
        f"<b>User ID:</b> <code>{resolved[0]}</code>",
        is_admin=is_admin,
    )


@router.message(Command("dailyrace"))
async def cmd_dailyrace(message: Message, session: AsyncSession) -> None:
    if message.chat.type not in {"group", "supergroup"}:
        await message.reply("Run <code>/dailyrace</code> inside a group chat where the bot is added.")
        return

    repo = GuardianRepository(session)
    group_title = message.chat.title or "Group"
    group_username = message.chat.username
    settings = await repo.get_or_create_group_settings(
        message.chat.id,
        group_title,
        group_username,
        sync_username=True,
    )

    marker = (settings.daily_last_payout_day or "").strip()
    is_active = bool(settings.daily_giveaway_enabled)
    end_ts = parse_race_end_ts(marker)
    if end_ts is not None and end_ts <= int(time.time()):
        is_active = False

    if not is_active:
        await _send_card_photo(
            message,
            lambda: render_no_active_daily_race_png(
                group_title=group_title,
                group_username=group_username,
            ),
            "daily_race.png",
            "There's no active daily race.",
        )
        return

    if marker.startswith("t:"):
        race_key = marker
    elif marker.startswith("r:") and len(marker) > 2:
        race_key = marker[2:]
    else:
        race_key = utc_day_key()

    raw_rows = await repo.get_top_chatters(message.chat.id, race_key, limit=10)
    entries = [
        {
            "user_id": int(r.user_id),
            "username": r.username,
            "first_name": r.first_name,
            "message_count": int(r.message_count),
        }
        for r in raw_rows[:10]
    ]
    avatars = await fetch_avatars_map(message.bot, [int(e["user_id"]) for e in entries])
    time_left = format_race_remaining(marker)
    await _send_card_photo(
        message,
        lambda: render_daily_race_top10_png(
            group_title=group_title,
            group_username=group_username,
            gift_label=settings.daily_gift_label,
            top_n=int(settings.daily_top_n or 5),
            time_left_label=time_left,
            entries=entries,
            avatars=avatars,
        ),
        "daily_race.png",
        f"Daily Race Top {int(settings.daily_top_n or 5)} — {time_left}",
    )


@router.message(Command("leaderboard"))
async def cmd_leaderboard(message: Message, session: AsyncSession) -> None:
    if message.chat.type not in {"group", "supergroup"}:
        await message.reply("Run <code>/leaderboard</code> inside a group chat where the bot is added.")
        return

    repo = GuardianRepository(session)
    group_title = message.chat.title or "Group"
    group_username = message.chat.username
    await repo.get_or_create_group_settings(
        message.chat.id,
        group_title,
        group_username,
        sync_username=True,
    )

    entries, total_members = await repo.get_group_leaderboard(message.chat.id, limit=10)
    avatars = await fetch_avatars_map(message.bot, [int(e["user_id"]) for e in entries])
    await _send_card_photo(
        message,
        lambda: render_group_leaderboard_png(
            group_title=group_title,
            group_username=group_username,
            total_members=total_members,
            entries=entries,
            avatars=avatars,
        ),
        "leaderboard.png",
        f"Group Leaderboard — {total_members} ranked member(s).",
    )


@router.message(Command("rank"))
async def cmd_rank(message: Message, session: AsyncSession) -> None:
    if message.chat.type not in {"group", "supergroup"}:
        await message.reply("Run <code>/rank</code> inside a group chat where the bot is added.")
        return

    resolved = await _resolve_lookup_user(message, session)
    if not resolved:
        await message.reply("Could not find that member in this group.")
        return

    target_id, first_name, username = resolved
    repo = GuardianRepository(session)
    group_title = message.chat.title or "Group"
    group_username = message.chat.username
    await repo.get_or_create_group_settings(
        message.chat.id,
        group_title,
        group_username,
        sync_username=True,
    )

    rank_pos, msg_count, total_members = await repo.get_member_group_standing(
        message.chat.id, target_id
    )
    avatar_bytes = await fetch_user_avatar_bytes(message.bot, target_id)
    rank_label = f"#{rank_pos}" if rank_pos is not None else "Unranked"
    await _send_card_photo(
        message,
        lambda: render_member_rank_card_png(
            group_title=group_title,
            group_username=group_username,
            user_id=target_id,
            first_name=first_name or f"User {target_id}",
            username=username,
            rank=rank_pos,
            messages_sent=msg_count,
            total_members=total_members,
            avatar_bytes=avatar_bytes,
        ),
        "rank_card.png",
        f"Rank: {rank_label} of {total_members} · Messages: {msg_count}",
    )


async def _send_user_stats_card(
    target_message: Message,
    session: AsyncSession,
    user,
) -> None:
    if not user:
        await target_message.reply("Could not identify your Telegram account.")
        return
    repo = GuardianRepository(session)
    stats = await repo.get_user_host_stats(int(user.id))
    avatar_bytes = await fetch_user_avatar_bytes(target_message.bot, int(user.id))
    display_name = getattr(user, "first_name", None) or f"User {user.id}"
    username = getattr(user, "username", None)
    fallback = (
        f"🏆 <b>Host Stats — {html.escape(display_name)}</b>\n"
        f"• <b>Giveaways Hosted:</b> {stats['airdrops_hosted']:,}\n"
        f"• <b>Active Giveaways:</b> {stats['active_airdrops']:,}\n"
        f"• <b>Total Entries:</b> {stats['total_airdrop_entries']:,}\n"
        f"• <b>Winners Picked:</b> {stats.get('winners_picked', 0):,}"
    )
    sent = await _send_card_photo(
        target_message,
        lambda: render_user_stats_card_png(
            user_id=int(user.id),
            first_name=display_name,
            username=username,
            airdrops_hosted=stats["airdrops_hosted"],
            active_airdrops=stats["active_airdrops"],
            total_airdrop_entries=stats["total_airdrop_entries"],
            winners_picked=stats.get("winners_picked", 0),
            avatar_bytes=avatar_bytes,
        ),
        "host_stats.png",
        fallback,
    )
    if sent is not None and getattr(sent, "photo", None):
        _save_stats_file_id(int(user.id), _stats_signature(user, stats), sent.photo[-1].file_id)


@router.message(Command("stats"))
async def cmd_stats(message: Message, session: AsyncSession) -> None:
    if not message.from_user:
        return
    if message.chat.type == "private" and not message.from_user.is_bot:
        u = message.from_user
        await GuardianRepository(session).upsert_user(
            user_id=u.id,
            first_name=u.first_name or f"User {u.id}",
            username=u.username,
            last_name=u.last_name,
            is_bot=False,
            has_dm=True,
        )
    await _send_user_stats_card(message, session, message.from_user)


async def _resolve_inline_stats_file_id(
    bot, user, stats: dict[str, int]
) -> tuple[str | None, bool]:
    """Returns (photo_file_id, is_fresh)."""
    sig = _stats_signature(user, stats)
    cached_sig, cached_fid = _get_cached_stats_entry(int(user.id))
    if cached_fid and cached_sig == sig:
        return cached_fid, True

    cache_chat_id = get_settings().stats_cache_chat_id
    if cache_chat_id:
        try:
            avatar_bytes = await fetch_user_avatar_bytes(bot, int(user.id))
            display_name = getattr(user, "first_name", None) or f"User {user.id}"
            username = getattr(user, "username", None)
            png = await asyncio.to_thread(
                lambda: render_user_stats_card_png(
                    user_id=int(user.id),
                    first_name=display_name,
                    username=username,
                    airdrops_hosted=stats["airdrops_hosted"],
                    active_airdrops=stats["active_airdrops"],
                    total_airdrop_entries=stats["total_airdrop_entries"],
                    winners_picked=stats.get("winners_picked", 0),
                    avatar_bytes=avatar_bytes,
                )
            )
            sent = await bot.send_photo(
                chat_id=cache_chat_id,
                photo=BufferedInputFile(png, filename="host_stats.png"),
                disable_notification=True,
            )
            if sent and getattr(sent, "photo", None):
                fid = sent.photo[-1].file_id
                _save_stats_file_id(int(user.id), sig, fid)
                try:
                    await bot.delete_message(chat_id=cache_chat_id, message_id=sent.message_id)
                except TelegramAPIError:
                    pass
                return fid, True
        except Exception as exc:
            logger.warning("Failed silent inline stats PNG upload to %s: %s", cache_chat_id, exc)

    if cached_fid:
        return cached_fid, False
    return None, False


@router.inline_query(lambda iq: (iq.query or "").strip().lower() in {"", "stats", "my stats", "mystats"})
async def inline_stats_query(inline_query: InlineQuery, session: AsyncSession) -> None:
    user = inline_query.from_user
    if not user:
        await inline_query.answer([], cache_time=5, is_personal=True)
        return
    repo = GuardianRepository(session)
    stats = await repo.get_user_host_stats(int(user.id))
    file_id, is_fresh = await _resolve_inline_stats_file_id(inline_query.bot, user, stats)

    if file_id:
        result = InlineQueryResultCachedPhoto(
            id=f"stats_png_{user.id}_{stats['airdrops_hosted']}_{stats['total_airdrop_entries']}",
            photo_file_id=file_id,
            title=f"Host Stats — {stats['airdrops_hosted']:,} giveaways hosted",
            description=(
                f"Active: {stats['active_airdrops']} · "
                f"Entries: {stats['total_airdrop_entries']:,} · "
                f"Winners: {stats.get('winners_picked', 0):,}"
            ),
        )
        btn = (
            None
            if is_fresh
            else InlineQueryResultsButton(
                text="🔄 Refresh PNG Stats Card",
                start_parameter="stats",
            )
        )
        await inline_query.answer(
            [result],
            cache_time=1 if not is_fresh else 5,
            is_personal=True,
            button=btn,
        )
        return

    await inline_query.answer(
        [],
        cache_time=1,
        is_personal=True,
        button=InlineQueryResultsButton(
            text="🏆 Tap to generate your PNG Stats Card",
            start_parameter="stats",
        ),
    )

