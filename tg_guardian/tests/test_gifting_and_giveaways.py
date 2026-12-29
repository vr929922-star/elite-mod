from __future__ import annotations

import asyncio
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from handlers import group_events as group_events_mod  # noqa: E402
from handlers.giveaway import _calculate_sendgifts_pricing  # noqa: E402
from modules.giveaway import daily_stars as daily_stars_mod  # noqa: E402
from modules.giveaway.daily_stars import (  # noqa: E402
    DAILY_RACE_DURATION_SEC,
    format_race_remaining,
    make_race_marker,
    parse_race_end_ts,
)
from modules.giveaway.service import GiveawayService, render_banner  # noqa: E402
from services.duration_parser import parse_duration  # noqa: E402


def test_parse_duration_accepts_giveaway_windows() -> None:
    assert parse_duration("2m") == 120
    assert parse_duration("15m") == 900
    assert parse_duration("24h") == 86400
    assert parse_duration("0m") is None
    assert parse_duration("abc") is None


def test_sendgifts_pricing_tiers(monkeypatch) -> None:
    monkeypatch.setattr("handlers.giveaway._is_bot_owner", lambda uid: uid == 999)
    assert _calculate_sendgifts_pricing(50, user_id=101) == (0, 50)
    assert _calculate_sendgifts_pricing(99, user_id=101) == (0, 99)
    assert _calculate_sendgifts_pricing(100, user_id=101) == (10, 110)
    assert _calculate_sendgifts_pricing(250, user_id=101) == (25, 275)
    assert _calculate_sendgifts_pricing(500, user_id=999) == (0, 500)


def test_hold_still_lead_swap_and_winner() -> None:
    async def _run() -> None:
        svc = GiveawayService()
        bot = MagicMock()
        bot.send_message = AsyncMock()
        bot.edit_message_text = AsyncMock()
        bot.unpin_chat_message = AsyncMock()

        ev = svc.start_event(-1001, "🏆 Trophy (100⭐)", duration_sec=120, started_by=1, mode="still")
        ev.banner_message_id = 42

        await svc.handle_message_event(bot, -1001, 10, "alice", "Alice")
        assert ev.leader_id == 10

        await svc.handle_message_event(bot, -1001, 20, "bob", "Bob")
        assert ev.leader_id == 20
        assert "Waiting for first message" not in render_banner(ev)

        ev.ends_at = time.time() - 1
        await svc.process_finished(bot)
        assert svc.get_active(-1001) is None
        assert "@bob" in bot.send_message.call_args.kwargs["text"]

    asyncio.run(_run())


def test_chat_race_counts_and_winner() -> None:
    async def _run() -> None:
        svc = GiveawayService()
        bot = MagicMock()
        bot.send_message = AsyncMock()
        bot.edit_message_text = AsyncMock()
        bot.unpin_chat_message = AsyncMock()

        ev = svc.start_event(-1002, "🎁 Gift Box (25⭐)", duration_sec=300, started_by=1, mode="race")
        ev.banner_message_id = 77

        await svc.handle_message_event(bot, -1002, 10, "alice", "Alice")
        await svc.handle_message_event(bot, -1002, 20, "bob", "Bob")
        await svc.handle_message_event(bot, -1002, 20, "bob", "Bob")
        assert ev.race_counts is not None
        assert ev.race_counts[20]["count"] == 2

        ev.ends_at = time.time() - 1
        await svc.process_finished(bot)
        assert svc.get_active(-1002) is None
        announce_text = bot.send_message.call_args.kwargs["text"]
        assert "@bob" in announce_text
        assert "2" in announce_text

    asyncio.run(_run())


