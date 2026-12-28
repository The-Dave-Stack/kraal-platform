# Cookout Upgrade & Fork Sync Runbook

This runbook defines a repeatable, low-risk procedure for upgrading **Cookout** (board server, CLI, agent runners, and skills) and syncing the sibling MIT fork (`The-Dave-Stack/cookout`) with upstream `mattpocock/cookout` releases.

> **Public hygiene rule:** All hostnames, paths, service names, and versions below are generic placeholders. Never commit secrets, session tokens, `~/.config/cookout/credentials`, `.env` files, personal wrapper names, or private hostnames/IPs (see [ADR 0005](decisions/0005-no-secrets-in-node-sync.md)).

---

## 1. Pre-Upgrade Review & Safety Checks (Read-Only)

Before changing any binary, database, or service:

1. **Inspect upstream release changes:**
   - Check the latest published version (`npm view @ai-hero/cookout dist-tags.latest`) and compare against [`cookout-compat.txt`](../cookout-compat.txt).
   - Review upstream changelog, commits, SQL migrations, and breaking CLI/runner changes.
   - If using `The-Dave-Stack/cookout`, verify that any minimal entries in `PATCHES.md` remain compatible with the target release (see [Cookout Fork Strategy](cookout-fork-strategy.md)).
2. **Confirm active work is quiescent:**
   - Ensure no active or paused `parallel-work` epics are running on target nodes before upgrading node runners.
   - Notify active operators before restarting the board server.

---

## 2. Backups, Asset-Store Persistence & Rollback Preservation

Complete **all three** steps before touching the running board or CLI binaries.

### 2.1 Postgres Backup & `PGDMP` Format Validation

Take a custom-format (`-Fc`) Postgres dump and validate it with **`pg_restore --list`** (never `psql` — `psql` executes plain SQL and fails on binary `PGDMP` archives):

```bash
BACKUP_DIR="/var/backups/cookout"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DUMP_FILE="${BACKUP_DIR}/cookout-${STAMP}.dump"

mkdir -p "$BACKUP_DIR"

# Create a custom-format (PGDMP) backup
pg_dump -Fc --no-owner --no-acl "$COOKOUT_DATABASE_URL" -f "$DUMP_FILE"

# Validate the archive header and table of contents (MUST use pg_restore, NOT psql)
pg_restore --list "$DUMP_FILE" | head -n 30
```

- Confirm `pg_restore --list` exits `0` and lists the expected tables and schema objects.
- Keep the backup on durable storage outside the container/working directory being upgraded.

### 2.2 Asset-Store Persistence Verification

Verify that uploaded attachments and assets are stored on durable storage — either object storage (`COOKOUT_ASSET_STORE=s3`) or a persistent host-mounted volume — never inside an ephemeral container filesystem:

```bash
# Confirm asset-store configuration and health before upgrade
cookout asset-store check
```

- If `COOKOUT_ASSET_STORE=s3` is configured, verify bucket reachability and credentials are intact on the board host.
- If using a local filesystem asset store, confirm the target directory is a persistent mounted volume and snapshot/back it up alongside the database.

### 2.3 Preserve Previous Binary & Service Unit for Instant Rollback

On the board host and each runner node, keep a copy of the working binary and systemd unit before swapping:

```bash
COOKOUT_BIN="$(command -v cookout)"
sudo cp -a "$COOKOUT_BIN" "${COOKOUT_BIN}.prev"

# Default unit name (override if a node uses a custom per-node service name)
COOKOUT_SERVICE="${COOKOUT_SERVICE:-cookout-runner.service}"
if systemctl cat "$COOKOUT_SERVICE" >/dev/null 2>&1; then
  systemctl cat "$COOKOUT_SERVICE" > "${BACKUP_DIR}/${COOKOUT_SERVICE}.${STAMP}.bak"
fi
```

---

## 3. Fork Sync (`The-Dave-Stack/cookout`)

Follow [Cookout Fork Strategy](cookout-fork-strategy.md) §3 to sync the sibling fork cleanly before building a pinned release:

