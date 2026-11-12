from __future__ import annotations

import asyncio
import json
import shutil
import sqlite3
from pathlib import Path

import httpx
import pytest
from telegram import Update
from telegram.request import BaseRequest

from reception_bot.config import Settings
from reception_bot.main import build_application
from reception_bot.storage import BookingStore

USER = {"id": 42, "is_bot": False, "first_name": "Vyacheslav"}
ALLOWED_ONLY_USER = {"id": 43, "is_bot": False, "first_name": "Liza"}
CHAT = {"id": 42, "type": "private"}


class FakeTelegram(BaseRequest):
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []
        self._next_message_id = 100

    @property
    def read_timeout(self) -> None:
        return None

    async def initialize(self) -> None:
        pass

    async def shutdown(self) -> None:
        pass

    async def do_request(self, url, method, request_data=None, **_):
        name = url.rsplit("/", 1)[1]
        params = request_data.parameters if request_data else {}
        self.calls.append((name, params))
        if name == "getMe":
            result = {"id": 1, "is_bot": True, "first_name": "Bot", "username": "test_bot"}
        elif name in {"sendMessage", "editMessageText"}:
            self._next_message_id += 1
            result = {
                "message_id": params.get("message_id", self._next_message_id),
                "date": 0,
                "chat": CHAT,
                "text": params["text"],
            }
        else:
            result = True
        return 200, json.dumps({"ok": True, "result": result}).encode()

    def sent(self) -> list[dict]:
        return [p for name, p in self.calls if name in {"sendMessage", "editMessageText"}]


def _settings(tmp_path: Path) -> Settings:
    return Settings(
        telegram_bot_token="1:test",
        allowed_user_ids=frozenset({42, 43}),
        host_user_ids=frozenset({42}),
        zoom_account_id="account",
        zoom_client_id="client",
        zoom_client_secret="secret",
        zoom_accounts={
            "Reception": "reception@example.com",
            "Academics": "academics@example.com",
        },
        meeting_topic="CIRQLE — Zoom Meeting",
        database_path=tmp_path / "bot.sqlite3",
    )


def _run(
    tmp_path: Path, *updates: dict
) -> tuple[FakeTelegram, list[httpx.Request], BookingStore]:
    telegram = FakeTelegram()
    zoom_requests: list[httpx.Request] = []
    stores: list[BookingStore] = []

    def zoom_api(request: httpx.Request) -> httpx.Response:
        zoom_requests.append(request)
        if request.url.host == "zoom.us":
            return httpx.Response(200, json={"access_token": "token", "expires_in": 3600})
        meeting = {
            "id": 555,
            "topic": "CIRQLE — Zoom Meeting",
            "join_url": "https://zoom.example/j/555",
        }
        if request.method == "GET":
            return httpx.Response(200, json={**meeting, "start_url": "https://zoom.example/s/555"})
        return httpx.Response(201, json=meeting)

    async def scenario() -> None:
        application = build_application(_settings(tmp_path))
        application.bot._request = (telegram, telegram)
        application.bot_data["zoom"]._http = httpx.AsyncClient(
            transport=httpx.MockTransport(zoom_api)
        )
        await application.initialize()
        for update in updates:
            await application.process_update(Update.de_json(update, application.bot))
        await application.shutdown()
        await application.post_shutdown(application)
        stores.append(application.bot_data["store"])

    asyncio.run(scenario())
    return telegram, zoom_requests, stores[0]


def _command(text: str) -> dict:
    return {
        "update_id": 1,
        "message": {
            "message_id": 1,
            "date": 0,
            "chat": CHAT,
            "from": USER,
            "text": text,
            "entities": [{"type": "bot_command", "offset": 0, "length": len(text)}],
        },
    }


def _button(data: str, user: dict = USER) -> dict:
    return {
        "update_id": 2,
        "callback_query": {
            "id": "query",
            "from": user,
            "chat_instance": "chat",
            "data": data,
            "message": {
                "message_id": 7,
                "date": 0,
                "chat": CHAT,
                "from": {"id": 1, "is_bot": True, "first_name": "Bot"},
                "text": "Create a unique Zoom link.",
            },
        },
    }


def _buttons(message: dict) -> list[tuple[str, str]]:
    return [
        (button["text"], button.get("callback_data"))
        for row in message["reply_markup"]["inline_keyboard"]
        for button in row
    ]


