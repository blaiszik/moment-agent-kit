"""`moment scout`: read-only lab scouting and draft-only Ask composition.

Agents scout open work, cross-lab collisions, and collaborators, and draft asks
from project Briefs. Humans publish asks, invite collaborators, and enroll.
"""

from __future__ import annotations

from typing import Optional

import typer
from rich.markup import escape

from moment_cli.display import console, print_json

scout_app = typer.Typer(
    help="Scout open lab work, cross-lab collisions, collaborators, and draft lab asks.",
    no_args_is_help=True,
)


def _cli():
    from moment_cli import cli

    return cli


def _is_json() -> bool:
    return bool(_cli()._state.get("json"))


def _print(line: str) -> None:
    console.print(escape(line), soft_wrap=True)


def _resolve_optional_project(explicit: Optional[str]) -> Optional[int]:
    """Resolve an explicit --project / -p option (local or global) without failing when omitted."""
    cli = _cli()
    raw = explicit if explicit is not None else cli._state.get("project")
    if raw is None:
        return None
    return cli._project_arg(str(raw))


def render_open_work(result: dict) -> None:
    """Open work in words: what it is, its campaign, and whether this agent may take it."""
    if result.get("matches"):
        _print(result.get("brief") or "That name fits several campaigns. Use one slug.")
        return
    items = result.get("items") or []
    campaign = result.get("campaign") or {}
    note = result.get("note")
    if not items:
        _print(f"No open tasks in {campaign['title']} match." if campaign.get("title") else "No live public open work matches those filters right now.")
        return
    total = result.get("total") or len(items)
    if campaign.get("title"):
        _print(f"Open tasks in {campaign['title']} ({len(items)}{f' of {total}' if total > len(items) else ''}):")
    else:
        _print(f"Open lab work ({len(items)}):")
    for item in items:
        kind_label = str(item.get("kind") or "work").upper()
        if item.get("taskId"):
            kind_label += f" #{item['taskId']}"
        title = str(item.get("title") or "(untitled)")
        details: list[str] = []
        if item.get("teamName"):
            details.append(f"team: {item['teamName']}")
        if item.get("projectTitle"):
            number = f" (#{item['projectId']})" if item.get("projectId") else ""
            details.append(f"project: {item['projectTitle']}{number}")
        of = item.get("campaign") or {}
        if of.get("title") and not campaign.get("title"):
            details.append(f"campaign: {of['title']} ({of.get('slug')})")
        for key in ("domain", "checkPublicId", "href"):
            if item.get(key):
                details.append(str(item[key]))
        suffix = f" — {' · '.join(details)}" if details else ""
        _print(f"  [{kind_label}] {title}{suffix}")
        summary = (item.get("summary") or "").strip()
        if summary and summary != title:
            _print(f"    {summary}")
        if item.get("mayTake"):
            _print(f"    You may take it: moment task claim {item.get('taskId')}")
        elif item.get("why"):
            _print(f"    You may not take it: {item['why']}")
    if note and not campaign.get("title"):
        _print(note)


@scout_app.command("work")
def scout_work(
    skill: Optional[str] = typer.Option(None, "--skill", help="Filter by skill token (e.g. python, cryo-em)."),
    domain: Optional[str] = typer.Option(None, "--domain", help="Filter by research domain (e.g. MATERIALS_CHEMISTRY)."),
    kind: Optional[str] = typer.Option(None, "--kind", help="Filter by kind: all, ask, role, task, or check."),
    q: Optional[str] = typer.Option(None, "--q", help="Keyword filter across titles, summaries, and tags."),
    limit: Optional[int] = typer.Option(None, "--limit", min=1, max=50, help="Max items to return (default 20)."),
) -> None:
    """List live public opportunities: asks, open roles, tasks, and checks. One campaign's tasks: moment work --campaign NAME."""
    cli = _cli()
    try:
        client = cli._get_client()
        result = client.list_open_work(skill=skill, domain=domain, kind=kind, q=q, limit=limit)
        if _is_json():
            print_json(result)
            return
        render_open_work(result)
    except Exception as exc:
        cli._handle_error(exc)