1. **Fetch, cross-check provenance, and merge upstream (never rebase):**
   ```bash
   # Inside The-Dave-Stack/cookout
   ./scripts/sync-upstream.sh <TARGET_VERSION>
   ```
   - Resolves the exact first-parent `"Version Packages"` commit on `upstream/main`.
   - Cross-checks the npm SLSA provenance attestation (`git merge-base --is-ancestor`).
   - Tags `upstream/v<TARGET_VERSION>`, merges with `git merge --no-ff` onto a `sync/upstream-v<TARGET_VERSION>` branch, regenerates `pnpm-lock.yaml`, and runs the full check suite.
2. **Review and merge the sync PR:**
   - Open a PR into `The-Dave-Stack/cookout` `main`, confirm CI (`check`, `browser`) is green, and merge after human review.
   - Tag or note the exact pinned commit/tag to deploy — never deploy from an uncommitted workstation working tree.

---

## 4. Board Server & Node Runner Upgrade

### 4.1 Upgrade the Board Server

1. Build or install the pinned target release (`<TARGET_VERSION>` or pinned fork tag/commit).
2. Perform an **atomic binary swap** so a running process never reads a partially written executable:
   ```bash
   install -m 0755 ./cookout-new "${COOKOUT_BIN}.next"
   sudo mv -f "${COOKOUT_BIN}.next" "$COOKOUT_BIN"
   ```
3. Restart the board server service and verify health immediately:
   ```bash
   sudo systemctl restart cookout-server.service
   curl -fsS http://127.0.0.1:<BOARD_PORT>/v1/health
   cookout asset-store check
   ```

### 4.2 Upgrade CLI, Runners & Skills Across Kraal Nodes

> **Upgrade order:** Upgrade `kraalctl` on the operator workstation **first** before adding `cookoutMode`, `cookoutBin`, `cookoutService`, `cookoutPackage`, `epicStore`, or `pluginDir` fields to `~/.config/kraal/nodes.json`. Older `kraalctl` builds validate `nodes.json` with a strict schema and will reject those new keys with `NODE_REGISTRY_INVALID`.
>
> **Pre-`node sync --apply` note for earlier `0.1.0` builds:** If an existing node already has an earlier pre-npm `0.1.0` build of `kraalctl` whose bundled `kraal-telemetry-statusline` predates `--version`, reinstall or update `kraalctl` on that node (or publish a bumped version) before running the first `kraalctl node sync --apply`. Otherwise `node sync` treats `0.1.0` as `upToDate` and re-runs the older collector installer.
>
> **Existing nodes initialized before `npm` prefix setup:** Run `npm config set prefix "$HOME/.local"` as `kraal` (or re-run `kraalctl node init <NODE_NAME> --apply`) so global `npm install -g` packages (`kraalctl`, `cookout`) install directly into `~/.local/bin` on `hc exec`'s non-interactive `PATH`.

Use `kraalctl node sync` to inspect drift and roll out pinned versions across declared Kraal VM nodes (`~/.config/kraal/nodes.json`). Per-node Cookout management is configured explicitly in `~/.config/kraal/nodes.json`:

- **`"cookoutMode": "npm"` (default):** `kraalctl node sync --apply` installs the pinned npm package version via `npm install -g <cookoutPackage>@<pinnedVersion>` (default `@ai-hero/cookout`) and restarts `cookoutService` (default `cookout-runner.service`). Never invoke `cookout upgrade --version` (that subcommand does not exist; upstream `cookout update` updates to latest without a version pin). If the node already runs a newer semver release than the pinned floor, `node sync` reports `upToDate` and never downgrades.
- **`"cookoutMode": "external"`:** Use this for nodes whose Cookout binary and service are managed outside npm (e.g., a fork build or custom wrapper). `kraalctl node sync` reports the installed Cookout version read-only (`externally managed`) and executes **zero** Cookout install commands and **zero** `cookoutService` restarts on `--apply`.
- **`"epicStore"`:** Set `"epicStore": "<path>"` when a node's `parallel-work` store lives outside `~/.local/share/parallel-work-store`, or `"epicStore": "none"` for fresh/disposable storeless VMs. Missing or unreadable stores fail closed.

Example `~/.config/kraal/nodes.json` entry:

