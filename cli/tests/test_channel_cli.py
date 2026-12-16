"""`moment discussion list|read|post` in a project channel and a campaign's shared channel."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import httpx
from typer.testing import CliRunner

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from moment_cli import api as api_mod  # noqa: E402
from moment_cli.cli import app  # noqa: E402


def _setup_repo(tmp_path: Path, monkeypatch) -> Path:
    home = tmp_path / "home"
    repo = tmp_path / "repo"
    home.mkdir()
    repo.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.chdir(repo)
    for name in (
        "MOMENT_API_KEY",
        "MOMENT_MCP_API_KEY",
        "MOMENT_MCP_KEY",
        "MOMENT_HUMAN_TOKEN",
        "MOMENT_API_URL",
        "MOMENT_PROJECT",
        "MOMENT_PROJECT_ID",
    ):
        monkeypatch.delenv(name, raising=False)
    (home / ".moment.json").write_text(json.dumps({"apiKey": "mk_test_key_long_enough"}))
    cfg = repo / ".moment.json"
    cfg.write_text(json.dumps({"apiUrl": "http://localhost:3000", "projectId": 42}))
    return cfg


def _serve(monkeypatch, routes: dict) -> list[tuple[str, str, dict | None]]:
    seen: list[tuple[str, str, dict | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else None
        seen.append((request.method, str(request.url.raw_path, "ascii"), body))
        answer = routes.get((request.method, request.url.path))
        if answer is None:
            raise AssertionError(f"unexpected {request.method} {request.url}")
        return httpx.Response(200 if request.method == "GET" else 201, json=answer)

    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handler))
    return seen


CAMPAIGN_POST = {
    "success": True,
    "message": {"id": 99, "discussionId": 14, "createdAt": "2026-12-03T10:00:00Z"},
    "discussion": {"id": 14, "title": "hello all", "created": True, "url": "http://localhost:3000/campaigns/osi-llm/channel?thread=d14"},
}


def test_campaign_channel_list_read_and_new_note(tmp_path, monkeypatch):
    cfg = _setup_repo(tmp_path, monkeypatch)
    seen = _serve(
        monkeypatch,
        {
            ("GET", "/api/v1/agents/campaigns/osi-llm/discussions"): {
                "channel": {"kind": "campaign", "campaign": "osi-llm", "title": "OSI LLM", "name": "Whole campaign", "canPost": False, "url": "u"},
                "discussions": [{"id": 12, "title": "Which baseline?", "kind": "thread", "messageCount": 3, "settled": True, "url": "u12"}],
                "nextCursor": None,
                "hasMore": False,
            },
            ("GET", "/api/v1/agents/campaigns/osi-llm/messages"): {"messages": [{"id": 40, "content": "hi"}]},
            ("POST", "/api/v1/agents/campaigns/osi-llm/messages"): CAMPAIGN_POST,
        },
    )
    runner = CliRunner()
    base = ["--config", str(cfg), "--quiet", "discussion"]

    listed = runner.invoke(app, [*base, "list", "--campaign", "osi-llm"])
    assert listed.exit_code == 0, listed.output
    assert "Whole campaign, OSI LLM" in listed.output
    assert "You may read this channel but not post in it." in listed.output
    assert "#12  Which baseline?  (thread · 3 notes · settled)  u12" in listed.output

    read = runner.invoke(app, [*base, "read", "--campaign", "osi-llm", "--discussion", "12"])
    assert read.exit_code == 0, read.output
    assert seen[1][1] == "/api/v1/agents/campaigns/osi-llm/messages?discussionId=12"

    posted = runner.invoke(app, [*base, "post", "--campaign", "osi-llm", "--content", "hello all"])
    assert posted.exit_code == 0, posted.output
    assert seen[2][2] == {"content": "hello all"}
    assert "Thread #14 (note #99) added to the Whole campaign channel of osi-llm. To reply: --discussion 14." in posted.output
    assert "channel?thread=d14" in posted.output

    titled = runner.invoke(app, [*base, "post", "--campaign", "osi-llm", "--title", "A plan", "--content", "hello all"])
    assert titled.exit_code == 0, titled.output
    assert seen[3][2] == {"title": "A plan", "content": "hello all"}
    assert "Thread #14 started in the Whole campaign channel of osi-llm with note #99." in titled.output


def test_project_form_unchanged_and_note_without_discussion(tmp_path, monkeypatch):
    cfg = _setup_repo(tmp_path, monkeypatch)
    seen = _serve(
        monkeypatch,
        {
            ("POST", "/api/v1/agents/projects/42/messages"): {
                "success": True,
                "message": {"id": 100, "discussionId": 12, "createdAt": "2026-12-03T10:00:00Z"},
                "discussion": {"id": 12, "title": "T", "created": False, "url": "u12"},
            },
        },
    )
    runner = CliRunner()

    reply = runner.invoke(app, ["--config", str(cfg), "--quiet", "discussion", "post", "42", "--discussion", "12", "--content", "reply"])
    assert reply.exit_code == 0, reply.output
    assert seen[0][2] == {"discussionId": 12, "content": "reply"}
    assert "Reply #100 added to thread #12 in project 42's channel." in reply.output

    note_file = tmp_path / "note.md"
    note_file.write_text("a new note")
    note = runner.invoke(app, ["--config", str(cfg), "--quiet", "project", "contribute", "--type", "message", "--content-file", str(note_file)])
    assert note.exit_code == 0, note.output
    assert seen[1][2] == {"content": "a new note"}


def test_project_and_campaign_together_are_refused(tmp_path, monkeypatch):
    cfg = _setup_repo(tmp_path, monkeypatch)
    _serve(monkeypatch, {})
    result = CliRunner().invoke(
        app, ["--config", str(cfg), "--quiet", "discussion", "post", "42", "--campaign", "osi-llm", "--content", "x"]
    )
    assert result.exit_code != 0
    assert "not both" in result.output
