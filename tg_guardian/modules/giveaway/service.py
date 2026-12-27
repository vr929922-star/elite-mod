from __future__ import annotations

import html
import logging
import time
from dataclasses import dataclass
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup

logger = logging.getLogger("elitemoderationbot.giveaway")


def format_short(total_sec: float) -> str:
    s = max(0, int(total_sec))
    return f"{s // 60}m {s % 60}s"


def format_long(total_sec: float) -> str:
    s = max(0, int(total_sec))
    return f"{s // 60} min {s % 60} sec"


@dataclass
class GiveawayEvent:
    event_id: str
    group_id: int
    prize: str
    hold_duration_sec: int
    ends_at: float
    started_by: int
    banner_message_id: int | None = None
    leader_id: int | None = None
    leader_username: str | None = None
    active: bool = True


def render_banner(ev: GiveawayEvent, now: float | None = None) -> str:
    cur = now if now is not None else time.time()
    remaining = max(0, int(ev.ends_at - cur))
    if ev.leader_username:
        leader_line = (
            f"👑 <b>Leader:</b> @{html.escape(ev.leader_username)} · "
            f"<b>{format_short(remaining)}</b> left"
        )
    else:
        leader_line = (
            f"👑 <b>Leader:</b> Waiting for first message... · "
            f"<b>{format_short(remaining)}</b> left"
        )
    return (
        "🎉 <b>Event is LIVE!</b>\n"
        "──────────────────\n"
        f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\n"
        f"⏱ <b>Hold the lead for:</b> {format_short(ev.hold_duration_sec)}\n"
        "⭐ <b>1 message =</b> Take the lead\n"
        f"{leader_line}\n"
        "──────────────────\n"
        "Jump into the chat and take the top spot!"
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
        self, group_id: int, prize: str, hold_duration_sec: int, started_by: int
    ) -> GiveawayEvent:
        now = time.time()
        ev = GiveawayEvent(
            event_id=f"ev_{int(now * 1000)}",
            group_id=group_id,
            prize=prize,
            hold_duration_sec=hold_duration_sec,
            ends_at=now + hold_duration_sec,
            started_by=started_by,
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

    async def handle_message_lead(
        self, bot: Bot, group_id: int, user_id: int, username: str
    ) -> None:
        ev = self.get_active(group_id)
        if not ev or ev.leader_id == user_id:
            return
        prev_leader = ev.leader_username
        ev.leader_id = user_id
        ev.leader_username = username
        ev.ends_at = time.time() + ev.hold_duration_sec

        if ev.banner_message_id:
            try:
                await bot.edit_message_text(
                    chat_id=group_id,
                    message_id=ev.banner_message_id,
                    text=render_banner(ev),
                    reply_markup=owner_end_keyboard(ev.event_id),
                )
            except TelegramAPIError:
                pass

        if prev_leader:
            alert = (
                f"⏱ @{html.escape(prev_leader)} <b>lost the lead!</b>\n\n"
                f"@{html.escape(username)} has taken the top spot!\n\n"
                f"🏴 Event ends in: <b>{format_long(ev.hold_duration_sec)}</b>"
            )
        else:
            alert = (
                f"⏱ @{html.escape(username)} <b>took the first lead!</b>\n\n"
                f"🏴 Event ends in: <b>{format_long(ev.hold_duration_sec)}</b>"
            )
        try:
            await bot.send_message(chat_id=group_id, text=alert)
        except TelegramAPIError as exc:
            logger.warning("Failed to post lead alert in %s: %s", group_id, exc)

    async def process_finished(self, bot: Bot) -> None:
        now = time.time()
        finished = [ev for ev in self._events.values() if ev.active and now >= ev.ends_at]
        for ev in finished:
            ev.active = False
            self._events.pop(ev.group_id, None)
            if ev.leader_username:
                banner_done = (
                    "🏁 <b>Event ENDED!</b>\n"
                    "──────────────────\n"
                    f"🎁 <b>Prize:</b> {html.escape(ev.prize)}\n"
                    f"🏆 <b>Winner:</b> @{html.escape(ev.leader_username)}"
                )
                announce = (
                    "🏆 <b>Event Ended!</b>\n\n"
                    f"@{html.escape(ev.leader_username)} held the lead for "
                    f"<b>{format_short(ev.hold_duration_sec)}</b> and won "
                    f"<b>{html.escape(ev.prize)}</b>!"
                )
            else:
                banner_done = (
                    "🏁 <b>Event ENDED!</b>\n"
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
