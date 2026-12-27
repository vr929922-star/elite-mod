from __future__ import annotations

import html
import logging
from datetime import datetime, timedelta, timezone
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import GroupSettings
from database.repositories import GuardianRepository

logger = logging.getLogger("elitemoderationbot.daily_stars")

MAX_GIFT_STARS = 100
MAX_DAILY_WINNERS = 20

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


def utc_day_key(dt: datetime | None = None) -> str:
    cur = dt if dt is not None else datetime.now(timezone.utc)
    return cur.strftime("%Y-%m-%d")


def resolve_gift_spec(raw: str) -> tuple[str | None, int, str | None, str | None]:
    """Returns (label, cost, explicit_gift_id, error_msg)."""
    token = raw.strip().lower()
    if token in GIFT_PRESETS:
        label, cost = GIFT_PRESETS[token]
        return label, cost, None, None
    if token.isdigit():
        val = int(token)
        if val <= 5000:
            if val < 1 or val > MAX_GIFT_STARS:
                return None, val, None, f"Gifts must cost between 1 and {MAX_GIFT_STARS} Stars."
            return f"{val}⭐ Star Gift", val, None, None
        return f"Gift #{token}", 15, token, None
    return f"{raw.strip() or 'Teddy'} (15⭐)", 15, None, None


async def pick_available_gift_id(
    bot: Bot, target_cost: int, explicit_gift_id: str | None = None
) -> str | None:
    if explicit_gift_id:
        return explicit_gift_id
    capped = min(target_cost, MAX_GIFT_STARS)
    try:
        catalog = await bot.get_available_gifts()
        gifts = [
            g for g in (getattr(catalog, "gifts", []) or [])
            if getattr(g, "star_count", 0) <= MAX_GIFT_STARS
        ]
        exact = [g for g in gifts if getattr(g, "star_count", 0) == capped]
        if exact:
            return str(exact[0].id)
        cheaper = sorted(
            [g for g in gifts if getattr(g, "star_count", 0) <= capped],
            key=lambda g: getattr(g, "star_count", 0),
            reverse=True,
        )
        if cheaper:
            return str(cheaper[0].id)
    except Exception as exc:
        logger.warning("Could not fetch available Telegram gifts: %s", exc)
    return None


async def deliver_daily_payout(
    bot: Bot,
    session: AsyncSession,
    cfg: GroupSettings,
    day_key: str,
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

    # Always stop after this 1-day run until the owner starts another via /startdaily
    cfg.daily_giveaway_enabled = False
    cfg.daily_last_payout_day = day_key
    await session.flush()

    if not ranked:
        return (
            "No eligible chatters recorded for this day.\n"
            "🏁 <i>This 1-day giveaway has ended. Run /startdaily to host another.</i>"
        )

    cost = max(1, min(int(cfg.daily_gift_cost), MAX_GIFT_STARS))
    comment = (cfg.daily_gift_comment or "").strip()
    gift_id = await pick_available_gift_id(bot, cost, cfg.daily_gift_id)
    if gift_id is None:
        return (
            f"Could not deliver gifts: no matching Telegram Star gift found in catalog for <b>{cost}⭐</b>.\n"
            f"💰 Vault balance untouched: <b>{cfg.star_balance} Stars</b>.\n"
            "🏁 <i>This 1-day giveaway has ended. Run /startdaily to host another.</i>"
        )

    delivered: list[str] = []
    skipped = 0
    failed = 0

    for entry in ranked:
        if cfg.star_balance < cost:
            skipped += 1
            continue
        try:
            kwargs = {"user_id": entry.user_id, "gift_id": gift_id}
            if comment:
                kwargs["text"] = comment
            await bot.send_gift(**kwargs)
        except TelegramAPIError as exc:
            failed += 1
            logger.warning("send_gift failed for user %s: %s", entry.user_id, exc)
            continue

        await repo.deduct_stars(cfg.group_id, cost)
        handle = f"@{html.escape(entry.username)}" if entry.username else html.escape(entry.first_name)
        delivered.append(
            f"{len(delivered) + 1}. {handle} ({entry.message_count} msgs) → <b>{html.escape(cfg.daily_gift_label)}</b>"
        )

    if not delivered:
        return (
            f"Could not deliver gifts (Balance: <b>{cfg.star_balance}⭐</b>, "
            f"needed <b>{cost}⭐</b> each, failed: {failed}).\n"
            "🏁 <i>This 1-day giveaway has ended. Run /startdaily to host another.</i>"
        )

    comment_block = f"\n\n💬 <i>&quot;{html.escape(comment)}&quot;</i>" if comment else ""
    extra = ""
    if skipped or failed:
        extra = f"\n\n<i>Skipped (low balance): {skipped} · Failed deliveries: {failed}</i>"

    return (
        "🎁 <b>Daily Giveaway Delivered!</b>\n"
        f"Top <b>{len(delivered)}</b> chatter(s) received <b>{html.escape(cfg.daily_gift_label)}</b>\n\n"
        + "\n".join(delivered)
        + comment_block
        + f"\n💰 Remaining vault: <b>{cfg.star_balance} Stars</b>{extra}\n"
        + "🏁 <i>This 1-day giveaway has ended automatically. Run /startdaily to host another.</i>"
    )


async def process_due_daily_payouts(bot: Bot, session: AsyncSession) -> int:
    """Pays out scheduled 1-day giveaways once their scheduled UTC day finishes, then disables them."""
    today_key = utc_day_key(datetime.now(timezone.utc))
    stmt = select(GroupSettings).where(GroupSettings.daily_giveaway_enabled.is_(True))
    configs = list((await session.execute(stmt)).scalars().all())
    processed = 0

    for cfg in configs:
        marker = cfg.daily_last_payout_day or ""
        if marker.startswith("r:"):
            target_day = marker[2:]
            # Wait until the scheduled UTC day has ended
            if today_key <= target_day:
                continue
        else:
            # Legacy rows without r: marker: treat as finished rather than auto-rehosting
            cfg.daily_giveaway_enabled = False
            await session.flush()
            continue

        summary = await deliver_daily_payout(bot, session, cfg, target_day)
        try:
            await bot.send_message(chat_id=cfg.group_id, text=summary)
        except TelegramAPIError as exc:
            logger.warning("Failed sending daily giveaway announcement to %s: %s", cfg.group_id, exc)
        processed += 1

    return processed
