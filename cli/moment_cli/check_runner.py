"""Run one executable check in isolation, and report what it printed.

The code being run was written by a stranger. It runs in a container with no
network, no write access except one output directory, no credentials, no
environment of yours and no home directory. There is no way to run a check
without the container: no Docker, no run.

What happens, in order: fetch the repository fresh at the pinned commit, compare
the frozen files with their pinned hashes, then run each stage against a
read-only copy. Nothing here decides whether the check held. The server applies
the pass rule to the output this returns.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import signal
import stat
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterator, Optional

#: Under the home directory because Docker on a Mac shares only that with its VM.
CHECKS_DIR = Path.home() / ".cache" / "moment" / "checks"

MB = 1024 * 1024
OUT_LIMIT = 64 * MB  # everything a stage may leave in /out
OUT_FILES = 2000
CHECKOUT_LIMIT = 2048 * MB
FETCH_SECONDS = 600
PULL_SECONDS = 1800
MOUNT_SECONDS = 20
TMP_MB = 512
OUTPUT_BYTES = 256 * 1024  # the server's own limit is smaller, and it is the one that judges
KEPT_STREAM = 256 * 1024
STDOUT_CHARS = 8000  # what is uploaded for people to read

REPO = re.compile(r"https://github\.com/[A-Za-z0-9][A-Za-z0-9-]*/(?!\.{1,2}$)[A-Za-z0-9_.-]+")
COMMIT = re.compile(r"[0-9a-f]{40}")
IMAGE = re.compile(r"[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}")
SHA256 = re.compile(r"[0-9a-f]{64}")
OUTPUT_NAME = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}")


class CannotIsolate(Exception):
    """This machine cannot run a check safely. Nothing ran and nothing is uploaded."""

    def __init__(self, message: str, hint: str = ""):
        super().__init__(message)
        self.hint = hint


class CheckFailed(Exception):
    """The check could not produce a result. Uploaded as COULD_NOT_RUN, so it names no local path."""

    def __init__(self, reason: str, detail: str):
        super().__init__(detail)
        self.reason = reason
        self.detail = detail


@dataclass(frozen=True)
class Docker:
    program: str
    host: str
    config_dir: str
    cpus: int
    memory_mb: int

    def run(self, *args: str, timeout: Optional[float] = 60) -> subprocess.CompletedProcess:
        return subprocess.run(
            [self.program, "--host", self.host, *args],
            env=self.env(), stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace", timeout=timeout,
        )

    def env(self) -> dict[str, str]:
        # An empty config: no saved registry logins (a check must not reach your
        # private images) and no proxy settings copied into the container.
        return {"PATH": os.environ.get("PATH", os.defpath), "DOCKER_CONFIG": self.config_dir}


NEEDS_DOCKER = "Checks run only inside a container, and Docker is not available here. Nothing ran."


def find_docker(config_dir: str) -> Docker:
    """The local Docker, or CannotIsolate. A remote one is refused: it cannot see the checkout."""
    program = shutil.which("docker")
    start = "Start Docker (or colima start), then run this again."
    if not program:
        raise CannotIsolate(NEEDS_DOCKER, "Install Docker, then run this again.")
    try:
        context = subprocess.run(
            [program, "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30,
        )
        host = context.stdout.strip()
        if context.returncode != 0 or not host:
            raise CannotIsolate(NEEDS_DOCKER, start)
        if not host.startswith(("unix://", "npipe://")):
            raise CannotIsolate("Docker here points at another machine, which cannot see the files a check needs. Nothing ran.", "Switch to a local Docker context, then run this again.")
        docker = Docker(program, host, config_dir, 1, 0)
        info = docker.run("info", "--format", "{{.OSType}} {{.NCPU}} {{.MemTotal}}")
        kind, cpus, memory = info.stdout.split()
        if info.returncode != 0 or kind != "linux" or int(memory) <= 0:
            raise ValueError(kind)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        raise CannotIsolate(NEEDS_DOCKER, start) from None
    return Docker(program, host, config_dir, max(1, min(2, int(cpus))), int(memory) // MB)


# --- The spec, checked again here: this half protects the machine it runs on ---


def safe_path(path: object) -> str:
    if (
        not isinstance(path, str) or not path or path.startswith("/") or "\\" in path
        or any(ord(c) < 32 or ord(c) == 127 for c in path)
        or any(part in ("", ".", "..") or part.lower() == ".git" for part in path.split("/"))
    ):
        raise CannotIsolate(f"This check names a path outside its repository ({path!r}). Nothing ran.")
    return path


def _argv(command: object) -> list[str]:
    if not isinstance(command, list) or not command or not all(isinstance(a, str) and "\0" not in a for a in command) or not command[0].strip():
        raise CannotIsolate("This check's command is not a list of words. Nothing ran.")
    return command


def validated(spec: Any) -> dict:
    """The fields the runner uses, each in the one shape it accepts."""
    if not isinstance(spec, dict):
        raise CannotIsolate("The server sent no check to run.")

    def match(name: str, pattern: re.Pattern[str]) -> str:
        value = spec.get(name)
        if not isinstance(value, str) or not pattern.fullmatch(value):
            raise CannotIsolate(f"This check's {name} is not one the runner accepts ({value!r}). Nothing ran.")
        return value

    def number(name: str, low: int, high: int) -> int:
        value = spec.get(name)
        if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
            raise CannotIsolate(f"This check's {name} is out of range ({value!r}). Nothing ran.")
        return value

    frozen = spec.get("frozen")
    stages = spec.get("stages")
    if not isinstance(frozen, dict) or not frozen or not isinstance(stages, list) or not 1 <= len(stages) <= 5 or not all(isinstance(s, dict) for s in stages):
        raise CannotIsolate("This check has no frozen files or no command. Nothing ran.")
    for path, digest in frozen.items():
        safe_path(path)
        if not isinstance(digest, str) or not SHA256.fullmatch(digest):
            raise CannotIsolate(f"This check's hash for {path} is not a sha256. Nothing ran.")
    return {
        "repo": match("repo", REPO),
        "commit": match("commit", COMMIT),
        "image": match("image", IMAGE),
        "output": match("output", OUTPUT_NAME),
        "frozen": dict(frozen),
        "stages": [{"command": _argv(s.get("command")), "without": [safe_path(p) for p in s.get("without") or []]} for s in stages],
        "timeoutSeconds": number("timeoutSeconds", 1, 3600),
        "memoryMb": number("memoryMb", 64, 16384),
    }


# --- The checkout -------------------------------------------------------------


def _tree_size(root: Path, max_files: Optional[int] = None) -> int:
    total = files = 0
    for folder, dirs, names in os.walk(root):
        files += len(names) + len(dirs)
        if max_files is not None and files > max_files:
            return OUT_LIMIT + 1
        for name in names:
            try:
                total += os.lstat(os.path.join(folder, name)).st_size
            except OSError:
                pass
    return total


def fetch(repo: str, commit: str, dest: Path, home: Path) -> None:
    """A fresh copy of one commit of a public repository, without its .git.

    No credentials, so a check can never read your private repositories. No
    hooks, submodules, LFS or any of your git configuration.
    """
    git = shutil.which("git")
    if not git:
        raise CannotIsolate("Checks need git to fetch the pinned commit, and it is not installed. Nothing ran.")
    env = {k: os.environ[k] for k in ("PATH", "HTTPS_PROXY", "https_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR") if k in os.environ}
    env.update({
        "HOME": str(home), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull,
        "GIT_TERMINAL_PROMPT": "0", "GIT_ASKPASS": "", "SSH_ASKPASS": "", "GIT_LFS_SKIP_SMUDGE": "1", "LC_ALL": "C",
    })
    options = [
        "-c", "credential.helper=", "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false", "-c", "core.autocrlf=false",
        "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "submodule.recurse=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
    ]
    failed = CheckFailed("FETCH_FAILED", f"Could not fetch {commit[:12]} from {repo}. The repository must be public and still hold that commit.")
    deadline = time.monotonic() + FETCH_SECONDS

    def step(*args: str) -> str:
        with tempfile.TemporaryFile() as out:
            process = subprocess.Popen([git, *options, "-C", str(dest), *args], env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.DEVNULL)
            try:
                while process.poll() is None:
                    if time.monotonic() > deadline:
                        raise CheckFailed("FETCH_FAILED", f"Fetching {repo} took longer than {FETCH_SECONDS // 60} minutes.")
                    if _tree_size(dest) > CHECKOUT_LIMIT:
                        raise CheckFailed("FETCH_FAILED", f"The repository is larger than {CHECKOUT_LIMIT // MB} MB.")
                    time.sleep(0.1)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
            if process.returncode != 0:
                raise failed
            out.seek(0)
            return out.read(4096).decode("utf-8", "replace").strip()

    dest.mkdir()
    step("init", "--quiet", "--template=")
    step("fetch", "--quiet", "--depth", "1", "--no-tags", "--no-recurse-submodules", repo, commit)
    step("checkout", "--quiet", "--detach", "FETCH_HEAD")
    if step("rev-parse", "HEAD") != commit:
        raise failed
    # The objects hold every file, the answers included.
    shutil.rmtree(dest / ".git")
    _open_to_container(dest)


def _open_to_container(root: Path) -> None:
    """The container's user is nobody: files readable, folders listable, links left alone."""
    for folder, _dirs, names in os.walk(root):
        os.chmod(folder, 0o755)
        for name in names:
            path = os.path.join(folder, name)
            mode = os.lstat(path).st_mode
            if stat.S_ISREG(mode):
                os.chmod(path, 0o755 if mode & 0o100 else 0o644)


