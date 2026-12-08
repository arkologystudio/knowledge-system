# kb-vps deployment

Operational units for the Arkology Knowledge System host, `kb.arkology.studio`.

This directory lives in this repo on purpose: the repo is already checked out on
that host at `/root/knowledge-system` and `bun link`ed to the `gbrain` binary, so
deploy is `git pull` in that checkout. Anything here therefore arrives on the box
with the engine, needing no separate distribution path. These files were
previously hand-made on the host and tracked nowhere, which meant they would not
have survived a rebuild.

## Layout

| Path | What |
|---|---|
| `gbrain-pull-watch.sh` | Guard: alarms when the wiki stops reaching the brain — sync not pulling, **or** the brain index not advancing toward `origin/main` |
| `systemd/gbrain-pull-watch.{service,timer}` | Runs the guard every 15 minutes |
| `systemd/knowledge-system-sync.service` | The 5-minute wiki sync (`gbrain sync --watch`) |
| `knowledge-system-http.service` | HTTP MCP / OAuth server on :3131 (top level, not `systemd/` — tracked there first by the KS-E governance work, with a comment block explaining its non-obvious bind address; referenced by `docs/deploy/KS-E-governance-retrieval.md`) |
| `systemd/knowledge-system-dream.{service,timer}` | Nightly 02:30 maintenance cycle |
| `install.sh` | Idempotent installer |
| `kb-backup.sh`, `systemd/kb-backup.{service,timer}`, `kb-backup.age-recipient.txt` | Nightly 01:15 backup: local 7-day rotation + age-encrypted off-box push. See [RESTORE.md](RESTORE.md) |
| `kb-selfcheck.py`, `systemd/kb-selfcheck.{service,timer}` | Self-check 4 min after boot then every 5 min; publishes `https://kb.arkology.studio/status.json` |
| `systemd/kb-monthly-reboot.{service,timer}` | Reboot on the first Sunday of the month, 03:30 SAST |
| `watchdog/` | softdog + systemd `RuntimeWatchdogSec` + reboot-on-panic |
| `RESTORE.md` | Backup layout, restore drill, rebuild-from-scratch checklist |

Not in this table, because it is not a systemd unit: `/usr/local/bin/knowledge-system-serve`,
the per-connection MCP stdio wrapper. See "Per-connection MCP stdio sessions" below —
it is the process class deploys silently break.

Secrets are **not** here. They stay in `/etc/gbrain/*.env` (mode 0600) on the
host and are referenced by `EnvironmentFile=`.

## Deploying

```bash
cd /root/knowledge-system
git pull --ff-only
bun install --frozen-lockfile
systemctl restart knowledge-system-sync knowledge-system-http
pkill -f '/root/.bun/bin/gbrain serve' || true   # reap per-connection MCP stdio sessions
```

There is no build step — bun runs the TypeScript directly. But
`knowledge-system-sync` is a long-running `--watch` process and will **not** pick
up code changes without that restart.

That last line is not optional, and it is not covered by the `systemctl restart`
above — see the next section for why.

If anything under `ops/kb-vps/` changed, also run:

```bash
ops/kb-vps/install.sh          # guard only (default)
ops/kb-vps/install.sh --all    # also sync the service units
```

## Per-connection MCP stdio sessions (not systemd, and deploys break them)

There is a **third** long-running gbrain process class on this host, and until
v0.43.0.18 nothing here mentioned it. It is not a systemd unit, so `systemctl
status` will never show it and `systemctl restart` will never touch it:

```
Claude Desktop → ssh kb-vps-mcp → /usr/local/bin/knowledge-system-serve → exec gbrain serve
```

`knowledge-system-serve` is a five-line wrapper that sources `/etc/gbrain/*.env`
and execs `gbrain serve` on **stdio**. One process is spawned per MCP connection,
parented to the sshd session, living for as long as that session does.

Two consequences, both observed in production:

**1. `git pull` breaks every live session.** bun runs the TypeScript directly and
gbrain's op handlers use lazy `await import()` throughout, so swapping the source
under a running `gbrain serve` kills it at its next op that imports something.
This happens on *every* deploy, with or without a restart — the restart was never
the culprit. Reaping the sessions deliberately (the `pkill` line above) turns a
half-dead session into a clean disconnect the client can retry.

