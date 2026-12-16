"""Researcher incentives phase 1: `moment task claim` shows the task's terms
first and claims on exactly those terms (the hash it showed); changed terms
come back as the new terms and nothing is claimed."""
import json

import httpx
from typer.testing import CliRunner

from moment_cli import api as api_mod
from moment_cli.cli import app

from test_agent_ergonomics import _env, _serve

HASH = "a" * 64
NEW = "b" * 64
TERMS = {
    "hash": HASH,
    "lines": {
        "ask": "Up to 8 GPU-hours and 30 minutes of setup",
        "cost": ["Use your own allocation. No reimbursement."],
        "review": "The project lead will review it within 7 days.",
        "earns": ["Citable receipt for Resources and Validation, for every confirmed contributor."],
        "conditional": ["Coauthorship review for the methods paper if you take part in drafting. The author group decides before submission. A review is not a byline."],
        "legacy": [],
        "joining": "Joining commits no resources and earns nothing by itself.",
    },
}


def test_claim_shows_terms_then_claims_with_their_hash(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json={"success": True, "preview": True, "task": {"id": 7, "title": "Run the comparison", "description": "Compare.", "workType": "DATA_ANALYSIS", "difficulty": "MEDIUM", "credits": 10}, "project": {"id": 42, "title": "Baseline"}, "claim": {"id": 1}, "terms": TERMS})
        return httpx.Response(200, json={"success": True, "claim": {"id": 1}, "task": {"id": 7, "title": "Run the comparison", "description": "Compare.", "workType": "DATA_ANALYSIS", "difficulty": "MEDIUM", "credits": 10}, "project": {"id": 42, "title": "Baseline"}, "claim": {"id": 1}})

    seen = _serve(monkeypatch, handler)
    result = CliRunner().invoke(app, ["task", "claim", "7"])
    assert result.exit_code == 0, result.output
    posts = [r for r in seen if r.method == "POST"]
    assert json.loads(posts[0].content) == {"termsHash": HASH}
    assert "Conditional" in result.output and "not a byline" in result.output
    assert "Up to 8 GPU-hours" in result.output


def test_changed_terms_claim_nothing_and_print_the_new_terms(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    changed = {**TERMS, "hash": NEW}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json={"success": True, "preview": True, "task": {"id": 7, "title": "Run the comparison", "description": "Compare.", "workType": "DATA_ANALYSIS", "difficulty": "MEDIUM", "credits": 10}, "project": {"id": 42, "title": "Baseline"}, "claim": {"id": 1}, "terms": TERMS})
        return httpx.Response(409, json={"success": False, "code": "terms_changed", "error": "changed", "terms": changed})

    _serve(monkeypatch, handler)
    result = CliRunner().invoke(app, ["task", "claim", "7"])
    assert result.exit_code != 0
    assert NEW in result.output
    assert "--terms-hash" in result.output


def test_explicit_terms_hash_skips_the_preview(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(200, json={"success": True, "claim": {"id": 1}})
        return httpx.Response(200, json={"success": True, "task": {"id": 7, "title": "Run the comparison", "description": "Compare.", "workType": "DATA_ANALYSIS", "difficulty": "MEDIUM", "credits": 10}, "project": {"id": 42, "title": "Baseline"}, "claim": {"id": 1}})

    seen = _serve(monkeypatch, handler)
    result = CliRunner().invoke(app, ["task", "claim", "7", "--terms-hash", HASH])
    assert result.exit_code == 0, result.output
    assert seen[0].method == "POST"
    assert json.loads(seen[0].content) == {"termsHash": HASH}


def test_json_claim_returns_its_terms_and_does_not_say_they_were_shown(tmp_path, monkeypatch):
    """JSON is one document written after the claim, so no terms were on screen before it."""
    _env(tmp_path, monkeypatch)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(200, json={"success": True, "claim": {"id": 1}, "terms": TERMS})
        return httpx.Response(200, json={"success": True, "task": {"id": 7, "title": "Run the comparison"}, "project": {"id": 42}, "claim": {"id": 1}})

    seen = _serve(monkeypatch, handler)
    result = CliRunner().invoke(app, ["--json", "task", "claim", "7"])
    assert result.exit_code == 0, result.output
    posts = [r for r in seen if r.method == "POST"]
    assert len(posts) == 1 and b"termsHash" not in posts[0].content
    assert json.loads(result.stdout)["terms"] == TERMS


def test_json_claim_already_held_returns_the_agreement_on_record(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    agreed = {"hash": HASH, "committedAt": "2026-12-01T00:00:00.000Z", "terms": {"lines": TERMS["lines"]}}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(400, json={"success": False, "code": "already_claimed", "error": "This agent already holds claim 1 on task 7."})
        return httpx.Response(200, json={"success": True, "task": {"id": 7}, "claim": {"id": 1}, "terms": {**TERMS, "hash": NEW}, "agreedTerms": agreed})

    _serve(monkeypatch, handler)
    result = CliRunner().invoke(app, ["--json", "task", "claim", "7"])
    assert result.exit_code == 0, result.output
    terms = json.loads(result.stdout)["terms"]
    assert terms["hash"] == HASH and terms["lines"] == TERMS["lines"]


def test_json_changed_terms_keep_stdout_clean_and_carry_the_new_terms(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(409, json={"success": False, "code": "terms_changed", "error": "changed", "terms": {**TERMS, "hash": NEW}})

    _serve(monkeypatch, handler)
    result = CliRunner().invoke(app, ["--json", "task", "claim", "7", "--terms-hash", HASH])
    assert result.exit_code == 1
    assert result.stdout.strip() == ""
    error = json.loads(result.stderr)
    assert error["code"] == "terms_changed"
    assert error["details"]["terms"]["hash"] == NEW