def _inside(root: Path, path: str) -> Path:
    """A path in the checkout with no symbolic link on the way, or CheckFailed."""
    at = root
    for part in path.split("/"):
        at = at / part
        try:
            mode = os.lstat(at).st_mode
        except OSError:
            raise CheckFailed("MISSING_PATH", f"{path} is not in the repository at that commit.") from None
        if stat.S_ISLNK(mode):
            raise CheckFailed("MISSING_PATH", f"{path} is, or goes through, a symbolic link.")
    return at


def verify_frozen(root: Path, frozen: dict[str, str]) -> None:
    for path, expected in frozen.items():
        target = _inside(root, path)
        if not target.is_file():
            raise CheckFailed("MISSING_PATH", f"{path} is not a file.")
        digest = hashlib.sha256()
        with open(target, "rb") as handle:
            for block in iter(lambda: handle.read(MB), b""):
                digest.update(block)
        if digest.hexdigest() != expected:
            raise CheckFailed("HASH_MISMATCH", f"{path} is not the frozen file: expected sha256 {expected[:12]}…, got {digest.hexdigest()[:12]}….")


def without_paths(root: Path, paths: list[str], dest: Path) -> Path:
    """A copy of the checkout with these paths gone; the checkout itself when there are none."""
    if not paths:
        return root
    shutil.copytree(root, dest, symlinks=True)
    for path in paths:
        target = _inside(dest, path)
        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()
    return dest


