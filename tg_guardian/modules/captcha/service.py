from __future__ import annotations

import logging
import secrets
from datetime import datetime, timezone
from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from redis.asyncio import Redis
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import CaptchaSession
from database.repositories import GuardianRepository
from utils.ephemeral import delete_ephemeral_or_normal

logger = logging.getLogger("tg_guardian.captcha")


class CaptchaService:
    def __init__(self, redis: Redis | None, prefix: str = "tgg") -> None:
        self.redis = redis
        self.prefix = prefix

    def generate_token(self) -> str:
        return secrets.token_hex(8)

    async def create_challenge(
        self,
        session: AsyncSession,
        group_id: int,
        user_id: int,
        timeout_sec: int,
        prompt_message_id: int | None = None,
    ) -> CaptchaSession:
        token = self.generate_token()
        repo = GuardianRepository(session)
        return await repo.create_captcha_session(
            group_id=group_id,
            user_id=user_id,
            token=token,
            timeout_sec=timeout_sec,
            prompt_message_id=prompt_message_id,
        )

    async def verify_token(
        self,
        session: AsyncSession,
        group_id: int,
        user_id: int,
        token: str,
    ) -> bool:
        now = datetime.now(timezone.utc)
        stmt = select(CaptchaSession).where(
            CaptchaSession.group_id == group_id,
            CaptchaSession.user_id == user_id,
            CaptchaSession.token == token,
            CaptchaSession.status == "pending",
        )
        row = (await session.execute(stmt)).scalar_one_or_none()
        if row is None:
            return False
        expires_at = (
            row.expires_at
            if row.expires_at.tzinfo is not None
            else row.expires_at.replace(tzinfo=timezone.utc)
        )
        if expires_at <= now:
            row.status = "expired"
            return False

        row.status = "verified"
        await session.execute(
            update(CaptchaSession)
            .where(
                CaptchaSession.group_id == group_id,
                CaptchaSession.user_id == user_id,
                CaptchaSession.status == "pending",
                CaptchaSession.id != row.id,
            )
            .values(status="superseded")
        )
        await session.flush()
        return True

    async def expire_pending_sessions(self, bot: Bot, session: AsyncSession) -> int:
        now = datetime.now(timezone.utc)
        stmt = select(CaptchaSession).where(
            CaptchaSession.status == "pending",
            CaptchaSession.expires_at <= now,
        )
        expired = list((await session.execute(stmt)).scalars().all())
        for item in expired:
            item.status = "expired"
            try:
                await bot.ban_chat_member(chat_id=item.group_id, user_id=item.user_id)
                await bot.unban_chat_member(
                    chat_id=item.group_id, user_id=item.user_id, only_if_banned=True
                )
                if item.prompt_message_id:
                    await delete_ephemeral_or_normal(
                        bot=bot,
                        chat_id=item.group_id,
                        message_id=item.prompt_message_id,
                        receiver_user_id=item.user_id,
                    )
            except TelegramAPIError as exc:
                logger.warning("CAPTCHA expiry kick failed for %s: %s", item.user_id, exc)
        return len(expired)
