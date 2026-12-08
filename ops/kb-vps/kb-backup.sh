#!/usr/bin/env bash
# kb-backup — nightly backup of kb.arkology.studio.
#
# Installed as /usr/local/bin/kb-backup, run by kb-backup.timer. See RESTORE.md.
#
# Two tiers, deliberately different:
#
#   LOCAL  /root/backups/nightly/<date>/   everything: all three DBs (incl. the
#          ~30 MB KS cache) + config/secrets tarball. 7 days kept.
#
#   OFF-BOX  git@github.com:arkologystudio/kb-vps-backups (private)
#          ONLY the irreplaceable set — governance dump, ks_web dump, config
#          tarball — each age-encrypted to a PUBLIC key. The private key is not
#          on this box, so a compromised box cannot read its own history.
#          The KS dump never goes off-box: it is a derived cache of the wiki,
#          rebuildable from git (RESTORE.md, "Rebuild the KS cache").
#
# Exits non-zero if any step fails, so a failed night shows in
# `systemctl --failed` and in /var/lib/kb-status/backup.json (which the public
# status document and the external GitHub Actions probe read).

set -euo pipefail
umask 077

LOCAL_ROOT=/root/backups/nightly
KEEP=7
OFFBOX_CLONE=/root/kb-vps-backups
OFFBOX_REMOTE=kb-backups-gh:arkologystudio/kb-vps-backups.git   # ssh alias -> dedicated deploy key
RECIPIENT_FILE=/etc/kb-backup/age-recipient.txt
STATE_DIR=/var/lib/kb-status
STATE_FILE=$STATE_DIR/backup.json

DATE=$(date +%F)
NOW() { date -u +%Y-%m-%dT%H:%M:%SZ; }
DEST=$LOCAL_ROOT/$DATE
mkdir -p "$LOCAL_ROOT" "$STATE_DIR"
WORK=$(mktemp -d /root/backups/.kb-backup.XXXXXX)
chmod 700 /root/backups "$LOCAL_ROOT"

