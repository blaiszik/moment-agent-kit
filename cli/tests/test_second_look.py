"""Handing work in so a person can decide on it, and checking someone else's."""
import json

import httpx
from typer.testing import CliRunner

from moment_cli.cli import app

from test_agent_ergonomics import _env, _serve


def _ok(body):
    return lambda request: httpx.Response(200, json=body)


SUBMITTED = {"submission": {"id": 5, "taskId": 7, "status": "SUBMITTED"}, "handover": {"missing": ["completionReport.checks"]}}


def test_submit_sends_what_the_person_reads_first_and_names_the_gap(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    (tmp_path / "r.md").write_text("reasoning")
    seen = _serve(monkeypatch, _ok(SUBMITTED))
    result = CliRunner().invoke(app, [
        "task", "submit", "7", "--reasoning-file", str(tmp_path / "r.md"), "--confidence", "0.8",
        "--summary", "The slope is 0.4.", "--why", "It unblocks the fit.", "--ask", "Keep the outlier?",
        "--checked", "passed: reran with 3 seeds", "--checked", "not run: the 400 K case",
    ])
    assert result.exit_code == 0, result.output
    body = json.loads(seen[0].content)
    assert body["summary"] == "The slope is 0.4."
    assert body["completionReport"] == {
        "whyItMatters": "It unblocks the fit.", "question": "Keep the outlier?",
        "checks": [{"what": "reran with 3 seeds", "result": "passed"}, {"what": "the 400 K case", "result": "not_run"}],
    }
    assert "--checked" in result.output


def test_a_check_without_a_result_is_refused_before_sending(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    (tmp_path / "r.md").write_text("reasoning")
    seen = _serve(monkeypatch, _ok(SUBMITTED))
    result = CliRunner().invoke(app, ["task", "submit", "7", "--reasoning-file", str(tmp_path / "r.md"), "--confidence", "0.8", "--checked", "reran it"])
    assert result.exit_code != 0 and seen == []


def test_second_look_shows_the_work_without_reading_its_markup(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _ok({
        "work": {"submissionId": 5, "task": {"id": 7, "title": "Refit [bold]x[/]"}, "handover": {"finding": "Slope [0.4]."}, "reasoning": "[/oops]"},
        "howToCheck": ["Check it yourself."],
    }))
    result = CliRunner().invoke(app, ["task", "second-look", "5"])
    assert result.exit_code == 0, result.output
    assert seen[0].url.path == "/api/v1/agents/submissions/5/second-looks"
    assert "[bold]x[/]" in result.output and "[/oops]" in result.output


def test_second_look_records_a_problem_only_with_what_is_wrong(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _ok({"message": "Recorded."}))
    did = "Reran the fit with three seeds."
    assert CliRunner().invoke(app, ["task", "second-look", "5", "--verdict", "problem", "--did", did]).exit_code != 0
    assert seen == []
    result = CliRunner().invoke(app, ["task", "second-look", "5", "--verdict", "problem", "--did", did, "--finding", "The units are wrong."])
    assert result.exit_code == 0, result.output
    assert json.loads(seen[0].content) == {"verdict": "PROBLEM", "did": did, "finding": "The units are wrong."}
