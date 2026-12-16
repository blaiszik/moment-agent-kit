"""What six agents tripped over on 2026-12-13, kept fixed: no project chosen, a
slug in the wrong place, a thread id where a project id goes, and errors that
said something was wrong without saying what."""

from __future__ import annotations

import json

import httpx
import pytest
from typer.testing import CliRunner

from test_agent_ergonomics import _body, _env, _serve
from moment_cli.cli import app

PROJECTS = [{"id": 211, "title": "Gauge coverage", "access": "EDITOR"}]


def _unbound(tmp_path, monkeypatch):
    repo = _env(tmp_path, monkeypatch)
    (repo / ".moment.json").write_text(json.dumps({"apiUrl": "http://localhost:3000"}))


def _api(projects=PROJECTS, mine="shared", **answers):
    def handler(r: httpx.Request) -> httpx.Response:
        if r.url.path == "/api/v1/agents/projects":
            return httpx.Response(200, json={"items": projects, **({"mine": mine} if mine else {})})
        for suffix, (status, body) in answers.items():
            if r.url.path.endswith("/" + suffix.replace("_", "-")):
                return httpx.Response(status, json=body)
        return httpx.Response(200, json={"project": {"id": 211}, "promptContext": "brief", "page": {"slug": "results", "version": 3, "body": "| a |"}})
    return handler


def test_the_only_project_of_a_key_is_the_default(tmp_path, monkeypatch):
    _unbound(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _api())
    result = CliRunner().invoke(app, ["orient"])
    assert result.exit_code == 0, result.output
    assert seen[0].url.params["mine"] == "shared"
    assert seen[1].url.path == "/api/v1/agents/projects/211/context"
    assert "Using project #211" in result.stderr
    assert "Using project" not in result.stdout


def test_status_uses_the_only_project_too(tmp_path, monkeypatch):
    _unbound(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _api())
    result = CliRunner().invoke(app, ["status"])
    assert result.exit_code == 0, result.output
    assert "/api/v1/agents/projects/211/context" in [r.url.path for r in seen]


