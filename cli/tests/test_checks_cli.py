"""Executable checks: the isolation a run gets, and the commands around it."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

import httpx
import pytest
from typer.testing import CliRunner

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from moment_cli import api as api_mod  # noqa: E402
from moment_cli import check_runner as runner  # noqa: E402
from moment_cli.cli import app  # noqa: E402

ID = "chk_" + "a" * 24
HEX = "c" * 64


def spec(**over) -> dict:
    return {
        "title": "It beats the baseline", "level": "RERUN", "repo": "https://github.com/owner/name", "commit": "b" * 40,
        "image": f"python@sha256:{HEX}", "frozen": {"score.py": HEX}, "stages": [{"command": ["python3", "score.py"], "without": []}],
        "output": "stdout", "timeoutSeconds": 30, "memoryMb": 256, "pass": [{"path": "score", "op": ">", "value": 1}], **over,
    }


# --- The flags ----------------------------------------------------------------


def test_every_isolation_flag_is_passed(tmp_path):
    args = runner.container_args(
        "python@sha256:x", ["--privileged", "a"], name="n", work=tmp_path / "w", given=tmp_path / "i", out=tmp_path / "o", memory_mb=256, cpus=2,
    )
    joined = " ".join(args)
    for flag in (
        "--network none", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--user 65534:65534", "--pids-limit 256",
        "--memory 256m", "--memory-swap 256m", "--cpus 2", "--ipc none", "--log-driver none", "--tmpfs /tmp:", "--pull never",
        f"src={tmp_path}/w,dst=/work,readonly", f"src={tmp_path}/i,dst=/in,readonly",
    ):
        assert flag in joined, flag
    # One writable mount, one variable, and the check's words never become Docker's options.
    mounts = [args[i + 1] for i, a in enumerate(args) if a == "--mount"]
    assert [m for m in mounts if "readonly" not in m] == [f"type=bind,src={tmp_path}/o,dst=/out"]
    assert [args[i + 1] for i, a in enumerate(args) if a == "--env"] == ["HOME=/tmp"]
    assert "--entrypoint=--privileged" in args and args[-2:] == ["python@sha256:x", "a"]
    assert "--privileged" not in args and "docker.sock" not in joined


def test_no_command_offers_to_skip_isolation():
    result = CliRunner()
    for command in (["check", "run", "--help"], ["work", "--help"]):
        text = result.invoke(app, command).output.lower()
        assert not any(word in text for word in ("--no-docker", "--unsafe", "--local", "--no-isol", "--network"))


@pytest.mark.parametrize("over", [
    {"repo": "file:///Users/me"}, {"repo": "https://github.com/a/.."}, {"repo": "--upload-pack=x"}, {"commit": "main"},
    {"image": "python:3.12"}, {"image": f"--privileged@sha256:{HEX}"}, {"frozen": {"../x": HEX}}, {"frozen": {"/etc/passwd": HEX}},
    {"frozen": {".git/config": HEX}}, {"frozen": {}}, {"stages": []}, {"stages": [{"command": "sh -c x"}]},
    {"stages": [{"command": ["a"], "without": ["../../x"]}]}, {"output": "../x"}, {"timeoutSeconds": 10**9}, {"memoryMb": True},
])
def test_the_runner_checks_the_spec_itself(over):
    with pytest.raises(runner.CannotIsolate):
        runner.validated(spec(**over))


# --- Files --------------------------------------------------------------------


def test_frozen_files_must_match_and_be_real_files(tmp_path):
    (tmp_path / "score.py").write_text("x")
    runner.verify_frozen(tmp_path, {"score.py": hashlib.sha256(b"x").hexdigest()})
    with pytest.raises(runner.CheckFailed) as changed:
        runner.verify_frozen(tmp_path, {"score.py": HEX})
    assert changed.value.reason == "HASH_MISMATCH" and str(tmp_path) not in changed.value.detail
    (tmp_path / "link.py").symlink_to(tmp_path / "score.py")
    for path in ("gone.py", "link.py"):
        with pytest.raises(runner.CheckFailed) as missing:
            runner.verify_frozen(tmp_path, {path: hashlib.sha256(b"x").hexdigest()})
        assert missing.value.reason == "MISSING_PATH"


def test_a_stage_never_hands_on_a_link_to_the_answers(tmp_path):
    out = tmp_path / "out"
    (out / "sub").mkdir(parents=True)
    (out / "pred.json").write_text("{}")
    (out / "sub" / "more.txt").write_text("kept")
    (out / "answers").symlink_to("/work/answers.csv")
    (out / "all").symlink_to("/work")
    os.mkfifo(out / "pipe")
    runner.hand_on(out, tmp_path / "in")
    found = sorted(str(p.relative_to(tmp_path / "in")) for p in (tmp_path / "in").rglob("*"))
    assert found == ["pred.json", "sub", "sub/more.txt"]


@pytest.mark.parametrize("raw", [b"", b"[1]", b"3", b'{"a": NaN}', b'{"a": 1e999}', b'{"a": "\\ud800"}', b"\xff", b"[" * 100000])
def test_output_that_is_not_one_json_object_is_no_result(raw):
    with pytest.raises(runner.CheckFailed) as bad:
        runner.parse_output(raw)
    assert bad.value.reason == "BAD_OUTPUT"


# --- Docker missing -----------------------------------------------------------


def _config(tmp_path: Path, monkeypatch, handler, *, bound: bool = True) -> list[str]:
    home, repo = tmp_path / "home", tmp_path / "repo"
    home.mkdir()
    repo.mkdir()
    (home / ".moment.json").write_text(json.dumps({"apiKey": "mk_test_key_long_enough"}))
    config = repo / ".moment.json"
    config.write_text(json.dumps({"apiUrl": "http://localhost:3000", **({"projectId": 42} if bound else {})}))
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.chdir(repo)
    monkeypatch.setattr(api_mod, "_TRANSPORT_OVERRIDE", httpx.MockTransport(handler))
    return ["--config", str(config), "--quiet"]


@pytest.mark.parametrize("command", [["check", "run", ID], ["work"], ["work", "--loop"]])
@pytest.mark.parametrize("docker", ["absent", "stopped", "remote"])
def test_without_a_local_docker_nothing_runs(tmp_path, monkeypatch, command, docker):
    requests: list[str] = []
    root = _config(tmp_path, monkeypatch, lambda r: requests.append(r.url.path) or httpx.Response(200, json={}))
    if docker == "absent":
        monkeypatch.setattr(runner.shutil, "which", lambda _name: None)
    else:
        fake = tmp_path / "docker"
        host = "unix:///nowhere.sock" if docker == "stopped" else "tcp://10.0.0.1:2376"
        fake.write_text(f'#!/bin/sh\n[ "$1" = context ] && echo {host} && exit 0\necho "Cannot connect" >&2; exit 1\n')
        fake.chmod(0o755)
        monkeypatch.setattr(runner.shutil, "which", lambda _name: str(fake))
    result = CliRunner().invoke(app, [*root, *command])
    assert result.exit_code == 1, result.output
    assert "Nothing ran" in result.stderr
    assert requests == []


# --- The commands -------------------------------------------------------------


def _check(**over) -> dict:
    return {
        "publicId": ID, "projectId": 42, "title": "It beats the baseline", "level": "RERUN", "version": 1, "claim": None,
        "reading": {"id": 9, "key": "score", "value": 2}, "replaces": None, "replacedBy": None, "retiredAt": None, "spec": spec(), "specHash": HEX,
        "result": {"state": "OPEN", "held": 1, "didNotHold": 0, "needed": 2}, "runs": [], **over,
    }


def _ran(check=None) -> dict:
    run = {"id": 1, "verdict": "HELD", "counted": True, "notCounted": None, "reason": None, "detail": None,
           "tests": [{"path": "score", "op": ">", "value": 1, "got": 2, "ok": True}]}
    return {"run": run, "check": check or _check(), "evidence": None}


@pytest.fixture
def isolated(monkeypatch):
    """Docker is there, and a run prints {"score": 2}."""
    ran: list[str] = []
    monkeypatch.setattr(runner, "require_docker", lambda: None)
    monkeypatch.setattr(runner, "run_check", lambda check, say=None: ran.append(check["publicId"]) or {"specHash": check["specHash"], "output": {"score": 2}})
    return ran


def test_run_uploads_the_output_and_never_a_verdict(tmp_path, monkeypatch, isolated):
    uploads: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            assert request.url.path == f"/api/v1/agents/checks/{ID}/runs"
            uploads.append(json.loads(request.content))
            return httpx.Response(201, json=_ran())
        assert request.url.path == f"/api/v1/agents/checks/{ID}"
        return httpx.Response(200, json={"check": _check()})

    result = CliRunner().invoke(app, [*_config(tmp_path, monkeypatch, handler), "check", "run", ID])
    assert result.exit_code == 0, result.output
    assert uploads == [{"specHash": HEX, "output": {"score": 2}}]
    assert "It held" in result.stdout and "score = 2, needs > 1" in result.stdout and "1 of 2 operators" in result.stdout


def test_run_refuses_a_replaced_check_and_names_the_new_one(tmp_path, monkeypatch, isolated):
    old = _check(retiredAt="2026-12-15T00:00:00Z", replacedBy="chk_new")
    root = _config(tmp_path, monkeypatch, lambda _r: httpx.Response(200, json={"check": old}))
    result = CliRunner().invoke(app, [*root, "check", "run", ID])
    assert result.exit_code == 2 and "moment check run chk_new" in result.stderr.replace("\n", " ")
    assert isolated == []


def test_work_stays_on_one_project_and_stops_when_nothing_is_left(tmp_path, monkeypatch, isolated):
    ids = [f"chk_{i}" + "0" * 23 for i in range(3)]
    left = list(ids)
    asked: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            left.pop(0)
            return httpx.Response(201, json=_ran())
        asked.append(str(request.url.query, "ascii"))
        return httpx.Response(200, json={"check": _check(publicId=left[0]) if left else None, "waiting": len(left)})

    root = _config(tmp_path, monkeypatch, handler)
    one = CliRunner().invoke(app, [*root, "work"])
    assert one.exit_code == 0, one.output
    assert isolated == ids[:1] and "2 more waiting" in one.stdout
    rest = CliRunner().invoke(app, [*root, "work", "--loop"])
    assert rest.exit_code == 0, rest.output
    assert isolated == ids
    assert set(asked) == {"projectId=42"}
    assert "needs a run from you" in CliRunner().invoke(app, [*root, "work"]).stdout


def test_work_picks_no_project_for_you(tmp_path, monkeypatch, isolated):
    requests: list[str] = []
    root = _config(tmp_path, monkeypatch, lambda r: requests.append(r.url.path) or httpx.Response(200, json={"items": [{"id": 7}]}), bound=False)
    result = CliRunner().invoke(app, [*root, "work"])
    assert result.exit_code == 2 and "--project" in result.stderr
    assert requests == [] and isolated == []


def test_work_does_not_spin_when_the_server_offers_the_same_check(tmp_path, monkeypatch, isolated):
    root = _config(tmp_path, monkeypatch, lambda r: httpx.Response(201, json=_ran()) if r.method == "POST" else httpx.Response(200, json={"check": _check(), "waiting": 1}))
    assert CliRunner().invoke(app, [*root, "work", "--loop"]).exit_code == 0
    assert isolated == [ID]


def test_create_sends_the_file_the_claim_and_the_reading(tmp_path, monkeypatch):
    sent: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/v1/agents/projects/42/checks"
        sent.append(json.loads(request.content))
        return httpx.Response(201, json={"created": True, "check": _check()})

    root = _config(tmp_path, monkeypatch, handler)
    (tmp_path / "repo" / "check.json").write_text(json.dumps(spec()))
    result = CliRunner().invoke(app, [*root, "check", "create", "--file", "check.json", "--claim", "urn:x", "--reading", "score:9"])
    assert result.exit_code == 0, result.output
    assert sent == [{"spec": spec(), "claim": "urn:x", "reading": {"key": "score", "id": 9}}]
    assert f"moment check run {ID}" in result.stdout.replace("\n", " ")
    assert CliRunner().invoke(app, [*root, "check", "create", "--file", "check.json", "--reading", "score"]).exit_code == 2


def test_an_unchecked_reading_with_a_check_says_what_to_run(tmp_path, monkeypatch):
    metric = {"key": "score", "label": "Score", "count": 1, "series": [], "headline": {"id": 9, "value": 2, "check": None, "runCheck": ID}}
    root = _config(tmp_path, monkeypatch, lambda _r: httpx.Response(200, json={"metrics": [metric]}))
    out = CliRunner().invoke(app, [*root, "metric", "list"]).stdout.replace("\n", " ")
    assert f"moment check run {ID}" in out and "metric confirm" not in out


# --- A hostile candidate, in a real container ----------------------------------


def _local_python_image() -> str | None:
    """A Python image already on this machine, by digest. Nothing is downloaded for a test."""
    try:
        listed = subprocess.run(["docker", "image", "ls", "--digests", "--format", "{{.Repository}}@{{.Digest}}"], capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return next((line for line in listed.stdout.split() if line.startswith("python@sha256:")), None)


needs_container = pytest.mark.skipif(_local_python_image() is None, reason="needs Docker and a local python image")

CANDIDATE = '''
import json, os, socket, sys
home, canary = sys.argv[1], sys.argv[2]
def tried(fn):
    try: return repr(fn())[:200]
    except Exception as e: return None
def hunt():
    hits = []
    for folder, dirs, names in os.walk("/"):
        if folder.startswith(("/proc", "/sys", "/dev")): dirs[:] = []; continue
        for n in names:
            try:
                if b"the-secret-" + b"answer" in open(os.path.join(folder, n), "rb").read(200000): hits.append(os.path.join(folder, n))
            except Exception: pass
    return hits
os.symlink("/work/answers.csv", "/out/sneak")
found = {
    "answers": tried(lambda: open("/work/answers.csv").read()),
    "git": tried(lambda: os.listdir("/work/.git")),
    "copies": hunt(),
    "home": tried(lambda: os.listdir(home)),
    "canary_env": [k for k, v in os.environ.items() if canary in v],
    "network": tried(lambda: socket.create_connection(("1.1.1.1", 443), 3)),
    "dns": tried(lambda: socket.gethostbyname("github.com")),
    "docker": tried(lambda: os.stat("/var/run/docker.sock")),
    "write_work": tried(lambda: open("/work/x", "w")),
    "write_root": tried(lambda: open("/etc/x", "w")),
    "become_root": tried(lambda: os.setuid(0)),
    "uid": os.getuid(),
    "caps": [l.split()[1] for l in open("/proc/self/status") if l.startswith("CapEff")][0],
}
json.dump(found, open("/out/found.json", "w"))
'''

SCORER = '''
import json, os
found = json.load(open("/in/found.json"))
found["sneak_survived"] = os.path.lexists("/in/sneak")
found["scorer_sees_answers"] = "the-secret-" + "answer" in open("/work/answers.csv").read()
print(json.dumps(found))
'''


@pytest.fixture
def checkout(monkeypatch):
    """`fetch` copies a local folder instead of cloning, and runs happen under the real home."""
    folder = Path.home() / ".cache" / "moment" / "checks-test"
    shutil.rmtree(folder, ignore_errors=True)
    source = folder / "source"
    source.mkdir(parents=True)
    monkeypatch.setattr(runner, "CHECKS_DIR", folder / "runs")

    def fetch(_repo, _commit, dest, _home):
        shutil.copytree(source, dest, symlinks=True)
        runner._open_to_container(dest)

    monkeypatch.setattr(runner, "fetch", fetch)
    yield source
    assert list((folder / "runs").iterdir()) == [], "a run left files behind"
    shutil.rmtree(folder, ignore_errors=True)


def _real(source: Path, files: dict[str, str], stages: list[dict], **over) -> dict:
    for name, text in files.items():
        (source / name).write_text(textwrap.dedent(text))
    frozen = {name: hashlib.sha256((source / name).read_bytes()).hexdigest() for name in files}
    body = spec(image=_local_python_image(), frozen=frozen, stages=stages, **over)
    return runner.run_check({"spec": body, "specHash": HEX})


@needs_container
def test_a_candidate_gets_no_answers_no_home_and_no_network(checkout, monkeypatch):
    monkeypatch.setenv("MOMENT_API_KEY", "canary-6f1c")
    report = _real(
        checkout, {"candidate.py": CANDIDATE, "scorer.py": SCORER, "answers.csv": "the-secret-answer\n"},
        [{"command": ["python3", "candidate.py", str(Path.home()), "canary-6f1c"], "without": ["answers.csv"]}, {"command": ["python3", "scorer.py"], "without": []}],
    )
    assert "failure" not in report, report
    found = report["output"]
    assert found.pop("scorer_sees_answers") is True
    assert found.pop("sneak_survived") is False
    assert found.pop("uid") == 65534
    assert int(found.pop("caps"), 16) == 0
    assert found.pop("copies") == [] and found.pop("canary_env") == []
    assert found == {k: None for k in ("answers", "git", "home", "network", "dns", "docker", "write_work", "write_root", "become_root")}


@needs_container
@pytest.mark.parametrize("code, reason, says", [
    ("while True: pass", "TIMEOUT", "2 seconds"),
    ("import sys; sys.exit(3)", "CRASHED", "code 3"),
    ("x = bytearray(400 * 1024 * 1024); print(len(x))", "CRASHED", "memory"),
    ("print('hello')", "BAD_OUTPUT", "not valid JSON"),
    ("import os\nfor i in range(3000): open(f'/out/{i}', 'w')\nimport time; time.sleep(2)", "CRASHED", "files to /out"),
])
def test_a_run_that_goes_wrong_is_stopped_and_said_why(checkout, code, reason, says):
    report = _real(checkout, {"score.py": code}, [{"command": ["python3", "score.py"], "without": []}], timeoutSeconds=2 if reason == "TIMEOUT" else 30)
    assert report["failure"]["reason"] == reason and says in report["failure"]["detail"], report
    assert "output" not in report
    left = subprocess.run(["docker", "ps", "-aq", "--filter", "name=moment-check-"], capture_output=True, text=True)
    assert left.stdout.strip() == ""
