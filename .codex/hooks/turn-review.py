"""Observe paired Codex tool calls. Never use a repository diff as a review packet."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


def git(*args, env=None, data=None):
    return subprocess.run(
        ["git", "--no-optional-locks", "-c", "core.hooksPath=/dev/null",
         "-c", "core.fsmonitor=false", *args],
        input=data, stdout=subprocess.PIPE, check=True, env=env,
    ).stdout


def snapshot(folder, state, env):
    # Seed a private index with HEAD, then overlay actual worktree bytes. Refresh
    # previous dirty paths too, so staging, commits and reversions are handled.
    head = git("rev-parse", "--revs-only", "HEAD").strip().decode()
    raw = git("status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=all",
              "--untracked-files=all")
    dirty = {os.fsdecode(row[3:]) for row in raw.split(b"\0") if row}
    paths = dirty.copy()
    if state.get("head") != head or not (folder / "index").exists():
        git("read-tree", head or "--empty", env=env)
    else:
        paths.update(state["dirty"])
    if paths:
        # Feed literal NUL-delimited paths, including deletes, never shell expressions.
        git("update-index", "--add", "--remove", "--replace", "-z", "--stdin", env=env,
            data=b"".join(os.fsencode(p) + b"\0" for p in sorted(paths)))
    state.update(head=head, dirty=sorted(dirty))
    return git("write-tree", env=env).strip().decode()


def changes(before, after, env):
    if before == after:
        return
    rows = git("diff-tree", "-r", "--raw", "--no-renames", "--no-abbrev", "-z",
               before, after, env=env).split(b"\0")
    for info, path in zip(rows[::2], rows[1::2]):
        left, right, old, new, _ = info[1:].decode().split()
        yield os.fsdecode(path), [left, old], [right, new]


def record(state, start, after, env):
    before, head = start
    edits = state["edits"]
    if "last" in state:
        for path, _, _ in changes(state["last"], before, env):
            edits.pop(path, None)
    # A checkout or pull can replace unrelated files during a Git command.
    # A change already observed in an earlier call survives a later commit.
    for path, old, new in changes(before, after, env):
        if head != state["head"] and path not in state["dirty"]:
            edits.pop(path, None)
            continue
        previous = edits.get(path)
        # Combine consecutive edits, but never bridge an external edit between calls.
        if previous and previous[1] == old:
            old = previous[0]
        if old == new:
            edits.pop(path, None)
        else:
            edits[path] = [old, new]
    state["last"] = after


def scoped_tree(folder, edits, side, env):
    # Only the paths observed within completed calls enter either side of the diff.
    env = dict(env, GIT_INDEX_FILE=str(folder / "scope-index"))
    git("read-tree", "--empty", env=env)
    rows = []
    for path, pair in sorted(edits.items()):
        mode, oid = pair[side]
        if mode != "000000":
            rows.append(f"{mode} {oid}\t".encode() + os.fsencode(path) + b"\0")
    git("update-index", "-z", "--index-info", data=b"".join(rows), env=env)
    return git("write-tree", env=env).strip().decode()


def packet(folder, state, current, env):
    edits = state["edits"].copy()
    for path, _, _ in changes(state["last"], current, env):
        edits.pop(path, None)
    if not edits:
        return b""
    left, right = (scoped_tree(folder, edits, i, env) for i in (0, 1))
    # Full object IDs also distinguish successive binary-only changes.
    args = ["diff-tree", "-r", "--no-commit-id", "--no-renames", "--no-ext-diff",
            "--no-textconv", "--no-color", "--no-abbrev", "--full-index"]
    diff = git(*args, "--raw", "-p", "--unified=0", left, right, env=env)
    # Even -U0 can emit the preceding unchanged line as a function heading.
    diff = re.sub(rb"^(@@ [^\n]*? @@)[^\n]*", rb"\1", diff, flags=re.MULTILINE)
    return b"# Codex turn " + state["turn"].encode() + b"\n\n" + diff if diff else b""


def reviewer_registered(root):
    # Open threads can dispatch cached events after stop.sh removes the hooks.
    # Installed projects have no skill manifest. Match the installer's exact
    # Stop command, including its event, rather than a filename in arbitrary JSON.
    path = root / ".codex/hooks.json"
    command = '/usr/bin/env bash "$(git rev-parse --show-toplevel)/.codex/hooks/send-to-claude-tmux.sh"'
    try:
        if path.is_symlink() or not path.is_file():
            return False
        groups = json.loads(path.read_bytes())["hooks"]["Stop"]
        return any(
            hook.get("type") == "command" and hook.get("command") == command
            and hook.get("enabled", True) is True
            for group in groups if group.get("enabled", True) is True
            for hook in group["hooks"]
        )
    except (OSError, ValueError, KeyError, AttributeError, TypeError):
        return False


def process(event, output):
    name = event.get("hook_event_name")
    session, turn, call = (event.get(k) for k in ("session_id", "turn_id", "tool_use_id"))
    if not all(isinstance(s, str) and s for s in (session, turn)):
        return
    if output:
        if name != "Stop":
            return
    elif name not in ("PreToolUse", "PostToolUse") or not isinstance(call, str) or not call:
        return
    root = Path(os.fsdecode(git("rev-parse", "--show-toplevel").rstrip(b"\n")))
    if not reviewer_registered(root):
        return
    os.chdir(root)
    gitdir = Path(os.fsdecode(git("rev-parse", "--absolute-git-dir").rstrip(b"\n")))
    objects = os.fsdecode(git("rev-parse", "--path-format=absolute", "--git-path", "objects").rstrip(b"\n"))
    key = hashlib.sha256(session.encode()).hexdigest()
    turn_key = hashlib.sha256(json.dumps([session, turn]).encode()).hexdigest()
    base = gitdir / "codex-claude-tmux-review" / "scopes" / key
    base.mkdir(parents=True, exist_ok=True)
    with (base / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        folder = base / "active"
        meta = folder / "state.json"
        state = json.loads(meta.read_bytes()) if meta.exists() else {}
        if state.get("turn") != turn_key:
            if name != "PreToolUse":
                return
            if folder.exists():
                shutil.rmtree(folder)
            (folder / "objects").mkdir(parents=True)
            state = {"turn": turn_key, "pending": {}, "edits": {}}
        if name == "PostToolUse" and call not in state["pending"]:
            return
        if output and not state["edits"]:
            return
        env = dict(os.environ, GIT_INDEX_FILE=str(folder / "index"),
                   GIT_OBJECT_DIRECTORY=str(folder / "objects"),
                   GIT_ALTERNATE_OBJECT_DIRECTORIES=json.dumps(objects, ensure_ascii=False))
        current = snapshot(folder, state, env)
        if name == "PreToolUse":
            state["pending"].setdefault(call, [current, state["head"]])
        elif name == "PostToolUse":
            record(state, state["pending"].pop(call), current, env)
        else:
            data = packet(folder, state, current, env)
            if data:
                Path(output).write_bytes(data)
                mode = "resume" if event.get("stop_hook_active") is False else "notify"
                print(mode, turn_key, session)
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as stream:
            stream.write(json.dumps(state).encode())
        os.replace(stream.name, meta)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        event = json.load(sys.stdin)
        if isinstance(event, dict):
            process(event, sys.argv[1] if len(sys.argv) > 1 else None)
    except json.JSONDecodeError:
        # Empty stdin (manual run) or missing event data cannot establish ownership.
        pass
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print("Claude turn scope unavailable:", error, file=sys.stderr)
        sys.exit(1)
