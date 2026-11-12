from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import TYPE_CHECKING, Iterable
from zoneinfo import ZoneInfo

from .models import ZoomMeeting

if TYPE_CHECKING:
    from .config import Settings


def _overlaps_meetings(
    start: datetime,
    end: datetime,
    meetings: Iterable[ZoomMeeting],
    settings: Settings,
) -> bool:
    buffer = timedelta(minutes=settings.meeting_buffer_minutes)
    for meeting in meetings:
        if meeting.start is None or meeting.end is None:
            continue
        busy_start = meeting.start.astimezone(settings.timezone) - buffer
        busy_end = meeting.end.astimezone(settings.timezone) + buffer
        if start < busy_end and end > busy_start:
            return True
    return False


def interval_is_available(
    start: datetime,
    end: datetime,
    meetings: Iterable[ZoomMeeting],
    settings: Settings,
    *,
    now: datetime | None = None,
) -> bool:
    """Проверить произвольный интервал в основном часовом поясе расписания."""
    tz = settings.timezone
    start = start.astimezone(tz)
    end = end.astimezone(tz)
    now = (now or datetime.now(tz)).astimezone(tz)
    if end <= start:
        return False
    if start < now + timedelta(minutes=settings.min_booking_notice_minutes):
        return False
    if start.date() != end.date():
        return False
    if start.weekday() not in settings.working_weekdays:
        return False

    day_start = datetime.combine(start.date(), settings.workday_start, tzinfo=tz)
    day_end = datetime.combine(start.date(), settings.workday_end, tzinfo=tz)
    if start < day_start or end > day_end:
        return False

    step_seconds = settings.slot_minutes * 60
    if int((start - day_start).total_seconds()) % step_seconds:
        return False
    if int((end - start).total_seconds()) % step_seconds:
        return False
    return not _overlaps_meetings(start, end, meetings, settings)


def _candidate_starts(
    meetings: Iterable[ZoomMeeting],
    settings: Settings,
    *,
    now: datetime | None = None,
) -> list[datetime]:
    tz = settings.timezone
    now = (now or datetime.now(tz)).astimezone(tz)
    meetings = list(meetings)
    step = timedelta(minutes=settings.slot_minutes)
    result: list[datetime] = []
    for offset in range(settings.booking_horizon_days):
        day = now.date() + timedelta(days=offset)
        if day.weekday() not in settings.working_weekdays:
            continue
        cursor = datetime.combine(day, settings.workday_start, tzinfo=tz)
        day_end = datetime.combine(day, settings.workday_end, tzinfo=tz)
        while cursor + step <= day_end:
            if interval_is_available(cursor, cursor + step, meetings, settings, now=now):
                result.append(cursor)
            cursor += step
    return result


def available_start_times(
    day: date,
    display_timezone: ZoneInfo,
    meetings: Iterable[ZoomMeeting],
    settings: Settings,
    *,
    now: datetime | None = None,
) -> list[datetime]:
    """Вернуть начала, которые попадают на выбранную пользователем местную дату."""
    return [
        start
        for start in _candidate_starts(meetings, settings, now=now)
        if start.astimezone(display_timezone).date() == day
    ]


def available_end_times(
    start: datetime,
    meetings: Iterable[ZoomMeeting],
    settings: Settings,
    *,
    now: datetime | None = None,
) -> list[datetime]:
    """Вернуть все допустимые окончания непрерывного свободного интервала."""
    tz = settings.timezone
    start = start.astimezone(tz)
    step = timedelta(minutes=settings.slot_minutes)
    day_end = datetime.combine(start.date(), settings.workday_end, tzinfo=tz)
    meetings = list(meetings)
    result: list[datetime] = []
    end = start + step
    while end <= day_end:
        if not interval_is_available(start, end, meetings, settings, now=now):
            break
        result.append(end)
        end += step
    return result


def days_with_slots(
    meetings: Iterable[ZoomMeeting],
    settings: Settings,
    display_timezone: ZoneInfo,
    *,
    now: datetime | None = None,
) -> list[tuple[date, int]]:
    counts: dict[date, int] = {}
    for start in _candidate_starts(meetings, settings, now=now):
        local_day = start.astimezone(display_timezone).date()
        counts[local_day] = counts.get(local_day, 0) + 1
    return sorted(counts.items())


def free_intervals(
    day: date,
    display_timezone: ZoneInfo,
    meetings: Iterable[ZoomMeeting],
    settings: Settings,
    *,
    now: datetime | None = None,
) -> list[tuple[datetime, datetime]]:
    """Объединить свободные шаги выбранной даты в понятные интервалы."""
    step = timedelta(minutes=settings.slot_minutes)
    starts = available_start_times(
        day, display_timezone, meetings, settings, now=now
    )
    result: list[tuple[datetime, datetime]] = []
    for start in starts:
        local_start = start.astimezone(display_timezone)
        local_end = (start + step).astimezone(display_timezone)
        if result and result[-1][1] == local_start:
            result[-1] = (result[-1][0], local_end)
        else:
            result.append((local_start, local_end))
    return result


def slot_is_available(
    start: datetime,
    end: datetime,
    meetings: Iterable[ZoomMeeting],
    settings: Settings,
    *,
    now: datetime | None = None,
) -> bool:
    return interval_is_available(start, end, meetings, settings, now=now)
