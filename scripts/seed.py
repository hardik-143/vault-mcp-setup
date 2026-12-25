#!/usr/bin/env python3
"""Upload a local vault folder to vault-mcp (R2), keeping each file's mtime.

Skips dot paths (.obsidian, .trash, .raw ...), the same way Remotely Save does.
Unchanged files are skipped by the server. Safe to re-run.

Usage: seed.py <vault-dir> <worker-url>     (token read from Keychain: service vault-mcp, account VAULT_TOKEN)
"""
import concurrent.futures as cf
import os
import subprocess
import sys
import urllib.parse
import urllib.request

vault, base = sys.argv[1], sys.argv[2].rstrip("/")
token = subprocess.run(
    ["security", "find-generic-password", "-s", "vault-mcp", "-a", "VAULT_TOKEN", "-w"],
    capture_output=True, text=True, check=True,
).stdout.strip()

files = []
for root, dirs, names in os.walk(vault):
    dirs[:] = [d for d in dirs if not d.startswith(".")]
    for n in names:
        if n.startswith(".") or n.endswith(".tmp"):
            continue
        full = os.path.join(root, n)
        files.append((full, os.path.relpath(full, vault).replace(os.sep, "/")))


def put(item):
    full, rel = item
    with open(full, "rb") as f:
        data = f.read()
    q = urllib.parse.urlencode({"path": rel, "mtime": f"{os.path.getmtime(full):.3f}"})
    req = urllib.request.Request(f"{base}/api/file?{q}", data=data, method="PUT")
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("User-Agent", "vault-seed")
    with urllib.request.urlopen(req, timeout=120) as r:
        return rel, r.read().decode()


ok = fail = 0
with cf.ThreadPoolExecutor(8) as ex:
    for fut in cf.as_completed([ex.submit(put, it) for it in files]):
        try:
            fut.result()
            ok += 1
        except Exception as e:  # noqa: BLE001
            fail += 1
            print("FAIL", e, file=sys.stderr)
print(f"uploaded {ok}, failed {fail}, of {len(files)}")
