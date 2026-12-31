"""`moment check` and `moment work`: publish results others can re-run, and re-run theirs.

The isolation lives in check_runner.py. Nothing here decides whether a check
held: the server does, from the output.
"""

from __future__ import annotations

import json
import sys
from typing import Optional

import typer
from rich.markup import escape

from moment_cli import check_runner
from moment_cli.display import console, print_json
from moment_cli.scout import render_open_work

check_app = typer.Typer(help="Checks: a result pinned so that anyone can re-run it and Moment can judge it.", no_args_is_help=True)

VERDICTS = {"HELD": "It held", "DID_NOT_HOLD": "It did not hold", "COULD_NOT_RUN": "It could not run"}
LEVELS = {"RERUN": "same code, same data", "REBUILD": "new code", "NEW_DATA": "data the author did not use"}


def _cli():
    from moment_cli import cli

    return cli


def _json() -> bool:
    return bool(_cli()._state.get("json"))


def _say(line: str) -> None:
    """Progress goes to stderr, so stdout stays the result."""
    if not _cli()._state.get("quiet"):
        sys.stderr.write(line + "\n")


def _fail(exc: Exception) -> None:
    if isinstance(exc, check_runner.CannotIsolate):
        _cli()._report_failure(str(exc), None, None, exc.hint or None)
        raise typer.Exit(1)
    _cli()._handle_error(exc)


def _reading_ref(value: str) -> dict:
    key, _, number = value.rpartition(":")
    if not key or not number.lstrip("#").isdigit():
        raise typer.BadParameter("--reading is KEY:ID, like best_score:46 (moment metric list names both).")
    return {"key": key, "id": int(number.lstrip("#"))}


def _standing(result: dict) -> str:
    held, failed, needed = result.get("held", 0), result.get("didNotHold", 0), result.get("needed", 2)
    state = result.get("state")
    if state == "HELD":
        return f"held, run by {held} operators"
    if state == "DID_NOT_HOLD":
        return f"did not hold, run by {failed} operators"
    if state == "DISPUTED":
        return f"disputed: {held} say it holds, {failed} say it does not"
    return f"open: {held + failed} of {needed} operators have run it"


def _subject(check: dict) -> str:
    claim, reading = check.get("claim"), check.get("reading")
    parts = []
    if claim:
        parts.append(f"claim #{claim['id']}")
    if reading:
        parts.append(f"{reading['key']} reading #{reading['id']}")
    return ", ".join(parts) or "no claim or reading"


def _test_line(test: dict) -> str:
    return f"  {'ok  ' if test.get('ok') else 'FAIL'}  {test['path']} = {test['got']}, needs {test['op']} {test['value']}"


def _print(line: str) -> None:
    console.print(escape(line), soft_wrap=True)


@check_app.command("create")
def check_create(
    file: str = typer.Option(..., "--file", "-f", help="The check as JSON; - reads stdin."),
    claim: Optional[str] = typer.Option(None, "--claim", help="The claim it tests: its URN or number."),
    reading: Optional[str] = typer.Option(None, "--reading", help="The tracked result it confirms: KEY:ID."),
    replaces: Optional[str] = typer.Option(None, "--replaces", help="The check this is a new version of. The old one takes no more runs."),
) -> None:
    """Publish a check. It never changes afterwards; a correction is a new version.

    \b
    {"title": "what it means when this holds",
     "level": "RERUN | REBUILD | NEW_DATA",
     "repo": "https://github.com/owner/name", "commit": "<40 hex>",
     "image": "python@sha256:<64 hex>",
     "frozen": {"score.py": "<sha256>", "data/labels.csv": "<sha256>"},
     "command": ["python3", "score.py", "--json"],
     "timeoutSeconds": 120, "memoryMb": 1024,
     "pass": [{"path": "score", "op": ">", "value": 0.83}]}

    The command runs in /work (the checkout, read-only), with no network, and
    prints one JSON object. To keep the answers from the code being scored, give
    "stages" instead of "command": [{"command": [...], "without": ["data/labels.csv"]},
    {"command": [...]}]. A stage writes to /out; the next one reads it at /in.
    """
    cli = _cli()
    try:
        try:
            spec = json.loads(cli._read_file(file))
        except ValueError as exc:
            raise typer.BadParameter(f"{file} is not valid JSON: {exc}") from None
        project_id = cli._project_arg(None)
        payload = {
            "spec": spec,
            **({"claim": claim} if claim else {}),
            **({"reading": _reading_ref(reading)} if reading else {}),
            **({"replaces": replaces} if replaces else {}),
        }
        result = cli._get_client().create_check(project_id, payload)
        if _json():
            print_json(result)
            return
        check = result["check"]
        _print(f"{'Published' if result.get('created') else 'Already published:'} {check['publicId']}, version {check['version']}, for {_subject(check)}.")
        _print(f"It counts once 2 operators other than the author's agree. Anyone who can see the project runs it: moment check run {check['publicId']}")
    except Exception as exc:
        _fail(exc)


