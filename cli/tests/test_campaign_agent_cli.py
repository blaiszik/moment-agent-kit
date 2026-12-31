"""A campaign from the terminal with an agent key: orient, open work, offers, drafts."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
from typer.testing import CliRunner

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from moment_cli import check_runner  # noqa: E402
from moment_cli.cli import app  # noqa: E402
from test_channel_cli import _serve, _setup_repo  # noqa: E402

TASK = {
    "taskId": 9, "kind": "task", "title": "Fit the cutoff", "summary": "Fit it at 300 K.", "projectId": 12, "projectTitle": "Sulfides",
    "campaign": {"slug": "electrolyte", "title": "Electrolyte"},
}


@pytest.fixture
def cfg(tmp_path, monkeypatch) -> Path:
    return _setup_repo(tmp_path, monkeypatch)


def run(cfg: Path, *args: str):
    return CliRunner().invoke(app, ["--config", str(cfg), *args])


def test_orient_campaign_prints_the_brief_and_takes_a_name(cfg, monkeypatch):
    seen = _serve(monkeypatch, {
        ("GET", "/api/v1/agents/campaigns/Solid electrolyte/context"): {
            "brief": "# Solid electrolyte\n\n## Rules for agents", "structured": {"campaign": {"slug": "electrolyte"}},
        },
    })
    done = run(cfg, "orient", "--campaign", "Solid electrolyte")
    assert done.exit_code == 0, done.output
    assert seen[0][1] == "/api/v1/agents/campaigns/Solid%20electrolyte/context"
    assert "## Rules for agents" in done.output and "moment work --campaign electrolyte" in done.output


def test_work_campaign_says_what_may_be_taken_and_needs_no_docker(cfg, monkeypatch):
    def no_docker():
        raise AssertionError("listing tasks must not look for Docker")

    monkeypatch.setattr(check_runner, "require_docker", no_docker)
    seen = _serve(monkeypatch, {("GET", "/api/v1/agents/open-work"): {
        "campaign": TASK["campaign"], "total": 2,
        "items": [{**TASK, "mayTake": True, "why": None}, {**TASK, "taskId": 10, "title": "Review", "mayTake": False, "why": "You can view this project but not edit it."}],
    }})
    done = run(cfg, "work", "--campaign", "electrolyte")
    assert done.exit_code == 0, done.output
    assert seen[0][1] == "/api/v1/agents/open-work?campaign=electrolyte"
    said = " ".join(done.output.split())
    assert "moment task claim 9" in said
    assert "You may not take it: You can view this project but not edit it." in said
    assert run(cfg, "work", "--campaign", "electrolyte", "--loop").exit_code != 0


def test_a_name_that_fits_several_lists_them(cfg, monkeypatch):
    _serve(monkeypatch, {("GET", "/api/v1/agents/open-work"): {
        "brief": '"elec" fits 2 campaigns. Call again with one slug:', "matches": [{"slug": "a"}, {"slug": "b"}], "items": [],
    }})
    assert "fits 2 campaigns" in run(cfg, "work", "--campaign", "elec").output


def test_list_and_show_use_the_agent_key_and_print_no_entry_dates_for_a_long_campaign(cfg, monkeypatch):
    _serve(monkeypatch, {
        ("GET", "/api/v1/agents/campaigns"): {"items": [{"slug": "electrolyte", "title": "Electrolyte", "kind": "INITIATIVE", "status": "ACTIVE"}], "nextCursor": "c2"},
        ("GET", "/api/v1/agents/campaigns/electrolyte"): {"campaign": {"slug": "electrolyte", "title": "Electrolyte", "kind": "INITIATIVE", "status": "ACTIVE", "question": "Which sulfide lasts?"}},
    })
    listed = run(cfg, "campaign", "list")
    assert "electrolyte" in listed.output and "moment campaign list --after c2" in listed.output
    shown = run(cfg, "campaign", "show", "electrolyte")
    assert "Which sulfide lasts?" in shown.output
    assert "Entries" not in shown.output


def test_draft_prints_a_link_and_calls_nothing(cfg, monkeypatch):
    seen = _serve(monkeypatch, {})
    done = run(
        cfg, "--json", "campaign", "draft", "--title", "Sulfides & air", "--question", "Which one lasts?",
        "--rule", "Two labs agree", "--why", "Cells fail", "--project", "12", "--project", "15",
    )
    assert done.exit_code == 0, done.output
    assert seen == []
    link = urlsplit(json.loads(done.output)["url"])
    assert link.path == "/campaigns/new"
    assert {k: v[0] for k, v in parse_qs(link.query).items()} == {
        "start": "question", "title": "Sulfides & air", "question": "Which one lasts?",
        "answerRule": "Two labs agree", "charter": "Cells fail", "projects": "12,15",
    }
    for wrong in ([], ["--question", "q", "--goal", "g"], ["--goal", "g", "--rule", "r"]):
        assert run(cfg, "campaign", "draft", "--title", "T", *wrong).exit_code == 2


def test_offers_are_sent_and_their_outcome_is_said(cfg, monkeypatch):
    offer = [{"campaign": "electrolyte", "offered": False, "message": 'Not offered to "electrolyte": the project is not in it.'}]
    seen = _serve(monkeypatch, {
        ("POST", "/api/v1/agents/projects/42/pages"): {"page": {"slug": "m", "title": "M", "version": 1}, "created": True, "countsToward": offer},
        ("POST", "/api/v1/agents/projects/42/resources"): {"resource": {"id": 3, "kind": "PAPER", "title": "P"}, "countsToward": offer},
    })
    page = run(cfg, "page", "m", "--title", "M", "--body", "text", "--counts-toward", "electrolyte")
    added = run(cfg, "project", "add-resource", "https://example.org/p", "--counts-toward", "electrolyte", "--counts-toward", "other")
    for done in (page, added):
        assert done.exit_code == 0, done.output
        assert "the project is not in it" in " ".join(done.output.split())
    assert seen[0][2]["countsToward"] == ["electrolyte"]
    assert seen[1][2]["countsToward"] == ["electrolyte", "other"]


def test_report_sends_the_method_version_and_says_when_none_was_given(cfg, monkeypatch):
    note = 'This campaign has a method. The number will show as "version not stated".'
    seen = _serve(monkeypatch, {("POST", "/api/v1/agents/campaigns/electrolyte/measurements"): {"measurement": {"id": 1, "status": "REPORTED"}, "note": note}})
    base = ["campaign", "report", "--campaign", "electrolyte", "--target-id", "3", "--value", "1"]
    assert "version not stated" in run(cfg, *base).output
    run(cfg, *base, "--method-version", "2")
    assert "methodVersion" not in seen[0][2] and seen[1][2]["methodVersion"] == 2
    run(cfg, *base, "--method-version", "2", "--repeats", "8", "--note", "again")
    assert seen[2][2]["repeatsMeasurementId"] == 8 and seen[2][2]["methodVersion"] == 2


def test_find_names_a_campaign(cfg, monkeypatch):
    _serve(monkeypatch, {("POST", "/api/v1/agents/find-context"): {"results": [], "campaigns": [{"slug": "electrolyte", "title": "Electrolyte", "question": "Which one?"}]}})
    done = run(cfg, "find", "electrolyte")
    assert "moment orient --campaign electrolyte" in " ".join(done.output.split())
    assert "No matches" not in done.output


def test_create_project_in_a_campaign(cfg, monkeypatch):
    seen = _serve(monkeypatch, {("POST", "/api/v1/agents/projects"): {"project": {"id": 5, "title": "New one"}}})
    done = run(cfg, "project", "create", "--title", "New one", "--description", "A long enough description", "--campaign", "electrolyte", "--commitment", "Measure it")
    assert done.exit_code == 0, done.output
    assert seen[0][2]["campaign"] == "electrolyte" and seen[0][2]["commitment"] == "Measure it"
