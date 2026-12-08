# kb-vps — backups, restore, and rebuilding the box

> **In short.** Every night at 01:15 SAST `kb-backup` dumps all three databases
> and the config/secrets to `/root/backups/nightly/` (7 days kept), and pushes
> the **irreplaceable** part — governance DB, ks_web DB, config tarball —
> age-encrypted to the private GitHub repo `arkologystudio/kb-vps-backups`.
> The decryption key is **not on the box**. The Knowledge System database is
> not backed up off-box on purpose: it is a cache of the wiki and is rebuilt
> from git.

## What is backed up, and where

| Item | Size | Local (7 nights) | Off-box (encrypted, full history) | If lost |
|---|---|---|---|---|
| governance DB (`habitat_governance`) | ~150 KB | yes | yes | **irreplaceable** — users, memberships, OAuth clients |
| ks_web DB (`ks_web`) | ~10 KB | yes | yes | **irreplaceable** — dashboard users, passkeys |
| config + secrets tarball | ~20 KB | yes | yes | **irreplaceable** — `/etc/gbrain`, governance `.env`, ks-web-db, edge nginx.conf, tunnel token, systemd units, `/etc/fstab` |
| KS DB (`gbrain`) | ~30 MB | yes | **no** | rebuildable from the wiki (hours of CPU, no money) |

Off-box layout: `daily/YYYY-MM-DD/{governance.dump,ks_web.dump,config.tar.gz}.age`
plus `SHA256SUMS.plaintext` (checksums of the *decrypted* files, so a restore can
prove it got the right bytes). One commit per night.

**The private key** is the age identity at
`.arkology-secrets/kb-backup-age-key.txt` in the operators' workspace (mode 600,
never committed). Its public half is `ops/kb-vps/kb-backup.age-recipient.txt`.
**Lose the key and every off-box backup is unreadable** — keep a second copy in
the team password manager.

How the box pushes: dedicated write deploy key `/root/.ssh/kb_vps_backups_deploy`
(repo-scoped to `kb-vps-backups` only), via the ssh alias `kb-backups-gh` in
`/root/.ssh/config`.

## Is it working?

```bash
systemctl list-timers kb-backup.timer
journalctl -u kb-backup.service -n 20
cat /var/lib/kb-status/backup.json         # result, last_backup_at, last_offbox_push_at
curl -s https://kb.arkology.studio/status.json   # the same, publicly, plus self-check
```

The arkology-wiki `brain uptime` workflow opens an issue if the last off-box
push is more than 30 h old.

## Restore drill (decrypt last night and prove it restores)

Run on a Mac with Docker and `age` (`brew install age`). Touches nothing in production.

```bash
KEY="$HOME/…/.arkology-secrets/kb-backup-age-key.txt"     # the age identity
WORK=$(mktemp -d)
git clone -q git@github.com:arkologystudio/kb-vps-backups.git "$WORK/repo"
DAY=$(ls "$WORK/repo/daily" | sort | tail -1)
for f in governance.dump ks_web.dump config.tar.gz; do
  age -d -i "$KEY" -o "$WORK/$f" "$WORK/repo/daily/$DAY/$f.age"
done
(cd "$WORK" && shasum -a 256 -c "repo/daily/$DAY/SHA256SUMS.plaintext")

docker run -d --rm --name kb-restore-drill -e POSTGRES_PASSWORD=drill postgres:17-alpine
sleep 5
for db in habitat_governance ks_web; do
  docker exec kb-restore-drill createdb -U postgres "$db"
done
docker exec -i kb-restore-drill pg_restore -U postgres -d habitat_governance --no-owner --no-acl < "$WORK/governance.dump"
docker exec -i kb-restore-drill pg_restore -U postgres -d ks_web            --no-owner --no-acl < "$WORK/ks_web.dump"

# Exact count(*) of every table, restored vs production. Expect no diff
# (production may have moved on since last night's dump — then expect small
# growth in audit_log / oauth_* only).
cat > "$WORK/counts.sql" <<'SQL'
DO $$ DECLARE r record; n bigint; BEGIN
CREATE TEMP TABLE _c(t text, n bigint);
FOR r IN SELECT schemaname, tablename FROM pg_tables
         WHERE schemaname NOT IN ('pg_catalog','information_schema') AND schemaname NOT LIKE 'pg_temp%' LOOP
  EXECUTE format('SELECT count(*) FROM %I.%I', r.schemaname, r.tablename) INTO n;
  INSERT INTO _c VALUES (r.schemaname||'.'||r.tablename, n);
END LOOP; END $$;
SELECT t||'='||n FROM _c WHERE t NOT LIKE 'pg_temp%' ORDER BY t;
SQL
diff <(docker exec -i kb-restore-drill psql -U postgres -d habitat_governance -tAq < "$WORK/counts.sql") \
     <(ssh kb-vps 'docker exec -i habitat-governance-postgres-1 psql -U governance -d habitat_governance -tAq' < "$WORK/counts.sql") \
  && echo "governance: all table counts match"
diff <(docker exec -i kb-restore-drill psql -U postgres -d ks_web -tAq < "$WORK/counts.sql") \
     <(ssh kb-vps 'docker exec -i ks-web-db psql -U ks_web -d ks_web -tAq' < "$WORK/counts.sql") \
  && echo "ks_web: all table counts match"
tar -tzf "$WORK/config.tar.gz" | head          # config tarball lists cleanly

docker rm -f kb-restore-drill; rm -rf "$WORK"   # plaintext secrets: delete the work dir
```

