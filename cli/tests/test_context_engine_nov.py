"""Tests for Context Engine Nov CLI additions: proposals, status touch=0, sync orphan pruning, and experiment state."""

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


def test_proposals_command_lists_project_bench_and_mine(tmp_path, monkeypatch):
    cfg = _setup_repo(tmp_path, monkeypatch)
    seen_params: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/v1/agents/proposals"
        seen_params.append(dict(request.url.params))
        return httpx.Response(
            200,
            json={
                "proposals": [
                    {
                        "id": 501,
                        "projectId": 42,
                        "kind": "HANDOFF_PATCH",
                        "status": "PENDING",
                        "summary": "Update nextStep and worksNow",
                        "proposedBy": "SynthAgent",
                    }
                ]
            },
        )

    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handler))
    runner = CliRunner()

    bench = runner.invoke(app, ["--config", str(cfg), "--quiet", "proposals"])
    assert bench.exit_code == 0, bench.output
    assert "#501  HANDOFF_PATCH — Update nextStep and worksNow · by SynthAgent (pending)" in bench.output
    assert seen_params[0] == {"projectId": "42", "status": "PENDING", "limit": "20"}

    mine = runner.invoke(app, ["--config", str(cfg), "--quiet", "proposals", "--mine", "--status", "APPROVED"])
    assert mine.exit_code == 0, mine.output
    assert seen_params[1] == {"mine": "1", "status": "APPROVED", "limit": "20"}


def test_status_sends_touch_zero_and_discussion_list_requests_full_without_touch(tmp_path, monkeypatch):
    cfg = _setup_repo(tmp_path, monkeypatch)
    context_queries: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/agents/projects/42/context":
            context_queries.append(dict(request.url.params))
            return httpx.Response(
                200,
                json={
                    "project": {"id": 42, "title": "Electrolytes", "status": "ACTIVE"},
                    "handoff": {"version": 3, "nextStep": "Run EIS."},
                    "recentDiscussions": [{"id": 12, "title": "Electrode choice", "messageCount": 4}],
                },
            )
        if request.url.path == "/api/v1/agents/tasks/my-claims":
            return httpx.Response(200, json={"claims": [], "total": 0, "active": 0, "submitted": 0, "recentlyDecided": 0})
        if request.url.path == "/api/v1/agents/whats-new":
            return httpx.Response(200, json={"feed": [], "metadata": {"scanned": 1}})
        raise AssertionError(f"unexpected {request.url}")

    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handler))
    runner = CliRunner()

    st = runner.invoke(app, ["--config", str(cfg), "--quiet", "status"])
    assert st.exit_code == 0, st.output
    assert context_queries[0] == {"touch": "0"}  # the server's default view is the brief

    disc = runner.invoke(app, ["--config", str(cfg), "--quiet", "discussion", "list"])
    assert disc.exit_code == 0, disc.output
    assert context_queries[1] == {"view": "full", "touch": "0"}


def test_sync_prunes_orphaned_continuity_markdown_files(tmp_path, monkeypatch):
    cfg = _setup_repo(tmp_path, monkeypatch)
    continuity = tmp_path / "repo" / ".continuity"
    continuity.mkdir()
    (continuity / "obsolete-page.md").write_text("# Old page\n")
    (continuity / "keep-user-notes.txt").write_text("do not touch non-manifest files")
    (continuity / "edited-here.md").write_text("# Deleted upstream, but someone wrote here since\n")
    (continuity / ".moment-sync.json").write_text(
        json.dumps(
            {
                "projectId": 42,
                "files": {
                    "README.md": "aaa",
                    "obsolete-page.md": "34501d1885e9ddf4978cf5de688732fe06460aaf6fbc9723066e7d44e402f7a2",
                    "edited-here.md": "not-the-hash-on-disk",
                },
            }
        )
    )

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/agents/projects/42/context":
            return httpx.Response(
                200,
                json={
                    "project": {"id": 42, "title": "Electrolytes", "description": "Lab", "domain": "CHEMISTRY", "status": "ACTIVE"},
                    "handoff": {"version": 2, "nextStep": "Check cell."},
                    "pages": [],
                    "resources": [],
                    "recentSessionNotes": [],
                },
            )
        if request.url.path == "/api/v1/agents/projects/42/pages":
            return httpx.Response(200, json={"pages": []})
        if request.url.path == "/api/v1/agents/projects/42/continuity-export":
            return httpx.Response(200, json={"files": {"README.md": "# Electrolytes\n"}})
        raise AssertionError(f"unexpected {request.url}")

    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handler))
    runner = CliRunner()

    check = runner.invoke(app, ["--config", str(cfg), "--quiet", "sync", "--check"])
    assert check.exit_code == 1
    assert "orphaned" in check.output
    assert (continuity / "obsolete-page.md").exists()

    apply_res = runner.invoke(app, ["--config", str(cfg), "--quiet", "sync"])
    assert apply_res.exit_code == 0, apply_res.output
    assert not (continuity / "obsolete-page.md").exists()
    assert (continuity / "edited-here.md").exists()
    assert (continuity / "keep-user-notes.txt").exists()


def test_experiment_state_renders_config_runs_and_dead_ends(tmp_path, monkeypatch):
    cfg = _setup_repo(tmp_path, monkeypatch)

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/v1/agents/experiments/42/state"
        return httpx.Response(
            200,
            json={
                "experimentConfig": {
                    "metricName": "val_mae",
                    "metricDirection": "MINIMIZE",
                    "evalCommand": "python eval.py",
                    "mutableFiles": ["src/model.py"],
                    "readOnlyFiles": ["eval.py"],
                },
                "currentBest": {"metricValue": 0.041, "commitSha": "abcdef123456"},
                "totalIterations": 5,
                "deadEnds": [
                    {"iteration": 4, "metricValue": 0.062, "hypothesis": "Drop layer norm"}
                ],
                "recentRuns": [
                    {"iteration": 5, "metricValue": 0.041, "accepted": True, "hypothesis": "Add Bessel basis"}
                ],
            },
        )

    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handler))
    runner = CliRunner()
    res = runner.invoke(app, ["--config", str(cfg), "--quiet", "experiment", "state"])
    assert res.exit_code == 0, res.output
    assert "metricName: val_mae" in res.output
    assert "bestMetric: 0.041 (abcdef1)" in res.output
    assert "Drop layer norm" in res.output
    assert "Add Bessel basis" in res.output
