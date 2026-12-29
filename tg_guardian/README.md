# Elite Gifts & Giveaways (@elitemoderationbot)

Telegram Star Gifting & Group Giveaway bot built with Python 3.12+, Aiogram 3, SQLite/PostgreSQL, SQLAlchemy 2, Alembic, and optional Redis.

## Core Features
- **24-Hour Daily Race (`/daily`)**: Group owners fund a Star Vault via Telegram Stars (XTR), pick Top 1–20 chatters and a gift prize (up to 100⭐), and launch a 24-hour race from start time. Automatically pays out Top chatters and stops (admins & owners excluded).
- **Timed Raffle Airdrops (`/airdrop`)**: Create custom-duration (30s–7d) Star gift raffles with custom Host name, optional Must-Join group/channel gates, `"Enter the Airdrop"` Bot DM redirect button, live 30-second participant & countdown updates, automatic DM broadcasts, and automatic Star refunds on failed deliveries.
- **Direct Star Gifts (`/sendgifts`)**: Send Telegram Star gifts (up to 100⭐ per gift) to 1–100 recipients or public channels directly via bot DM (10% platform fee for 100⭐+ orders; 0% fee under 100⭐ or for the bot owner).
- **Live Group Giveaway Games (`/giveaway`, `/endgiveaway`)**:
  - **Hold Still (`still`)**: First member to message takes the lead; hold without interruption until the timer hits zero to win.
  - **Live Chat Race (`race`)**: Members race to send the most messages before the countdown expires.
- **Group Picker, Owner Dashboard & Broadcast (`/pickgc`, `/dashboard`, `/broadcast`)**: Switch connected groups, view live giveaways, connected groups & vaults, users, and Star payment history, and broadcast updates from owner DM to bot users or connected groups.
- **Group Rank & Race PNG Cards (`/dailyrace`, `/leaderboard`, `/rank`)**: Render crisp white-and-crimson PNG cards in any group chat showing active Top 10 Daily Race standings (or inactive notice), Top 10 group leaderboard, and individual/tagged Member Rank Cards with group `@username` or group name badges.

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
