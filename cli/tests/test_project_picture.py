"""`moment project set --image`: an agent or a person changes a project's picture."""
import base64
import json

import httpx
from typer.testing import CliRunner

from moment_cli.cli import MAX_COVER_BYTES, app

from test_agent_ergonomics import _env, _serve


def _set(monkeypatch, *args, status=200, body=None):
    seen = _serve(monkeypatch, lambda request: httpx.Response(status, json=body or {"project": {"id": 42}, "changed": ["image"]}))
    return CliRunner().invoke(app, ["project", "set", "42", *args]), seen


def test_a_file_a_drawing_and_the_default_are_sent_as_the_route_reads_them(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    (tmp_path / "a.png").write_bytes(b"picture")
    for args, image in (
        (["--image", str(tmp_path / "a.png")], {"base64": base64.b64encode(b"picture").decode()}),
        (["--drawing", "hurricane"], {"drawing": "hurricane"}),
        (["--default-image"], None),
    ):
        result, seen = _set(monkeypatch, *args)
        assert result.exit_code == 0, result.output
        assert seen[0].method == "PATCH"
        assert json.loads(seen[0].content) == {"image": image}


def test_what_cannot_be_a_picture_is_refused_before_sending(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    (tmp_path / "a.txt").write_text("x")
    (tmp_path / "big.png").write_bytes(b"0" * (MAX_COVER_BYTES + 1))
    for args in (["--image", str(tmp_path / "a.txt")], ["--image", str(tmp_path / "big.png")],
                 ["--image", str(tmp_path / "none.png")], ["--drawing", "x", "--default-image"], []):
        result, seen = _set(monkeypatch, *args)
        assert result.exit_code != 0 and seen == [], args


def test_a_viewers_key_is_told_it_was_refused(tmp_path, monkeypatch):
    _env(tmp_path, monkeypatch)
    result, _ = _set(monkeypatch, "--drawing", "hurricane", status=403, body={"error": "EDITOR access required", "code": "insufficient_access"})
    assert result.exit_code != 0 and "EDITOR access required" in result.output