`age` 1.3+ prints a "could be decrypted by a future quantum computer" warning:
the recipient is a classic X25519 key because the box's packaged `age` (1.2.1)
cannot encrypt to post-quantum recipients. Expected; harmless today.

Last drill: **2026-12-08** — decrypted the first off-box backup, checksums OK,
governance 11/11 tables and ks_web 6/6 tables matched production row-for-row.

## Restoring onto the live box

Only when production data is actually lost. Stop the writer first.

```bash
# governance
cd /opt/habitat-governance && docker compose stop gov
docker exec -i habitat-governance-postgres-1 pg_restore -U governance -d habitat_governance --clean --if-exists < governance.dump
docker compose start gov

# ks_web
docker exec -i ks-web-db pg_restore -U ks_web -d ks_web --clean --if-exists < ks_web.dump

# KS cache, from a local nightly (faster than a rebuild)
systemctl stop knowledge-system-sync knowledge-system-http
docker exec -i gbrain-pg pg_restore -U gbrain -d gbrain --clean --if-exists < /root/backups/nightly/<date>/gbrain.dump
systemctl start knowledge-system-http knowledge-system-sync
```

## Rebuild the KS cache from git (no backup needed)

The KS database is derived from `arkologystudio/arkology-wiki` `main`. With an
empty `gbrain` database and the engine installed (`/root/knowledge-system`,
`bun link`ed), `knowledge-system-sync` re-imports everything on its next pass
and the embedder (`llama-embed`, local bge-m3) re-embeds it — hours of CPU,
no API spend. Watch it with `journalctl -u knowledge-system-sync -f` and
`cat /var/lib/gbrain/sync-pull-alert.json`. A recent local `gbrain.dump`
skips almost all of that.

## Box is unreachable

1. `ping 169.239.183.141` and `ssh kb-vps`. If ping answers but SSH does not,
   PID 1 or the network stack is wedged. The softdog watchdog should already
   have rebooted it within ~3 min of a PID 1 freeze; if it has been longer,
   the hang is outside what the watchdog covers (see README "Hardening").
2. Provider panel (cloud.co.za): **Power Off, then Start.** A soft restart did
   nothing in the November 2026 incident.
3. After it answers: `systemctl --failed`, `docker ps`,
   `curl -s https://kb.arkology.studio/status.json`, and read the previous
   boot: `journalctl -b -1 -p warning`.

## Box is gone — rebuild from scratch (checklist)

- [ ] New Ubuntu VM, root SSH key. Install docker, git, age, postgresql-client, bun.
- [ ] Decrypt the newest off-box `config.tar.gz` on the Mac (drill above), copy it
      over, and extract the pieces you need (`tar -xzf config.tar.gz -C /` restores
      absolute paths — review first; it includes `/etc/fstab` from the old box,
      **do not** blindly overwrite the new one).
- [ ] `docker network create knowledge-base_habitat --subnet 172.18.0.0/16 --gateway 172.18.0.1`
      (the KS engine binds `172.18.0.1`; see habitat-governance `ops/edge/README.md`).
- [ ] KS database: `gbrain-pg` (`pgvector/pgvector:pg17`, 127.0.0.1:5433, data
      `/srv/gbrain-pg`), then `/root/knowledge-system` clone + `bun install` + `bun link`.
- [ ] Wiki clone at `/srv/brain-repos/arkology` via the `wiki-gh` deploy key alias.
- [ ] Units: `ops/kb-vps/install.sh --all --hardening` from this repo, plus
      `llama-embed*` units and `/usr/local/bin/knowledge-system-serve` from the tarball.
- [ ] Governance: clone `habitat-governance` to `/opt/habitat-governance`, put
      `.env` back, `docker compose up -d`, then restore `governance.dump`.
- [ ] ks_web: `/opt/ks-web-db` from the tarball, `docker compose up -d`, restore `ks_web.dump`.
- [ ] Edge: habitat-governance `ops/edge/` (`docker-compose.edge.yml`, tunnel token
      at `/opt/kb-cloudflared/tunnel-token` from the tarball).
- [ ] Off-box backups: new deploy key on the box →
      `gh repo deploy-key add --allow-write -R arkologystudio/kb-vps-backups`, and the
      `kb-backups-gh` alias in `/root/.ssh/config`.
- [ ] Let sync rebuild the KS cache (above), or restore a `gbrain.dump`.
- [ ] Verify: `curl https://kb.arkology.studio/.well-known/oauth-authorization-server`,
      `curl https://kb.arkology.studio/status.json` shows `selfcheck.result: ok`.
- [ ] If the IP changed: DNS/Cloudflare are tunnel-based, so nothing to change
      unless the tunnel token was rotated (Cloudflare dashboard).
