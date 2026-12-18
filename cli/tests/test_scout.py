"""Tests for `moment scout` CLI commands and scouting API client methods."""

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


def _write_config(tmp_path: Path, *, project_id: int | None = 42) -> Path:
    home = tmp_path / "home"
    repo = tmp_path / "repo"
    home.mkdir()
    repo.mkdir()
    (home / ".moment.json").write_text(json.dumps({"apiKey": "mk_test_key_long_enough_for_cli"}))
    repo_cfg: dict = {"apiUrl": "http://localhost:3000"}
    if project_id is not None:
        repo_cfg["projectId"] = project_id
    config = repo / ".moment.json"
    config.write_text(json.dumps(repo_cfg))
    return config


def test_scout_work_passes_filters_and_renders_prose_and_json(tmp_path, monkeypatch):
    config = _write_config(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.chdir(tmp_path / "repo")

    seen_urls: list[str] = []
    payload = {
        "items": [
            {
                "id": "ask:1",
                "kind": "ask",
                "title": "Need cryo-EM drift benchmark",
                "summary": "Looking for a fast drift protocol.",
                "href": "/teams/cryo-lab#asks",
                "teamSlug": "cryo-lab",
                "teamName": "Cryo Lab",
                "domain": "MATERIALS_CHEMISTRY",
                "skills": ["cryo-em"],
                "createdAt": "2026-12-10T00:00:00.000Z",
            }
        ],
        "count": 1,
        "note": "Public live opportunities only.",
    }

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handler))
    runner = CliRunner()

    res = runner.invoke(
        app,
        [
            "--config",
            str(config),
            "--quiet",
            "scout",
            "work",
            "--skill",
            "cryo-em",
            "--domain",
            "MATERIALS_CHEMISTRY",
            "--kind",
            "ask",
            "--q",
            "drift",
            "--limit",
            "5",
        ],
    )
    assert res.exit_code == 0, res.output
    assert "[ASK] Need cryo-EM drift benchmark" in res.stdout
    assert "Cryo Lab" in res.stdout
    assert "/api/v1/agents/open-work" in seen_urls[0]
    assert "skill=cryo-em" in seen_urls[0]
    assert "domain=MATERIALS_CHEMISTRY" in seen_urls[0]
    assert "kind=ask" in seen_urls[0]
    assert "q=drift" in seen_urls[0]
    assert "limit=5" in seen_urls[0]

    json_res = runner.invoke(app, ["--config", str(config), "--quiet", "--json", "scout", "work"])
    assert json_res.exit_code == 0, json_res.output
    assert json.loads(json_res.stdout) == payload


def test_scout_collisions_defaults_to_bound_project_or_uses_query(tmp_path, monkeypatch):
    config = _write_config(tmp_path, project_id=42)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.chdir(tmp_path / "repo")

    seen_urls: list[str] = []
    payload = {
        "collisions": [
            {
                "id": "check:chk_1",
                "kind": "EXECUTABLE_CHECK",
                "title": "Thermal drift calibration check",
                "excerpt": "Repeatable drift check at 300K.",
                "href": "/projects/99",
                "reason": "Shares thermal drift calibration terms.",
                "crossDomain": True,
                "domainNote": "Different field · Physics",
            }
        ],
        "sourceSummary": {"projectId": 42, "domain": "MATERIALS_CHEMISTRY", "termsUsed": ["drift"], "candidatesChecked": 8},
    }

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handler))
    runner = CliRunner()

    # Neither --project nor --q -> defaults to bound project 42
    default_res = runner.invoke(app, ["--config", str(config), "--quiet", "scout", "collisions"])
    assert default_res.exit_code == 0, default_res.output
    assert "Thermal drift calibration check" in default_res.stdout
    assert "Different field · Physics" in default_res.stdout
    assert "/api/v1/agents/collisions?projectId=42" in seen_urls[0]

    # Free-text --q without --project -> queries by q, not projectId
    q_res = runner.invoke(app, ["--config", str(config), "--quiet", "scout", "collisions", "--q", "thermal drift", "--limit", "4"])
    assert q_res.exit_code == 0, q_res.output
    assert "q=thermal+drift" in seen_urls[1]
    assert "projectId=" not in seen_urls[1]
    assert "limit=4" in seen_urls[1]

    # Explicit --project 77 overrides bound project
    proj_res = runner.invoke(app, ["--config", str(config), "--quiet", "--json", "scout", "collisions", "--project", "77"])
    assert proj_res.exit_code == 0, proj_res.output
    assert "projectId=77" in seen_urls[2]
    assert json.loads(proj_res.stdout) == payload


