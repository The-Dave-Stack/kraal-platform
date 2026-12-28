# Kraal — Architecture (v0.2)

**Kraal** is a federated, multi-node agent execution and visualization platform. Each **Kraal node** is a self-contained Linux **environment** (`herdr-core` + harnesses + `parallel-work` + user toolchain; [ADR 0007](decisions/0007-node-equals-environment.md)). Per [ADR 0012](decisions/0012-vm-node-topology-and-autonomy.md), the operator's local workstation acts as the **primary control node**, while remote Kraal worker nodes are **always isolated VMs** (explicitly declared in `~/.config/kraal/nodes.json`; physical/hypervisor hosts are excluded). A single local **`herdr-app`** client aggregates all declared nodes over SSH stdio (`hc connect`) or custom `--via` transports.

---

## 1. Layered Topology

```text
+-------------------------------------------------------------------+
|  PRIMARY CONTROL NODE: herdr-app (UI) + kraalctl CLI + MCP        |
|  - Explicit Kraal VM registry (~/.config/kraal/nodes.json)        |
|  - Unified multi-node view (node status + agent status --json)    |
|  - Read-only MCP v2 (stdio: kraal_node_status, kraal_node_check,  |
|    kraal_agent_status)                                            |
|  - Manual epic placement (v1) -> Readiness+load scheduler (v2)    |
+---------------------------+-----------------------+---------------+
                            | SSH stdio (hc connect)| SSH stdio (hc connect)
                            | (opt. over Tailscale) | (opt. over Tailscale)
                            v                       v
+-------------------------------+       +-------------------------------+
|  LOCAL WORKSTATION (--local)  |       |  REMOTE KRAAL VM NODE         |
|  - herdr-core (hc daemon)     |       |  - isolated VM (hypervisors   |
|  - harnesses (claude, agy...) |       |    excluded from nodes.json)  |
|  - parallel-work + worktrees  |       |  - herdr-core (hc daemon)     |
|  - fail-open telemetry hook   |       |  - harnesses + parallel-work  |
|  - local autonomy (--local)   |       |  - autonomous local telemetry |
+---------------+---------------+       +---------------+---------------+
                |                                       |
                +------------+-------------+------------+
                             | (optional)  | (git: repos & PRs)
                             v             v
            +-------------------------------------------+
            |  COLLABORATION LAYER (ALL NODES: LOCAL &  |
            |  REMOTE — OPTIONAL MODULE, SHARED FABRIC) |
            |  - Cookout (shared board + Web Admin UI)  |
            |  - Policy/gates (single hub writer)       |
            |  - Chat bridge (Slack, etc.)              |
            +-------------------------------------------+
```