# --- The container ------------------------------------------------------------


def container_args(image: str, command: list[str], *, name: str, work: Path, given: Path, out: Path, memory_mb: int, cpus: int) -> list[str]:
    """Arguments for `docker create`. Every line here is part of the isolation; none is optional."""
    for path in (work, given, out):
        if "," in str(path):
            raise CannotIsolate("Your home directory's path has a comma in it, which Docker cannot mount. Nothing ran.")
    return [
        "create", "--name", name, "--pull", "never",
        "--network", "none",
        "--read-only",
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--user", "65534:65534",
        "--pids-limit", "256",
        "--memory", f"{memory_mb}m", "--memory-swap", f"{memory_mb}m",
        "--cpus", str(cpus),
        "--ipc", "none",
        "--ulimit", "core=0", "--ulimit", "nofile=1024:1024", "--ulimit", f"fsize={OUT_LIMIT}",
        "--log-driver", "none",
        "--no-healthcheck",
        "--tmpfs", f"/tmp:rw,nosuid,nodev,size={TMP_MB}m,mode=1777",
        "--mount", f"type=bind,src={work},dst=/work,readonly",
        "--mount", f"type=bind,src={given},dst=/in,readonly",
        "--mount", f"type=bind,src={out},dst=/out",
        "--workdir", "/work",
        "--env", "HOME=/tmp",
        f"--entrypoint={command[0]}",
        image, *command[1:],
    ]