```json
{
  "schemaVersion": "1",
  "nodes": [
    {
      "name": "kraal-vm-1",
      "cookoutMode": "npm",
      "cookoutBin": "cookout",
      "cookoutService": "cookout-runner.service",
      "cookoutPackage": "@ai-hero/cookout",
      "epicStore": "~/Development/parallel-work-store"
    },
    {
      "name": "kraal-vm-disposable",
      "cookoutMode": "external",
      "epicStore": "none"
    }
  ]
}
```

```bash
# 1. Inspect drift across all declared nodes (dry-run by default, updatePolicy=notify)
kraalctl node sync --all
kraalctl node sync --all --json

# 2. Apply pinned updates to a node when quiescent (add --allow-idle-agents if idle agents are open)
kraalctl node sync <NODE_NAME> --apply
```

For manual or single-node CLI upgrades and runner restarts:

```bash
# Pinned npm install (use instead of unpinned `cookout update` when rolling out a specific release)
npm install -g "@ai-hero/cookout@${TARGET_VERSION}"

# Service restart (using generic cookout-runner.service or per-node override)
COOKOUT_SERVICE="${COOKOUT_SERVICE:-cookout-runner.service}"
systemctl --user daemon-reload
systemctl --user restart "$COOKOUT_SERVICE"
systemctl --user is-active "$COOKOUT_SERVICE"
```

---

## 5. Post-Upgrade Verification & `0.29+` Caveat

1. **Board & asset-store checks:**
   - Confirm `/v1/health` returns healthy.
   - Run `cookout asset-store check` and confirm it passes with zero missing assets.
2. **Runner & node health checks:**
   - Confirm `systemctl status "${COOKOUT_SERVICE:-cookout-runner.service}"` is active and connected.
   - Run `kraalctl node check <NODE_NAME>` and `kraalctl node sync --all` (dry-run) to confirm zero drift.
3. **Important Cookout `0.29+` caveat — preserve custom wake commands:**
   - **Do NOT re-register existing agents without `-- <cmd>` on Cookout `0.29+`.** Running agent registration without `-- <cmd>` overwrites existing custom wake commands on the agent identity.
   - When upgrading an existing runner in place, restart the runner service with its existing credentials/configuration instead of re-registering. If a fresh registration is explicitly required, always pass the full `-- <cmd>` wake command.
4. **Update compatibility pin:**
   - Once verified end to end, update [`cookout-compat.txt`](../cookout-compat.txt) in `kraal-platform` to the verified Cookout version.

---

## 6. Rollback Procedure

If post-upgrade verification fails (health check failure, migration error, asset-store error, or broken runner connectivity):

1. **Stop the board and runner services:**
   ```bash
   sudo systemctl stop cookout-server.service "${COOKOUT_SERVICE:-cookout-runner.service}"
   ```
2. **Restore the preserved binary and service unit:**
   ```bash
   sudo mv -f "${COOKOUT_BIN}.prev" "$COOKOUT_BIN"
   # If the systemd unit changed, restore the saved unit and reload systemd:
   # sudo cp "${BACKUP_DIR}/${COOKOUT_SERVICE}.${STAMP}.bak" "/etc/systemd/system/${COOKOUT_SERVICE}"
   # sudo systemctl daemon-reload
   ```
3. **Restore the Postgres backup (if schema migrations ran):**
   Use **`pg_restore`** (NOT `psql`) to restore the custom-format `PGDMP` backup:
   ```bash
   pg_restore --clean --if-exists --no-owner --no-acl -d "$COOKOUT_DATABASE_URL" "$DUMP_FILE"
   ```
4. **Restart services and verify rollback health:**
   ```bash
   sudo systemctl start cookout-server.service "${COOKOUT_SERVICE:-cookout-runner.service}"
   curl -fsS http://127.0.0.1:<BOARD_PORT>/v1/health
   cookout asset-store check
   ```
5. **Node-side rollback:** If a node upgrade triggered by `kraalctl node sync --apply` fails apply or post-sync version verification (including on a forward timeout), `kraalctl` runs rollback under an independent timeout budget, restores configs, units, plugins, `kraalctl`, and npm-managed Cookout (`npm install -g <cookoutPackage>@<preSyncVersion>` before restarting `cookoutService`), re-probes actual post-rollback versions to verify restoration, and reports any partial-rollback remediation steps. Nodes with `"cookoutMode": "external"` are never mutated or restarted by `node sync`.