**2. Orphans accumulate at ~94MB each.** `src/mcp/server.ts` does shut down on
stdin EOF — that part is correct. The problem is that EOF never arrives when the
client's ssh connection is **multiplexed**: a shared `ControlMaster` keeps the
sshd session (and therefore the child's stdin pipe) open after the MCP channel
dies, so `gbrain serve` blocks forever on a pipe nobody will ever close. Measured
on 2026-08-16: **8 orphaned processes, 756MB RSS, all sharing one 39-minute-old
`sshd-session: root@notty`**, each holding a Postgres connection.

### Client-side configuration (required)

The MCP client must use a **dedicated, non-multiplexed** ssh alias. Put the
options in `~/.ssh/config`, not in the client's arg list — Claude Desktop rewrites
its own config file while running and will silently drop args added by hand:

```
Host kb-vps-mcp
    HostName <host>
    User root
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
    ControlMaster no        # one session per connection => channel close == stdin EOF
    ControlPath none
    ServerAliveInterval 15  # notice a dead session in ~45s instead of hanging
    ServerAliveCountMax 3
    TCPKeepAlive yes
```

Without `ControlMaster no` the orphans accumulate. Without the keepalives the
client hangs indefinitely against a dead session instead of reconnecting — the
symptom is an MCP server that is "connected" but silently answers nothing, which
reads as a brain outage when the brain is perfectly healthy.

To check for orphans at any time:

```bash
ps -eo pid,ppid,etimes,rss,args | grep '[b]un /root/.bun/bin/gbrain serve'
```

The systemd HTTP server (`/usr/local/bin/gbrain serve --http`, parented to PID 1)
is a different process and must NOT be reaped by the `pkill` above — the path
differs, which is what makes that pattern safe.

## Hardening: backups, status, watchdog, scheduled reboot

> **In short.** Installed with `ops/kb-vps/install.sh --hardening`. Added after
> the November 2026 outage: the hypervisor power-cycled the VM, PID 1 froze just
> after `basic.target` on the way back up (kernel alive, no docker, no ssh), and
> the box sat dark for 26 days with no backups and nobody alerted.

**Backups** — see [RESTORE.md](RESTORE.md).

**Public status document.** `kb-selfcheck` checks the key units and containers
and the local KS `/health`, reads the indexed commit from the KS database, folds
in the backup state, writes `/var/lib/kb-status/status.json` and copies it into
the `reverse-proxy` container, which serves it at `/status.json` (habitat-governance
`ops/edge/`). It holds only commit SHAs, timestamps, booleans and the names of
failing checks — never anything from an env file.

**External alert.** The arkology-wiki workflow `brain uptime` (every 30 min,
GitHub-hosted, so it works when this box is dead) checks OAuth discovery,
`status.json` freshness and self-check, that the oldest un-indexed wiki commit
is under 60 min old, and that the last off-box backup is under 30 h old. Two
consecutive failures open one issue assigned to the operators; recovery closes it.

**Hang watchdog.** No hardware watchdog is exposed to this VM, so `softdog` is
loaded early in boot by `kb-softdog.service` (not `modules-load.d`: Ubuntu
deny-lists all watchdog drivers, and the first reboot test proved
`systemd-modules-load` skips it) with `soft_panic=0` (expiry
= emergency reboot, not panic-and-halt), and PID 1 pets it
(`/etc/systemd/system.conf.d/10-kb-watchdog.conf`: `RuntimeWatchdogSec=3min`,
`RebootWatchdogSec=10min`). If PID 1 stops running its main loop for 3 minutes
the VM reboots itself. `kernel.panic=10` makes any kernel panic reboot too.
Check: `systemctl show -p RuntimeWatchdogUSec` and `wdctl`.

What it does **not** cover, honestly:

- **Before PID 1 opens the watchdog** — firmware, bootloader, kernel and
  initramfs, and the first seconds of systemd until `kb-softdog.service` has
  loaded the module (PID 1 then opens it). A hang there needs the
  provider panel. (Arming softdog from the initramfs with
  `watchdog.open_timeout` would close most of it, at the price of a reboot loop
  if PID 1 ever fails to take over; not done.)
- **PID 1 alive but a service hung** — e.g. docker or sshd wedged while PID 1
  keeps looping. The watchdog will not fire; the external alert will.
- **Kernel itself wedged** with interrupts off — softdog is a kernel timer and
  dies with it. Only a hypervisor-level watchdog covers that.
- **Hypervisor/host failure** — nothing on the box helps; the external alert fires.

**Monthly reboot.** `kb-monthly-reboot.timer` reboots on the first Sunday of
the month at 03:30 SAST (after waiting for any running backup or dream cycle),
so a pending kernel or libc update that would break boot breaks on a schedule,
at a quiet hour, with the external probe watching — not at the next unplanned
power-cycle. `Persistent=false`: a missed slot is never caught up at boot.
`unattended-upgrades` is on for security + updates but **does not reboot**
(`Automatic-Reboot` unset); this timer is the only scheduled reboot.

## The failure mode this guards against

`knowledge-system-sync` pulls the wiki every 5 minutes. When `git pull` fails,
sync warns to stderr and continues — the deliberate warn-and-continue invariant.
It then reads HEAD from the un-advanced clone, finds it equal to `last_commit`,
and returns `up_to_date`. `get_health` agrees: 0 stale pages, 100% embed
coverage. The brain genuinely *is* consistent with a snapshot that stopped
moving, so **every surface reads green while content silently freezes.**

It happened twice in July 2026 — 09–14 Jul, and again 23–27 Jul, the second time
unnoticed for five days. It surfaced only indirectly, as `/note/...` links 404ing
on the dashboard.

Then a **third variant, 28 Jul – 18 Aug 2026**, walked past the pull check
entirely: the ingest checkpoint wedged at a 28 July commit while pulls kept
*succeeding*, so the brain served three-week-old content behind a green guard.
Separately, an uncommitted `put_page` write-through file was hand-committed in
the clone on 18 Aug, diverging it from origin — every `--ff-only` pull and every
`commit_page` push then failed until an operator reset the clone. Post-mortem
and the structural fix: `docs/designs/git-canonical-writes.md` (this guard is
its Phase 0).

**Two signals, both watched since Phase 0:**

1. **Absence of a successful pull, not the presence of failures.** A stall can
   take shapes that never log the word "failed".
2. **Indexed-commit freshness** — `sources.last_commit` in the brain DB vs.
   what `git ls-remote --heads origin refs/heads/main` reports, asked of the
   remote directly so a wedged clone cannot vouch for itself. The alarm fires
   on a mismatch **that persists without the index advancing**: the clock
   re-anchors whenever `last_commit` moves, so a brain chewing through a
   backlog does not alarm, and normal transient mismatches do not either
   (`commit_page` pushes to origin without touching `last_commit`, so every
   agent write lags until the next 5-minute tick).

   With a 15-minute timer and a 1500s grace, an alarm needs three consecutive
   non-advancing observations: **≥30 min after the first observation, up to
   ~45 min after the mismatch began.**

**The guard must never go quietly blind.** If it cannot take a measurement —
`docker exec`/psql unreachable, `ls-remote` failing, `REPO`/`BRANCH`
misconfigured — it reports `"status": "degraded"` (never `ok`), warns, and
escalates to a hard alarm once blindness itself persists past grace. A failed
probe also **never resets the staleness clock**; the first cut of this check
did, which made an intermittently-failing probe able to mask indefinite
staleness — it never survived long enough to reach grace.

Three statuses, and only one of them means "verified fresh":

| `status` | Exit | Meaning |
|---|---|---|
| `ok` | 0 | Measured. Either fresh, or lagging inside the grace window (normal after a push) |
| `degraded` | 0 | **Could not measure.** Freshness is unverified, not verified-good |
| `alarm` | 1 | Sync not pulling, index not advancing, or blind past grace |

```bash
# Is content actually reaching the brain?
journalctl -u knowledge-system-sync.service --since "1 hour ago" | grep -c 'git_pull done'

# Current guard verdict (status, freshness, origin_head, indexed_commit, alarms)
cat /var/lib/gbrain/sync-pull-alert.json

# Take the end-to-end measurement by hand
docker exec gbrain-pg psql -U gbrain -d gbrain -tAc "SELECT last_commit FROM sources WHERE id='default'"
git -C /srv/brain-repos/arkology ls-remote --heads origin refs/heads/main
```

The guard is detection-only: it never restarts services or touches the brain. It
exits non-zero when alarming, so a stall shows up in `systemctl --failed`.

## Root cause of the July 2026 incident

Two independent 5-minute sync loops were running against the same clone:

1. `knowledge-system-sync.service` — system scope, `gbrain sync --watch --interval 300`
2. `gbrain-autopilot.service` — **user** scope (`~/.config/systemd/user/`), which
   dispatched its own `sync` job every 300s, executed by a `gbrain jobs work` worker

Both ran `git pull` on `/srv/brain-repos/arkology`. `git pull`'s internal fetch
and the sync cost-estimator's `git fetch origin <branch>` each write `FETCH_HEAD`,
marking the current branch *for-merge*. When two pulls overlap, the interleaved
file ends up with more than one merge candidate and `--ff-only` dies:

```
fatal: Cannot fast-forward to multiple branches.
```

Reproduced 100% (6/6) by running a fetch and a pull concurrently on the clone.

Two loops on the same period drift in and out of phase, which is exactly why the
symptom looked like random multi-day blackouts rather than a steady fault. The
user unit was also invisible to system-scope `systemctl list-units`, and
`Linger=no` meant it only ran while a root login session existed — so the failure
correlated with someone being logged into the box.

The autopilot loop was redundant: the nightly `dream` timer had already been
chosen to replace it. It is now disabled, and `install.sh` warns if it returns.

### Two things that made this hard to diagnose

- The pull error was truncated to ~100 characters, which cut off just after the
  git invocation and discarded the reason. Thousands of log lines recorded the
  command and not one recorded the cause. Fixed in v0.43.0.12.
- `console.error` wrote a string containing a newline, and journald splits on
  newlines, so git's stderr landed as a *separate* journal entry from the
  "Warning: git pull failed" line — easy to miss when grepping for the warning.

### Structural fix (v0.43.0.13)

Every gbrain git operation on a source clone now takes one cross-process lock
(`src/core/repo-lock.ts`, file `.git/gbrain-commit-page.lock` — the name is kept
so an older build still interlocks with a newer one). Four actors take it: the
sync pull, the sync cost-estimator's fetch, MCP page writes, and the durability
pull/harden paths.

Behaviour when the lock is contended differs by caller, deliberately:

- **sync pull** waits up to 60s, and if it still cannot get it, SKIPS the pull
  and emits a `pull_failed` warning. Skipping silently would be the very
  stale-brain shape this whole effort exists to prevent.
- **cost-estimator fetch** never waits — it is a preview that already falls back
  to local HEAD, so blocking it behind a real pull would be worse than a
  slightly stale estimate.
- **page writes** wait up to 30s, then fail loudly.

The lock also reclaims a stale holder: if the recorded pid is gone, or the entry
is older than 15 minutes, it is taken over. The original page-write lock had no
staleness handling at all, so one crashed `commit_page` would have blocked the
checkout forever — a latent bug that got much worse once sync depended on the
same lock.

This only excludes *gbrain* processes. A human running `git pull` in the
checkout is not serialised by it.

## `gbrain self-upgrade` on this host is refused by the binary

This deployment runs the **fork** (`arkologystudio/knowledge-system`), but the
upgrade machinery installs releases from **upstream**:
`https://api.github.com/repos/garrytan/gbrain/releases/latest`. Upgrading would
replace the fork with a different project and revert every fork patch.

**Since v0.43.0.20 this is enforced in the binary, not by configuration.**
`src/core/distribution.ts` carries the build's own identity as a compile-time
constant; when it disagrees with the upgrade target, foreign releases are
refused:

```bash
gbrain upgrade          # exits 1: "Refusing to run `gbrain upgrade`: this is a fork."
gbrain self-upgrade     # exits 1, same refusal (--force does NOT bypass it)
gbrain check-update     # exits 0, reports fork status instead of an upstream version
```

The refusal cannot be lifted by a config edit, a regenerated `config.json`, a
typo'd env var, or a fresh install — there is deliberately no override. To move
this host forward, deploy from the fork's own repository (see "Deploying"
above). If you ever genuinely want upstream gbrain, install it separately rather
than having this build replace itself.

