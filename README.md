# Kraal (`kraal-platform`)

> **Status:** **M2-E4 (`kraalctl` / `krl`)** — MIT-licensed, zero-barrel, `bin`-only TypeScript CLI (`kraalctl`, alias `krl`) with host/node lifecycle (`host prepare`, `node init`, `node sync`), read-only diagnostics/telemetry (`node check`, `node status`, `agent status`), and read-only MCP server (`kraalctl mcp`) (see [ADR 0008](docs/decisions/0008-typescript-stack.md), [ADR 0010](docs/decisions/0010-branding-kraal-platform-kraalctl.md), [ADR 0011](docs/decisions/0011-core-first-cli-mcp-ui.md), and [ADR 0012](docs/decisions/0012-vm-node-topology-and-autonomy.md)).

**Kraal** is an open-source, self-hosted, multi-machine agent orchestration and execution platform. It lets a developer or team run coding agents (`claude-code`, `antigravity`, and future CLIs) with the **`parallel-work`** methodology across isolated remote Kraal VM nodes (explicitly declared in `~/.config/kraal/nodes.json`, with hypervisor hosts excluded per [ADR 0012](docs/decisions/0012-vm-node-topology-and-autonomy.md)) and visualize/control them from a single local **`herdr-app`** control workstation.

---

## Installation & Quickstart (Node 26 LTS)

**Prerequisites:** Node.js `>=26` LTS. `kraalctl` is published to npm under the **MIT license** as a `bin`-only CLI package exposing both `kraalctl` and its short alias `krl` (no library barrel `exports`, `main`, or `types`).

### Install from npm

```bash
# Install globally (exposes both `kraalctl` and `krl` on PATH)
npm install -g kraalctl

# Or invoke without a global install
npx kraalctl --help
```

### Build & Run from Source (`pnpm`)

**Prerequisites:** Node.js `>=26` LTS and `pnpm` (project pins `pnpm@12.21.0`).

```bash
# Install dependencies, build the CLI, and run the full verification suite
pnpm install
pnpm build
pnpm test
pnpm check
```

After `pnpm build`, run the built entrypoint directly (`./dist/bin/kraalctl.js`), or install both binaries (`kraalctl` and its short alias `krl`) globally onto your `PATH`.

If `pnpm` has not yet configured its global bin directory on your machine, run `pnpm setup` first (and reload your shell / source your shell profile if `pnpm setup` updates it, e.g., `source ~/.bashrc` or `source ~/.zshrc`):

```bash
# First-time setup on a fresh environment (reload shell if your profile was updated)
pnpm setup

# Expose kraalctl and krl on PATH
pnpm add -g .
```

### Command Overview

```bash
# Help and version (or replace kraalctl with ./dist/bin/kraalctl.js)
kraalctl --help
krl --help
kraalctl --version
krl --version

# Plan or apply host prerequisites for running Kraal nodes (dry-run by default)
kraalctl host prepare [--dry-run] [--apply] [--json]

# Plan or initialize a Kraal node (Incus VM or native Linux; dry-run by default)
kraalctl node init <name> [--type <incus|native>] [--dry-run] [--apply] [--json]

# Inspect drift or sync pinned versions & portable profiles to nodes (dry-run by default)
kraalctl node sync [node] [--all] [--dry-run] [--apply] [--allow-idle-agents] [--json]

# Run read-only diagnostics against a target Kraal node (human-readable table or JSON)
kraalctl node check <node> [--json]
krl node check <node> [--json]

# Show reachability status for all declared Kraal VM nodes (~/.config/kraal/nodes.json)
kraalctl node status
kraalctl node status --json

# Show live agent telemetry across declared Kraal VM nodes, or locally without nodes.json
kraalctl agent status
kraalctl agent status --local --json

# Start the strictly read-only MCP server over stdio
kraalctl mcp
```

### `kraalctl host prepare [--dry-run] [--apply] [--json]`

Checks host virtualization (`/dev/kvm`), Incus availability/bridge readiness (`incusbr0`, port 53 conflict detection), and `ufw` outbound RFC1918 LAN-egress deny rules while **explicitly preserving operator SSH / `herdr-core` reachability** (non-lockout verification).