def ensure_image(docker: Docker, image: str, say: Callable[[str], None]) -> str:
    """Pull by digest when it is not here yet. Returns the id of the image that will run."""
    def inspect() -> Optional[dict]:
        found = docker.run("image", "inspect", "--format", "{{json .}}", image)
        return json.loads(found.stdout) if found.returncode == 0 else None

    try:
        facts = inspect()
        if facts is None:
            say(f"Downloading the container image {image.split('@')[0]}.")
            if docker.run("pull", "--quiet", image, timeout=PULL_SECONDS).returncode != 0:
                raise CheckFailed("IMAGE_UNAVAILABLE", f"Could not download {image}. It must be public and built for this machine's processor.")
            facts = inspect()
    except (subprocess.TimeoutExpired, ValueError):
        facts = None
    if not isinstance(facts, dict) or not facts.get("Id"):
        raise CheckFailed("IMAGE_UNAVAILABLE", f"Could not download or read {image}.")
    # A declared volume would be a second, unlimited place to write.
    if (facts.get("Config") or {}).get("Volumes"):
        raise CheckFailed("IMAGE_UNAVAILABLE", "The image declares a volume, which would let the code write outside /out. Use an image without one.")
    return "sha256:" + str(facts["Id"]).removeprefix("sha256:")


class _Stream(threading.Thread):
    """Keep the first part of a stream and throw the rest away, so a flood costs nothing."""

    def __init__(self, pipe):
        super().__init__(daemon=True)
        self.pipe, self.kept, self.cut = pipe, bytearray(), False
        self.start()

    def run(self) -> None:
        for block in iter(lambda: self.pipe.read1(65536), b""):
            room = KEPT_STREAM - len(self.kept)
            self.kept += block[:room]
            self.cut = self.cut or len(block) > room

    def text(self) -> str:
        return bytes(self.kept).decode("utf-8", "replace")


