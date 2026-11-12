from __future__ import annotations

import sqlite3
from datetime import UTC, datetime
from pathlib import Path


class BookingStore:
    """Постоянное хранилище владельцев встреч."""

    def __init__(self, database_path: str | Path) -> None:
        path = Path(database_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self._connection = sqlite3.connect(path)
        self._connection.execute("PRAGMA journal_mode=WAL")
        self._connection.execute(
            """
            CREATE TABLE IF NOT EXISTS meeting_owners (
                meeting_id TEXT PRIMARY KEY,
                telegram_user_id INTEGER NOT NULL,
                telegram_name TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        self._connection.commit()

    def set_owner(self, meeting_id: str, telegram_user_id: int, telegram_name: str) -> None:
        self._connection.execute(
            """
            INSERT INTO meeting_owners (
                meeting_id, telegram_user_id, telegram_name, created_at
            )
            VALUES (?, ?, ?, ?)
            ON CONFLICT(meeting_id) DO UPDATE SET
                telegram_user_id = excluded.telegram_user_id,
                telegram_name = excluded.telegram_name,
                created_at = excluded.created_at
            """,
            (
                str(meeting_id),
                telegram_user_id,
                telegram_name,
                datetime.now(UTC).isoformat(),
            ),
        )
        self._connection.commit()

    def is_owner(self, meeting_id: str, telegram_user_id: int) -> bool:
        row = self._connection.execute(
            "SELECT telegram_user_id FROM meeting_owners WHERE meeting_id = ?",
            (str(meeting_id),),
        ).fetchone()
        return bool(row and row[0] == telegram_user_id)

    def close(self) -> None:
        self._connection.close()