def test_daily_24h_race_marker_and_payout(monkeypatch) -> None:
    async def _run() -> None:
        start = datetime(2026, 5, 1, 14, 0, tzinfo=timezone.utc)
        marker = make_race_marker(now=start)
        end_ts = parse_race_end_ts(marker)
        assert end_ts == int(start.timestamp()) + DAILY_RACE_DURATION_SEC
        assert "24h" in format_race_remaining(marker, now=start)

        cfg = SimpleNamespace(
            group_id=-100999,
            star_balance=100,
            daily_giveaway_enabled=True,
            daily_top_n=1,
            daily_gift_label="❤️ Heart (15⭐)",
            daily_gift_cost=15,
            daily_gift_id=None,
            daily_gift_comment="GG",
            daily_last_payout_day=make_race_marker(now=start + timedelta(hours=1)),
        )

        # Should remain active while 24h has not elapsed
        class _Result:
            def __init__(self, items):
                self._items = items

            def scalars(self):
                return self

            def all(self):
                return self._items

        session = MagicMock()
        session.execute = AsyncMock(return_value=_Result([cfg]))
        session.flush = AsyncMock()
        bot = MagicMock()
        bot.send_message = AsyncMock()

        class _FakeRepo:
            def __init__(self, _s):
                pass

            async def get_group_with_settings(self, gid):
                return SimpleNamespace(group_id=gid, title="Gift Club", username="giftclub"), cfg

        monkeypatch.setattr(daily_stars_mod, "GuardianRepository", _FakeRepo)
        deliver_mock = AsyncMock(return_value="🎁 Delivered!")
        monkeypatch.setattr(daily_stars_mod, "deliver_daily_payout", deliver_mock)

        # Before end time -> 0 processed
        cfg.daily_last_payout_day = make_race_marker(now=datetime.now(timezone.utc), duration_sec=3600)
        assert await daily_stars_mod.process_due_daily_payouts(bot, session) == 0
        assert deliver_mock.await_count == 0

        # Expired 24h marker -> paid out cleanly
        cfg.daily_last_payout_day = f"t:{int(datetime.now(timezone.utc).timestamp()) - 10}"
        assert await daily_stars_mod.process_due_daily_payouts(bot, session) == 1
        assert deliver_mock.await_count == 1

    asyncio.run(_run())


def test_group_message_excludes_admins_and_tracks_24h_race(monkeypatch) -> None:
    async def _run() -> None:
        calls: list[tuple[int, str, int]] = []
        forwarded: list[tuple[int, int]] = []

        class _FakeRepo:
            def __init__(self, _s):
                pass

            async def upsert_user(self, **_kwargs):
                return None

            async def get_or_create_group_settings(self, *_args, **_kwargs):
                return SimpleNamespace(
                    daily_giveaway_enabled=True,
                    daily_last_payout_day="t:1899999999",
                )

            async def increment_daily_chat(self, group_id, day_key, user_id, *_args):
                calls.append((group_id, day_key, user_id))

        async def _fake_handle(_bot, group_id, user_id, *_args):
            forwarded.append((group_id, user_id))

        monkeypatch.setattr(group_events_mod, "GuardianRepository", _FakeRepo)
        monkeypatch.setattr(group_events_mod.giveaway_service, "handle_message_event", _fake_handle)

        def _make_msg(user_id: int):
            return SimpleNamespace(
                chat=SimpleNamespace(id=-100555, type="supergroup", title="Racers", username="racers"),
                from_user=SimpleNamespace(
                    id=user_id, first_name="Member", last_name=None, username=f"u{user_id}", is_bot=False
                ),
                bot=SimpleNamespace(id=777),
                is_automatic_forward=False,
                text="hello world",
                caption=None,
                sticker=None,
                animation=None,
                photo=None,
                video=None,
                document=None,
                audio=None,
                voice=None,
                video_note=None,
                poll=None,
                forward_origin=None,
            )

        # Admin message ignored for daily race and live contest
        await group_events_mod.on_group_message(_make_msg(1), MagicMock(), is_admin=True)
        assert calls == []
        assert forwarded == []

        # Non-admin message updates both UTC day key and active t:<end_ts> key
        await group_events_mod.on_group_message(_make_msg(2), MagicMock(), is_admin=False)
        assert len(calls) == 2
        assert calls[1] == (-100555, "t:1899999999", 2)
        assert forwarded == [(-100555, 2)]

    asyncio.run(_run())