def test_scout_people_renders_people_and_teams(tmp_path, monkeypatch):
    config = _write_config(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.chdir(tmp_path / "repo")

    seen_urls: list[str] = []
    payload = {
        "people": [
            {
                "id": 102,
                "name": "Ada Lovelace",
                "handle": "ada",
                "headline": "Numerical methods",
                "href": "/u/ada",
                "reasons": ["Listed skills matching request: python", "Opted in as open to collaborate and within current capacity"],
            }
        ],
        "teams": [
            {
                "id": 501,
                "slug": "catalysis-crew",
                "name": "Catalysis Crew",
                "href": "/teams/catalysis-crew",
                "reasons": ["Looking for matching skills: python", "1 open role"],
            }
        ],
        "note": "Discovery only.",
    }

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handler))
    runner = CliRunner()

    res = runner.invoke(
        app,
        ["--config", str(config), "--quiet", "scout", "people", "--skill", "python", "--domain", "COMPUTATION"],
    )
    assert res.exit_code == 0, res.output
    assert "Ada Lovelace (@ada)" in res.stdout
    assert "Catalysis Crew" in res.stdout
    assert "/api/v1/agents/collaborators" in seen_urls[0]
    assert "skill=python" in seen_urls[0]
    assert "domain=COMPUTATION" in seen_urls[0]


def test_scout_draft_ask_posts_and_shows_privacy_warning(tmp_path, monkeypatch):
    config = _write_config(tmp_path, project_id=42)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.chdir(tmp_path / "repo")

    seen_requests: list[tuple[str, str, dict]] = []
    payload = {
        "draft": {
            "projectId": 42,
            "projectTitle": "Private Synthesis",
            "projectVisibility": "PRIVATE",
            "teamSlug": None,
            "teamName": None,
            "kind": "METHOD",
            "body": "Seeking outside lab perspective in Materials Chemistry. [Human: rewrite before posting.]",
            "detail": "Structural draft only.",
            "effortSuggestion": "30–45 min",
            "sourceSection": "triedAndFailed",
            "privacyWarning": "This project is PRIVATE. Scrub confidential details before posting.",
        },
        "note": "Draft only — a human must review and publish.",
    }

    def handler(request: httpx.Request) -> httpx.Response:
        seen_requests.append((request.method, str(request.url), json.loads(request.content.decode("utf-8"))))
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handler))
    runner = CliRunner()

    res = runner.invoke(
        app,
        ["--config", str(config), "--quiet", "scout", "draft-ask", "--focus", "triedAndFailed"],
    )
    assert res.exit_code == 0, res.output
    assert "PRIVACY WARNING:" in res.stdout
    assert "NOT published" in res.stdout
    assert "Draft only — a human must review and publish." in res.stdout
    assert seen_requests[0][0] == "POST"
    assert seen_requests[0][1].endswith("/api/v1/agents/projects/42/draft-ask")
    assert seen_requests[0][2] == {"focus": "triedAndFailed"}

    json_res = runner.invoke(app, ["--config", str(config), "--quiet", "--json", "scout", "draft-ask", "--project", "99"])
    assert json_res.exit_code == 0, json_res.output
    assert seen_requests[1][1].endswith("/api/v1/agents/projects/99/draft-ask")
    assert json.loads(json_res.stdout) == payload
