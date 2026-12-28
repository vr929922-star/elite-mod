# Elite Moderation (@elitemoderationbot)

Deterministic, multi-group Telegram moderation bot built with Python 3.12+, Aiogram 3, SQLite/PostgreSQL, SQLAlchemy 2, Alembic, and optional Redis.

**Zero AI Moderation.** Every enforcement rule (bans, warns, mutes, filters, links, flood, raids) is transparent, deterministic, fast, and isolated per group. Admins and owners are exempt from all moderation restrictions. AI is only used optionally for `/summary` when `GEMINI_API_KEY` is set.

## Core Modules
- **Owner Dashboard (`/dashboard`)**: Bot-owner-only dashboard with **Groups** (Lock/Unlock), **Live** (active giveaways & timed airdrops), **People**, **Logs**, and **Payments** (including fees, refunds, and active airdrops).
- **Giveaways, Pins & Star Gifts (`/sendgifts`, `/pickgc`, `/giveaway`, `/daily`, `/airdrop`, `/endgiveaway`, `/pin`, `/unpin`)**: Send Star gifts (up to 100⭐), run live events or `/daily` top-chatter giveaways (auto-pinning race starts), pin/unpin messages for group admins, or create timed luck-based `/airdrop` raffles (2–15 min) with Must-Join checks and auto-expiring bot broadcasts.
- **Moderation & Auto-Clean**: `/warn`, `/dwarn`, `/warns`, `/mute`, `/dmute`, `/unmute`, `/ban`, `/dban`, `/unban`, `/kick`, `/promote`, `/demote`, `/info`, and `/id` work by reply, `@username`, or numeric user ID, displaying explicit reasons alongside warnings/bans and a one-tap `Remove warn (admin only)` button; admin/bot command messages auto-delete after 2 minutes.
- **AI Chat Summary (`/summary`)**: Recaps missed group messages via Gemini/Groq/OpenRouter with shared cooldown flood protection and offline fallback.
- **Anti-Spam / Anti-Flood (`/setflood`) / Anti-Link / Word Filters / Anti-Raid / CAPTCHA (`/captcha on|off`)**.
- **Warnings & Punishments**: Escalates to automatic **ban** when warnings hit the configured limit (`warn_limit = 3` default), clears warnings on ban, and parses durations (`10m`, `2h`, `3d`).
- **Logging**: Dedicated moderation log channel recording user ID, username, group ID, action, reason, admin, and UTC timestamp.

## Quick Start (Fadehost — Python Container)
1. Upload `tg_guardian.zip` in the Fadehost File Manager and extract into the server root (so `bot.py` and `requirements.txt` sit at top level).
2. In **Startup**, set:
   - **Startup File / Main Script**: `bot.py`
   - **Requirements File**: `requirements.txt` (or install automatically on boot)
3. Copy `.env.example` to `.env` and set `BOT_TOKEN`. Leave `DATABASE_URL=sqlite+aiosqlite:///./tg_guardian.db` and `REDIS_URL=` empty for instant zero-service startup on Fadehost (or plug in external PostgreSQL/Redis URLs later).
4. Press **Start** — SQLite/PostgreSQL tables and migrations are initialized automatically on boot.

## Optional: Local Docker
```bash
cp .env.example .env
# Edit BOT_TOKEN, POSTGRES_PASSWORD, and DATABASE_URL (and REDIS_URL=redis://redis:6379/0)
docker compose up -d --build
```

## Optional: VPS / Oracle Cloud (Systemd)
```bash
sudo apt update && sudo apt install -y python3.12 python3.12-venv postgresql redis-server
python3.12 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# Database schema is initialized automatically on first launch
pytest -q
sudo cp systemd/tg-guardian.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now tg-guardian
```

## Security Posture
- Never commit `.env` or hardcode bot tokens.
- Verify native Telegram administrator permissions on every privileged command.
- Prevent duplicate punishment races and never expose stack traces to Telegram chats.