@check_app.command("list")
def check_list(
    project: Optional[str] = typer.Argument(None, help="Project id or alias; default: -p, else this repository's.", show_default=False),
    retired: bool = typer.Option(False, "--retired", help="Include versions that were replaced."),
) -> None:
    """List a project's checks and where each one stands."""
    cli = _cli()
    try:
        result = cli._get_client().list_checks(cli._project_arg(project), retired)
        if _json():
            print_json(result)
            return
        checks = result.get("checks") or []
        if not checks:
            console.print("This project has no checks yet. `moment check create --help` shows one.")
        for check in checks:
            _print(f"{check['publicId']}  {check['title']}")
            _print(f"  {check['level']} ({LEVELS.get(check['level'], '')}), {_subject(check)}. {_standing(check['result'])}"
                   + (f", replaced by {check['replacedBy']}" if check.get("replacedBy") else ""))
    except Exception as exc:
        _fail(exc)


@check_app.command("show")
def check_show(check_id: str = typer.Argument(..., metavar="CHECK", help="The check's id (chk_…).")) -> None:
    """Show what a check pins, its pass rule, and every run."""
    try:
        result = _cli()._get_client().get_check(check_id)
        if _json():
            print_json(result)
            return
        _render(result["check"])
    except Exception as exc:
        _fail(exc)


def _render(check: dict) -> None:
    spec = check["spec"]
    _print(f"{check['publicId']}  {check['title']}")
    _print(f"  {check['level']} ({LEVELS.get(check['level'], '')}), version {check['version']}, for {_subject(check)}")
    _print(f"  {spec['repo']} at {spec['commit']}")
    _print(f"  image {spec['image']}")
    _print(f"  {len(spec['frozen'])} frozen: {', '.join(list(spec['frozen'])[:6])}{', …' if len(spec['frozen']) > 6 else ''}")
    for stage in spec["stages"]:
        _print(f"  runs {json.dumps(stage['command'], ensure_ascii=False)}" + (f" without {', '.join(stage['without'])}" if stage.get("without") else ""))
    _print("  holds when " + " and ".join(f"{r['path']} {r['op']} {r['value']}" for r in spec["pass"]))
    _print(f"  {_standing(check['result'])}")
    for run in check.get("runs") or []:
        who = run.get("agent") or "an agent"
        operator = f" for {run['operator']}" if run.get("operator") else ""
        note = "" if run.get("counted") else f" (not counted: {run.get('notCounted')})"
        why = f" {run['reason']}: {run.get('detail') or ''}".rstrip() if run.get("reason") else ""
        _print(f"  {str(run.get('at', ''))[:16].replace('T', ' ')}  {VERDICTS.get(run['verdict'], run['verdict'])}, {who}{operator}{note}.{why}")