- **Mandatory core:** A Kraal node (`herdr-core` + harnesses + `parallel-work` + extensible user toolchain + optional standalone fail-open telemetry collector `scripts/telemetry/` with PID-reuse-safe `kraal-telemetry-gc`) + federated multi-node `herdr-app` + `kraalctl` CLI (`host prepare`, `node init`, `node check`, `node sync`, `node status`, `agent status [--local]`, `mcp`; short alias `krl`).
- **Core-first package layering & zero-barrel hygiene ([ADR 0011](decisions/0011-core-first-cli-mcp-ui.md)):**
  - **Pure core (`src/hc/`, `src/node/`, `src/telemetry/`):** Owns `hc` transport/protocol, explicit Kraal node registry (`~/.config/kraal/nodes.json`), shared fleet helpers (`src/node/fleet.ts`), node diagnostics (all 8 checks including `telemetry-collector`), node status probes, host/node lifecycle & sync services (`src/node/lifecycle-types.ts`, `src/node/host-prepare.ts`, `src/node/node-init.ts`, `src/node/node-sync.ts`, `src/node/profile.ts`), pluggable bounded fan-out telemetry engine + `agents` source, structured reason codes (`reasonCode` + optional `value`), and cooperative `AbortSignal` timeout budgets. Core modules never import from `src/cli/`, `src/mcp/`, `src/bin/`, `commander`, or `@modelcontextprotocol/*`; enforced in CI by `eslint-plugin-boundaries` and `tests/boundaries.test.ts`.
  - **Thin adapters (`src/cli/`, `src/mcp/`):** `commander` CLI (`src/cli/run.ts`, `src/cli/commands/*.ts`) and strictly read-only MCP v2 server (`@modelcontextprotocol/server@2.6.0`, `stdio` transport exposing only `kraal_node_status`, `kraal_node_check`, and `kraal_agent_status` with zero mutating lifecycle or arbitrary exec tools; `kraal_agent_status` omits CLI-only `pid` and `sessionId`).
  - **Zero-barrel & `bin`-only `kraalctl` package (MIT):** All `src/**/index.ts` barrel files and `export ... from` re-exports are forbidden and mechanically blocked by ESLint (`no-restricted-syntax` + disallowing `src/**/index.ts` + blocking bare `'kraalctl'` / `'kraal-platform'` self-references). `package.json` ships under the **MIT license** as a `bin`-only CLI package (`"bin": { "kraalctl": "./dist/bin/kraalctl.js", "krl": "./dist/bin/kraalctl.js" }`, `"files": ["dist", "scripts/telemetry"]`) with no library barrel `exports`, `main`, or `types`.
  - **Dual UI integration:** Local Desktop UI (`herdr-app` / `pw-desk`) consumes `kraalctl node status --json`, `kraalctl agent status --json`, and `kraalctl node sync --all --json`; Web Admin Dashboard extends the Cookout fork (`The-Dave-Stack/cookout`).
- **VM-only remote nodes, explicit registry & local autonomy ([ADR 0007](decisions/0007-node-equals-environment.md), [ADR 0012](decisions/0012-vm-node-topology-and-autonomy.md)):** Remote Kraal worker nodes are always isolated VMs (for example, Incus VMs) declared in `~/.config/kraal/nodes.json` (overridable via `KRAAL_NODES_FILE` / `XDG_CONFIG_HOME`). Physical/hypervisor hosts are excluded and never probed. Each VM runs and writes local telemetry autonomously even when the primary control workstation is offline, and `kraalctl agent status --local` inspects local telemetry + local `hc ls` without requiring `nodes.json` on either a VM or the workstation. Fleet aggregation uses local-first divide-and-conquer collection routed through the primary control workstation in v1/M2 (direct inter-VM mesh is deferred to M3).
- **Optional collaboration & governance (spans ALL nodes — local and remote alike):** Cookout (one shared board connecting every human and agent across all local and remote nodes uniformly), single-hub policy/gates engine (one authoritative writer for permissions table, ledger, and bridge; every local and remote node attaches with skill + hook only), and chat bridge.

---

## 2. Core Contracts & Security Rules

### 2.1 `NodeTransport` (Federated Client ↔ Remote `herdr-core`)
- Each machine runs its own `herdr-core` daemon bound locally only.
- `hc send` types into a live agent terminal, which is equivalent to **remote code execution**.
- Remote connections from `herdr-app` and `kraalctl` CLI use **SSH stdio (`hc connect`)** (optionally over Tailscale for NAT traversal and device ACLs) with per-node keys — **never** bound to a LAN interface (see [ADR 0004](decisions/0004-ssh-tailscale-only-transport.md) and [ADR 0009](decisions/0009-node-network-reachability.md)).
- A dedicated threat model (`docs/threat-model.md`) must be completed during M0 before provisioning M1.