### Why config alone was not enough (v0.43.0.19 → v0.43.0.20)

The first mitigation set `self_upgrade.mode=off`. A review found that
`resolveSelfUpgradeMode` has only two enforcing callers — the invocation-riding
nag (`src/cli.ts`) and the autopilot channel (`src/commands/autopilot.ts`);
`doctor.ts` reads it to report, not to gate. **`gbrain self-upgrade`, `gbrain
upgrade` and `gbrain check-update` never consulted it**, so the command the
runbook forbade still worked. Configuration was not on the dangerous path.

Both config settings remain in place on this host — they still suppress the nag
and the autopilot lane, which is worth keeping — but they are no longer what
protects you:

- `/root/.gbrain/config.json` → `"self_upgrade": { "mode": "off" }`
- `/etc/gbrain/gbrain.env` → `GBRAIN_SELF_UPGRADE_MODE=off`

Two traps worth knowing if you touch them:

- `gbrain config set self_upgrade.mode off` — which the product itself suggests
  — writes the **DB** plane while the resolver reads the **file** plane. It is a
  silent no-op. Hand-edit `config.json`.
- The resolver falls back to the permissive `notify` on any unrecognized value,
  so a typo in `config.json` re-enables the nag. A typo in the env var alone is
  safe: an unrecognized env value is discarded and the file plane still answers
  `off`.

