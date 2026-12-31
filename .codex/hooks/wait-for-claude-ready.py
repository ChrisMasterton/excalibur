#!/usr/bin/env python3
"""Wait for an idle Claude Code input; never send keys or dismiss dialogs."""

import argparse
import math
import re
import subprocess
import sys
import time


def tmux(*args):
    return subprocess.check_output(
        ["tmux", *args], text=True, encoding="utf-8", stderr=subprocess.PIPE,
        timeout=2,
    ).rstrip("\n")


def input_is_ready(state, screen):
    """Recognize the current empty composer, not a prompt in scrollback."""
    try:
        dead, in_mode, row, column = map(int, state.split(":"))
    except ValueError:
        return False
    lines = screen.splitlines()
    if dead or in_mode or not (1 <= row < len(lines) - 1) or column != 2:
        return False
    composer = lines[row].strip()
    # Fresh Claude shows a suggestion at the empty cursor, even in terminals
    # without color attributes. Only accept that hint with the welcome banner.
    startup_hint = (
        re.fullmatch(r'❯\s+Try "[^"\n]+"', composer)
        and re.search(r"Claude Code v\d+\.", screen)
    )
    if composer != "❯" and not startup_hint:
        return False
    if not all(re.fullmatch(r"─{3,}", lines[i].strip()) for i in (row - 1, row + 1)):
        return False
    footer = "\n".join(lines[row + 2:]).lower()
    # Claude keeps an editable composer while working. Its interrupt hint must
    # exclude that state even though the input itself looks empty.
    if re.search(r"(?:esc|ctrl\+c).*?(?:interrupt|cancel|stop)", screen.lower()):
        return False
    return "shift+tab to cycle" in footer or "? for shortcuts" in footer


def wait_until_ready(target, timeout):
    pane = tmux("display-message", "-p", "-t", target, "#{pane_id}")
    if not re.fullmatch(r"%\d+", pane):
        raise RuntimeError("tmux did not resolve a pane")
    deadline = time.monotonic() + timeout
    ready_since = None
    while time.monotonic() < deadline:
        state = tmux(
            "display-message", "-p", "-t", pane,
            "#{pane_dead}:#{pane_in_mode}:#{cursor_y}:#{cursor_x}",
        )
        screen = tmux("capture-pane", "-p", "-t", pane)
        if input_is_ready(state, screen):
            if ready_since is not None and time.monotonic() - ready_since >= 1:
                return pane
            if ready_since is None:
                ready_since = time.monotonic()
        else:
            ready_since = None
        time.sleep(min(0.25, max(0, deadline - time.monotonic())))
    raise RuntimeError("no stable empty Claude input before the readiness timeout")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", help="tmux pane or session:window target")
    parser.add_argument("--timeout", type=float, default=30)
    args = parser.parse_args()
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("--timeout must be a positive finite number")
    try:
        print(wait_until_ready(args.target, args.timeout))
        return 0
    except (OSError, subprocess.SubprocessError, RuntimeError) as error:
        print(f"Claude readiness check failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