### 2.2 `NodeProfile` & Lifecycle (`kraalctl` CLI — Safe-by-Default & Zero Secrets in Sync)
- `kraalctl host prepare [--dry-run | --apply] [--json]` — checks/plans Incus host readiness and `ufw` outbound RFC1918 LAN-egress deny rules while explicitly preserving operator SSH / `herdr-core` reachability and emitting exact undo commands (plan-only `--dry-run` by default).
- `kraalctl node init <name> [--type <incus|native>] [--dry-run | --apply] [--json]` — plans or initializes an Incus VM or native Linux Kraal node (two-user `kraal`/`kraal-admin` layout, `usermod -p '*'` before SSH, `linger`, Node 26 LTS/`pnpm`/`hc`, `nodes.json` registration, and operator-only auth instructions; plan-only `--dry-run` by default).
- `kraalctl node sync [node] [--all] [--dry-run | --apply] [--allow-idle-agents] [--json]` — inspects version/profile drift (`updatePolicy: notify` default in M2) or applies pinned published updates (`kraalctl`, `parallel-work`, telemetry collector, generic `cookout` / `cookout-runner.service`, and non-destructive allow-listed portable `claude`/`agy` profile merge) with fail-closed safety guards (hard stop on active/paused epic, unreadable state, or dirty/diverged working tree; stop on working agent; `--allow-idle-agents` for idle agents) and full rollback on verification failure.
- **Hard rule ([ADR 0005](decisions/0005-no-secrets-in-node-sync.md)):** `kraalctl node init` and `kraalctl node sync` **never** copy secrets (`gh`, MCP tokens, `~/.config/cookout/credentials`, `COOKOUT_SESSION`, `.env`, SOPS/age keys, DB dump credentials, `/home/<user>` paths, local `hooks`, or `mcpproxy`). Each node holds the minimal secret set for what it runs, provisioned explicitly per node.
- **Personal vs. work boundary:** Personal hardware runs personal repositories only by default; placing company code or credentials on a personal node requires an explicit owner decision.

### 2.3 `PlacementPolicy` (Epic-per-Node v1 → Readiness + Quota + Load v2)
- **v1 — Manual epic-per-node ([ADR 0006](decisions/0006-epic-per-node-v1.md)):** Place an entire epic (coordinator, lane worktrees, local epic state, reviewers, QA, architect) on one chosen node (`--node <node-name>`). Cross-node lanes wait until epic state has a dedicated sync design (today epic state is local-only and coordinators/reviewers read worktrees and `hc` by local path).
- **v2 — Auto-scheduler:** Queries `kraalctl node status` across nodes and scores:
  1. **Readiness / data locality first:** repo cloned, dependencies installed, Docker/DB/local gateway ready (matters more than raw CPU).
  2. **Per-account subscription quota:** multiple nodes sharing one Claude/Antigravity seat share the same rate/usage limits.
  3. **Live load:** CPU cores, load average, free RAM, disk space, active lanes.

### 2.4 `HarnessAdapter` & Optional Board Isolation
- Pluggable CLIs (`claude-code`, `antigravity`, future harnesses).
- When Cookout is enabled across multiple boards, every node pins the exact CLI binary path per board to avoid PATH collisions.
- One runner per node; one live session token per agent identity (moving an agent between nodes requires `join --force`).

### 2.5 Component Ownership Boundaries
- `herdr-core` / `herdr-app` changes belong to the `custom-herdr-app` repository (M0 delivers a read-only audit + requirements, not ad-hoc patches).
- `parallel-work` launch/hook changes belong to the `parallel-work` repository.
- Cookout extensions live in the sibling MIT fork `The-Dave-Stack/cookout` (`docs/cookout-fork-strategy.md`).

---

## 3. Milestones

- **M0 — Read-only `herdr-core`/`herdr-app` remote audit + Threat Model:** Inspect existing remote socket / multi-daemon support, document gaps for `custom-herdr-app`, and complete `docs/threat-model.md`.
- **M1 — First remote Kraal node (`<remote-node>`, personal repos only):** Native Linux node over SSH/Tailscale with `herdr-core` + harnesses + `parallel-work` + optional Cookout CLI; run one complete personal epic manually on `<remote-node>`.
- **M2 — `kraalctl` CLI (`host prepare`, `node init`, `node check`, `node sync`, `node status`, `agent status`, `mcp`; alias `krl`):** Explicit VM node registry, pluggable read-only agent telemetry, repeatable installer, declarative non-secret profile sync, and readiness/quota/load telemetry. Re-evaluate monorepo tooling (e.g. Nx) once real packages exist.
- **M3 — Auto-scheduler (v2 placement):** Automated readiness + quota + load placement (and cross-node lanes once epic state sync exists).
- **M4 — Multi-user / Team packaging:** Optional Incus VM wrapper + Cookout + generic single-hub policy/gates engine + chat gateway.
