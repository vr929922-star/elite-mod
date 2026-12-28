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

    # Moderation Defaults
    default_warn_limit: int = Field(default=3, ge=1, le=20)
    default_warn_expiry_hours: int = Field(default=168, ge=1, le=720)
    default_mute_minutes: int = Field(default=60, ge=1, le=43200)
    default_captcha_timeout_sec: int = Field(default=120, ge=30, le=600)
    default_flood_limit: int = Field(default=5, ge=2, le=30)
    default_flood_window_sec: int = Field(default=5, ge=1, le=60)
    default_raid_threshold: int = Field(default=8, ge=3, le=100)
    default_raid_window_sec: int = Field(default=10, ge=2, le=120)

    # Optional AI summary (Groq free tier, OpenRouter free tier, Gemini, or built-in offline fallback)
    groq_api_key: SecretStr = Field(default=SecretStr(""))
    groq_model: str = Field(default="llama-3.3-70b-versatile")
    openrouter_api_key: SecretStr = Field(default=SecretStr(""))
    openrouter_model: str = Field(default="meta-llama/llama-3.3-70b-instruct:free")
    gemini_api_key: SecretStr = Field(default=SecretStr(""))
    gemini_model: str = Field(default="gemini-helium")

    # Operational
    log_level: str = Field(default="INFO")
    health_host: str = Field(default="127.0.0.1")
    health_port: int = Field(default=8081)
    scheduler_interval_sec: int = Field(default=15, ge=5, le=120)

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
