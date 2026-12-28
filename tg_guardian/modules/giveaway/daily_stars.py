from __future__ import annotations

import asyncio
import html
import logging
from datetime import datetime, timezone
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError, TelegramRetryAfter
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import GroupSettings
from database.repositories import GuardianRepository

logger = logging.getLogger("elitemoderationbot.daily_stars")

MAX_GIFT_STARS = 100
MAX_DAILY_WINNERS = 20
MAX_GIFT_COMMENT_LEN = 128
DAILY_RACE_DURATION_SEC = 86400

GIFT_PRESETS: dict[str, tuple[str, int]] = {
    "heart": ("❤️ Heart (15⭐)", 15),
    "teddy": ("🧸 Teddy (15⭐)", 15),
    "giftbox": ("🎁 Gift Box (25⭐)", 25),
    "rose": ("🌹 Rose (25⭐)", 25),
    "cake": ("🎂 Cake (50⭐)", 50),
    "bouquet": ("💐 Bouquet (50⭐)", 50),
    "rocket": ("🚀 Rocket (50⭐)", 50),
    "champagne": ("🍾 Champagne (50⭐)", 50),
    "trophy": ("🏆 Trophy (100⭐)", 100),
    "ring": ("💍 Ring (100⭐)", 100),
    "diamond": ("💎 Diamond (100⭐)", 100),
}

GIFT_EMOJIS: dict[str, str] = {
    "heart": "❤️",
    "teddy": "🧸",
    "giftbox": "🎁",
    "rose": "🌹",
    "cake": "🎂",
    "bouquet": "💐",
    "rocket": "🚀",
    "champagne": "🍾",
    "trophy": "🏆",
    "ring": "💍",
    "diamond": "💎",
}


_GIFT_CATALOG_CACHE: tuple[float, list[object]] | None = None
_GIFT_CACHE_TTL_SEC = 60.0

_PRESET_BY_EMOJI_COST: dict[tuple[str, int], str] = {
    (GIFT_EMOJIS[k], cost): label for k, (label, cost) in GIFT_PRESETS.items() if k in GIFT_EMOJIS
}


def utc_day_key(dt: datetime | None = None) -> str:
    cur = dt if dt is not None else datetime.now(timezone.utc)
    return cur.strftime("%Y-%m-%d")


def make_race_marker(
    now: datetime | None = None, duration_sec: int = DAILY_RACE_DURATION_SEC
) -> str:
    cur = now if now is not None else datetime.now(timezone.utc)
    end_ts = int(cur.timestamp()) + max(60, int(duration_sec))
    return f"t:{end_ts}"


def parse_race_end_ts(marker: str | None) -> int | None:
    if not marker or not marker.startswith("t:"):
        return None
    try:
        return int(marker[2:])
    except ValueError:
        return None


def format_race_remaining(marker: str | None, now: datetime | None = None) -> str:
    end_ts = parse_race_end_ts(marker)
    if end_ts is not None:
        cur_ts = int((now if now is not None else datetime.now(timezone.utc)).timestamp())
        rem = max(0, end_ts - cur_ts)
        if rem == 0:
            return "Ending now"
        hrs, rem_m = divmod(rem, 3600)
        mins = rem_m // 60
        end_str = datetime.fromtimestamp(end_ts, tz=timezone.utc).strftime("%b %d %H:%M UTC")
        left_str = f"{hrs}h {mins}m" if hrs else f"{max(1, mins)}m"
        return f"{left_str} left ({end_str})"
    if marker and marker.startswith("r:") and len(marker) > 2:
        return f"{marker[2:]} 00:00 UTC"
    return "24h window"


def preferred_emoji_from_label(label: str | None) -> str | None:
    if not label:
        return None
    for emoji in GIFT_EMOJIS.values():
        if label.startswith(emoji):
            return emoji
    return None


def _norm_emoji(em: str | None) -> str:
    return (em or "").replace("\ufe0f", "")