## Source `default` is permanently `unmanaged-remote`

`sources_status` reports:

```json
{ "remote_url": null, "clone_remote_url": "wiki-gh:arkologystudio/arkology-wiki.git",
  "clone_state": "unmanaged-remote" }
```

This is **correct and should not be "fixed"**. The clone's remote is an SSH host
alias backed by a deploy key, and `parseRemoteUrl` accepts HTTPS only, so the URL
cannot be recorded in config. Recording the HTTPS equivalent would put config and
clone in disagreement — that is `url-drift`, and sync refuses to run on it. The
source is pulled by the systemd unit, not by gbrain's own clone management.

## v129 — per-artifact access labels: deploy runbook

Migration 129 moves the unit of access from the source to the artifact. It ships
**dark**: the backfill gives every page its own `source_id` as a label, so an
existing grant resolves to exactly the pre-v129 result set. Nothing changes for
anyone until a steward calls `classify_page`.

Three scripts in this directory. All are safe to re-run.

| Script | When |
|---|---|
| `v129-verify.sql`   | after deploy, and after any rollback |
| `v129-rollback.sql` | restore the v125 source predicate |
| `v129-reapply.sql`  | go forward again after a rollback |

### Deploy

```bash
# 1. Baseline BEFORE upgrading — you need this number to compare against.
psql "$GBRAIN_DATABASE_URL" -tAc \
  "SELECT count(*) FROM pages WHERE deleted_at IS NULL"

# 2. Upgrade + migrate as usual (migration 129 runs on boot).

# 3. Verify. Exits non-zero on the first failed check.
psql "$GBRAIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
     -f ops/kb-vps/v129-verify.sql --set expect=v129

# 4. Confirm the live page count matches step 1.
```