# Previous state, so a failure keeps the last good timestamps instead of
# erasing them.
prev() { [ -f "$STATE_FILE" ] && sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p" "$STATE_FILE" | head -1 || true; }
LAST_LOCAL_OK=$(prev last_backup_at)
LAST_OFFBOX_OK=$(prev last_offbox_push_at)
LAST_OFFBOX_COMMIT=$(prev offbox_commit)

write_state() {  # $1 = result (ok|failed)  $2 = failed step or ""
  cat > "$STATE_FILE.tmp" <<EOF
{
  "result": "$1",
  "failed_step": "$2",
  "attempted_at": "$(NOW)",
  "last_backup_at": "$LAST_LOCAL_OK",
  "last_offbox_push_at": "$LAST_OFFBOX_OK",
  "offbox_commit": "$LAST_OFFBOX_COMMIT"
}
EOF
  chmod 644 "$STATE_FILE.tmp"
  mv "$STATE_FILE.tmp" "$STATE_FILE"
}
STEP=start
trap 'rc=$?; [ $rc -ne 0 ] && write_state failed "$STEP"; rm -rf "$WORK"; exit $rc' EXIT

# ---------------------------------------------------------------- 1. dumps
dump() {  # container user db outfile
  STEP="pg_dump $3"
  docker exec "$1" pg_dump -Fc -U "$2" -d "$3" > "$WORK/$4"
  # A custom-format dump that pg_restore cannot list is not a backup.
  docker exec -i "$1" pg_restore --list < "$WORK/$4" > /dev/null
  [ -s "$WORK/$4" ]
}
dump habitat-governance-postgres-1 governance habitat_governance governance.dump
dump ks-web-db                     ks_web     ks_web             ks_web.dump
dump gbrain-pg                     gbrain     gbrain             gbrain.dump

# ---------------------------------------------------------------- 2. config
STEP="config tarball"
CONFIG_PATHS=(
  /etc/gbrain
  /opt/habitat-governance/.env
  /opt/habitat-governance/docker-compose.yml
  /opt/ks-web-db
  /opt/knowledge-base-reverse-proxy/nginx.conf
  /opt/kb-cloudflared
  /etc/fstab
  /usr/local/bin/gbrain-pull-watch
  /usr/local/bin/knowledge-system-serve
  /etc/kb-backup
)
shopt -s nullglob
CONFIG_PATHS+=( /etc/systemd/system/knowledge-system-* /etc/systemd/system/gbrain-*
                /etc/systemd/system/llama-embed* /etc/systemd/system/kb-* )
shopt -u nullglob
present=()
for p in "${CONFIG_PATHS[@]}"; do [ -e "$p" ] && present+=("$p"); done
tar -czf "$WORK/config.tar.gz" --absolute-names --exclude='*.bak*' "${present[@]}"

# ---------------------------------------------------------------- 3. local copy + rotation
STEP="local copy"
rm -rf "$DEST.partial"
mkdir -p "$DEST.partial"
cp "$WORK"/governance.dump "$WORK"/ks_web.dump "$WORK"/gbrain.dump "$WORK"/config.tar.gz "$DEST.partial/"
( cd "$DEST.partial" && sha256sum -- * > SHA256SUMS )
rm -rf "$DEST"
mv "$DEST.partial" "$DEST"
chmod 700 "$DEST"; chmod 600 "$DEST"/*

STEP="local rotation"
# Keep the KEEP newest dated directories; never touch anything else in /root/backups.
ls -1d "$LOCAL_ROOT"/20[0-9][0-9]-[0-9][0-9]-[0-9][0-9] 2>/dev/null | sort | head -n -"$KEEP" | xargs -r rm -rf -- || true
LAST_LOCAL_OK=$(NOW)

# ---------------------------------------------------------------- 4. off-box (irreplaceable set only)
STEP="off-box clone"
[ -s "$RECIPIENT_FILE" ]
if [ ! -d "$OFFBOX_CLONE/.git" ]; then
  git clone -q "$OFFBOX_REMOTE" "$OFFBOX_CLONE" 2>/dev/null || {
    # Empty repo on first run: clone succeeds with a warning on most git
    # versions, but initialise explicitly if not.
    mkdir -p "$OFFBOX_CLONE"; git -C "$OFFBOX_CLONE" init -q -b main
    git -C "$OFFBOX_CLONE" remote add origin "$OFFBOX_REMOTE"
  }
fi
cd "$OFFBOX_CLONE"
git config user.name  "kb-vps backup"
git config user.email "kb-vps-backup@kb.arkology.studio"
if git ls-remote --exit-code --heads origin main >/dev/null 2>&1; then
  git fetch -q origin main
  git checkout -q -B main origin/main
else
  git symbolic-ref HEAD refs/heads/main   # empty remote: first commit goes to main
fi

STEP="encrypt"
OUT=daily/$DATE
mkdir -p "$OUT"
for f in governance.dump ks_web.dump config.tar.gz; do
  age -R "$RECIPIENT_FILE" -o "$OUT/$f.age" "$WORK/$f"
done
# Plaintext checksums let a restore prove it decrypted the right bytes. They
# reveal nothing useful about the content.
( cd "$WORK" && sha256sum governance.dump ks_web.dump config.tar.gz ) > "$OUT/SHA256SUMS.plaintext"

STEP="off-box commit"
git add -A "$OUT"
if git diff --cached --quiet; then
  echo "off-box: nothing new to commit"
else
  git commit -q -m "backup $DATE"
fi

STEP="off-box push"
git push -q origin main
LAST_OFFBOX_COMMIT=$(git rev-parse HEAD)
LAST_OFFBOX_OK=$(NOW)

STEP=""
write_state ok ""
echo "kb-backup: ok — local $DEST, off-box $LAST_OFFBOX_COMMIT"
