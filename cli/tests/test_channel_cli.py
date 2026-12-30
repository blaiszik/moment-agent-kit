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


def test_contribute_records_an_attempt_and_leaves_standing_to_evidence(tmp_path, monkeypatch):
    cfg = _setup_repo(tmp_path, monkeypatch)
    seen = _serve(
        monkeypatch,
        {
            ("POST", "/api/v1/agents/projects/42/signals"): {
                "success": True,
                "signal": {"id": 7, "type": "ATTEMPT", "outcome": "FAILED", "project": {"title": "P"}, "createdAt": "2026-12-29T10:00:00Z"},
            },
        },
    )
    base = ["--config", str(cfg), "--quiet", "project", "contribute", "--content", "Louvain on raw counts"]
    tried = CliRunner().invoke(app, [*base, "--type", "attempt", "--outcome", "failed", "--conditions", "resolution 1.0"])
    assert tried.exit_code == 0, tried.output
    assert seen[0][2] == {
        "type": "ATTEMPT",
        "content": "Louvain on raw counts",
        "outcome": "FAILED",
        "applicabilityConditions": "resolution 1.0",
    }
    assert "Didn't work" in tried.output

    sure = CliRunner().invoke(app, [*base, "--type", "claim", "--confidence", "0.9"])
    assert sure.exit_code != 0
    assert "--evidence-file" in sure.output
    assert len(seen) == 1


def test_campaign_report_can_correct_a_number(tmp_path, monkeypatch):
    cfg = _setup_repo(tmp_path, monkeypatch)
    seen = _serve(
        monkeypatch,
        {("POST", "/api/v1/agents/campaigns/osi-llm/measurements"): {"measurement": {"id": 9, "status": "REPORTED"}}},
    )
    base = ["--config", str(cfg), "--quiet", "campaign", "report", "--campaign", "osi-llm", "--target-id", "3", "--value", "0.7", "--corrects", "8"]
    silent = CliRunner().invoke(app, base)
    assert silent.exit_code != 0
    assert "--note" in silent.output
    assert seen == []

    fixed = CliRunner().invoke(app, [*base, "--note", "Two rows were counted twice"])
    assert fixed.exit_code == 0, fixed.output
    assert seen[0][2] == {"targetId": 3, "value": 0.7, "note": "Two rows were counted twice", "correctsMeasurementId": 8}
    assert "It replaces #8" in fixed.output


def test_campaign_report_can_say_a_number_was_measured_again(tmp_path, monkeypatch):
    cfg = _setup_repo(tmp_path, monkeypatch)
    seen = _serve(
        monkeypatch,
        {("POST", "/api/v1/agents/campaigns/osi-llm/measurements"): {"repeat": {"id": 4, "repeatsMeasurementId": 8, "value": 0.41}}},
    )
    base = ["--config", str(cfg), "--quiet", "campaign", "report", "--campaign", "osi-llm", "--target-id", "3", "--value", "0.41", "--repeats", "8"]
    assert "--note" in CliRunner().invoke(app, base).output
    assert CliRunner().invoke(app, [*base, "--note", "x", "--corrects", "8"]).exit_code != 0
    assert seen == []

    done = CliRunner().invoke(app, [*base, "--note", "Same script, new seed"])
    assert done.exit_code == 0, done.output
    assert seen[0][2] == {"targetId": 3, "value": 0.41, "note": "Same script, new seed", "repeatsMeasurementId": 8}
    assert "repeat of number #8" in done.output


def test_campaign_targets_say_the_rule_and_the_doubt(tmp_path, monkeypatch):
    """The short listing is what most agents read, so a doubtful number has to say so there."""
    cfg = _setup_repo(tmp_path, monkeypatch)
    target = {
        "id": 33, "name": "Cost", "metricKey": "cost", "unit": "evaluations", "description": "Median over 12 starts; a miss counts as 8,000.",
        "currentBest": 1539, "currentBestMeasurementId": 215, "targetValue": 2000, "doubt": "In doubt: measured again and got 8000.",
        "bestReported": {"value": 1224.5, "measurementId": 217},
    }
    _serve(monkeypatch, {("GET", "/api/v1/agents/campaigns/osi-llm/context"): {"structured": {"targets": [target]}}})
    done = CliRunner().invoke(app, ["--config", str(cfg), "--quiet", "campaign", "targets", "osi-llm"])
    assert done.exit_code == 0, done.output
    said = " ".join(done.output.split())
    for words in ("a miss counts as 8,000", "Best verified 1539 evaluations (number #215)", "In doubt: measured again and got 8000.", "not verified: 1224.5"):
        assert words in said
