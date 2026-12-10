"""The palette follows the terminal's theme, and piped output carries no color."""

from __future__ import annotations

import io
import os
import re
import sys

from rich.color import ColorType
from rich.style import Style

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from moment_cli import display  # noqa: E402

PALETTE = ("ACCENT", "ACCENT_STRONG", "SPARK", "GLOW", "ROSE")


def test_palette_is_named_ansi_colors_the_terminal_theme_maps():
    for name in PALETTE:
        value = getattr(display, name)
        assert not value.startswith("#"), f"{name} is a fixed hex color"
        color = Style.parse(value).color
        assert color is not None and color.type == ColorType.STANDARD, name


def test_no_fixed_hex_color_is_left_in_the_cli_source():
    root = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "moment_cli")
    for filename in sorted(os.listdir(root)):
        if filename.endswith(".py"):
            with open(os.path.join(root, filename), encoding="utf-8") as handle:
                assert not re.search(r"\[#[0-9a-fA-F]{6}\]|\"#[0-9a-fA-F]{6}\"", handle.read()), filename


def test_piped_output_stays_plain(monkeypatch):
    monkeypatch.setenv("MOMENT_OUTPUT", "plain")
    buffer = io.StringIO()
    console = display.AgentConsole(file=buffer, highlight=False)
    console.print(display.color_status("APPROVED"), display.chip("REVIEWED", display.GLOW))
    assert buffer.getvalue() == "APPROVED [REVIEWED]\n"