def _format_live_gift_label(gift: object) -> tuple[str, int, bool]:
    cost = int(getattr(gift, "star_count", 0) or 0)
    raw_emoji = getattr(getattr(gift, "sticker", None), "emoji", None) or "🎁"
    total_cnt = getattr(gift, "total_count", None)
    rem_cnt = getattr(gift, "remaining_count", None)
    is_limited = total_cnt is not None or rem_cnt is not None
    if is_limited:
        if isinstance(rem_cnt, int) and rem_cnt > 0:
            left_txt = f"{rem_cnt // 1000}k" if rem_cnt >= 1000 else str(rem_cnt)
            return f"{raw_emoji} Limited {cost}⭐ ({left_txt})", cost, True
        return f"{raw_emoji} Limited {cost}⭐", cost, True
    for (p_em, p_cost), p_label in _PRESET_BY_EMOJI_COST.items():
        if p_cost == cost and _norm_emoji(p_em) == _norm_emoji(raw_emoji):
            return p_label, cost, False
    return f"{raw_emoji} Gift ({cost}⭐)", cost, False


async def fetch_live_gifts(bot: Bot, *, force: bool = False) -> list[object]:
    """Fetch available Telegram Star gifts (<= MAX_GIFT_STARS), cached briefly for snappy menus."""
    global _GIFT_CATALOG_CACHE
    now = asyncio.get_running_loop().time()
    if not force and _GIFT_CATALOG_CACHE is not None:
        cached_at, cached_gifts = _GIFT_CATALOG_CACHE
        if now - cached_at < _GIFT_CACHE_TTL_SEC:
            return cached_gifts
    try:
        catalog = await bot.get_available_gifts()
        gifts = [
            g
            for g in (getattr(catalog, "gifts", []) or [])
            if 0 < int(getattr(g, "star_count", 0) or 0) <= MAX_GIFT_STARS
            and getattr(g, "remaining_count", None) != 0
        ]
        # Limited-time / seasonal gifts appear first, then sort by Star price.
        gifts.sort(
            key=lambda g: (
                0 if (getattr(g, "total_count", None) is not None or getattr(g, "remaining_count", None) is not None) else 1,
                int(getattr(g, "star_count", 0) or 0),
                str(getattr(getattr(g, "sticker", None), "emoji", "") or ""),
            )
        )
        _GIFT_CATALOG_CACHE = (now, gifts)
        return gifts
    except Exception as exc:
        logger.warning("Could not fetch available Telegram gifts: %s", exc)
        return _GIFT_CATALOG_CACHE[1] if _GIFT_CATALOG_CACHE is not None else []


async def get_gift_menu_items(bot: Bot) -> list[tuple[str, str]]:
    """Returns [(callback_key, button_label), ...] from live Telegram catalog, falling back to presets."""
    gifts = await fetch_live_gifts(bot)
    if gifts:
        items: list[tuple[str, str]] = []
        for g in gifts[:20]:
            gid = str(getattr(g, "id", "")).strip()
            if not gid:
                continue
            label, _, _ = _format_live_gift_label(g)
            items.append((f"id_{gid}", label))
        if items:
            return items
    return [(k, label) for k, (label, _) in GIFT_PRESETS.items()]


def resolve_gift_spec(raw: str) -> tuple[str | None, int, str | None, str | None]:
    """Returns (label, cost, explicit_gift_id, error_msg)."""
    token = raw.strip().lower()
    if token in GIFT_PRESETS:
        label, cost = GIFT_PRESETS[token]
        return label, cost, None, None
    if token.isdigit():
        val = int(token)
        if val < 1 or val > MAX_GIFT_STARS:
            return None, val, None, f"Gifts must cost between 1 and {MAX_GIFT_STARS} Stars."
        return f"🎁 {val}⭐ Star Gift", val, None, None
    return None, 0, None, f"Choose a gift preset or enter a Star amount (1–{MAX_GIFT_STARS})."


async def resolve_gift_choice(bot: Bot, key: str) -> tuple[str | None, int, str | None, str | None]:
    """Resolves either a live catalog key ('id_<gift_id>') or legacy preset key / Star amount."""
    clean = key.strip()
    if clean.startswith("id_"):
        target_id = clean[3:].strip()
        gifts = await fetch_live_gifts(bot)
        for g in gifts:
            if str(getattr(g, "id", "")) == target_id:
                label, cost, _ = _format_live_gift_label(g)
                return label, cost, target_id, None
        # Retry once bypassing cache in case a new limited gift just dropped
        gifts = await fetch_live_gifts(bot, force=True)
        for g in gifts:
            if str(getattr(g, "id", "")) == target_id:
                label, cost, _ = _format_live_gift_label(g)
                return label, cost, target_id, None
        return None, 0, None, "That limited gift is no longer available or sold out."
    return resolve_gift_spec(clean)


