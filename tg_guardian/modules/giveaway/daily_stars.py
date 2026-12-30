from __future__ import annotations

import html
import logging
from datetime import datetime, timezone
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import GroupSettings
from database.repositories import GuardianRepository

logger = logging.getLogger("elitemoderationbot.daily_stars")

MAX_GIFT_STARS = 100
MAX_DAILY_WINNERS = 20
MAX_GIFT_COMMENT_LEN = 128
DAILY_RACE_DURATION_SEC = 86400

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


async def deliver_daily_payout(
    bot: Bot,
    session: AsyncSession,
    cfg: GroupSettings,
    day_key: str,
    group_display: str | None = None,
) -> str:
    """Announces Top N free 24-hour daily race winners and ends the race cleanly."""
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

    cfg.daily_giveaway_enabled = False
    cfg.daily_last_payout_day = utc_day_key()
    await session.flush()

    header_target = f" ({group_display})" if group_display else ""

    if not ranked:
        return (
            f"🏁 <b>24-Hour Daily Race Ended</b>{header_target}\n"
            "No eligible chatters were recorded during this 24-hour race.\n"
            "<i>Run /daily anytime to host a new giveaway.</i>"
        )

    prize_label = (cfg.daily_gift_label or "🎁 Special Prize").strip() or "🎁 Special Prize"
    comment = (cfg.daily_gift_comment or "").strip()[:MAX_GIFT_COMMENT_LEN]

    winners_lines: list[str] = []
    for idx, entry in enumerate(ranked, start=1):
        handle = f"@{html.escape(entry.username)}" if entry.username else html.escape(entry.first_name)
        winners_lines.append(
            f"{idx}. {handle} ({entry.message_count} msgs) → <b>{html.escape(prize_label)}</b>"
        )

    comment_block = f"\n\n💬 <i>&quot;{html.escape(comment)}&quot;</i>" if comment else ""
    return (
        f"🏆 <b>24-Hour Daily Race Ended!</b>{header_target}\n"
        f"Congratulations to the Top <b>{len(winners_lines)}</b> chatter(s) "
        f"winning <b>{html.escape(prize_label)}</b>!\n\n"
        + "\n".join(winners_lines)
        + comment_block
        + "\n\n🏁 <i>This race has ended. Run /daily to start another!</i>"
    )


async def process_due_daily_payouts(bot: Bot, session: AsyncSession) -> int:
    """Announces winners for active 24-hour daily races once their scheduled end time arrives."""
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
            logger.warning("Failed sending daily race announcement to %s: %s", cfg.group_id, exc)
        processed += 1

    return processed
