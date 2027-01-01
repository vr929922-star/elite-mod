# Quick Giveaways

100% free Telegram Group Giveaway & Daily Chat Race bot built with Python 3.12+, Aiogram 3, SQLite/PostgreSQL, SQLAlchemy 2, Alembic, and optional Redis.

## Core Features
- **Timed Giveaways (`/giveaway`, `/endgiveaway`)**: Create custom-duration (30s–7d) free giveaways with custom prize text, Host name, optional photo/GIF banner, optional Must-Join group/channel gates, `"Enter the Giveaway"` Bot DM button, live 30-second participant & countdown updates, winner rerolls with final confirmation, and automatic winner DM notifications.
- **24-Hour Daily Race (`/daily`)**: Group owners pick a prize label, optional winner note, and Top 1–20 chatters to launch a free 24-hour chat race from start time. Automatically announces the Top chatters and stops (admins & owners excluded).
- **Live Group Giveaway Games (`/giveaway`, `/endgiveaway`)**:
  - **Staying Still (`still`)**: First member to message takes the lead; hold without interruption until the timer hits zero to win.
  - **Live Chat Race (`race`)**: Members race to send the most messages before the countdown expires.
- **Group Picker, Owner Dashboard & Broadcast (`/pickgc`, `/dashboard`, `/broadcast`)**: Switch connected groups, view live giveaways, connected groups, users, and recent giveaway history, and broadcast updates from owner DM to bot users or connected groups.
- **Group Rank, Stats, Eligibility & Race PNG Cards (`/eligibility`, `/dailyrace`, `/leaderboard`, `/rank`, `/stats`)**: Render crisp dark-burgundy PNG cards in any group chat showing active giveaway eligibility progress, Top 10 Daily Race standings, Top 10 group leaderboard, individual/tagged Member Rank Cards, and Host Stats cards.

## Quick Start (Fadehost — Python Container)
1. Upload `tg_guardian.zip` in the Fadehost File Manager and extract into the server root (so `bot.py` and `requirements.txt` sit at top level).
2. In **Startup**, set:
   - **Startup File / Main Script**: `bot.py`
   - **Requirements File**: `requirements.txt`
3. Copy `.env.example` to `.env` and set `BOT_TOKEN` (and `SUPER_ADMIN_IDS` for `/dashboard`). Leave `DATABASE_URL=sqlite+aiosqlite:///./tg_guardian.db` and `REDIS_URL=` empty for instant single-container startup.
4. Press **Start** — SQLite/PostgreSQL tables and schema migrations are initialized automatically on boot.

## Optional: Local Docker & Testing
```bash
cp .env.example .env
# Edit BOT_TOKEN and DATABASE_URL
docker compose up -d --build
pytest -q
```