- **Safe by default (`--dry-run`):** Defaults to plan-only (zero host mutations) and mutates only when `--apply` is explicitly passed (`--dry-run` and `--apply` conflict).
- **Idempotent & reversible:** Reports `already_satisfied` on prepared hosts, never invokes hidden `sudo`, and emits exact undo/rollback commands in both human and versioned `--json` (`schemaVersion: "1"`) output.
- **Exit codes:** `0` on success (`ok: true`), `1` on failed preflight/apply (`ok: false`), `2` on CLI usage error.

### `kraalctl node init <name> [--type <incus|native>] [--dry-run] [--apply] [--json]`

Automates [M1 Incus VM Node Runbook](docs/m1-incus-node-runbook.md) §2–§3 for both `--type incus` (default) and `--type native` nodes:

- **Safe by default (`--dry-run`):** Emits the full provisioning plan and rollback commands without mutating unless `--apply` is explicitly passed.
- **Least-privilege layout & prerequisites:** Configures the two-user `kraal` / `kraal-admin` layout, runs `usermod -p '*'` before SSH bootstrap, configures `99-kraal.conf` key-only SSH and AppArmor userns sysctl, enables `loginctl enable-linger`, installs Node 26 LTS / `pnpm` / `hc`, and registers the node in `~/.config/kraal/nodes.json`.
- **Zero secrets copied ([ADR 0005](docs/decisions/0005-no-secrets-in-node-sync.md)):** Never copies tokens, SSH private keys, or credentials; prints operator-owned authentication commands (`gh auth login`, `agy auth login` / `claude login`) to run interactively on the node.
- **Exit codes:** `0` on success, `1` on execution/provisioning failure, `2` on invalid `<name>`, invalid `--type`, or CLI usage error.

### `kraalctl node sync [node] [--all] [--dry-run] [--apply] [--allow-idle-agents] [--json]`

Inspects version/profile drift or applies pinned non-secret updates across a target node or all nodes declared in `~/.config/kraal/nodes.json` (`--all`).

- **Safe by default (`--dry-run`, `updatePolicy: "notify"`):** Reports per-node drift status (`"upToDate" | "outdated" | "unknown"`) with current vs. pinned target versions per component (`kraalctl`, `parallel-work`, telemetry collector, generic `cookout` CLI/runner/skill with default `cookout-runner.service`, and portable harness profile). An offline node never blocks reporting the remaining nodes under `--all`.
- **Pinned targets only:** Syncs strictly from explicit pinned published versions (tag or commit) — never from an uncommitted workstation working tree.
- **Fail-closed `--apply` safety tiers (all mutations):**
  - **Hard stop (no override):** active or paused epic in the node's epic store, unreadable node/telemetry/store state, or dirty/unpushed/diverged plugin or repository working tree (never runs `git reset`, `stash`, or `clean`).
  - **Stop:** actively working agent session on the node.
  - **Named opt-in (`--allow-idle-agents`):** open idle agents are listed by name and require explicit `--allow-idle-agents` (distinct from `--force`).
- **Full rollback:** Snapshots pre-sync state and rolls back configs, units, plugins, `kraalctl`, and Cookout CLI if post-sync verification fails (reporting explicit remediation steps if rollback itself fails).
- **Non-destructive portable harness profile merge:** Merges only strictly allow-listed `claude` (`disableClaudeAiConnectors` defaulting to `true`, `autoMode`, `permissions`) and `agy` (`autoMode`) keys into existing node settings, preserving node-local keys (`autoMode.environment`, `statusLine`, `hooks`, `mcpproxy`, custom Cookout wrapper paths) and stripping 100% of secrets, tokens, `~/.config/cookout/credentials`, `COOKOUT_SESSION`, `.env`, and `/home/<user>` paths.

### `kraalctl node check <node> --json` Schema

The `--json` flag emits a `NodeCheckReport` object with additive optional `reasonCode` and `value` fields on each `CheckResult` for machine consumers:

```json
{
  "node": "node-1",
  "overallStatus": "pass",
  "checkedAt": "2026-12-25T00:00:00.000Z",
  "durationMs": 420,
  "checks": [
    {
      "id": "transport",
      "name": "Transport & persistence",
      "status": "pass",
      "summary": "Node connected with lingering enabled",
      "details": ["optional diagnostic lines"],
      "durationMs": 85,
      "reasonCode": "OK",
      "value": {
        "hcState": "connected",
        "keepsRunningAfterLogout": true
      }
    }
  ]
}
```