async def pick_available_gift_id(
    bot: Bot,
    target_cost: int,
    explicit_gift_id: str | None = None,
    preferred_emoji: str | None = None,
) -> str | None:
    capped = max(1, min(target_cost, MAX_GIFT_STARS))
    try:
        gifts = await fetch_live_gifts(bot, force=bool(explicit_gift_id))
        if explicit_gift_id:
            for g in gifts:
                if str(getattr(g, "id", "")) == str(explicit_gift_id):
                    return str(explicit_gift_id)
            return None
        if preferred_emoji:
            norm_pref = _norm_emoji(preferred_emoji)
            emoji_exact = [
                g
                for g in gifts
                if int(getattr(g, "star_count", 0) or 0) == capped
                and _norm_emoji(getattr(getattr(g, "sticker", None), "emoji", None)) == norm_pref
            ]
            if emoji_exact:
                return str(emoji_exact[0].id)
        exact = [g for g in gifts if int(getattr(g, "star_count", 0) or 0) == capped]
        if exact:
            return str(exact[0].id)
        cheaper = sorted(
            [g for g in gifts if int(getattr(g, "star_count", 0) or 0) <= capped],
            key=lambda g: int(getattr(g, "star_count", 0) or 0),
            reverse=True,
        )
        if cheaper:
            return str(cheaper[0].id)
    except Exception as exc:
        logger.warning("Could not fetch available Telegram gifts: %s", exc)
    return None


async def send_gift_with_retry(
    bot: Bot,
    user_id: int | str,
    gift_id: str,
    comment: str = "",
) -> None:
    kwargs: dict[str, object] = {"gift_id": gift_id}
    if isinstance(user_id, str) or int(user_id) < 0:
        kwargs["chat_id"] = user_id
    else:
        kwargs["user_id"] = int(user_id)
    clean_comment = comment.strip()[:MAX_GIFT_COMMENT_LEN]
    if clean_comment:
        kwargs["text"] = clean_comment
    try:
        await bot.send_gift(**kwargs)
    except TelegramRetryAfter as exc:
        await asyncio.sleep(min(float(exc.retry_after) + 0.25, 10.0))
        await bot.send_gift(**kwargs)