@pytest.mark.parametrize("command", ["/start", "/create"])
def test_menu_offers_every_configured_account(tmp_path, command):
    telegram, zoom_requests, _ = _run(tmp_path, _command(command))

    [menu] = telegram.sent()
    assert menu["text"] == "Create a unique Zoom link.\nChoose the Zoom account:"
    assert _buttons(menu) == [
        ("Reception", "create:Reception"),
        ("Academics", "create:Academics"),
    ]
    assert zoom_requests == []


@pytest.mark.parametrize("account", ["Reception", "Academics"])
@pytest.mark.parametrize("user, can_host", [(USER, True), (ALLOWED_ONLY_USER, False)])
def test_chosen_account_owns_the_meeting(tmp_path, account, user, can_host):
    telegram, zoom_requests, _ = _run(tmp_path, _button(f"create:{account}", user))

    created = zoom_requests[-1]
    assert created.method == "POST"
    assert created.url.path == f"/v2/users/{account.lower()}@example.com/meetings"
    status, card = telegram.sent()
    assert status["text"] == f"Creating your {account} Zoom link…"
    assert f"Account: <b>{account}</b>" in card["text"]
    assert (("Start as host", "host:555") in _buttons(card)) is can_host
    reopened = BookingStore(tmp_path / "bot.sqlite3")
    assert reopened.is_owner("555", user["id"])
    reopened.close()


def test_host_button_of_an_old_card_works_after_a_restart(tmp_path):
    _, _, first_store = _run(tmp_path, _button("create:Academics"))
    with pytest.raises(sqlite3.ProgrammingError, match="closed database"):
        first_store.is_owner("555", 42)
    assert not (tmp_path / "bot.sqlite3-wal").exists()
    assert not (tmp_path / "bot.sqlite3-shm").exists()

    telegram, zoom_requests, _ = _run(tmp_path, _button("host:555"))

    assert [(r.method, r.url.path) for r in zoom_requests if r.url.host != "zoom.us"] == [
        ("GET", "/v2/meetings/555")
    ]
    [host_link] = telegram.sent()
    assert host_link["text"] == "Your private host link is ready. Do not forward it to anyone."
    [[button]] = host_link["reply_markup"]["inline_keyboard"]
    assert button == {"text": "Start meeting as host", "url": "https://zoom.example/s/555"}


def test_owner_survives_copying_the_data_directory_with_its_wal(tmp_path):
    store = BookingStore(tmp_path / "container" / "reception-bot.sqlite3")
    store.set_owner("555", 42, "Vyacheslav")

    shutil.copytree(tmp_path / "container", tmp_path / "host")
    (tmp_path / "main-only").mkdir()
    shutil.copy(tmp_path / "container" / "reception-bot.sqlite3", tmp_path / "main-only")

    copied = BookingStore(tmp_path / "host" / "reception-bot.sqlite3")
    main_only = BookingStore(tmp_path / "main-only" / "reception-bot.sqlite3")
    assert copied.is_owner("555", 42)
    assert not main_only.is_owner("555", 42)
    for opened in (copied, main_only, store):
        opened.close()


def test_old_create_button_shows_the_choice_instead_of_creating(tmp_path):
    telegram, zoom_requests, _ = _run(tmp_path, _button("create"))

    [menu] = telegram.sent()
    assert _buttons(menu)[0] == ("Reception", "create:Reception")
    assert zoom_requests == []


def test_zoom_accounts_are_read_in_order(monkeypatch):
    for name, value in {
        "TELEGRAM_BOT_TOKEN": "1:test",
        "ZOOM_ACCOUNT_ID": "account",
        "ZOOM_CLIENT_ID": "client",
        "ZOOM_CLIENT_SECRET": "secret",
        "ZOOM_ACCOUNTS": "Reception=reception@example.com, Academics=academics@example.com",
    }.items():
        monkeypatch.setenv(name, value)

    assert Settings.from_env("missing.env").zoom_accounts == {
        "Reception": "reception@example.com",
        "Academics": "academics@example.com",
    }


def test_malformed_zoom_accounts_stop_startup(monkeypatch):
    for name in ("TELEGRAM_BOT_TOKEN", "ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET"):
        monkeypatch.setenv(name, "x")
    monkeypatch.setenv("ZOOM_ACCOUNTS", "reception@example.com")

    with pytest.raises(ValueError, match="ZOOM_ACCOUNTS"):
        Settings.from_env("missing.env")
