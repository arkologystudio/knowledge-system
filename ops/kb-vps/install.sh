#!/usr/bin/env bash
# Install / refresh the kb-vps deployment units from this repo.
#
# Idempotent and safe to re-run. Run it on kb-vps after a `git pull` in
# /root/knowledge-system whenever anything under ops/kb-vps/ has changed:
#
#   cd /root/knowledge-system && git pull --ff-only && ops/kb-vps/install.sh
#
# By default only the guard is installed, because the three service units are
# already live and rewriting them mid-incident is the wrong default. Pass
# --all to sync every unit from the repo (still requires an explicit restart).

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SYSTEMD_SRC="$REPO_DIR/systemd"
SYSTEMD_DST=/etc/systemd/system
BIN_DST=/usr/local/bin

ALL=0
HARDENING=0
for a in "$@"; do
  case "$a" in
    --all) ALL=1 ;;
    --hardening) HARDENING=1 ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: must run as root (writes to $SYSTEMD_DST and $BIN_DST)." >&2
  exit 1
fi

echo "==> installing guard script"
install -m 0755 "$REPO_DIR/gbrain-pull-watch.sh" "$BIN_DST/gbrain-pull-watch"

echo "==> installing guard units"
install -m 0644 "$SYSTEMD_SRC/gbrain-pull-watch.service" "$SYSTEMD_DST/"
install -m 0644 "$SYSTEMD_SRC/gbrain-pull-watch.timer" "$SYSTEMD_DST/"

if [ "$ALL" -eq 1 ]; then
  echo "==> --all: syncing service units (NOT restarting them; do that deliberately)"
  # The http unit lives at ops/kb-vps/ (not systemd/) because the KS-E governance
  # work tracked it there first, with a long comment block explaining its
  # non-obvious bind address and symlink chain. Referenced by
  # docs/deploy/KS-E-governance-retrieval.md, so it is not moved here.
  for u in knowledge-system-sync.service knowledge-system-dream.service \
           knowledge-system-dream.timer; do
    if [ -f "$SYSTEMD_SRC/$u" ]; then
      if [ -f "$SYSTEMD_DST/$u" ] && ! diff -q "$SYSTEMD_SRC/$u" "$SYSTEMD_DST/$u" >/dev/null; then
        cp -a "$SYSTEMD_DST/$u" "$SYSTEMD_DST/$u.bak.$(date -u +%Y%m%dT%H%M%SZ)"
        echo "    $u changed — previous version backed up"
      fi
      install -m 0644 "$SYSTEMD_SRC/$u" "$SYSTEMD_DST/"
    fi
  done
  if [ -f "$REPO_DIR/knowledge-system-http.service" ]; then
    if [ -f "$SYSTEMD_DST/knowledge-system-http.service" ] \
       && ! diff -q "$REPO_DIR/knowledge-system-http.service" "$SYSTEMD_DST/knowledge-system-http.service" >/dev/null; then
      cp -a "$SYSTEMD_DST/knowledge-system-http.service" \
            "$SYSTEMD_DST/knowledge-system-http.service.bak.$(date -u +%Y%m%dT%H%M%SZ)"
      echo "    knowledge-system-http.service changed — previous version backed up"
    fi
    install -m 0644 "$REPO_DIR/knowledge-system-http.service" "$SYSTEMD_DST/"
  fi
fi