Then check **behaviour**, which no schema check can prove — it needs a real
token: an internal caller still reads what it always could, and a label-only
guest reads only labelled artifacts.

### If it goes wrong

The failure mode is **fail-closed, not a leak**: a wrong predicate matches
nothing, so remote callers see an empty brain while the CLI (BYPASSRLS) still
works. An empty brain is the symptom.

```bash
psql "$GBRAIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/kb-vps/v129-rollback.sql
psql "$GBRAIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
     -f ops/kb-vps/v129-verify.sql --set expect=v125
```

This is a **schema-only** rollback and is safe with the v129 code still
deployed — `sourceScopeOpts` stands down when RLS engages, and the restored
policy reads the same GUC. Try it before reverting code; it is faster and
reversible. A label-only guest correctly sees nothing afterwards, because the
feature is off.

Two things it deliberately does not do:

- **Leaves `config.version` at 129.** The runner only applies migrations with
  `version > current`, so a later `gbrain migrate` cannot silently undo the
  rollback. The cost is that migrate will not roll you forward either — that is
  what `v129-reapply.sql` is for.
- **Keeps `spaces`, `page_spaces` and the triggers.** Nothing reads them while
  rolled back, they are expensive to rebuild, and keeping them means rolling
  forward needs no second backfill and leaves no window where a page is
  unlabelled.

One thing to know: v125 scoped only the near endpoint of a link. v129 requires
both endpoints plus the origin, so rolling back **re-widens link reads** to the
near-endpoint rule. That is what shipped before, but you are giving it back.
