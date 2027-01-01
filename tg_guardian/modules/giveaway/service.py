from __future__ import annotations

import html
import logging
import time
from dataclasses import dataclass
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError, TelegramRetryAfter
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup

logger = logging.getLogger("elitemoderationbot.giveaway")


def format_short(total_sec: float) -> str:
    s = max(0, int(total_sec))
    if s >= 3600:
        return f"{s // 3600}h {(s % 3600) // 60}m"
    return f"{s // 60}m {s % 60}s"


def format_long(total_sec: float) -> str:
    s = max(0, int(total_sec))
    if s >= 3600:
        return f"{s // 3600} hr {(s % 3600) // 60} min"
    return f"{s // 60} min {s % 60} sec"


@dataclass
class GiveawayEvent:
    event_id: str
    group_id: int
    mode: str  # "still" or "race"
    prize: str
    duration_sec: int  # hold duration for still, total duration for race
    ends_at: float  # next expiration timestamp
    started_by: int
    banner_message_id: int | None = None
    pinned: bool = False
    active: bool = True

    # Mode "still" fields:
    leader_id: int | None = None
    leader_username: str | None = None
    leader_first_name: str | None = None

    # Mode "race" fields:
    race_counts: dict[int, dict[str, object]] | None = None
    last_banner_update: float = 0.0
    last_alert_at: float = 0.0
    alert_cooldown_until: float = 0.0


def _format_leader(username: str | None, first_name: str | None) -> str:
    if username:
        return f"@{html.escape(username)}"
    return html.escape(first_name or "Member")


def _tg_time_rel(ends_at: float, fallback: str) -> str:
    return f'<tg-time unix="{int(ends_at)}" format="r">{html.escape(fallback)}</tg-time>'


def render_banner(ev: GiveawayEvent, now: float | None = None) -> str:
    cur = now if now is not None else time.time()
    remaining = max(0, int(ev.ends_at - cur))
    time_rel = _tg_time_rel(ev.ends_at, format_short(remaining))

    if ev.mode == "race":
        sorted_racers = sorted(
            (ev.race_counts or {}).values(),
            key=lambda r: int(r.get("count", 0)),
            reverse=True,
        )[:5]
        if sorted_racers:
            leader_lines = []
            medals = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣"]
            for idx, r in enumerate(sorted_racers):
                medal = medals[idx] if idx < len(medals) else f"{idx + 1}."
                uname = (
                    f"@{html.escape(str(r['username']))}"
                    if r.get("username")
                    else html.escape(str(r.get("first_name", "Member")))
                )
                leader_lines.append(f"{medal} {uname} — <b>{r.get('count', 0)}</b> msgs")
            board_text = "\n".join(leader_lines)
        else:
            board_text = "<i>Waiting for first messages in the race...</i>"

        return (
            "🏁 <b>Chat Race LIVE!</b>\n"
            "──────────────────\n"
            f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\n"
            f"⏱ <b>Ends:</b> <b>{time_rel}</b> (Total: {format_short(ev.duration_sec)})\n"
            "💬 <b>Objective:</b> Send the most messages before timer expires!\n\n"
            f"<b>🏆 Current Standings:</b>\n{board_text}\n"
            "──────────────────\n"
            "<i>Admins &amp; owners excluded. Start chatting to climb the leaderboard!</i>"
        )

    # Mode "still" (Staying Still / Hold the Lead)
    if ev.leader_id is not None:
        leader_label = _format_leader(ev.leader_username, ev.leader_first_name)
        leader_line = (
            f"👑 <b>Current Leader:</b> {leader_label} · "
            f"ends <b>{time_rel}</b>"
        )
    else:
        leader_line = (
            f"👑 <b>Current Leader:</b> Waiting for first message... · "
            f"ends <b>{time_rel}</b>"
        )
    return (
        "⏳ <b>Staying Still LIVE!</b>\n"
        "──────────────────\n"
        f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\n"
        f"⏱ <b>Hold the lead for:</b> {format_short(ev.duration_sec)}\n"
        "⭐ <b>1 message =</b> Take the lead\n"
        f"{leader_line}\n"
        "──────────────────\n"
        "<i>Admins &amp; owners excluded. Hold without interruption to win!</i>"
    )


def owner_end_keyboard(event_id: str) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [
                InlineKeyboardButton(
                    text="End Event (Owner)", callback_data=f"evend:{event_id}"
                )
            ]
        ]
    )