def test_owner_broadcast_permissions_and_delivery(monkeypatch) -> None:
    from handlers import owner as owner_mod

    async def _run() -> None:
        monkeypatch.setattr(owner_mod, "_is_bot_owner", lambda uid: uid == 999)
        owner_mod.OWNER_BROADCAST_WIZARD.clear()

        # Non-owner is blocked
        non_owner_msg = SimpleNamespace(
            from_user=SimpleNamespace(id=123),
            chat=SimpleNamespace(id=123, type="private"),
            text="/broadcast hello",
            reply_to_message=None,
            reply=AsyncMock(),
        )
        await owner_mod.cmd_owner_broadcast(non_owner_msg, MagicMock())
        assert "Access denied" in non_owner_msg.reply.call_args.args[0]

        # Owner inline broadcast stores draft and shows audience counts
        class _FakeRepo:
            def __init__(self, _s):
                pass

            async def list_broadcast_user_ids(self, **_kwargs):
                return [201, 202]

            async def list_groups_with_settings(self):
                return [(SimpleNamespace(group_id=-1001, title="G1"), SimpleNamespace())]

        monkeypatch.setattr(owner_mod, "GuardianRepository", _FakeRepo)
        owner_msg = SimpleNamespace(
            from_user=SimpleNamespace(id=999),
            chat=SimpleNamespace(id=999, type="private"),
            text="/broadcast New 24h race update!",
            reply_to_message=None,
            reply=AsyncMock(),
        )
        await owner_mod.cmd_owner_broadcast(owner_msg, MagicMock())
        assert owner_mod.OWNER_BROADCAST_WIZARD[999]["step"] == "confirm"
        assert "Bot DM Users:</b> 2" in owner_msg.reply.call_args.args[0]

        # Delivery paces and counts successes & failures
        bot = MagicMock()
        async def _send(chat_id, text):
            if chat_id == 202:
                from aiogram.exceptions import TelegramAPIError
                raise TelegramAPIError("Forbidden: bot was blocked by the user")
            return None

        bot.send_message = AsyncMock(side_effect=_send)
        sent, failed, breakdown = await owner_mod._deliver_broadcast(
            bot,
            [201, 202, -1001],
            {"mode": "text", "text": "New 24h race update!"},
        )
        assert sent == 2
        assert failed == 1
        assert breakdown["blocked"] == 1
        assert owner_mod.clear_owner_broadcast(999) is True

    asyncio.run(_run())