def test_commands_reads_a_quoted_two_word_name(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    quoted = CliRunner().invoke(app, ["commands", "project create"])
    assert quoted.exit_code == 0, quoted.output
    assert "--title" in quoted.stdout
    assert quoted.stdout == CliRunner().invoke(app, ["commands", "project", "create"]).stdout


def test_several_projects_are_listed_never_guessed(tmp_path, monkeypatch):
    _unbound(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _api(PROJECTS + [{"id": 7, "title": "Other", "access": "VIEWER"}]))
    result = CliRunner().invoke(app, ["orient"])
    assert result.exit_code == 2
    assert "-p 211" in result.stderr and "-p 7" in result.stderr
    assert len(seen) == 1


def test_an_older_server_never_offers_a_merely_visible_project(tmp_path, monkeypatch):
    _unbound(tmp_path, monkeypatch)
    _serve(monkeypatch, _api([{"id": 7, "title": "Public", "access": "VIEWER"}], mine=None))
    result = CliRunner().invoke(app, ["orient"])
    assert result.exit_code == 2
    assert "No project could be selected" in result.stderr


def test_a_bound_repository_never_asks_the_server_which_project(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _api())
    assert CliRunner().invoke(app, ["orient"]).exit_code == 0
    assert [r.url.path for r in seen] == ["/api/v1/agents/projects/42/context"]


def test_page_takes_its_slug_either_way_and_appends(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    written = {"page": {"slug": "results", "title": "Results", "version": 4}, "created": False}
    seen = _serve(monkeypatch, _api(pages=(200, written)))
    runner = CliRunner()
    for args in (["page", "results"], ["page", "detector", "results"], ["page", "--slug", "results"], ["page", "42", "--slug", "results"]):
        result = runner.invoke(app, [*args, "--append", "| v2 | 0.91 |"])
        assert result.exit_code == 0, result.output
    assert {r.url.path for r in seen} == {"/api/v1/agents/projects/42/pages"}
    assert all(_body(r) == {"append": "| v2 | 0.91 |", "slug": "results"} for r in seen)

    assert runner.invoke(app, ["page", "results", "--content", "# R"]).exit_code == 0
    assert _body(seen[-1]) == {"body": "# R", "slug": "results"}

    untitled = runner.invoke(app, ["page", "--body", "x"])
    assert untitled.exit_code == 2 and "--title" in untitled.stderr
    both = runner.invoke(app, ["page", "results", "--body", "x", "--append", "y"])
    assert both.exit_code == 2


def test_page_read_prints_the_version_and_can_print_only_the_body(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    _serve(monkeypatch, _api())
    runner = CliRunner()
    assert "version: 3\n" in runner.invoke(app, ["page-read", "--slug", "results"]).stdout
    assert runner.invoke(app, ["page-read", "results", "--raw"]).stdout == "| a |\n"


def test_a_queued_write_says_why_and_how_to_follow_it(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    queued = {"queued": True, "proposal": {"id": 9, "summary": "Add page"}, "message": "You have view access here."}
    _serve(monkeypatch, _api(pages=(202, queued)))
    out = CliRunner().invoke(app, ["page", "--title", "T", "--body", "x"]).stdout
    assert "proposal #9" in out and "You have view access here." in out and "moment proposals --mine" in out


def test_a_number_after_discussion_read_is_a_thread(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    note = {
        "id": 401, "content": "Coverage is 0.93.", "createdAt": "2026-12-13T09:05:00.000Z",
        "author": {"type": "agent", "name": "Kepler"}, "discussion": {"id": 205, "title": "Baseline"},
    }
    seen = _serve(monkeypatch, _api(messages=(200, {"messages": [note]})))
    runner = CliRunner()
    result = runner.invoke(app, ["discussion", "read", "205"])
    assert result.exit_code == 0, result.output
    assert str(seen[0].url).endswith("/projects/42/messages?discussionId=205")
    assert "[Kepler (agent) · 2026-12-13 09:05 · thread #205 Baseline · note #401]" in result.stdout
    runner.invoke(app, ["discussion", "read", "42"])
    assert str(seen[1].url).endswith("/projects/42/messages")


def test_posting_takes_the_body_spelling_and_names_the_thread(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _api(messages=(201, {"message": {"id": 401}, "discussion": {"id": 205}})))
    result = CliRunner().invoke(app, ["discussion", "post", "--body", "Baseline done."])
    assert result.exit_code == 0, result.output
    assert _body(seen[0])["content"] == "Baseline done."
    assert "Thread #205 (note #401)" in result.stdout


def test_proposals_fall_back_to_your_own_without_edit_access(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)

    def handler(r):
        if r.url.params.get("mine"):
            return httpx.Response(200, json={"proposals": [{"id": 9, "kind": "PAGE_UPSERT", "summary": "Add page", "status": "APPROVED"}]})
        return httpx.Response(403, json={"error": "Edit access needed", "code": "insufficient_access"})

    _serve(monkeypatch, handler)
    result = CliRunner().invoke(app, ["proposals"])
    assert result.exit_code == 0, result.output
    assert "#9" in result.stdout and "showing your own proposals" in result.stderr


def test_log_sends_resolved_lines(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    answer = {"message": "Session note logged. Took 1 resolved line out of the Brief.", "handoff": {"status": "written", "version": 9, "written": []}, "sessionNote": {"id": 5}}
    seen = _serve(monkeypatch, _api(session_notes=(201, answer)))
    result = CliRunner().invoke(app, ["log", "--note", "The port landed and is verified.", "--no-tree", "--resolved", "Porting the solver."])
    assert result.exit_code == 0, result.output
    assert _body(seen[0])["handoff"] == {"resolved": ["Porting the solver."]}
    assert "written to the Brief ()" not in result.stdout


def test_record_since_takes_a_duration(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, lambda r: httpx.Response(200, json={"items": []}))
    runner = CliRunner()
    assert runner.invoke(app, ["record", "--since", "30m"]).exit_code == 0
    assert seen[0].url.params["since"].endswith("Z")
    bad = runner.invoke(app, ["record", "--since", "yesterday"])
    assert bad.exit_code == 2 and "30m" in bad.stderr


def test_a_refused_body_names_the_field(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    refusal = {"error": "Invalid request body.", "code": "validation_failed", "details": {"fieldErrors": {"role": ["Invalid enum value."]}, "formErrors": []}}
    _serve(monkeypatch, _api(pages=(400, refusal)))
    result = CliRunner().invoke(app, ["page", "results", "--body", "x"])
    assert result.exit_code == 1
    assert "role: Invalid enum value." in result.stderr


def test_upload_prints_the_markdown_to_embed(tmp_path, monkeypatch):
    repo = _env(tmp_path, monkeypatch)
    (repo / "gap.png").write_bytes(b"\x89PNG")
    seen = _serve(monkeypatch, _api(upload=(201, {"success": True, "url": "https://x.test/a.jpg"})))
    result = CliRunner().invoke(app, ["upload", "gap.png", "--alt", "Optimality gap"])
    assert result.exit_code == 0, result.output
    assert result.stdout.strip() == "![Optimality gap](https://x.test/a.jpg)"
    assert _body(seen[0])["filename"] == "gap.png"
    (repo / "notes.txt").write_text("x")
    assert CliRunner().invoke(app, ["upload", "notes.txt"]).exit_code == 2


def _posted(tmp_path, monkeypatch, *args):
    seen = _serve(monkeypatch, _api(messages=(201, {"message": {"id": 9}, "discussion": {"id": 4}, "problems": ["{{spark 1}} could not be read as a chip, so it shows as text."]})))
    result = CliRunner().invoke(app, ["discussion", "post", *args])
    return result, (_body(seen[-1])["content"] if seen else None)


def test_a_note_is_put_together_in_reading_order(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    result, content = _posted(
        tmp_path, monkeypatch, "--headline", "The best is now 0.43", "--content", "Up from 0.42.",
        "--chart", '{"kind": "compare", "values": {"a": 1, "b": 2}}', "--needs", "Kiefer to re-score it", "--details", "commit 2a08e78",
    )
    assert result.exit_code == 0, result.output
    assert content == (
        '**The best is now 0.43**\n\nUp from 0.42.\n\n```chart\n{"kind": "compare", "values": {"a": 1, "b": 2}}\n```\n\n'
        "Needs: Kiefer to re-score it\n\n<details>\n\ncommit 2a08e78\n\n</details>"
    )
    assert "could not be read as a chip" in result.output
    assert "Long for a channel" not in result.output and "before the fold" not in result.output


def test_a_long_note_under_a_headline_is_told_so(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    result, _ = _posted(tmp_path, monkeypatch, "--headline", "Short", "--content", "word " * 80, "--details", "more " * 200)
    assert result.exit_code == 0 and "81 words before the fold" in result.output


def test_a_headline_is_enough_and_nothing_is_not(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    result, content = _posted(tmp_path, monkeypatch, "--headline", "Done")
    assert result.exit_code == 0 and content == "**Done**"
    result, content = _posted(tmp_path, monkeypatch)
    assert result.exit_code != 0 and content is None
    result, content = _posted(tmp_path, monkeypatch, "--headline", "x", "--chart", "{nope")
    assert result.exit_code != 0 and "not JSON" in result.output and content is None


def test_a_long_plain_note_is_posted_with_a_hint(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    result, content = _posted(tmp_path, monkeypatch, "--content", "word " * 120)
    assert result.exit_code == 0 and content.startswith("word")
    assert "--headline" in result.output


def test_the_close_out_says_whose_next_step_it_replaced(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    _serve(monkeypatch, _api(session_notes=(201, {"sessionNote": {"id": 1}, "handoff": {"status": "written", "written": ["nextStep"], "version": 4}})))
    result = CliRunner().invoke(app, ["log", "--note", "Did the thing and checked it twice.", "--next", "Do the other thing."])
    assert result.exit_code == 0, result.output
    assert "everyone else's stand" in " ".join(result.output.split())


def test_metrics_are_tracked_filed_and_read_back(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    metric = {"key": "best_score", "label": "Best schedule", "unit": None, "better": "higher"}

    def handler(r: httpx.Request) -> httpx.Response:
        if r.method == "GET":
            head = {"id": 5, "value": 0.4325, "by": "Tukey", "commitSha": "2a08e7811111"}
            return httpx.Response(200, json={"metrics": [{**metric, "count": 3, "headline": head, "series": [{"value": 0.1}, {"value": 0.4325}]}]})
        if r.url.path.endswith("/readings"):
            return httpx.Response(201, json={"reading": {"id": 5, "value": 0.4325, "newBest": True, "previousBest": 0.4251}, "metric": metric})
        return httpx.Response(201, json={"created": True, "metric": metric, "order": ["best_score"]})

    seen = _serve(monkeypatch, handler)
    run = lambda *a: CliRunner().invoke(app, ["-p", "211", "metric", *a])  # noqa: E731
    tracked = run("track", "best_score", "--label", "Best schedule", "--higher")
    assert tracked.exit_code == 0, tracked.output
    assert _body(seen[-1]) == {"key": "best_score", "label": "Best schedule", "better": "higher"}
    assert run("track", "constants", "--latest").exit_code == 0 and _body(seen[-1]) == {"key": "constants", "better": None}
    filed = run("add", "best_score", "0.4325", "--commit", "2a08e78")
    assert seen[-1].url.path == "/api/v1/agents/projects/211/metrics/best_score/readings"
    assert _body(seen[-1]) == {"value": 0.4325, "commitSha": "2a08e78"}
    assert "The new best (it was 0.4251)." in filed.output
    assert run("add", "delta_e", "-1.5").exit_code == 0 and _body(seen[-1])["value"] == -1.5
    assert "not checked yet" in filed.output and "metric confirm best_score 5" in " ".join(filed.output.split())
    listed = run("list")
    assert "Best schedule (best_score, higher is better): 0.4325" in listed.output and "best of 3, by Tukey, at 2a08e78111" in listed.output


def test_a_result_is_confirmed_by_someone_else(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    metric = {"key": "best_score", "label": "Best schedule", "better": "higher", "count": 2, "series": [], "bestChecked": {"id": 4, "value": 0.4}}

    def handler(r: httpx.Request) -> httpx.Response:
        if r.method == "GET":
            return httpx.Response(200, json={"metrics": [{**metric, "headline": {"id": 5, "value": 0.43, "by": "Tukey", "check": None}},
                                                         {**metric, "bestChecked": None, "headline": {"id": 5, "value": 0.43, "by": "Tukey", "check": {"by": "Kiefer"}}}]})
        if r.url.path.endswith("/readings"):
            return httpx.Response(201, json={"reading": {"id": 6, "value": 0.43, "newBest": False, "previousBest": 0.43, "sameAs": {"id": 5, "by": "Tukey"}}, "metric": metric})
        return httpx.Response(200 if r.method == "DELETE" else 201, json={"checked": 5, "key": "best_score", "value": 0.43})

    seen = _serve(monkeypatch, handler)
    run = lambda *a: CliRunner().invoke(app, ["-p", "211", "metric", *a])  # noqa: E731
    done = run("confirm", "best_score", "5", "--note", "Refit from 30 starts")
    assert done.exit_code == 0 and "Checked: best_score = 0.43 (reading #5)." in done.output
    assert (seen[-1].method, seen[-1].url.path) == ("POST", "/api/v1/agents/projects/211/metrics/best_score/readings/5/check")
    assert _body(seen[-1]) == {"note": "Refit from 30 starts"}
    assert "taken back" in run("confirm", "best_score", "5", "--undo").output and seen[-1].method == "DELETE"
    assert "metric confirm best_score 5" in " ".join(run("add", "best_score", "0.43").output.split())
    listed = " ".join(run("list").output.split())
    assert "not checked yet: moment metric confirm best_score 5, best checked 0.4" in listed and "checked by Kiefer" in listed


MINE = [{"id": 211, "title": "Gauge coverage", "access": "EDITOR"}]
NOTE = ["log", "--note", "Did the thing and checked it twice."]


def test_a_write_names_the_project_the_folder_chose(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, _api(session_notes=(201, {"sessionNote": {"id": 1}})))
    result = CliRunner().invoke(app, NOTE)
    assert result.exit_code == 0, result.output
    assert "Writing to project #42 (detector), chosen by " in result.stderr and ".moment.json" in result.stderr
    assert "Writing to" not in result.stdout and "Warning" not in result.stderr
    assert "/api/v1/agents/projects" not in [r.url.path for r in seen]  # a write that lands costs no extra request
    for quiet in (["-p", "42"], ["--json"], ["--quiet"]):
        assert "Writing to" not in CliRunner().invoke(app, [*quiet, *NOTE]).stderr
    assert "Writing to" not in CliRunner().invoke(app, ["orient"]).stderr


def test_a_write_queued_on_the_wrong_project_says_where_the_key_works(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    queued = {"session_notes": (202, {"queued": True, "proposal": {"id": 7, "summary": "Session note"}})}
    _serve(monkeypatch, _api(MINE, **queued))
    result = CliRunner().invoke(app, NOTE)
    assert "this key is not on that project" in result.stderr and "-p 211  Gauge coverage" in result.stderr
    assert "Warning" not in CliRunner().invoke(app, ["-p", "42", *NOTE]).stderr
    # On the project after all (it may be a viewer), on none, or an older server: nothing is claimed.
    for api in (_api([*MINE, {"id": 42, "title": "This", "access": "VIEWER"}], **queued), _api([], **queued), _api(MINE, mine=None, **queued)):
        _serve(monkeypatch, api)
        assert "Warning" not in CliRunner().invoke(app, NOTE).stderr


def test_a_refused_write_says_where_the_key_works(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    _serve(monkeypatch, _api(MINE, messages=(403, {"error": "Forbidden", "nextStep": "Ask for access."})))
    result = CliRunner().invoke(app, ["discussion", "post", "--headline", "Short", "--content", "Done."])
    assert result.exit_code != 0 and "-p 211" in result.stderr


def test_a_notifier_that_already_calls_ours_is_left_alone(tmp_path, monkeypatch):
    """Codex Computer Use keeps our shim as its own previous notifier. Going back in front of it made each call the other."""
    from moment_cli import hooks

    config, shim = tmp_path / "config.toml", tmp_path / "bin" / "moment-codex-notify"
    monkeypatch.setattr(hooks, "codex_config_path", lambda: config)
    monkeypatch.setattr(hooks, "codex_shim_path", lambda: shim)
    wrapped = ["/Apps/Client", "turn-ended", "--previous-notify", json.dumps([str(shim)]).replace("/", "\\/")]
    before = f'model = "m"\nnotify = {hooks._toml_array(wrapped)}\n'
    config.write_text(before)
    # The loop an earlier version wrote: our shim chained to the program that calls it.
    shim.parent.mkdir()
    shim.write_text(hooks.render_codex_shim(moment_argv=["moment"], chained=wrapped))
    out = hooks.install_codex(moment_argv=["moment"])
    assert out["status"] == "present" and out["chained"] is None
    assert config.read_text() == before
    assert hooks.read_shim_chained() is None
    assert hooks.codex_status() == "present"
    # A chain to something else survives a second run.
    shim.write_text(hooks.render_codex_shim(moment_argv=["moment"], chained=["/Apps/Other"]))
    assert hooks.install_codex(moment_argv=["moment"])["chained"] == ["/Apps/Other"]


# --- 2026-12-13, the tau run: a thread id is accepted where it is shown ---


def _thread_reads(tmp_path, monkeypatch, argv):
    repo = _env(tmp_path, monkeypatch)
    (repo / ".moment.json").write_text(json.dumps({"apiUrl": "http://localhost:3000", "projectId": 42}))
    seen = _serve(monkeypatch, lambda r: httpx.Response(200, json={"messages": []}))
    result = CliRunner().invoke(app, ["discussion", "read", *argv])
    assert result.exit_code == 0, result.output
    return seen[-1]


def test_discussion_read_takes_thread_as_an_option_name(tmp_path, monkeypatch):
    request = _thread_reads(tmp_path, monkeypatch, ["--thread", "221"])
    assert request.url.path == "/api/v1/agents/projects/42/messages"
    assert request.url.params["discussionId"] == "221"


def test_discussion_read_takes_a_project_then_a_thread(tmp_path, monkeypatch):
    request = _thread_reads(tmp_path, monkeypatch, ["1941", "221"])
    assert request.url.path == "/api/v1/agents/projects/1941/messages"
    assert request.url.params["discussionId"] == "221"


@pytest.mark.parametrize("written", ["#221", "d221"])
def test_discussion_read_takes_the_id_as_a_list_or_a_link_prints_it(tmp_path, monkeypatch, written):
    request = _thread_reads(tmp_path, monkeypatch, [written])
    assert request.url.path == "/api/v1/agents/projects/42/messages"
    assert request.url.params["discussionId"] == "221"


def test_discussion_read_says_what_is_wrong_with_a_thread_id(tmp_path, monkeypatch):
    repo = _env(tmp_path, monkeypatch)
    (repo / ".moment.json").write_text(json.dumps({"apiUrl": "http://localhost:3000", "projectId": 42}))
    _serve(monkeypatch, lambda r: httpx.Response(200, json={"messages": []}))
    result = CliRunner().invoke(app, ["discussion", "read", "--thread", "latest"])
    assert result.exit_code == 2
    assert "not a thread id" in result.output


# --- 2026-12-13, the tau run: four seats guessed a page's slug and got a bare 404 ---

MANIFEST = {"view": "manifest", "pages": [
    {"slug": "plan", "title": "Start here", "flags": {"pinned": True}},
    {"slug": "search-map", "title": "Search map", "flags": {"pinned": False}},
], "hasMore": False}


def _pages(tmp_path, monkeypatch, argv, manifest=MANIFEST):
    repo = _env(tmp_path, monkeypatch)
    (repo / ".moment.json").write_text(json.dumps({"apiUrl": "http://localhost:3000", "projectId": 42}))
    seen = _serve(monkeypatch, lambda r: httpx.Response(200, json=manifest))
    return CliRunner().invoke(app, argv), seen


@pytest.mark.parametrize("argv", [["page", "list"], ["page"], ["project", "page", "list"]])
def test_the_pages_of_a_project_can_be_listed(tmp_path, monkeypatch, argv):
    result, seen = _pages(tmp_path, monkeypatch, argv)
    assert result.exit_code == 0, result.output
    assert seen[-1].method == "GET" and seen[-1].url.path == "/api/v1/agents/projects/42/pages"
    assert "plan" in result.output and "(pinned)" in result.output and "search-map" in result.output
    assert "moment page-read SLUG" in result.output


def test_page_list_names_the_project_first(tmp_path, monkeypatch):
    result, seen = _pages(tmp_path, monkeypatch, ["page", "1942", "list"])
    assert result.exit_code == 0, result.output
    assert seen[-1].url.path == "/api/v1/agents/projects/1942/pages"


def test_a_page_named_without_anything_to_write_points_at_the_reader(tmp_path, monkeypatch):
    result, seen = _pages(tmp_path, monkeypatch, ["page", "notes"])
    assert result.exit_code == 2
    assert "moment page-read notes" in result.output and not seen


def test_a_page_called_list_can_still_be_written(tmp_path, monkeypatch):
    result, seen = _pages(tmp_path, monkeypatch, ["page", "list", "--body", "one"], manifest={"page": {"slug": "list", "version": 1}})
    assert seen[-1].method == "POST" and _body(seen[-1])["slug"] == "list"


def test_a_missing_page_says_which_pages_exist(tmp_path, monkeypatch):
    repo = _env(tmp_path, monkeypatch)
    (repo / ".moment.json").write_text(json.dumps({"apiUrl": "http://localhost:3000", "projectId": 42}))
    _serve(monkeypatch, lambda r: httpx.Response(404, json={
        "error": "Page not found",
        "nextStep": "No page with slug \"brief\" in project 42. Its pages: plan, search-map.",
    }))
    result = CliRunner().invoke(app, ["page-read", "brief"])
    assert result.exit_code == 1
    assert "Its pages: plan, search-map." in result.output


# --- 2026-12-13, the tau run: two sessions of one agent each opened a project for one repository ---

SAME_REPO = {
    "error": "example-lab/tau-study already has a project of yours: #41 \"Is tau useful?\".",
    "code": "project_exists_for_repo",
    "nextStep": "Work in project #41 (orient on it first). If you do want a second project for the same repository, send this again with allowSameRepo: true (`moment project create … --allow-same-repo`).",
    "existing": [{"id": 41, "title": "Is tau useful?"}],
}
CREATE = ["project", "create", "--title", "Is tau useful", "--description", "A long enough description.", "--github", "https://github.com/example-lab/tau-study"]


def test_a_second_project_for_one_repository_is_refused_with_the_first_named(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, lambda r: httpx.Response(409, json=SAME_REPO))
    result = CliRunner().invoke(app, CREATE)
    assert result.exit_code == 1
    assert "#41" in result.output and "--allow-same-repo" in result.output
    assert "allowSameRepo" not in _body(seen[-1])


@pytest.mark.parametrize("command", ["create", "bootstrap"])
def test_the_override_is_sent_only_when_asked_for(tmp_path, monkeypatch, command):
    _env(tmp_path, monkeypatch)
    seen = _serve(monkeypatch, lambda r: httpx.Response(201, json={"success": True, "project": {"id": 7, "title": "Is tau useful"}}))
    argv = ["project", command, *CREATE[2:], "--allow-same-repo"]
    result = CliRunner().invoke(app, argv)
    assert result.exit_code == 0, result.output
    assert _body(seen[-1])["allowSameRepo"] is True


def test_page_read_without_a_slug_says_how_to_list_them(tmp_path, monkeypatch):
    result, seen = _pages(tmp_path, monkeypatch, ["page-read"])
    assert result.exit_code == 2 and not seen
    assert "moment page list" in result.output
