#!/usr/bin/env python3
"""Mirror claude-mem session summaries into the Obsidian vault's daily notes.

Runs from Claude Code SessionStart/SessionEnd hooks. When summaries newer than
the last synced id exist, the `## claude-mem sessions` section of each affected
day is rebuilt from the DB: near-duplicate summaries (same project, overlapping
request wording) merge into one line showing the first request and the latest
outcome. Rebuilding (not appending) keeps it idempotent and lets late async
summaries fold into their group. No model is used; plain text processing.

Cloud vault (added 2026-12-04): if ~/.claude/hooks/vault-api.json exists
({"url": "https://..."}) and the Keychain holds the token (service "vault-mcp",
account "VAULT_TOKEN"), each daily note is read and written through the
vault-mcp Worker (R2). If the API fails, it writes the local folder instead.
Each run logs "via api" / "via local".

Usage: mem-to-vault.py [--since YYYY-MM-DD]   (rebuild days from a date, e.g. a backfill)
"""
import fcntl
import json
import re
import sqlite3
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

DB = Path.home() / ".claude-mem/claude-mem.db"
VAULT_DAILY = Path.home() / "knowledge/07 Daily Notes"
STATE = Path.home() / ".claude/hooks/mem-to-vault.state"
LOG = Path.home() / ".claude/hooks/mem-to-vault.log"
API_CFG = Path.home() / ".claude/hooks/vault-api.json"
TEMPLATE = Path.home() / "knowledge/06 Reference/Templates/Daily note.md"
HEADING = "## claude-mem sessions"
SIMILAR = 0.4  # word-overlap needed to merge; tuned on real days (26->17, 72->43 lines)
LOCAL_DAY = "date(created_at_epoch/1000, 'unixepoch', 'localtime')"

# Vault rule: never write secrets. Mask anything that looks like a key/token.
SECRET = re.compile(
    r"(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}"
    r"|xox[abpr]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_.-]+"
    r"|\b[A-Za-z0-9_\-]{40,}\b)"
)
STOP = set(
    "the a an of in to and for on so that with from is it its this be by at or as "
    "user's make add when how what should into "
    "their them".split()
)


def words(text):
    return {w for w in re.findall(r"[a-z0-9\-]+", (text or "").lower()) if w not in STOP and len(w) > 2}


def overlap(a, b):
    return len(a & b) / max(1, min(len(a), len(b)))


def short(text, sentences, limit):
    text = SECRET.sub("[redacted]", " ".join((text or "").split()))
    text = " ".join(re.split(r"(?<=[.!?])\s+", text)[:sentences])
    return text if len(text) <= limit else text[: limit - 1] + "…"


def group(rows):
    """rows: (id, project, request, completed, epoch) ordered by id."""
    groups = []
    for row in rows:
        w = words(row[2])
        best, score = None, SIMILAR
        for g in groups:
            if g["project"] != row[1]:
                continue
            s = max(overlap(w, x) for x in g["words"])
            if s >= score:
                best, score = g, s
        if best:
            best["rows"].append(row)
            best["words"].append(w)
        else:
            groups.append({"project": row[1], "rows": [row], "words": [w]})
    return groups


def render(g):
    first, last = g["rows"][0], g["rows"][-1]
    start = datetime.fromtimestamp(first[4] / 1000)
    end = datetime.fromtimestamp(last[4] / 1000)
    when = f"{start:%H:%M}" if start == end else f"{start:%H:%M}–{end:%H:%M}"
    line = f"- {when} · `{g['project']}` · {short(first[2], 1, 160)}"
    done = next((r[3] for r in reversed(g["rows"]) if r[3]), None)
    if done:
        line += f" — **Done:** {short(done, 2, 220)}"
    if len(g["rows"]) > 1:
        line += f" _({len(g['rows'])} updates)_"
    return line


def compose(body, lines):
    if body is None:  # same start as a note Obsidian creates, so Todo/Meetings/Notes exist
        body = TEMPLATE.read_text() if TEMPLATE.exists() else ""
    section = HEADING + "\n\n" + "\n".join(lines) + "\n"
    if HEADING in body:
        before, rest = body.split(HEADING, 1)
        nxt = rest.find("\n## ")
        after = rest[nxt + 1 :] if nxt != -1 else ""
        body = before + section + ("\n" + after if after else "")
    else:
        body = body.rstrip("\n") + "\n\n" + section
    return body


def log(msg):
    with open(LOG, "a") as f:
        f.write(f"{datetime.now():%F %T} {msg}\n")


def api_conf():
    """(url, token) when vault-api.json and the Keychain token exist, else None."""
    try:
        url = json.loads(API_CFG.read_text())["url"].rstrip("/")
        tok = subprocess.run(
            ["security", "find-generic-password", "-s", "vault-mcp", "-a", "VAULT_TOKEN", "-w"],
            capture_output=True, text=True, timeout=5,
        ).stdout.strip()
    except (OSError, KeyError, ValueError, subprocess.SubprocessError):
        return None
    return (url, tok) if tok else None


def api_call(api, method, rel, body=None):
    url = f"{api[0]}/api/file?path={urllib.parse.quote(rel)}"
    req = urllib.request.Request(url, method=method, data=body.encode() if body is not None else None)
    req.add_header("Authorization", f"Bearer {api[1]}")
    req.add_header("User-Agent", "mem-to-vault")  # Cloudflare 403s the default Python-urllib agent
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.read().decode()
    except urllib.error.HTTPError as e:
        if e.code == 404 and method == "GET":
            return None  # new daily note
        raise


def write_section(api, day, lines):
    rel = f"07 Daily Notes/{day}.md"
    if api:
        try:
            api_call(api, "PUT", rel, compose(api_call(api, "GET", rel), lines))
            return "api"
        except Exception as e:  # network/API trouble: keep the note, write locally
            log(f"api failed for {rel}, writing locally: {e!r}")
    note = VAULT_DAILY / f"{day}.md"
    note.write_text(compose(note.read_text() if note.exists() else None, lines))
    return "local"


def main():
    if not DB.exists() or not VAULT_DAILY.is_dir():
        return
    since = sys.argv[sys.argv.index("--since") + 1] if "--since" in sys.argv else None
    with open(STATE, "a+") as state:
        fcntl.flock(state, fcntl.LOCK_EX)
        state.seek(0)
        last = int(state.read().strip() or 0)
        con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=5)
        if since:
            days = [d for (d,) in con.execute(
                f"SELECT DISTINCT {LOCAL_DAY} FROM session_summaries WHERE {LOCAL_DAY} >= ?", (since,))]
        else:
            days = [d for (d,) in con.execute(
                f"SELECT DISTINCT {LOCAL_DAY} FROM session_summaries WHERE id > ?", (last,))]
        if not days:
            return
        api = api_conf()
        via = set()
        for day in days:
            rows = con.execute(
                "SELECT id, project, request, completed, created_at_epoch FROM session_summaries "
                f"WHERE {LOCAL_DAY} = ? ORDER BY id", (day,)).fetchall()
            via.add(write_section(api, day, [render(g) for g in group(rows)]))
        newest = con.execute("SELECT max(id) FROM session_summaries").fetchone()[0]
        con.close()
        state.seek(0)
        state.truncate()
        state.write(str(newest))
        log(f"ok: {len(days)} day(s) {', '.join(days)} via {'+'.join(sorted(via))}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # never break a Claude Code session over a vault log
        log(repr(e))