def test_airdrop_custom_time_card_ui_and_30s_refresh(monkeypatch) -> None:
    from handlers import giveaway as gw_mod

    assert gw_mod._parse_airdrop_duration("45s") == 45
    assert gw_mod._parse_airdrop_duration("2h") == 7200
    assert gw_mod._parse_airdrop_duration("25") == 1500
    assert gw_mod._parse_airdrop_duration("5s") is None

    drop = SimpleNamespace(
        id=1,
        code="abc123",
        creator_id=999,
        creator_username="owner",
        host_name="Com Worldwide",
        gift_label="🧸 Teddy (15⭐)",
        total_slots=15,
        claimed_slots=7,
        duration_sec=7200,
        ends_at=datetime.now(timezone.utc) + timedelta(hours=2),
        required_chat_id=-100777,
        required_chat_title="Com Worldwide",
        required_chat_url="https://t.me/comworldwide",
        card_chat_id=-100777,
        card_message_id=55,
        inline_message_id=None,
        is_active=True,
    )
    text, markup = gw_mod._build_airdrop_card(drop, [], bot_username="elitemoderationbot")
    assert "<b>15x 🧸 airdrop</b>" in text
    assert "Host - Com Worldwide" in text
    assert "Airdrop condition : Join @comworldwide" in text
    assert "Entries - 7" in text
    assert "Airdrop ends in -" in text
    assert "Click the link below to join the airdrop 👇🏻" in text
    assert markup is not None
    flat_btns = [btn for row in markup.inline_keyboard for btn in row]
    enter_btn = next(b for b in flat_btns if b.text == "Enter the Airdrop")
    assert enter_btn.url == "https://t.me/elitemoderationbot?start=drop_abc123"

    async def _run() -> None:
        class _FakeRepo:
            def __init__(self, _s):
                pass

            async def list_active_airdrops(self):
                return [drop]

        class _FakeSessionCtx:
            async def __aenter__(self):
                return MagicMock()

            async def __aexit__(self, *_args):
                return False

        import database.engine as db_engine

        monkeypatch.setattr(gw_mod, "GuardianRepository", _FakeRepo)
        monkeypatch.setattr(db_engine, "get_session_factory", lambda: (lambda: _FakeSessionCtx()))
        gw_mod._AIRDROP_REFRESH_SWEEP_AT = 0.0
        gw_mod._AIRDROP_LAST_CARD_REFRESH.clear()
        gw_mod._AIRDROP_LAST_RENDERED.clear()

        bot = MagicMock()
        bot.get_me = AsyncMock(return_value=SimpleNamespace(username="elitemoderationbot"))
        bot.edit_message_text = AsyncMock()

        await gw_mod.refresh_active_airdrop_cards(bot)
        assert bot.edit_message_text.await_count == 1
        assert "Entries - 7" in bot.edit_message_text.call_args.kwargs["text"]

        # Calling again within 30s does not spam edits
        gw_mod._AIRDROP_REFRESH_SWEEP_AT = 0.0
        drop.claimed_slots = 8
        await gw_mod.refresh_active_airdrop_cards(bot)
        assert bot.edit_message_text.await_count == 1

        # After 30s elapses, participant count updates cleanly
        gw_mod._AIRDROP_REFRESH_SWEEP_AT = 0.0
        gw_mod._AIRDROP_LAST_CARD_REFRESH[drop.code] = time.monotonic() - 31.0
        await gw_mod.refresh_active_airdrop_cards(bot)
        assert bot.edit_message_text.await_count == 2
        assert "Entries - 8" in bot.edit_message_text.call_args.kwargs["text"]

    asyncio.run(_run())


