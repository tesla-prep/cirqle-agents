from __future__ import annotations

import asyncio
import secrets
import string
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import quote

import httpx

from .config import Settings
from .models import ZoomMeeting


class ZoomAPIError(RuntimeError):
    pass


class ZoomClient:
    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._http = httpx.AsyncClient(timeout=20)
        self._token: str | None = None
        self._token_expires_at = datetime.min.replace(tzinfo=UTC)
        self._token_lock = asyncio.Lock()

    async def close(self) -> None:
        await self._http.aclose()

    async def _access_token(self, *, force: bool = False) -> str:
        async with self._token_lock:
            now = datetime.now(UTC)
            if not force and self._token and now < self._token_expires_at:
                return self._token

            response = await self._http.post(
                "https://zoom.us/oauth/token",
                data={
                    "grant_type": "account_credentials",
                    "account_id": self._settings.zoom_account_id,
                },
                auth=httpx.BasicAuth(
                    self._settings.zoom_client_id,
                    self._settings.zoom_client_secret,
                ),
            )
            if response.is_error:
                raise ZoomAPIError(
                    f"Zoom OAuth failed ({response.status_code}): {response.text[:300]}"
                )
            payload = response.json()
            self._token = payload["access_token"]
            expires_in = int(payload.get("expires_in", 3600))
            self._token_expires_at = now + timedelta(seconds=max(60, expires_in - 60))
            return self._token

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        for attempt in range(2):
            token = await self._access_token(force=attempt == 1)
            response = await self._http.request(
                method,
                f"https://api.zoom.us/v2{path}",
                json=json,
                headers={"Authorization": f"Bearer {token}"},
            )
            if response.status_code == 401 and attempt == 0:
                continue
            if response.is_error:
                raise ZoomAPIError(
                    f"Zoom API failed ({response.status_code}): {response.text[:500]}"
                )
            if response.status_code == 204 or not response.content:
                return {}
            return response.json()
        raise ZoomAPIError("Zoom API authentication failed")

    async def create_permanent_meeting(self, *, topic: str) -> ZoomMeeting:
        user = quote(self._settings.zoom_reception_user, safe="")
        payload = await self._request(
            "POST",
            f"/users/{user}/meetings",
            json={
                "topic": topic,
                "type": 3,
                "password": "".join(
                    secrets.choice(string.ascii_letters + string.digits)
                    for _ in range(10)
                ),
                "settings": {
                    "host_video": False,
                    "participant_video": False,
                    "join_before_host": True,
                    "jbh_time": 0,
                    "mute_upon_entry": True,
                    "waiting_room": False,
                    "meeting_authentication": False,
                },
            },
        )
        return self._meeting_from_payload(payload)

    async def get_meeting(self, meeting_id: str) -> ZoomMeeting:
        payload = await self._request("GET", f"/meetings/{quote(meeting_id, safe='')}")
        return self._meeting_from_payload(payload)

    @staticmethod
    def _meeting_from_payload(payload: dict[str, Any]) -> ZoomMeeting:
        raw_start = payload.get("start_time")
        start: datetime | None = None
        if raw_start:
            start = datetime.fromisoformat(raw_start.replace("Z", "+00:00"))
            if start.tzinfo is None:
                start = start.replace(tzinfo=UTC)
        return ZoomMeeting(
            meeting_id=str(payload["id"]),
            topic=payload.get("topic") or "Zoom meeting",
            start=start,
            duration_minutes=int(payload.get("duration") or 0),
            join_url=payload.get("join_url") or "",
            start_url=payload.get("start_url"),
        )