async def deliver_daily_payout(
    bot: Bot,
    session: AsyncSession,
    cfg: GroupSettings,
    day_key: str,
    group_display: str | None = None,
) -> str:
    repo = GuardianRepository(session)
    limit = max(1, min(int(cfg.daily_top_n), MAX_DAILY_WINNERS))
    raw_ranked = await repo.get_top_chatters(cfg.group_id, day_key, limit=limit * 2)
    from utils.permissions import is_user_admin

    ranked = []
    for entry in raw_ranked:
        if await is_user_admin(bot, cfg.group_id, entry.user_id):
            continue
        ranked.append(entry)
        if len(ranked) >= limit:
            break

    # Stop the 24-hour giveaway cleanly
    cfg.daily_giveaway_enabled = False
    cfg.daily_last_payout_day = utc_day_key()
    await session.flush()

    header_target = f" ({group_display})" if group_display else ""

    if not ranked:
        return (
            f"🏁 <b>Giveaway Ended</b>{header_target}\n"
            "No eligible chatters were recorded during this 24-hour race. Vault balance was not spent.\n"
            "<i>Run /daily anytime to host a new giveaway.</i>"
        )

    cost = max(1, min(int(cfg.daily_gift_cost), MAX_GIFT_STARS))
    comment = (cfg.daily_gift_comment or "").strip()[:MAX_GIFT_COMMENT_LEN]
    gift_id = await pick_available_gift_id(
        bot,
        cost,
        cfg.daily_gift_id,
        preferred_emoji=preferred_emoji_from_label(cfg.daily_gift_label),
    )
    if gift_id is None:
        return (
            f"🏁 <b>Giveaway Ended</b>{header_target}\n"
            f"Could not find a matching Telegram Star gift for <b>{cost}⭐</b> in catalog.\n"
            f"💰 Vault balance untouched: <b>{cfg.star_balance} Stars</b>."
        )

    delivered: list[str] = []
    skipped = 0
    failed = 0
    balance_low = False

    for idx, entry in enumerate(ranked):
        if not await repo.deduct_stars(cfg.group_id, cost):
            skipped += 1
            continue
        try:
            await send_gift_with_retry(
                bot,
                user_id=entry.user_id,
                gift_id=gift_id,
                comment=comment,
            )
        except TelegramAPIError as exc:
            await repo.add_stars(cfg.group_id, cost)
            failed += 1
            err_l = str(exc).lower()
            logger.warning("send_gift failed for user %s: %s", entry.user_id, exc)
            if (
                "balance_too_low" in err_l
                or "not enough stars" in err_l
                or "insufficient balance" in err_l
            ):
                balance_low = True
                skipped += len(ranked) - (idx + 1)
                break
            continue

        handle = f"@{html.escape(entry.username)}" if entry.username else html.escape(entry.first_name)
        delivered.append(
            f"{len(delivered) + 1}. {handle} ({entry.message_count} msgs) → <b>{html.escape(cfg.daily_gift_label)}</b>"
        )

    if not delivered:
        low_note = " (bot Star balance too low — top up Stars)" if balance_low else ""
        return (
            f"🏁 <b>Giveaway Ended</b>{header_target}\n"
            f"No gifts were delivered (Vault: <b>{cfg.star_balance}⭐</b>, "
            f"needed <b>{cost}⭐</b> each, failed: {failed}){low_note}."
        )

    comment_block = f"\n\n💬 <i>&quot;{html.escape(comment)}&quot;</i>" if comment else ""
    extra = ""
    if skipped or failed:
        low_suffix = " · Bot Star balance too low" if balance_low else ""
        extra = f"\n\n<i>Skipped (low balance): {skipped} · Failed deliveries: {failed}{low_suffix}</i>"

    return (
        f"🎁 <b>Giveaway Ended &amp; Gifts Delivered!</b>{header_target}\n"
        f"Top <b>{len(delivered)}</b> chatter(s) received <b>{html.escape(cfg.daily_gift_label)}</b>\n\n"
        + "\n".join(delivered)
        + comment_block
        + f"\n💰 Remaining vault: <b>{cfg.star_balance} Stars</b>{extra}\n"
        + "🏁 <i>This giveaway has ended. Run /daily to host another.</i>"
    )


async def process_due_daily_payouts(bot: Bot, session: AsyncSession) -> int:
    """Pays out active 24-hour daily races once their scheduled end time arrives, then disables them."""
    now = datetime.now(timezone.utc)
    now_ts = int(now.timestamp())
    today_key = utc_day_key(now)
    stmt = select(GroupSettings).where(GroupSettings.daily_giveaway_enabled.is_(True))
    configs = list((await session.execute(stmt)).scalars().all())
    repo = GuardianRepository(session)
    processed = 0

    for cfg in configs:
        marker = cfg.daily_last_payout_day or ""
        end_ts = parse_race_end_ts(marker)
        if end_ts is not None:
            if now_ts < end_ts:
                continue
            leaderboard_key = marker
        elif marker.startswith("r:"):
            target_day = marker[2:]
            if today_key <= target_day:
                continue
            leaderboard_key = target_day
        else:
            cfg.daily_giveaway_enabled = False
            await session.flush()
            continue

        pair = await repo.get_group_with_settings(cfg.group_id)
        group_display = None
        if pair:
            grp, _ = pair
            group_display = f"@{html.escape(grp.username)}" if grp.username else html.escape(grp.title)

        summary = await deliver_daily_payout(
            bot, session, cfg, leaderboard_key, group_display=group_display
        )
        try:
            await bot.send_message(chat_id=cfg.group_id, text=summary)
        except TelegramAPIError as exc:
            logger.warning("Failed sending daily giveaway announcement to %s: %s", cfg.group_id, exc)
        processed += 1

    return processed