- `overallStatus`: `"pass" | "warn" | "fail"`
- `checks[].status`: `"pass" | "warn" | "fail" | "info"` (`details`, `reasonCode`, and `value` are optional)
- **Hardened check behaviors:**
  - **Least-privilege check:** Fails on `UID=0`, passwordless `sudo -n true`, membership in any of 7 root-equivalent groups (`sudo`, `wheel`, `docker`, `incus-admin`, `lxd`, `disk`, `libvirt`), or an empty/incomplete privilege probe (`PRIVILEGE_PROBE_INCOMPLETE`, fail-closed).
  - **Interactive `PATH` fallback:** When `hc` or binaries are absent from non-interactive `hc exec` `PATH` but present in the interactive login shell (`$SHELL -ic`), emits `warn` (`HC_INTERACTIVE_PATH_ONLY` / `BINARY_INTERACTIVE_PATH_ONLY`) with `~`-normalized paths (`~/.local/bin/...`, never `/home/<user>/...`).
  - **Node.js version check:** Emits `warn` when Node.js is below `v26` (`NODE_VERSION_BELOW_MIN`) or cannot be detected (`NODE_VERSION_UNDETECTED`).
  - **Operator auth readiness (informational only):** Reports 3-state harness auth (`authenticated` / `unauthenticated` / `unknown`) and classifies `gh` auth (`fine_grained` vs `broad_oauth` vs `authenticated` / `unauthenticated`) without leaking secrets.
  - **Agent telemetry collector (8th check, `telemetry-collector`):** Emits `pass` (`TELEMETRY_CONFIGURED`) only when at least one harness (`claude` or `agy`) has an active `statusLine` hook pointing to an executable `kraal-telemetry-statusline` script; emits `warn` (`TELEMETRY_NOT_CONFIGURED`) otherwise.

### `kraalctl node status [--json] [--timeout <ms>]`

Loads managed Kraal VM nodes from the explicit Kraal Node Registry (`~/.config/kraal/nodes.json`, excluding unlisted hypervisor hosts per [ADR 0012](docs/decisions/0012-vm-node-topology-and-autonomy.md)) and probes reachability via `hc` within bounded timeouts (**default:** `5000 ms` per-node probe timeout, `10000 ms` total timeout budget). `--timeout <ms>` accepts an integer between `100` and `600000` ms and caps both the total budget and per-node timeout (`min(5000, timeout)`).

**Exit codes:**
- `0` — Registry loaded and `hc` answered (including `0` declared nodes, or nodes reported as `offline`, `degraded`, `timeout`, or `unknown` — including `NODE_NOT_IN_HC`).
- `1` — `nodes.json` is missing or malformed, or `hc` failed, is missing, timed out while listing nodes, or returned invalid/error output (`ok: false`).
- `2` — CLI usage error (invalid `--timeout`, unknown flag, or unexpected arguments).

**Privacy contract:** `kraalctl node status` emits zero private SSH commands, IP addresses, ports, key paths, or usernames. The machine `name` returned by `hc` is the sole documented exception.

**`NodesStatusReport` (`ok: true`):**

```json
{
  "ok": true,
  "schemaVersion": "1",
  "checkedAt": "2026-12-25T00:00:00.000Z",
  "durationMs": 145,
  "nodes": [
    {
      "name": "node-1",
      "status": "online",
      "reasonCode": "NODE_ONLINE",
      "hcState": "connected",
      "keepsRunningAfterLogout": true,
      "latencyMs": 32
    }
  ]
}
```

- `nodes[].status`: `"online" | "offline" | "degraded" | "timeout" | "unknown"`
- `nodes[].reasonCode`: `"NODE_ONLINE" | "NODE_OFFLINE" | "NODE_NOT_IN_HC" | "NODE_NEEDS_LOGIN" | "NODE_DEGRADED" | "NODE_UNKNOWN" | "STATUS_TIMEOUT" | "STATUS_PROBE_ERROR" | "HC_UNREACHABLE"`
- Optional per-node fields: `hcState`, `keepsRunningAfterLogout`, `latencyMs`

**`NodesStatusError` (`ok: false`):**

```json
{
  "ok": false,
  "schemaVersion": "1",
  "checkedAt": "2026-12-25T00:00:00.000Z",
  "durationMs": 12,
  "error": {
    "code": "HC_MISSING",
    "message": "The hc binary is not installed or not found on PATH."
  }
}
```

- `error.code`: `"NODE_REGISTRY_MISSING" | "NODE_REGISTRY_INVALID" | "HC_MISSING" | "HC_INVALID_OUTPUT" | "HC_ERROR_PAYLOAD" | "HC_EXEC_FAILED" | "STATUS_TIMEOUT"`

