"""Sign-in and human-token stops honour --json.

A missing or expired person token, and a refused browser sign-in, used to write
a bare sentence to stderr even under --json. They now go through the CLI's one
error format: a JSON object on stderr under --json (stdout stays empty), the
same sentence as before otherwise, with the same exit codes.
"""

from __future__ import annotations

import json
import os
import sys

import httpx
import pytest
from typer.testing import CliRunner

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from moment_cli import api as api_mod  # noqa: E402
from moment_cli import human_auth  # noqa: E402
from moment_cli.cli import app  # noqa: E402

API_URL = "http://localhost:3000"
SLUG = "first-light"
EXPIRED = "2020-01-01T00:00:00.000Z"
SIGN_IN = "Sign in first: moment auth login"
EXPIRED_SENTENCE = f"Your CLI token expired on {EXPIRED}. {SIGN_IN}"


@pytest.fixture
def config(tmp_path, monkeypatch):
    """A throwaway HOME and a repository binding to a local server."""
    home = tmp_path / "home"
    home.mkdir()
    work = tmp_path / "work"
    work.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.chdir(work)
    for name in list(os.environ):
        if name.startswith(("MOMENT_", "MCP_MOMENT_")):
            monkeypatch.delenv(name, raising=False)
    path = work / ".moment.json"
    path.write_text(json.dumps({"apiUrl": API_URL, "projects": {"event": {"id": 42}}, "defaultProject": "event"}))
    return home, path


def _no_requests(monkeypatch, routes=None):
    calls: list[str] = []

    def handle(request: httpx.Request) -> httpx.Response:
        key = f"{request.method} {request.url.path}"
        calls.append(key)
        if routes and key in routes:
            status, body = routes[key]
            return httpx.Response(status, json=body)
        raise AssertionError(f"unexpected request: {key}")

    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handle))
    return calls


def _invoke(path, *args):
    return CliRunner().invoke(app, ["--config", str(path), "--quiet", *args])


def _error_object(result) -> dict:
    lines = [line for line in result.stderr.splitlines() if line.strip()]
    return json.loads(lines[-1])


@pytest.mark.parametrize("expires_at, sentence", [(None, SIGN_IN), (EXPIRED, EXPIRED_SENTENCE)])
def test_json_mode_reports_a_missing_or_expired_token_as_a_json_object(config, monkeypatch, expires_at, sentence):
    home, path = config
    saved = {"humanToken": "mh_old", "humanTokenExpiresAt": expires_at} if expires_at else {}
    (home / ".moment.json").write_text(json.dumps(saved))
    calls = _no_requests(monkeypatch)

    result = _invoke(path, "--json", "campaign", "status", "--campaign", SLUG)

    assert result.exit_code == 2, result.output
    assert result.stdout == ""
    assert _error_object(result) == {"error": sentence}
    assert calls == []


@pytest.mark.parametrize("expires_at, sentence", [(None, SIGN_IN), (EXPIRED, EXPIRED_SENTENCE)])
def test_plain_mode_keeps_the_same_sentence(config, monkeypatch, expires_at, sentence):
    home, path = config
    saved = {"humanToken": "mh_old", "humanTokenExpiresAt": expires_at} if expires_at else {}
    (home / ".moment.json").write_text(json.dumps(saved))
    _no_requests(monkeypatch)

    result = _invoke(path, "campaign", "status", "--campaign", SLUG)

    assert result.exit_code == 2, result.output
    assert result.stderr == f"{sentence}\n"


def test_json_mode_reports_a_denied_browser_sign_in_as_a_json_object(config, monkeypatch):
    _home, path = config
    _no_requests(monkeypatch, {
        "POST /api/auth/device/start": (201, {
            "deviceCode": "dev", "userCode": "AAAA-BBBB", "expiresIn": 600, "interval": 0,
        }),
        "POST /api/auth/device/token": (400, {"error": "access_denied"}),
    })
    monkeypatch.setattr(human_auth, "_sleep", lambda _seconds: None)
    monkeypatch.setattr(human_auth, "_open_browser", lambda _url: False)

    result = _invoke(path, "--json", "auth", "login", "--no-browser")

    assert result.exit_code == 1, result.output
    assert result.stdout == ""
    assert _error_object(result) == {"error": "Denied in the browser."}
