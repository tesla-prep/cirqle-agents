from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True, slots=True)
class ZoomMeeting:
    meeting_id: str
    topic: str
    start: datetime | None
    duration_minutes: int
    join_url: str
    start_url: str | None = None

    @property
    def end(self) -> datetime | None:
        if self.start is None:
            return None
        from datetime import timedelta

        return self.start + timedelta(minutes=self.duration_minutes)