### Kraal Node Registry (`~/.config/kraal/nodes.json`)

Per [ADR 0012](docs/decisions/0012-vm-node-topology-and-autonomy.md), fleet commands (`kraalctl node status`, `kraalctl agent status`) only poll remote Kraal VM nodes explicitly declared in `~/.config/kraal/nodes.json`. Hypervisor/physical hosts registered in `hc` are never probed unless listed.

- **Path precedence:** `KRAAL_NODES_FILE` → `${XDG_CONFIG_HOME}/kraal/nodes.json` → `~/.config/kraal/nodes.json`.
- **Missing or malformed registry:** Outside explicit `--local` mode, returns a structured actionable error (`NODE_REGISTRY_MISSING` or `NODE_REGISTRY_INVALID`, `exit 1`). An explicitly empty `"nodes": []` list is valid and succeeds with zero nodes.
- **Missing from `hc`:** A declared node absent from `hc machine ls` is still reported with `reasonCode: "NODE_NOT_IN_HC"`.

Minimal `nodes.json` example:

```json
{
  "schemaVersion": "1",
  "nodes": [
    {
      "name": "kraal-vm-1",
      "description": "Primary isolated worker VM",
      "tags": ["vm", "personal"]
    }
  ]
}
```

### Agent Telemetry Collector (`scripts/telemetry/`)

Bundled in the `kraalctl` npm package (`scripts/telemetry/`). To emit live context-window and auto-compact telemetry from Claude Code or Antigravity CLI (`agy`) on a node or workstation, install the standalone fail-open statusLine collector using the idempotent installer script:

```bash
# Install for auto-detected harnesses (or pass --claude, --agy, or --all)
./scripts/telemetry/install.sh --all

# Uninstall and restore any previous statusLine hook
./scripts/telemetry/uninstall.sh --all

# Prune closed-terminal telemetry files safely (PID-reuse proof)
./scripts/telemetry/kraal-telemetry-gc
```

- **Options:** `--claude`, `--agy`, `--all`, `--bin-dir <dir>` (`--target-dir <dir>`), `--uninstall`.
- **Environment overrides:** `CLAUDE_CONFIG_DIR` (default `~/.claude`), `AGY_CONFIG_DIR` (default `~/.gemini/antigravity-cli`), `KRAAL_TELEMETRY_BIN_DIR` (default `${XDG_DATA_HOME:-~/.local/share}/kraal/telemetry/bin`), `XDG_CONFIG_HOME`, `XDG_DATA_HOME`.
- **Fail-open & chaining:** Preserves any existing harness `statusLine` command by chaining it, never breaks the harness if collection fails, and writes atomic JSON state under `${XDG_STATE_HOME:-~/.local/state}/kraal/telemetry/`.
- **PID-reuse-safe garbage collection (`kraal-telemetry-gc`):** Prunes a telemetry file only when its terminal is no longer live in `hc ls --json` **and** `/proc/<pid>` proves the original process is gone (`pid` missing or `/proc/<pid>/stat` start ticks differ from recorded `pidStartTicks` / `pidStartTime`). On any uncertainty, the file is kept.
- **Verification:** `kraalctl node check <node>` includes the 8th check (`telemetry-collector`), reporting `pass` (`TELEMETRY_CONFIGURED`) only when `statusLine` actively points to an executable `kraal-telemetry-statusline` and `warn` (`TELEMETRY_NOT_CONFIGURED`) otherwise.

### `kraalctl agent status [--json] [--local] [--timeout <ms>]`

Collects live agent telemetry across all declared Kraal VM nodes in `nodes.json` (fleet mode) or directly on the current machine with `--local` (no `nodes.json` or `hc machine ls` required — works identically inside a Kraal VM node and on the primary control workstation).

- **Timeouts:** Default `5000 ms` per-node timeout, `10000 ms` total timeout budget (`--timeout <ms>` accepts `100`–`600000` ms).
- **Exit codes:** `0` on `ok: true`, `1` on `ok: false` (e.g. `NODE_REGISTRY_MISSING`, `NODE_REGISTRY_INVALID`, `HC_MISSING`, `STATUS_TIMEOUT`), `2` on CLI usage error.
- **Live-agent identity:** A telemetry file is matched as active only when live `hc` terminal + `engine` + `pid` + `pidStartTicks` (`pidStartTime`) all match.
- **Closed allow-list privacy contract:** Never emits raw `hc ls` fields (`cwd`, `where`, `name`), secrets, hostnames, LAN IPs, SSH strings, key paths, emails, or `/home/<user>` paths (sole documented exception: `node` as named by `hc`).