class GiveawayService:
    def __init__(self) -> None:
        self._events: dict[int, GiveawayEvent] = {}

    def get_active(self, group_id: int) -> GiveawayEvent | None:
        ev = self._events.get(group_id)
        return ev if ev and ev.active else None

    def start_event(
        self,
        group_id: int,
        prize: str,
        duration_sec: int,
        started_by: int,
        mode: str = "still",
    ) -> GiveawayEvent:
        now = time.time()
        ev = GiveawayEvent(
            event_id=f"ev_{int(now * 1000)}",
            group_id=group_id,
            mode=mode,
            prize=prize,
            duration_sec=duration_sec,
            ends_at=now + duration_sec,
            started_by=started_by,
            race_counts={} if mode == "race" else None,
        )
        self._events[group_id] = ev
        return ev

    def cancel_event(self, group_id: int) -> GiveawayEvent | None:
        ev = self.get_active(group_id)
        if not ev:
            return None
        ev.active = False
        self._events.pop(group_id, None)
        return ev

    async def handle_message_event(
        self,
        bot: Bot,
        group_id: int,
        user_id: int,
        username: str | None,
        first_name: str | None = None,
    ) -> None:
        ev = self.get_active(group_id)
        if not ev:
            return

        if ev.mode == "race":
            if ev.race_counts is None:
                ev.race_counts = {}
            entry = ev.race_counts.setdefault(
                user_id,
                {"username": username, "first_name": first_name or "Member", "count": 0},
            )
            entry["count"] = int(entry["count"]) + 1
            if username:
                entry["username"] = username
            if first_name:
                entry["first_name"] = first_name

            now = time.time()
            total_msgs = sum(int(r.get("count", 0)) for r in ev.race_counts.values())
            # Rate-limit banner edits to avoid Telegram rate limits
            if ev.banner_message_id and (
                now - ev.last_banner_update >= 10 or total_msgs % 5 == 0
            ):
                if not ev.active:
                    return
                ev.last_banner_update = now
                try:
                    await bot.edit_message_text(
                        chat_id=group_id,
                        message_id=ev.banner_message_id,
                        text=render_banner(ev, now),
                        reply_markup=owner_end_keyboard(ev.event_id),
                    )
                except TelegramRetryAfter as exc:
                    ev.last_banner_update = now + min(float(exc.retry_after), 30.0)
                except TelegramAPIError:
                    pass
            return

        # Mode "still"
        if ev.leader_id == user_id:
            return

        now = time.time()
        prev_had_leader = ev.leader_id is not None
        prev_leader_label = _format_leader(ev.leader_username, ev.leader_first_name)
        ev.leader_id = user_id
        ev.leader_username = username
        ev.leader_first_name = first_name or f"User{user_id}"
        ev.ends_at = now + ev.duration_sec
        cur_leader_label = _format_leader(ev.leader_username, ev.leader_first_name)

        if ev.banner_message_id and ev.active and (
            not prev_had_leader or now - ev.last_banner_update >= 2.0
        ):
            ev.last_banner_update = now
            try:
                await bot.edit_message_text(
                    chat_id=group_id,
                    message_id=ev.banner_message_id,
                    text=render_banner(ev, now),
                    reply_markup=owner_end_keyboard(ev.event_id),
                )
            except TelegramRetryAfter as exc:
                ev.last_banner_update = now + min(float(exc.retry_after), 30.0)
            except TelegramAPIError:
                pass

        if not ev.active or now < ev.alert_cooldown_until:
            return
        if prev_had_leader and now - ev.last_alert_at < 1.5:
            return
        ev.last_alert_at = now

        if prev_had_leader:
            alert = (
                f"⏱ {prev_leader_label} <b>lost the lead!</b>\n\n"
                f"{cur_leader_label} has taken the top spot!\n\n"
                f"🏴 Event ends in: <b>{format_long(ev.duration_sec)}</b>"
            )
        else:
            alert = (
                f"⏱ {cur_leader_label} <b>took the first lead!</b>\n\n"
                f"🏴 Event ends in: <b>{format_long(ev.duration_sec)}</b>"
            )
        try:
            await bot.send_message(chat_id=group_id, text=alert)
        except TelegramRetryAfter as exc:
            ev.alert_cooldown_until = time.time() + min(float(exc.retry_after) + 1.0, 30.0)
            logger.warning("Rate-limited lead alert in %s; cooling down %.1fs", group_id, exc.retry_after)
        except TelegramAPIError as exc:
            logger.warning("Failed to post lead alert in %s: %s", group_id, exc)

    async def handle_message_lead(
        self, bot: Bot, group_id: int, user_id: int, username: str
    ) -> None:
        await self.handle_message_event(bot, group_id, user_id, username)

    async def process_finished(self, bot: Bot) -> None:
        now = time.time()
        finished = [ev for ev in self._events.values() if ev.active and now >= ev.ends_at]
        for ev in finished:
            ev.active = False
            self._events.pop(ev.group_id, None)

            # Unpin banner message
            if ev.banner_message_id:
                try:
                    await bot.unpin_chat_message(
                        chat_id=ev.group_id, message_id=ev.banner_message_id
                    )
                except TelegramAPIError:
                    pass

            from utils.permissions import is_user_admin

            async def _is_admin_safe(uid: int) -> bool:
                try:
                    return await is_user_admin(bot, ev.group_id, uid)
                except TypeError:
                    return False

            if ev.mode == "race":
                sorted_racers = sorted(
                    ((int(uid), r) for uid, r in (ev.race_counts or {}).items()),
                    key=lambda item: int(item[1].get("count", 0)),
                    reverse=True,
                )
                winner = None
                for uid, racer in sorted_racers:
                    if int(racer.get("count", 0)) <= 0:
                        continue
                    if await _is_admin_safe(uid):
                        continue
                    winner = racer
                    break
                if winner is not None:
                    w_uname = (
                        f"@{html.escape(str(winner['username']))}"
                        if winner.get("username")
                        else html.escape(str(winner.get("first_name", "Winner")))
                    )
                    w_msgs = winner.get("count", 0)

                    banner_done = (
                        "🏁 <b>Chat Race ENDED!</b>\n"
                        "──────────────────\n"
                        f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\n"
                        f"🏆 <b>Winner:</b> {w_uname} with <b>{w_msgs}</b> messages!"
                    )
                    announce = (
                        "🏆 <b>Chat Race Finished!</b>\n\n"
                        f"Congratulations {w_uname}! You won the race with "
                        f"<b>{w_msgs}</b> messages and won <b>{html.escape(ev.prize)}</b>!"
                    )
                else:
                    banner_done = (
                        "🏁 <b>Chat Race ENDED!</b>\n"
                        "──────────────────\n"
                        f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\n"
                        "No winner (no messages recorded during race)."
                    )
                    announce = (
                        f"🏁 <b>Chat Race Ended!</b> No eligible messages were received for "
                        f"<b>{html.escape(ev.prize)}</b>."
                    )
            else:
                eligible_leader = ev.leader_id is not None and not await _is_admin_safe(int(ev.leader_id))
                if eligible_leader:
                    winner_label = _format_leader(ev.leader_username, ev.leader_first_name)
                    banner_done = (
                        "🏁 <b>Staying Still ENDED!</b>\n"
                        "──────────────────\n"
                        f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\n"
                        f"🏆 <b>Winner:</b> {winner_label}"
                    )
                    announce = (
                        "🏆 <b>Staying Still Ended!</b>\n\n"
                        f"{winner_label} held the lead for "
                        f"<b>{format_short(ev.duration_sec)}</b> without interruption and won "
                        f"<b>{html.escape(ev.prize)}</b>!"
                    )
                else:
                    banner_done = (
                        "🏁 <b>Staying Still ENDED!</b>\n"
                        "──────────────────\n"
                        f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\n"
                        "No winner (no messages sent)."
                    )
                    announce = (
                        f"🏁 <b>Event Ended!</b> No messages were received for "
                        f"<b>{html.escape(ev.prize)}</b>."
                    )

            if ev.banner_message_id:
                try:
                    await bot.edit_message_text(
                        chat_id=ev.group_id,
                        message_id=ev.banner_message_id,
                        text=banner_done,
                        reply_markup=None,
                    )
                except TelegramAPIError:
                    pass
            try:
                await bot.send_message(chat_id=ev.group_id, text=announce)
            except TelegramAPIError as exc:
                logger.warning("Failed to announce giveaway winner in %s: %s", ev.group_id, exc)


giveaway_service = GiveawayService()