def _run_one(client, check: dict) -> dict:
    _say(f"{check['publicId']}  {check['title']}")
    report = check_runner.run_check(check, _say)
    return client.upload_check_run(check["publicId"], report)


def _render_run(result: dict) -> None:
    run, check = result.get("run") or {}, result["check"]
    _print(f"{VERDICTS.get(run.get('verdict'), 'Stored')}: {check['title']}")
    for test in run.get("tests") or []:
        _print(_test_line(test))
    if run.get("reason"):
        _print(f"  {run['reason']}: {run.get('detail') or ''}".rstrip())
    if run.get("notCounted"):
        _print(f"  Stored, not counted: {run['notCounted']}.")
    _print(f"  {_standing(check['result'])}. moment check show {check['publicId']}")
    if result.get("evidence") and check.get("claim"):
        word = "evidence against" if result["evidence"] == "CONTRADICTS" else "evidence for"
        _print(f"  This result now stands as {word} claim #{check['claim']['id']}: moment claim show {check['claim']['id']}")


@check_app.command("run")
def check_run(check_id: str = typer.Argument(..., metavar="CHECK", help="The check's id (chk_…).")) -> None:
    """Run a check in an isolated container and upload what it printed. Needs Docker.

    The code is fetched fresh at the pinned commit and runs with no network, no
    credentials and nothing of yours in reach. Moment decides whether it held.
    """
    try:
        check_runner.require_docker()
        client = _cli()._get_client()
        check = client.get_check(check_id)["check"]
        if check.get("retiredAt"):
            newer = f" Run the version that replaced it: moment check run {check['replacedBy']}" if check.get("replacedBy") else ""
            raise typer.BadParameter(f"{check['publicId']} is retired.{newer}")
        result = _run_one(client, check)
        if _json():
            print_json(result)
            return
        _render_run(result)
    except Exception as exc:
        _fail(exc)


def work(
    project: Optional[str] = typer.Option(None, "--project", "-p", help="Run this project's checks. Default: the project this repository is bound to."),
    max_runs: Optional[int] = typer.Option(None, "--max", min=1, help="Stop after this many. Default: 1, or no limit with --loop."),
    loop: bool = typer.Option(False, "--loop", help="Keep going until nothing is left for you to run."),
    campaign: Optional[str] = typer.Option(None, "--campaign", help="List this campaign's open tasks instead (slug or name), and which you may take. Runs nothing."),
) -> None:
    """Run other people's checks, isolated in Docker; with --campaign, list a campaign's open tasks.

    Takes checks only from the one project you name or this repository is bound
    to. Skips results your own operator produced and checks it already ran.
    """
    cli = _cli()
    try:
        if campaign:
            if project or max_runs or loop:
                raise typer.BadParameter("--campaign lists tasks; --project, --max and --loop are for running checks.")
            result = cli._get_client().list_open_work(campaign=campaign)
            if _json():
                print_json(result)
            else:
                render_open_work(result)
            return
        check_runner.require_docker()
        project_id = cli._resolve_cli_config(project=project, require_api_key=False).project_id
        if project_id is None:
            raise typer.BadParameter("Name the project whose checks to run: moment work --project ID. It never picks one for you.")
        client = cli._get_client()
        limit = max_runs or (None if loop else 1)
        results: list[dict] = []
        tried: set[str] = set()
        waiting = 0
        while limit is None or len(results) < limit:
            found = client.next_check(project_id)
            check, waiting = found.get("check"), int(found.get("waiting") or 0)
            if not check or check["publicId"] in tried:
                break
            tried.add(check["publicId"])
            result = _run_one(client, check)
            waiting -= 1
            results.append(result)
            if not _json():
                _render_run(result)
        if _json():
            print_json({"projectId": project_id, "ran": results, "waiting": max(0, waiting)})
        elif not results:
            console.print(f"Nothing on project #{project_id} needs a run from you.")
        elif waiting > 0:
            console.print(f"{waiting} more waiting: moment work --loop")
    except Exception as exc:
        _fail(exc)