**`AgentsStatusReport` (`ok: true`):**

```json
{
  "ok": true,
  "schemaVersion": "1",
  "checkedAt": "2026-12-26T00:00:00.000Z",
  "durationMs": 210,
  "source": "agents",
  "nodes": [
    {
      "node": "kraal-vm-1",
      "status": "ok",
      "reasonCode": "TELEMETRY_OK",
      "latencyMs": 95,
      "data": {
        "agents": [
          {
            "address": "kraal-vm-1/t1",
            "terminal": "t1",
            "engine": "claude",
            "model": "claude-opus-4-6",
            "state": "working",
            "telemetryStatus": "MEASURED",
            "usedTokens": 42000,
            "windowTokens": 200000,
            "windowPercent": 21,
            "compactPercent": 26.3,
            "measuredAt": "2026-12-26T00:00:00.000Z",
            "pid": 4123,
            "sessionId": "session-example"
          }
        ]
      }
    }
  ]
}
```

- `nodes[].status`: `"ok" | "offline" | "error" | "timeout"`
- `nodes[].reasonCode`: `"TELEMETRY_OK" | "NODE_OFFLINE" | "NODE_NOT_IN_HC" | "TELEMETRY_TIMEOUT" | "TELEMETRY_COLLECTION_ERROR"`
- `agents[].engine`: `"claude" | "agy"`
- `agents[].state`: `"working" | "idle" | "done" | "blocked" | null`
- `agents[].telemetryStatus`: `"MEASURED" | "NOT_YET_MEASURED" | "NO_COLLECTOR"`
- `agents[].compactPercent`: percentage **spent** toward auto-compact (`0`–`100+`) when the harness reports `used_percentage` against a compaction threshold below 95% of the context window (both Claude Code and `agy >= 1.5.30`); `null` when unknown (rendered as the `—` placeholder in table output, e.g., older `agy`, full-window reporting, or before first turn), **never `0`**. `windowPercent` is always computed from `usedTokens / windowTokens`. False `0`-token readings from resumed harnesses map to `null` / `NOT_YET_MEASURED`.
- `agents[].pid` and `agents[].sessionId`: emitted in CLI output only and **omitted from MCP** (`kraal_agent_status`).

### `kraalctl mcp` (Read-Only MCP Server)

`kraalctl mcp` runs a read-only Model Context Protocol server (`@modelcontextprotocol/server@2.6.0`) over **`stdio`** transport (see [ADR 0011](docs/decisions/0011-core-first-cli-mcp-ui.md)).

- **Exposed tools:**
  - `kraal_node_status` — returns the structured `NodesStatusResult` for all Kraal VM nodes declared in `~/.config/kraal/nodes.json`.
  - `kraal_node_check` — runs the read-only `NodeCheckReport` diagnostics against a single target Kraal node.
  - `kraal_agent_status` — returns the structured read-only `McpAgentsStatusResult` (supports optional `local: true` and timeout budgets). **`sessionId` and `pid` are omitted from MCP output** (CLI-only).
- **Safety posture:** All tools declare `readOnlyHint: true`, `destructiveHint: false`, and `idempotentHint: true`. The server exposes **zero mutating lifecycle tools** (`host prepare`, `node init`, `node sync --apply`) and **zero arbitrary command execution tools**.

Sample MCP client configuration:

```json
{
  "mcpServers": {
    "kraal": {
      "command": "kraalctl",
      "args": ["mcp"]
    }
  }
}
```

---

## Publishing & Maintainer Bootstrap (npm Trusted Publishing)

`kraalctl` is released via GitHub Actions (`.github/workflows/publish.yml`) using **npm OIDC Trusted Publishing** with SLSA provenance (`npm publish <tarball> --provenance --access public`, Node 26 + `npm >= 11.5.1`, least-privilege `permissions: { contents: read, id-token: write }`, and **zero `NPM_TOKEN` secrets**). Each release packs the tarball, verifies it in a clean Node container (`scripts/smoke-pack.sh`), and publishes that exact verified `.tgz`.

### One-Time Manual Maintainer Bootstrap

