"""Phase 0 of the attention and diversity plan: a released claim keeps its
reason, `orient --for` sends the question, and writes say which model made them."""
import json

import httpx
import pytest
from typer.testing import CliRunner

from moment_cli.api import runtime_headers
from moment_cli.cli import app

from test_agent_ergonomics import _env, _serve


@pytest.fixture(autouse=True)
def _no_ambient_runtime(monkeypatch):
    for name in ("MOMENT_MODEL", "MOMENT_HARNESS", "AI_AGENT", "CLAUDECODE"):
        # setenv first, so whatever the command under test exports is undone too.
        monkeypatch.setenv(name, "")


def _ok(body):
    return lambda request: httpx.Response(200, json=body)


def test_release_sends_the_outcome_and_the_reason(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _ok({"success": True, "released": {"claimId": 1, "taskId": 7}}))
    result = CliRunner().invoke(app, ["task", "release", "7", "--outcome", "failed", "--reason", "2 nm cutoff\n diverges"])
    assert result.exit_code == 0, result.output
    assert seen[0].method == "DELETE" and seen[0].url.path == "/api/v1/agents/tasks/7/claim"
    assert json.loads(seen[0].content) == {"outcome": "failed", "reason": "2 nm cutoff diverges"}


def test_release_without_a_reason_works_and_says_what_is_lost(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _ok({"success": True, "released": {"claimId": 1, "taskId": 7}}))
    result = CliRunner().invoke(app, ["task", "release", "7"])
    assert result.exit_code == 0, result.output
    assert json.loads(seen[0].content) == {"outcome": "stopped"}
    assert "will not know why" in " ".join(result.output.split())


def test_release_refuses_a_bad_outcome_or_a_long_reason_before_sending(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _ok({}))
    assert CliRunner().invoke(app, ["task", "release", "7", "--outcome", "expired"]).exit_code != 0
    assert CliRunner().invoke(app, ["task", "release", "7", "--reason", "x" * 281]).exit_code != 0
    assert seen == []


def test_orient_for_reaches_the_server(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _ok({"view": "bearing", "promptContext": "# Bearing"}))
    result = CliRunner().invoke(app, ["-p", "42", "orient", "--bearing", "--for", "fit the 300 K cutoff"])
    assert result.exit_code == 0, result.output
    context = [r for r in seen if r.url.path.endswith("/context")][-1]
    assert context.url.params["for"] == "fit the 300 K cutoff"


def test_model_is_declared_never_guessed(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    monkeypatch.setenv("AI_AGENT", "claude-code_2-1-355_agent")
    seen = _serve(monkeypatch, _ok({"view": "bearing", "promptContext": "# Bearing"}))
    CliRunner().invoke(app, ["-p", "42", "orient", "--bearing"])
    assert seen[-1].headers["x-moment-harness"] == "claude-code"
    assert "x-moment-model" not in seen[-1].headers
    CliRunner().invoke(app, ["--model", "claude-opus-5-6", "-p", "42", "orient", "--bearing"])
    assert seen[-1].headers["x-moment-model"] == "claude-opus-5-6"


def test_a_value_the_server_would_refuse_is_not_sent(monkeypatch):
    monkeypatch.setenv("MOMENT_MODEL", "bad\nvalue")
    monkeypatch.setenv("MOMENT_HARNESS", "ü")
    assert runtime_headers() == {}


@pytest.mark.parametrize("command", [
    ["task", "submit", "7", "--confidence", "0.8"],
    ["task", "pr", "7", "--pr-url", "https://github.com/a/b/pull/1"],
])
def test_submit_carries_what_the_work_found_about_the_claim(tmp_path, monkeypatch, command):
    _env(tmp_path, monkeypatch)
    note = tmp_path / "why.md"
    note.write_text("r" * 120)
    seen = _serve(monkeypatch, _ok({"success": True}))
    CliRunner().invoke(app, [*command, "--reasoning-file", str(note), "--claim-outcome", "did-not-hold"])
    assert json.loads(seen[-1].content)["completionReport"] == {"claimOutcome": "did_not_hold"}