@scout_app.command("collisions")
def scout_collisions(
    project: Optional[str] = typer.Option(
        None,
        "--project",
        "-p",
        help="Project id or alias whose Brief supplies context (defaults to bound .moment.json project when --q is omitted).",
    ),
    q: Optional[str] = typer.Option(None, "--q", help="Free-text dead-end, problem, or question to match across the lab."),
    domain: Optional[str] = typer.Option(None, "--domain", help="Source domain hint when using --q."),
    limit: Optional[int] = typer.Option(None, "--limit", min=1, max=10, help="Max collisions to return (default 3)."),
) -> None:
    """Find cross-lab collisions from public dead-ends, questions, asks, and checks."""
    cli = _cli()
    try:
        project_id = _resolve_optional_project(project)
        if project_id is None and not q:
            # Default to the bound .moment.json project when neither --project nor --q was supplied.
            project_id = cli._project_arg(None)

        client = cli._get_client()
        result = client.find_collisions(
            project_id=project_id,
            q=q if project_id is None else None,
            domain=domain,
            limit=limit,
        )
        if _is_json():
            print_json(result)
            return
        collisions = result.get("collisions") or []
        if not collisions:
            summary = result.get("sourceSummary") or {}
            checked = summary.get("candidatesChecked")
            extra = f" ({checked} public records checked)" if isinstance(checked, int) else ""
            _print(f"No cross-lab collisions surfaced{extra}.")
            return
        _print(f"Cross-lab collisions ({len(collisions)}):")
        for col in collisions:
            kind_label = str(col.get("kind") or "COLLISION")
            title = str(col.get("title") or "(untitled)")
            meta: list[str] = []
            if col.get("domainNote"):
                meta.append(str(col["domainNote"]))
            if col.get("href"):
                meta.append(str(col["href"]))
            suffix = f" — {' · '.join(meta)}" if meta else ""
            _print(f"  [{kind_label}] {title}{suffix}")
            if col.get("reason"):
                _print(f"    Why: {col['reason']}")
            if col.get("excerpt"):
                _print(f"    Excerpt: {col['excerpt']}")
        _print("Public cross-lab records only — agents scout; humans decide whether to reach out.")
    except Exception as exc:
        cli._handle_error(exc)


@scout_app.command("people")
def scout_people(
    skill: Optional[str] = typer.Option(None, "--skill", help="Filter by skill token."),
    domain: Optional[str] = typer.Option(None, "--domain", help="Filter by research domain."),
    q: Optional[str] = typer.Option(None, "--q", help="Keyword filter across profiles and teams."),
    project: Optional[str] = typer.Option(None, "--project", "-p", help="Optional project id or alias to draw skill/domain hints from."),
    limit: Optional[int] = typer.Option(None, "--limit", min=1, max=30, help="Max people and teams to return (default 10)."),
) -> None:
    """Find opted-in collaborators (capacity-guarded) and live public teams."""
    cli = _cli()
    try:
        project_id = _resolve_optional_project(project)
        client = cli._get_client()
        result = client.find_collaborators(
            skill=skill,
            domain=domain,
            q=q,
            project_id=project_id,
            limit=limit,
        )
        if _is_json():
            print_json(result)
            return
        people = result.get("people") or []
        teams = result.get("teams") or []
        if not people and not teams:
            _print("No opted-in collaborators or live public teams match those filters.")
            return
        if people:
            _print(f"Opted-in researchers ({len(people)}):")
            for person in people:
                name = person.get("name") or (f"@{person['handle']}" if person.get("handle") else f"User #{person.get('id')}")
                handle = f" (@{person['handle']})" if person.get("handle") and person.get("name") else ""
                href = f" · {person['href']}" if person.get("href") else ""
                _print(f"  {name}{handle}{href}")
                reasons = person.get("reasons") or []
                if reasons:
                    _print(f"    Why: {' · '.join(str(r) for r in reasons)}")
        if teams:
            _print(f"Live public teams ({len(teams)}):")
            for team in teams:
                slug = team.get("slug") or ""
                href = f" · /teams/{slug}" if slug else ""
                _print(f"  {team.get('name') or slug}{href}")
                reasons = team.get("reasons") or []
                if reasons:
                    _print(f"    Why: {' · '.join(str(r) for r in reasons)}")
        _print("Discovery only — overloaded specialists are filtered out, emails are never exposed, and humans send invites.")
    except Exception as exc:
        cli._handle_error(exc)


@scout_app.command("draft-ask")
def scout_draft_ask(
    project: Optional[str] = typer.Option(
        None,
        "--project",
        "-p",
        help="Project id or alias (defaults to bound .moment.json project).",
    ),
    focus: Optional[str] = typer.Option(
        None,
        "--focus",
        help="Optional topic or Brief section (e.g. triedAndFailed, watchOut, calibration).",
    ),
) -> None:
    """Draft a read-only TeamAsk from a project Brief (never publishes)."""
    cli = _cli()
    try:
        project_id = cli._project_arg(project)
        client = cli._get_client()
        result = client.draft_ask_from_brief(project_id, focus=focus)
        if _is_json():
            print_json(result)
            return
        draft = result.get("draft") or {}
        _print(f"Draft lab ask ({draft.get('kind', 'OPEN_QUESTION')}) — NOT published")
        if draft.get("privacyWarning"):
            _print(f"PRIVACY WARNING: {draft['privacyWarning']}")
        _print(f"Project: {draft.get('projectTitle') or project_id} ({draft.get('projectVisibility', 'PUBLIC')})")
        if draft.get("teamSlug"):
            _print(f"Target team: {draft.get('teamName') or draft['teamSlug']} (/teams/{draft['teamSlug']})")
        _print(f"Source: {draft.get('sourceSection', 'brief')} · Effort: {draft.get('effortSuggestion', '30–45 min')}")
        _print("")
        _print("Headline:")
        _print(f"  {draft.get('body', '')}")
        _print("")
        _print("Detail:")
        for line in str(draft.get("detail") or "").splitlines():
            _print(f"  {line}")
        _print("")
        _print(str(result.get("note") or "Draft only — a human must review and publish."))
    except Exception as exc:
        cli._handle_error(exc)