def test_airdrop_ended_message_edit_and_group_png_commands(monkeypatch) -> None:
    from handlers import commands as cmd_mod
    from handlers import giveaway as gw_mod

    ended_drop = SimpleNamespace(
        id=2,
        code="drop99",
        creator_id=999,
        creator_username="winolol",
        host_name="@winolol",
        gift_label="🧸 Teddy (15⭐)",
        total_slots=10,
        claimed_slots=139,
        card_chat_id=-100888,
        card_message_id=91,
        inline_message_id=None,
        is_active=False,
    )
    winners = [
        SimpleNamespace(user_id=1, username="JcLow", first_name="Jc"),
        SimpleNamespace(user_id=2, username="keylin", first_name="Keylin"),
    ]
    chunks = gw_mod._format_airdrop_results_chunks(ended_drop, winners, total_entries=139)
    assert len(chunks) == 1
    assert "Giveaway for <b>10 TEDDY'S</b> Ended!" in chunks[0]
    assert "<b>Hosted By:</b> @winolol" in chunks[0]
    assert "<b>Entries:</b> 139" in chunks[0]
    assert "<b>Winners:</b> @JcLow, @keylin" in chunks[0]

    async def _run() -> None:
        gw_mod._AIRDROP_FINALIZED_CODES.discard("drop99")
        bot = MagicMock()
        bot.edit_message_text = AsyncMock()
        bot.send_message = AsyncMock()
        await gw_mod._finalize_airdrop_post(bot, ended_drop, winners, total_entries=139)
        assert bot.edit_message_text.await_count == 1
        edit_kw = bot.edit_message_text.call_args.kwargs
        assert edit_kw["chat_id"] == -100888
        assert edit_kw["message_id"] == 91
        assert edit_kw["reply_markup"] is None
        assert "Giveaway for <b>10 TEDDY'S</b> Ended!" in edit_kw["text"]

        # Test /dailyrace (inactive), /leaderboard, and /rank (replied user)
        captured: list[tuple[str, dict]] = []

        class _FakeRepo:
            def __init__(self, _s):
                pass

            async def get_or_create_group_settings(self, *_args, **_kwargs):
                return SimpleNamespace(
                    daily_giveaway_enabled=False,
                    daily_last_payout_day=None,
                    daily_gift_label="🧸 Teddy (15⭐)",
                    daily_top_n=5,
                )

            async def get_top_chatters(self, *_args, **_kwargs):
                return []

            async def get_group_leaderboard(self, *_args, **_kwargs):
                return [{"user_id": 10, "username": "Winolol", "first_name": "Wino.", "message_count": 6}], 11

            async def get_member_group_standing(self, _gid, uid):
                return (1, 6, 11) if uid == 10 else (None, 0, 11)

        monkeypatch.setattr(cmd_mod, "GuardianRepository", _FakeRepo)
        monkeypatch.setattr(cmd_mod, "fetch_avatars_map", AsyncMock(return_value={}))
        monkeypatch.setattr(cmd_mod, "fetch_user_avatar_bytes", AsyncMock(return_value=None))
        monkeypatch.setattr(
            cmd_mod,
            "render_no_active_daily_race_png",
            lambda **kw: captured.append(("daily_empty", kw)) or b"PNG_EMPTY",
        )
        monkeypatch.setattr(
            cmd_mod,
            "render_group_leaderboard_png",
            lambda **kw: captured.append(("leaderboard", kw)) or b"PNG_LB",
        )
        monkeypatch.setattr(
            cmd_mod,
            "render_member_rank_card_png",
            lambda **kw: captured.append(("rank", kw)) or b"PNG_RANK",
        )

        msg = SimpleNamespace(
            chat=SimpleNamespace(id=-100888, type="supergroup", title="ZentroChats", username="zentrochats"),
            from_user=SimpleNamespace(id=99, first_name="Caller", username="caller", is_bot=False),
            reply_to_message=SimpleNamespace(
                from_user=SimpleNamespace(id=10, first_name="Wino.", username="Winolol"),
                forum_topic_created=None,
            ),
            entities=[],
            text="/rank",
            date=datetime.now(timezone.utc),
            bot=bot,
            reply=AsyncMock(),
            reply_photo=AsyncMock(),
        )

        await cmd_mod.cmd_dailyrace(msg, MagicMock())
        await cmd_mod.cmd_leaderboard(msg, MagicMock())
        await cmd_mod.cmd_rank(msg, MagicMock())

        assert [kind for kind, _ in captured] == ["daily_empty", "leaderboard", "rank"]
        assert captured[0][1]["group_username"] == "zentrochats"
        assert captured[1][1]["total_members"] == 11
        assert captured[2][1]["user_id"] == 10
        assert captured[2][1]["rank"] == 1
        assert captured[2][1]["messages_sent"] == 6
        assert captured[2][1]["total_members"] == 11
        assert msg.reply_photo.await_count == 3

        # Negative group IDs must not be treated as user IDs in /rank
        neg_msg = SimpleNamespace(
            chat=SimpleNamespace(id=-100888, type="supergroup", title="ZentroChats", username="zentrochats"),
            from_user=SimpleNamespace(id=99, first_name="Caller", username="caller", is_bot=False),
            reply_to_message=None,
            entities=[],
            text="/rank -100888",
            date=datetime.now(timezone.utc),
            bot=bot,
            reply=AsyncMock(),
            reply_photo=AsyncMock(),
        )
        assert await cmd_mod._resolve_lookup_user(neg_msg, MagicMock()) is None

        # Rank card PNG canvas stays locked to the 1280x568 (2560x1136 half-scale) proportions
        rc_src = (Path(__file__).resolve().parent.parent / "utils" / "rank_cards.py").read_text()
        assert "w, h = 1280, 568" in rc_src
        assert "right_x=canvas.width - margin_x" in rc_src

    asyncio.run(_run())