if [ "$HARDENING" -eq 1 ]; then
  # Backups, public status document, hang watchdog, monthly reboot.
  # See README.md "Hardening" and RESTORE.md. Every overwritten file keeps a
  # timestamped .bak beside it.
  echo "==> --hardening: backup, self-check, watchdog, monthly reboot"
  put() {  # src dst mode
    if [ -f "$2" ] && ! diff -q "$1" "$2" >/dev/null; then
      cp -a "$2" "$2.bak.$(date -u +%Y%m%dT%H%M%SZ)"
    fi
    install -D -m "$3" "$1" "$2"
  }
  command -v age >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -q age
  put "$REPO_DIR/kb-backup.sh"                 "$BIN_DST/kb-backup"                   0755
  put "$REPO_DIR/kb-selfcheck.py"              "$BIN_DST/kb-selfcheck"                0755
  put "$REPO_DIR/kb-backup.age-recipient.txt"  /etc/kb-backup/age-recipient.txt       0644
  for u in kb-backup.service kb-backup.timer kb-selfcheck.service kb-selfcheck.timer \
           kb-monthly-reboot.service kb-monthly-reboot.timer; do
    put "$SYSTEMD_SRC/$u" "$SYSTEMD_DST/$u" 0644
  done
  W="$REPO_DIR/watchdog"
  put "$W/kb-softdog.service"                  "$SYSTEMD_DST/kb-softdog.service"          0644
  # Superseded: Ubuntu deny-lists softdog, so modules-load.d never loaded it.
  [ -f /etc/modules-load.d/softdog.conf ] && mv /etc/modules-load.d/softdog.conf "$REPO_DIR/softdog.modules-load.superseded" || true
  put "$W/modprobe.d-softdog.conf"             /etc/modprobe.d/softdog.conf               0644
  put "$W/system.conf.d-10-kb-watchdog.conf"   /etc/systemd/system.conf.d/10-kb-watchdog.conf 0644
  put "$W/sysctl.d-90-kb-panic-reboot.conf"    /etc/sysctl.d/90-kb-panic-reboot.conf      0644
  modprobe softdog
  sysctl -q -p /etc/sysctl.d/90-kb-panic-reboot.conf
  if [ ! -f /root/.ssh/kb_vps_backups_deploy ]; then
    echo "    NOTE: off-box push needs the deploy key /root/.ssh/kb_vps_backups_deploy and the" >&2
    echo "    'kb-backups-gh' ssh alias — see RESTORE.md 'Rebuild from scratch'." >&2
  fi
fi

echo "==> reloading systemd"
systemctl daemon-reload
systemctl enable --now gbrain-pull-watch.timer >/dev/null
if [ "$HARDENING" -eq 1 ]; then
  # daemon-reexec makes PID 1 re-read system.conf.d (RuntimeWatchdogSec) now
  # rather than at the next boot. It does not restart services.
  systemctl daemon-reexec
  systemctl enable --now kb-softdog.service kb-backup.timer kb-selfcheck.timer kb-monthly-reboot.timer >/dev/null
  systemctl show -p RuntimeWatchdogUSec -p RebootWatchdogUSec | sed 's/^/    /'
  wdctl 2>/dev/null | sed 's/^/    /' || true
fi

# The July 2026 incident: a `gbrain autopilot` systemd USER unit ran a second
# 5-minute sync loop against the same clone, racing the system unit's git pull
# on FETCH_HEAD. It is invisible to system-scope systemctl, so check explicitly
# and refuse to leave it running silently.
echo "==> checking for a competing sync loop (the known root cause)"
if systemctl --user is-enabled gbrain-autopilot.service >/dev/null 2>&1 \
   || systemctl --user is-active gbrain-autopilot.service >/dev/null 2>&1; then
  echo "    WARNING: gbrain-autopilot.service (user scope) is present." >&2
  echo "    It dispatches its own sync jobs every 300s and WILL race" >&2
  echo "    knowledge-system-sync's git pull. Disable it:" >&2
  echo "      systemctl --user disable --now gbrain-autopilot.service" >&2
else
  echo "    clean — no competing autopilot loop"
fi

echo "==> verifying guard runs"
if systemctl start gbrain-pull-watch.service; then
  echo "    guard ran; current state:"
  sed 's/^/    /' /var/lib/gbrain/sync-pull-alert.json 2>/dev/null || true
else
  echo "    guard exited non-zero — it is ALARMING. Read:" >&2
  echo "      /var/lib/gbrain/sync-pull-alert.json" >&2
fi

echo "==> done"
