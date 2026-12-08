#!/usr/bin/env python3
"""kb-selfcheck — verify the box and publish a public, secret-free status document.

Installed as /usr/local/bin/kb-selfcheck, run by kb-selfcheck.timer a few minutes
after every boot and every 5 minutes after that. It:

  1. checks the key systemd units are active and the key containers are running
     (and healthy, where they have a healthcheck), and that the KS engine answers
     /health locally;
  2. reads what the brain has actually indexed (sources.last_commit) straight
     from the KS database;
  3. folds in the nightly backup state (/var/lib/kb-status/backup.json);
  4. writes /var/lib/kb-status/status.json and copies it into the nginx edge
     container, which serves it at https://kb.arkology.studio/status.json.

The external probe (arkology-wiki .github/workflows/brain-uptime.yml) reads that
document. Everything in it is public: commit SHAs, timestamps, booleans and the
NAMES of failing checks. Never add a value read from an env file.

Exit code is 0 even when checks fail — the failure is reported in the document,
and a red unit every 5 minutes would only add noise. It exits non-zero only if
it could not write the document at all.
"""
import json, os, subprocess, sys, time, urllib.request
from datetime import datetime, timezone

STATE_DIR = "/var/lib/kb-status"
OUT = os.path.join(STATE_DIR, "status.json")
BACKUP_STATE = os.path.join(STATE_DIR, "backup.json")
EDGE_CONTAINER = "reverse-proxy"
EDGE_PATH = "/usr/share/nginx/html/status.json"

UNITS = [
    "knowledge-system-http.service",
    "knowledge-system-sync.service",
    "llama-embed.service",
    "llama-embed-query.service",
    "docker.service",
    "knowledge-system-dream.timer",
    "gbrain-pull-watch.timer",
    "kb-backup.timer",
]
CONTAINERS = [
    "gbrain-pg",
    "habitat-governance-gov-1",
    "habitat-governance-postgres-1",
    "ks-web-db",
    "ks-web-wsproxy",
    "kb-cloudflared",
    "reverse-proxy",
]
KS_HEALTH = "http://172.18.0.1:3131/health"


def now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def run(cmd, timeout=20):
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout.strip()
    except Exception:
        return 1, ""


def main():
    failures = []

    for u in UNITS:
        _, state = run(["systemctl", "is-active", u])
        if state != "active":
            failures.append(f"unit:{u}")
    _, sync_state = run(["systemctl", "is-active", "knowledge-system-sync.service"])

    for c in CONTAINERS:
        rc, out = run(["docker", "inspect", "-f",
                       "{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}", c])
        if rc != 0:
            failures.append(f"container:{c}")
            continue
        running, health = (out.split() + ["", ""])[:2]
        if running != "true" or health not in ("healthy", "none"):
            failures.append(f"container:{c}")

    try:
        with urllib.request.urlopen(KS_HEALTH, timeout=10) as r:
            if r.status != 200:
                failures.append("http:ks-health")
    except Exception:
        failures.append("http:ks-health")

    synced_commit = synced_at = None
    rc, out = run(["docker", "exec", "gbrain-pg", "psql", "-U", "gbrain", "-d", "gbrain", "-tAF", "|", "-c",
                   "SELECT last_commit, to_char(last_sync_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') "
                   "FROM sources WHERE id='default'"])
    if rc == 0 and "|" in out:
        synced_commit, synced_at = (x or None for x in out.split("|", 1))
    else:
        failures.append("db:ks-sources")

    backup = {}
    try:
        with open(BACKUP_STATE) as f:
            backup = json.load(f)
    except Exception:
        pass

    _, boot = run(["uptime", "-s"])
    try:
        boot_at = datetime.strptime(boot, "%Y-%m-%d %H:%M:%S").astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except Exception:
        boot_at = None

    doc = {
        "schema": 1,
        "generated_at": now(),
        "boot_at": boot_at,
        "synced_commit": synced_commit,
        "synced_at": synced_at,
        "sync_service_active": sync_state == "active",
        "selfcheck": {"result": "ok" if not failures else "fail", "failures": failures},
        "backup_result": backup.get("result"),
        "last_backup_at": backup.get("last_backup_at") or None,
        "last_offbox_push_at": backup.get("last_offbox_push_at") or None,
    }

    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = OUT + ".tmp"
    with open(tmp, "w") as f:
        json.dump(doc, f, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o644)
    os.replace(tmp, OUT)

    # Publish. The edge mounts only its nginx.conf, so the document is copied
    # into the container's own filesystem; a recreated container simply gets it
    # back on the next run (<= 5 min). A failure here is visible from outside
    # as a missing/stale document, which is exactly what the probe alerts on.
    rc, _ = run(["docker", "cp", OUT, f"{EDGE_CONTAINER}:{EDGE_PATH}"])
    if rc != 0:
        print("kb-selfcheck: could not publish status.json into the edge container", file=sys.stderr)

    print(f"kb-selfcheck: {doc['selfcheck']['result']} {' '.join(failures)}".rstrip())
    return 0


if __name__ == "__main__":
    sys.exit(main())
