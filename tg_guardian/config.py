from __future__ import annotations

from functools import lru_cache
from typing import Annotated
from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", "../.env"),
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    # Telegram
    bot_token: SecretStr = Field(..., description="BotFather API token")
    bot_parse_mode: str = Field(default="HTML")
    super_admin_ids: Annotated[list[int], NoDecode] = Field(default_factory=list)

    # Database: SQLite default for Fadehost single-container hosting, or PostgreSQL (asyncpg)
    database_url: str = Field(default="sqlite+aiosqlite:///./tg_guardian.db")
    db_pool_size: int = Field(default=10, ge=2, le=50)
    db_max_overflow: int = Field(default=20, ge=0, le=100)
    db_echo: bool = Field(default=False)

    # Redis (optional — leave empty on Fadehost single-container plans to use in-memory fallback)
    redis_url: str = Field(default="")
    redis_prefix: str = Field(default="tgg")

    # Operational
    log_level: str = Field(default="INFO")
    health_host: str = Field(default="127.0.0.1")
    health_port: int = Field(default=8081)
    server_port: int | None = Field(default=None)
    webapp_url: str = Field(default="")
    scheduler_interval_sec: int = Field(default=15, ge=5, le=120)
    stats_cache_chat_id: int | None = Field(
        default=None,
        description="Optional private channel/chat ID used to silently upload inline Host Stats PNG cards",
    )
    giveaways_broadcast_channel_id: int | None = Field(
        default=-1006063623344,
        description="Dedicated channel ID (@Giveawaysbroadcast) where every new timed giveaway is auto-broadcast",
    )

    @field_validator("stats_cache_chat_id", "giveaways_broadcast_channel_id", mode="before")
    @classmethod
    def parse_optional_chat_id(cls, value: str | int | None) -> int | None:
        if value is None:
            return None
        if isinstance(value, str):
            cleaned = value.strip()
            if not cleaned:
                return None
            return int(cleaned)
        return int(value)

    @field_validator("super_admin_ids", mode="before")
    @classmethod
    def parse_admin_ids(cls, value: str | int | list[int]) -> list[int]:
        if isinstance(value, int):
            return [value]
        if isinstance(value, str):
            cleaned = value.strip().lstrip("[").rstrip("]")
            return [int(item.strip()) for item in cleaned.split(",") if item.strip()]
        return value

    @field_validator("database_url", mode="before")
    @classmethod
    def ensure_async_driver(cls, value: str) -> str:
        raw = str(value).strip()
        if raw.startswith("postgres://"):
            raw = "postgresql+asyncpg://" + raw[len("postgres://") :]
        elif raw.startswith("postgresql://"):
            raw = "postgresql+asyncpg://" + raw[len("postgresql://") :]
        elif raw.startswith("sqlite:///") and not raw.startswith("sqlite+aiosqlite:///"):
            raw = "sqlite+aiosqlite:///" + raw[len("sqlite:///") :]
        allowed = ("postgresql+asyncpg://", "sqlite+aiosqlite://")
        if not raw.startswith(allowed):
            raise ValueError(
                "DATABASE_URL must start with postgresql+asyncpg:// or sqlite+aiosqlite://"
            )
        return raw


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
