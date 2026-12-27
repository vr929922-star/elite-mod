from __future__ import annotations

import html
import time
from collections import defaultdict, deque
from aiogram import Router
from aiogram.filters import Command
from aiogram.types import Message
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from database.repositories import GuardianRepository
from modules.summary.service import ChatSummaryService, SummaryEntry

router = Router(name="commands")

# Lightweight per-group message buffer for /summary (keeps last 200 messages in RAM)
SUMMARY_BUFFERS: dict[int, deque[SummaryEntry]] = defaultdict(lambda: deque(maxlen=200))
USER_LAST_SEEN: dict[tuple[int, int], float] = {}
_summary_svc = ChatSummaryService()


def record_summary_message(group_id: int, user_id: int, sender_name: str, text: str) -> None:
    now = time.time()
    SUMMARY_BUFFERS[group_id].append(SummaryEntry(sender_name=sender_name, text=text, timestamp=now))
    USER_LAST_SEEN[(group_id, user_id)] = now


@router.message(Command("start"))
async def cmd_start(message: Message) -> None:
    await message.reply(
        "<b>Elite Moderation (@elitemoderationbot)</b>\n"
        "Deterministic multi-group moderation bot. Admins and owners are exempt from all restrictions.\n\n"
        "Add me to a group as an administrator with delete, restrict, ban, and invite permissions, "
        "then run /help for commands or /dashboard (bot owner only)."
    )


@router.message(Command("help"))
async def cmd_help(message: Message) -> None:
    if message.chat.type == "private":
        await message.reply(
            "<b>@elitemoderationbot Command Index</b>\n\n"
            "<b>General</b>\n"
            "/start /help /id /info /admins /rules /summary /report\n\n"
            "<b>Bot Owner Only</b>\n"
            "/dashboard /groups\n\n"
            "<b>Group Owner Giveaways (DM Only)</b>\n"
            "/pickgc — Select which group you own first\n"
            "/startdaily — Guided 1-day giveaway (winners → gift → comment → deposit)\n"
            "/dailygiveaway &lt;1-20&gt; &lt;gift&gt; [msg|none] — Quick 1-day setup\n"
            "/fundstars &lt;amount&gt; /starvault /setgiftmsg /enddaily /canceldaily\n"
            "/giveaway &lt;duration&gt; &lt;prize&gt; /endgiveaway\n\n"
            "<b>Moderation (Admins)</b>\n"
            "/ban /unban /mute /unmute /kick /warn /warnings /resetwarns /purge\n\n"
            "<b>Protection (Admins)</b>\n"
            "/settings /setflood /antilink /antiflood /antispam /antiraid /captcha /englishonly /setwarns /lock /unlock /filters"
        )
        return
    await message.reply(
        "<b>@elitemoderationbot Command Index</b>\n\n"
        "<b>General</b>\n"
        "/start /help /id /info /admins /rules /summary /report\n\n"
        "<b>Moderation (Admins)</b>\n"
        "/ban /unban /mute /unmute /kick /warn /warnings /resetwarns /purge\n\n"
        "<b>Protection (Admins)</b>\n"
        "/settings /setflood /antilink /antiflood /antispam /antiraid /captcha /englishonly /setwarns /lock /unlock /filters"
    )


@router.message(Command("summary"))
async def cmd_summary(
    message: Message, session: AsyncSession, redis: Redis | None = None
) -> None:
    if message.chat.type == "private" or not message.from_user:
        await message.reply("Use /summary inside a Telegram group.")
        return
    repo = GuardianRepository(session)
    cfg = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    _summary_svc.redis = redis
    existing_msg_id = await _summary_svc.acquire_cooldown(
        message.chat.id, message.message_id, cfg.summary_cooldown_sec
    )
    if existing_msg_id is not None:
        await message.reply(
            f"A summary was already posted recently. Check above to avoid flooding ({cfg.summary_cooldown_sec}s cooldown).",
            reply_to_message_id=existing_msg_id,
        )
        return
    entries = list(SUMMARY_BUFFERS.get(message.chat.id, ()))
    since_ts = USER_LAST_SEEN.get((message.chat.id, message.from_user.id), time.time() - 3600)
    text = _summary_svc.summarize(entries, since_ts=since_ts, until_ts=time.time())
    await message.reply(text)
    USER_LAST_SEEN[(message.chat.id, message.from_user.id)] = time.time()


@router.message(Command("id"))
async def cmd_id(message: Message) -> None:
    target = message.reply_to_message.from_user if message.reply_to_message else message.from_user
    user_id = target.id if target else 0
    await message.reply(
        f"<b>Chat ID:</b> <code>{message.chat.id}</code>\n"
        f"<b>User ID:</b> <code>{user_id}</code>"
    )


@router.message(Command("info"))
async def cmd_info(message: Message, session: AsyncSession) -> None:
    target = message.reply_to_message.from_user if message.reply_to_message else message.from_user
    if not target:
        return
    repo = GuardianRepository(session)
    warn_count = await repo.count_active_warnings(message.chat.id, target.id)
    handle = f"@{html.escape(target.username)}" if target.username else "None"
    await message.reply(
        f"<b>User Information</b>\n"
        f"<b>Name:</b> {html.escape(target.first_name)}\n"
        f"<b>Username:</b> {handle}\n"
        f"<b>ID:</b> <code>{target.id}</code>\n"
        f"<b>Active Warnings:</b> {warn_count}"
    )


@router.message(Command("admins"))
async def cmd_admins(message: Message) -> None:
    if message.chat.type == "private":
        await message.reply("Use /admins inside a Telegram group.")
        return
    admins = await message.bot.get_chat_administrators(message.chat.id)
    lines = ["<b>Group Administrators</b>"]
    for member in admins:
        user = member.user
        role = "Owner" if member.status == "creator" else "Admin"
        label = f"@{user.username}" if user.username else user.first_name
        lines.append(f"• {html.escape(label)} — {role}")
    await message.reply("\n".join(lines))


@router.message(Command("rules"))
async def cmd_rules(message: Message, session: AsyncSession) -> None:
    repo = GuardianRepository(session)
    settings = await repo.get_or_create_group_settings(
        message.chat.id, message.chat.title or "Group", message.chat.username
    )
    await message.reply(f"<b>Group Rules</b>\n\n{html.escape(settings.rules_text)}")
