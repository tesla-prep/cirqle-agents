from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv


def _required(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise ValueError(f"Environment variable {name} is required")
    return value


def _zoom_accounts(raw: str) -> dict[str, str]:
    accounts: dict[str, str] = {}
    for item in raw.split(","):
        label, _, user = (part.strip() for part in item.partition("="))
        if not label or not user:
            raise ValueError("ZOOM_ACCOUNTS must look like Label=user@example.com,...")
        accounts[label] = user
    return accounts


@dataclass(frozen=True, slots=True)
class Settings:
    telegram_bot_token: str
    allowed_user_ids: frozenset[int]
    host_user_ids: frozenset[int]
    zoom_account_id: str
    zoom_client_id: str
    zoom_client_secret: str
    zoom_accounts: dict[str, str]
    meeting_topic: str
    database_path: Path

    @classmethod
    def from_env(cls, env_file: str | Path = ".env") -> "Settings":
        load_dotenv(env_file)
        allowed_raw = os.getenv("ALLOWED_TELEGRAM_USER_IDS", "")
        allowed = frozenset(
            int(item.strip()) for item in allowed_raw.split(",") if item.strip()
        )
        host_raw = os.getenv("HOST_TELEGRAM_USER_IDS", "")
        hosts = frozenset(
            int(item.strip()) for item in host_raw.split(",") if item.strip()
        )
        return cls(
            telegram_bot_token=_required("TELEGRAM_BOT_TOKEN"),
            allowed_user_ids=allowed,
            host_user_ids=hosts,
            zoom_account_id=_required("ZOOM_ACCOUNT_ID"),
            zoom_client_id=_required("ZOOM_CLIENT_ID"),
            zoom_client_secret=_required("ZOOM_CLIENT_SECRET"),
            zoom_accounts=_zoom_accounts(_required("ZOOM_ACCOUNTS")),
            meeting_topic=os.getenv(
                "MEETING_TOPIC", "CIRQLE — Zoom Meeting"
            ).strip(),
            database_path=Path(
                os.getenv(
                    "BOT_DATABASE_PATH",
                    "/app/data/reception-bot.sqlite3",
                )
            ),
        )