Because npm Trusted Publishing requires the package to already exist on npmjs.com before a trust policy can be attached, a maintainer performs this bootstrap **once** for the initial `0.x` release:

1. **Publish the initial `0.x` release manually with 2FA:**
   ```bash
   pnpm check
   npm publish --access public
   ```
2. **Attach the GitHub Actions Trusted Publisher (`npm >= 11.15.0`):**
   ```bash
   npm trust github kraalctl \
     --file publish.yml \
     --repository The-Dave-Stack/kraal-platform
   ```
   *(Or configure the equivalent Trusted Publisher rule for `.github/workflows/publish.yml` in the package's Settings page on npmjs.com.)*
3. **Subsequent releases:** Pushing a `v*` tag (e.g., `v0.1.1`) or triggering `workflow_dispatch` runs `.github/workflows/publish.yml` automatically via OIDC with `--provenance` and zero stored npm tokens.

---

## Repository Topology

Kraal and our Cookout fork live as **two separate sibling repositories** under the `The-Dave-Stack` GitHub organization (no Git submodules — see [ADR 0002](docs/decisions/0002-two-sibling-repos-no-submodule.md)):

- **`The-Dave-Stack/kraal-platform`** (this repo): multi-machine node core, `kraalctl` CLI (alias `krl`), placement/scheduler, architecture, ADRs, and optional adapters.
- **`The-Dave-Stack/cookout`** (sibling MIT fork of `mattpocock/cookout`): optional shared human+agent board extended with custom features while staying cleanly synced with upstream releases (see [Cookout Fork Strategy](docs/cookout-fork-strategy.md)).

The tested Cookout version is tracked in [`cookout-compat.txt`](cookout-compat.txt).

---

## Documentation Map

- [Vision](docs/vision.md) — building blocks, differentiators, the five swappable interfaces, and open questions.
- [Architecture (v0.2)](docs/architecture.md) — federated topology, core contracts, security boundaries, and milestones (M0–M4).
- [Threat Model (M0 complete)](docs/threat-model.md) — `NodeTransport` & node security controls required before M1.
- [M0 `herdr` Remote Audit](docs/m0-herdr-remote-audit.md) — verified native multi-machine capabilities in `hc 0.1.23` and `herdr-app 0.1.21`.
- [M1 Incus VM Node Runbook](docs/m1-incus-node-runbook.md) — verified provisioning steps, gotchas, and references to `kraalctl host prepare`, `kraalctl node init`, `kraalctl node check`, and `kraalctl node sync`.
- [Cookout Fork Strategy](docs/cookout-fork-strategy.md) — upstream provenance-based release sync, workflow safety, separate migrations, and SDK-first `PATCHES.md` discipline.
- [Cookout Upgrade & Fork Sync Runbook](docs/cookout-upgrade-runbook.md) — reusable, zero-private-data procedure for Postgres `PGDMP` backups (`pg_restore`), asset-store checks, atomic upgrades, `0.29+` wake-command safety, and rollback.
- [Architecture Decision Records](docs/decisions/) — ADRs `0001`–`0012` (including [ADR 0010: `kraal-platform` / `kraalctl` / `krl` branding](docs/decisions/0010-branding-kraal-platform-kraalctl.md), [ADR 0011: Core-First Architecture for CLI, MCP, and Dual UIs](docs/decisions/0011-core-first-cli-mcp-ui.md), and [ADR 0012: VM Node Topology, Explicit Node Registry, and Node Autonomy](docs/decisions/0012-vm-node-topology-and-autonomy.md)).
- [Reference Notes](docs/references/) — distilled patterns for multi-owner hubs, policy/gates concepts, `herdr-app` + Cookout integration, and structured board action buttons.
- [Project State](STATE.md) — live milestone status and next actions.

---

## Open Questions (Pending Maintainer Decision)

1. **Component licenses:** Verify and align licenses for `parallel-work` and `pw-desk`. (`kraal-platform` / `kraalctl` is **MIT**; `herdr-core` / `hc` is **Apache-2.0**, verified in M0; `cookout` is **MIT** since 2026-12-20, commit `f9078b2`, with `0.25.0` as the first release after it.)
2. **v1 scope:** Ship `parallel-work` multi-machine execution from v1, or start with Answer + Review modes first?
3. **Distribution:** Self-hosted only, or hosted/cloud offering later?
4. **Model credentials on shared team hosts:** Per-person seats in isolated VMs vs. organization API keys.