def run_stage(docker: Docker, args: list[str], name: str, out: Path, deadline: float, limit_seconds: int, memory_mb: int) -> _Stream:
    """Create, start and watch one container; always remove it. Returns what it printed."""
    try:
        created = docker.run(*args)
        # On a Mac the VM can take a moment to see a folder that was just made.
        seen_by = time.monotonic() + MOUNT_SECONDS
        while created.returncode != 0 and "bind source path does not exist" in created.stderr and time.monotonic() < seen_by:
            time.sleep(0.5)
            created = docker.run(*args)
        if created.returncode != 0:
            # Docker refused before any code ran: this machine's problem, not the check's.
            raise CannotIsolate(f"Docker would not create the container: {created.stderr.strip()[:300]}", "Nothing ran. Docker must be able to mount ~/.cache/moment.")
        process = subprocess.Popen(
            [docker.program, "--host", docker.host, "start", "--attach", name],
            env=docker.env(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        stdout, stderr = _Stream(process.stdout), _Stream(process.stderr)
        stopped: Optional[CheckFailed] = None
        try:
            while process.poll() is None:
                if time.monotonic() > deadline:
                    stopped = CheckFailed("TIMEOUT", f"It ran longer than its limit of {limit_seconds} seconds.")
                elif _tree_size(out, OUT_FILES) > OUT_LIMIT:
                    stopped = CheckFailed("CRASHED", f"It wrote more than {OUT_LIMIT // MB} MB or {OUT_FILES} files to /out.")
                if stopped:
                    break
                time.sleep(0.1)
            if stopped:
                docker.run("kill", name)
                raise stopped
            for stream in (stdout, stderr):
                stream.join(10)
            state = json.loads(docker.run("inspect", "--format", "{{json .State}}", name).stdout)
            if str(state.get("StartedAt", "0001")).startswith("0001"):
                # It never started. Docker's message may name local paths, so it is shown here and never uploaded.
                error = str(state.get("Error") or stderr.text())
                if "exec:" in error or "executable file" in error:
                    raise CheckFailed("CRASHED", "The program the check names is not in its image.")
                raise CannotIsolate(f"Docker would not start the container: {error.strip()[:300]}", "Nothing ran.")
            if state.get("OOMKilled"):
                raise CheckFailed("CRASHED", f"It ran out of its {memory_mb} MB of memory.")
            if process.returncode != 0 or state.get("ExitCode") != 0:
                said = (stderr.text().strip() or stdout.text().strip())[-600:]
                raise CheckFailed("CRASHED", f"It exited with code {state.get('ExitCode')}." + (f" It said: {said}" if said else ""))
            return stdout
        finally:
            if process.poll() is None:
                process.kill()
            process.wait()
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
        raise CannotIsolate(f"Docker stopped answering ({type(exc).__name__}). Nothing is uploaded.") from None
    finally:
        try:
            docker.run("rm", "--force", "--volumes", name)
        except (OSError, subprocess.TimeoutExpired):
            pass


# --- What a stage leaves behind ----------------------------------------------


def read_plain_file(path: Path, limit: int) -> bytes:
    """A regular file's bytes. Never follows a link or opens a pipe: the code being checked wrote this."""
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    with os.fdopen(descriptor, "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise OSError("not a regular file")
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise ValueError("too large")
    return data


def hand_on(out: Path, given: Path) -> None:
    """Copy one stage's plain files to the next stage's /in.

    Links are dropped: one pointing at the answers would be dead in the stage that
    wrote it and alive in the stage that scores it.
    """
    given.mkdir()
    if _tree_size(out, OUT_FILES) > OUT_LIMIT:
        raise CheckFailed("CRASHED", f"It wrote more than {OUT_LIMIT // MB} MB or {OUT_FILES} files to /out.")
    for folder, dirs, names in os.walk(out):
        dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(folder, d))]
        target = given / os.path.relpath(folder, out)
        target.mkdir(exist_ok=True)
        for name in names:
            source = Path(folder) / name
            if stat.S_ISREG(os.lstat(source).st_mode):
                try:
                    (target / name).write_bytes(read_plain_file(source, OUT_LIMIT))
                except (OSError, ValueError):
                    raise CheckFailed("CRASHED", "A file a stage left in /out could not be read.") from None
    _open_to_container(given)


def parse_output(raw: bytes) -> dict:
    def refuse(token: str):
        raise ValueError(f"{token} is not a number JSON allows")

    try:
        value = json.loads(raw.decode("utf-8"), parse_constant=refuse)
        # Catches what parses but cannot be sent: 1e999, half a surrogate pair.
        json.dumps(value, allow_nan=False, ensure_ascii=False).encode("utf-8")
    except (ValueError, RecursionError):
        raise CheckFailed("BAD_OUTPUT", "The output is not valid JSON.") from None
    if not isinstance(value, dict):
        raise CheckFailed("BAD_OUTPUT", "The output is not a JSON object.")
    return value


def clip(text: str, limit: int) -> str:
    """At most `limit` characters as the server counts them (UTF-16), with nothing it cannot store."""
    return text.replace("\0", "").encode("utf-16-le", "replace")[: limit * 2].decode("utf-16-le", "ignore")


# --- One run ------------------------------------------------------------------


@contextmanager
def _stop_cleanly() -> Iterator[None]:
    """Agent harnesses end long commands with SIGTERM: remove the container on the way out."""
    def leave(number, _frame):
        raise SystemExit(128 + number)

    if threading.current_thread() is not threading.main_thread():
        yield
        return
    names = [n for n in ("SIGTERM", "SIGHUP") if hasattr(signal, n)]
    before = {n: signal.signal(getattr(signal, n), leave) for n in names}
    try:
        yield
    finally:
        for n, handler in before.items():
            signal.signal(getattr(signal, n), handler)


def require_docker() -> None:
    """Refuse early, before a check is fetched or listed."""
    with tempfile.TemporaryDirectory() as empty:
        find_docker(empty)


def run_check(check: dict, say: Callable[[str], None] = lambda _line: None) -> dict:
    """Run a check as the server described it. Returns the body to upload; raises CannotIsolate."""
    spec = validated(check.get("spec"))
    report: dict[str, Any] = {"specHash": check.get("specHash")}
    CHECKS_DIR.mkdir(parents=True, exist_ok=True)
    base = Path(tempfile.mkdtemp(prefix="run-", dir=CHECKS_DIR))  # private to this user
    started: Optional[float] = None
    printed = ""
    try:
        with _stop_cleanly():
            for folder in ("docker", "home", "out"):
                (base / folder).mkdir()
            docker = find_docker(str(base / "docker"))
            try:
                if docker.memory_mb < spec["memoryMb"]:
                    raise CheckFailed("TOO_LITTLE_MEMORY", f"It needs {spec['memoryMb']} MB of memory; Docker here has {docker.memory_mb} MB.")
                say(f"Fetching {spec['repo']} at {spec['commit'][:12]}.")
                checkout = base / "checkout"
                fetch(spec["repo"], spec["commit"], checkout, base / "home")
                verify_frozen(checkout, spec["frozen"])
                say(f"{len(spec['frozen'])} frozen file{'s' if len(spec['frozen']) != 1 else ''} match.")
                trees = [without_paths(checkout, s["without"], base / f"work-{i}") for i, s in enumerate(spec["stages"])]
                report["imageDigest"] = ensure_image(docker, spec["image"], say)

                say(f"Running it with no network, {spec['memoryMb']} MB and a {spec['timeoutSeconds']} second limit.")
                started = time.monotonic()
                deadline = started + spec["timeoutSeconds"]
                given = base / "in-0"
                given.mkdir()
                for i, stage in enumerate(spec["stages"]):
                    out = base / "out" / str(i)
                    out.mkdir()
                    os.chmod(out, 0o777)
                    name = f"moment-check-{secrets.token_hex(6)}"
                    args = container_args(
                        spec["image"], stage["command"], name=name, work=trees[i], given=given, out=out,
                        memory_mb=spec["memoryMb"], cpus=docker.cpus,
                    )
                    stream = run_stage(docker, args, name, out, deadline, spec["timeoutSeconds"], spec["memoryMb"])
                    printed = stream.text()
                    if i + 1 < len(spec["stages"]):
                        given = base / f"in-{i + 1}"
                        hand_on(out, given)
                if spec["output"] == "stdout":
                    if stream.cut:
                        raise CheckFailed("BAD_OUTPUT", "It printed too much to be one JSON object.")
                    raw = bytes(stream.kept)
                else:
                    try:
                        raw = read_plain_file(out / spec["output"], OUTPUT_BYTES)
                    except (OSError, ValueError):
                        raise CheckFailed("BAD_OUTPUT", f"It left no readable /out/{spec['output']}.") from None
                report["output"] = parse_output(raw)
            except CheckFailed as failure:
                report["failure"] = {"reason": failure.reason, "detail": clip(failure.detail, 1000)}
        if started is not None:
            report["seconds"] = round(time.monotonic() - started, 2)
        if printed:
            report["stdout"] = clip(printed, STDOUT_CHARS)
        return report
    finally:
        shutil.rmtree(base, ignore_errors=True)
