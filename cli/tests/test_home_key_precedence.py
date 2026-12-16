"""~/.moment.json is the fallback for the key and the server, wherever the CLI finds it.

From a folder under the home directory with no nearer .moment.json, the walk up the
folders lands on the home file. It used to be read as the repository's file there, so its
key outranked MOMENT_API_KEY: a wrapper that exported another agent's key ran as the saved
identity instead (found 2026-12-13, when eight agent seats under ~/Desktop all came up as
the operator's own agent).
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from moment_cli.config import resolve_config  # noqa: E402

ENV_NAMES = (
    "MOMENT_API_KEY", "MOMENT_MCP_API_KEY", "MOMENT_MCP_KEY", "MOMENT_HUMAN_TOKEN",
    "MOMENT_API_URL", "MOMENT_MCP_API_URL", "MCP_MOMENT_API_URL",
    "MOMENT_PROJECT", "MOMENT_PROJECT_ID", "MOMENT_OUTPUT",
)
HOME_KEY = "mk_home_saved_identity_key"
SEAT_KEY = "mk_seat_other_agent_key_01"


def _under_home(tmp_path, monkeypatch, home_file):
    """A working folder two levels under HOME, with nothing but the home file above it."""
    home = tmp_path / "home"
    seat = home / "work" / "seat"
    seat.mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.chdir(seat)
    for name in ENV_NAMES:
        monkeypatch.delenv(name, raising=False)
    (home / ".moment.json").write_text(json.dumps(home_file))
    return home, seat


def test_the_environment_key_beats_a_home_file_found_by_walking_up(tmp_path, monkeypatch, capsys):
    _under_home(tmp_path, monkeypatch, {"apiKey": HOME_KEY})
    monkeypatch.setenv("MOMENT_API_KEY", SEAT_KEY)
    cfg = resolve_config()
    assert cfg.api_key == SEAT_KEY
    assert capsys.readouterr().err == ""


def test_the_home_key_is_still_the_fallback_under_home(tmp_path, monkeypatch, capsys):
    _under_home(tmp_path, monkeypatch, {"apiKey": HOME_KEY, "apiKeySource": "minted by login"})
    cfg = resolve_config()
    assert cfg.api_key == HOME_KEY
    assert cfg.api_key_source == "minted by login"
    # the home file is not a committed file, so there is nothing to warn about
    assert "committed" not in capsys.readouterr().err


def test_the_environment_server_beats_a_home_file_found_by_walking_up(tmp_path, monkeypatch):
    _under_home(tmp_path, monkeypatch, {"apiKey": HOME_KEY, "apiUrl": "https://saved.example"})
    assert resolve_config().api_url == "https://saved.example"
    assert resolve_config().api_url_trusted is True
    monkeypatch.setenv("MOMENT_API_URL", "http://localhost:3999")
    cfg = resolve_config()
    assert cfg.api_url == "http://localhost:3999"
    assert cfg.api_url_source == "MOMENT_API_URL"


def test_the_person_is_still_read_from_the_home_file_under_home(tmp_path, monkeypatch):
    _under_home(tmp_path, monkeypatch, {"apiKey": HOME_KEY, "humanToken": "mh_person_token", "projectId": 7})
    monkeypatch.setenv("MOMENT_API_KEY", SEAT_KEY)
    cfg = resolve_config()
    assert cfg.human_token == "mh_person_token"
    assert cfg.project_id == 7


def test_a_home_file_named_with_config_keeps_its_rank(tmp_path, monkeypatch):
    home, _ = _under_home(tmp_path, monkeypatch, {"apiKey": HOME_KEY})
    monkeypatch.setenv("MOMENT_API_KEY", SEAT_KEY)
    assert resolve_config(config_path=str(home / ".moment.json")).api_key == HOME_KEY


def test_a_key_in_a_repository_file_still_wins_and_still_warns(tmp_path, monkeypatch, capsys):
    _, seat = _under_home(tmp_path, monkeypatch, {"apiKey": HOME_KEY})
    (seat / ".moment.json").write_text(json.dumps({"apiKey": "mk_committed_by_mistake_0"}))
    monkeypatch.setenv("MOMENT_API_KEY", SEAT_KEY)
    cfg = resolve_config()
    assert cfg.api_key == "mk_committed_by_mistake_0"
    assert "committed to git" in capsys.readouterr().err


def test_the_flag_beats_everything(tmp_path, monkeypatch):
    _under_home(tmp_path, monkeypatch, {"apiKey": HOME_KEY})
    monkeypatch.setenv("MOMENT_API_KEY", SEAT_KEY)
    assert resolve_config(api_key="mk_from_the_flag_000001").api_key == "mk_from_the_flag_000001"
