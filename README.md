# DuoStack

**Multi-Project AI Control Plane & Durable Workflow Automation Engine**

DuoStack is a single, event-sourced orchestration platform that lets developers and teams run **multiple simultaneous projects** across **any connected AI client, IDE, CI runner, webhook, or cron trigger**—with deterministic crash recovery, lease-based handoffs, fair-share scheduling, and zero cloud lock-in.

* **Project 1** can run `Claude Desktop Chat #1` + `Google Antigravity` (`plan`, `build`, `browser`).
* **Project 2** can run simultaneously on `Claude Desktop Chat #2` + `Cursor` / `VS Code` + `GitHub Actions`.
* **SRE & Ops Workflows** can run cron/webhook DAGs with Human-in-the-Loop approvals, exponential backoff + jitter retries, Saga rollbacks, and Dead-Letter Queue (DLQ) replay.

<p align="center">
  <img src="img/architecture.svg" alt="DuoStack Control Plane and Pluggable Architecture" width="900"/>
</p>

---

## Why DuoStack

| Problem | Without DuoStack | With DuoStack |
|---|---|---|
| **Agent quota / context cliff** | Start over and re-explain architecture & half-written diffs | Lease expires automatically; fallback agent reconciles exact `git diff` + validation steps |
| **Multi-project fragmentation** | Tools overwrite each other or mix context across open chats | Per-project partitioned event streams, fair-share round-robin scheduling, and source bindings |
| **Token bloat** | Re-reading full repo indices (~4,000+ tokens) on every session | `StacklitBridge` shrinks orientation reads by **87.5%–93.7%** (~250–500 tokens) |
| **Brittle webhook/cron automations** | Retries double-execute side effects; crashes lose in-flight state | `Idempotency-Key` dedup, backoff + full jitter, Saga rollback, and DLQ replay |
| **Cloud lock-in & bill shock** | Locked to one cloud DB or SaaS orchestrator | Pluggable `--storage=local` (zero DB deps) and `--storage=postgres` + crash-resumable `migrate` |

<p align="center">
  <img src="img/workflow-lifecycle.svg" alt="Durable Workflow Lifecycle, Retries, and DLQ" width="900"/>
</p>

---

## Core Capabilities

### 1. Multi-Agent IDE & MCP Coordination (`v1` Core + `19` MCP Tools)
* **Lease-Based Ownership:** Every claimed task has a 20-minute heartbeat lease (`LeaseRenewed` / `TaskLeaseExpired`) preventing concurrent edits.
* **Intent Before Action:** Agents write `TaskStepPlanned` (target files, validation commands, explicit rollback `nextActionIfFailure`) *before* editing code, enabling deterministic takeover via `GET /tasks/:id/reconcile`.
* **Modern Client Discovery:** `duostack init` automatically configures `.duostack/claude-mcp.json`, `.duostack/antigravity-mcp.json`, workspace `AGENTS.md`, and `SKILL.md`.
* **Stdio-Safe MCP Transport:** Dedicated `duostack mcp` mode routes logs strictly to `stderr` so JSON-RPC streams for Claude Desktop and Antigravity remain clean.

### 2. Multi-Project Durable Workflow Engine (`src/workflow/`)
* **Declarative YAML/JSON DAGs:** Topological cycle detection via Kahn's algorithm, dependency resolution, safe non-`eval` conditional edges, and cron/webhook/manual triggers.
* **Fair-Share Multi-Project Scheduler:** Deficit Round-Robin + per-project `maxConcurrentRuns` prevents a heavy batch in Project A from starving Project B.
* **Security-Hardened Executors:**
  * `http_request` with **SSRF Guard** (blocks cloud metadata `169.254.169.254` and private CIDRs by default) and automatic `[REDACTED]` secret masking.
  * `shell_exec` isolated to the project's working directory with strict timeouts.
  * `ai_agent` capability-matched dispatch across project-bound sources (`claude`, `antigravity`, `cursor`, `vscode`, etc.).
  * `human_approval` HITL gate pausing workflow execution at zero compute cost until approved.
* **Fault Tolerance:** Exponential backoff with full jitter, Saga compensation (`onFailureStepId`), and Dead-Letter Queue (`dlq_items`) replay.

### 3. Pluggable Storage, Security & Resumable Migration (`src/storage/`)
* **Dual Storage Engines:**
  * `--storage=local`: Zero-dependency partitioned JSONL + atomic registry (`tmp → fsync → rename`), running in `O(batch)` memory.
  * `--storage=postgres`: Production PostgreSQL (`UNIQUE(project_id, version)` optimistic concurrency, `UNIQUE(project_id, idempotency_key)`) + Redis (Lua atomic distributed locks, rate limiting, SSE pub/sub).
* **Cryptographic Isolation:** **AES-256-GCM** encrypted project secrets with per-tenant AAD (`projectId:secretName`), `scrypt` salted password hashes, and SHA-256 hashed API keys.
* **Crash-Resumable Migrator & Cold Archiver:** Streaming keyset migration (`globalSeq > cursor`), rolling SHA-256 parity verification, `draining` read-only fencing, `--throttle` for low-RAM nodes, and `.jsonl.gz` cold archives.

---

## Quick Start (Local Mode)

### Prerequisites
* **Node.js 20+**
* **Git**
* Optional: Claude Desktop, Google Antigravity, Cursor, Docker + Docker Compose

### Install & Build
```bash
git clone https://github.com/atharvasingh7007/duostack.git
cd duostack
npm install
npm run build
npm link   # exposes `duostack` globally
```

### Bootstrap a Project
```bash
cd /path/to/your-project
npx stacklit@0.3.0 init --hook   # optional: generates stacklit.json repo index
duostack init --project .
duostack serve --project .
```

Open **[http://127.0.0.1:3747/dashboard](http://127.0.0.1:3747/dashboard)** for the live SSE status dashboard.

### Connect Claude Desktop / Antigravity via MCP
Merge `.duostack/claude-mcp.json` (or `.duostack/antigravity-mcp.json`) into your client config:

```json
{
  "mcpServers": {
    "duostack": {
      "command": "node",
      "args": [
        "/path/to/duostack/dist/cli/index.js",
        "mcp",
        "--project",
        "/path/to/your-project",
        "--agent",
        "claude"
      ]
    }
  }
}
```

---

## CLI Reference

| Command | Description |
|---|---|
| `duostack init --project <path>` | Bootstrap `.duostack/`, configs, `AGENTS.md`, skills, and `ProjectInitialized` event |
| `duostack serve --project <path> [--port 3747] [--host 127.0.0.1] [--mcp]` | Start orchestrator, REST API, SSE dashboard, and optional MCP |
| `duostack mcp [--project <path>] [--agent claude\|antigravity]` | Start stdio MCP server (attaches to running API or auto-starts orchestrator) |
| `duostack status [--port 3747]` | Print live agent health, active leases, and task counts |
| `duostack handoff --task <id> --to <agent>` | Force manual task handoff between agents |
| `duostack efficiency --project <path>` | Detect workflow waste patterns and token efficiency recommendations |
| `duostack dashboard` | Open live SSE dashboard in browser |

---

## Architecture Layout

```text
duostack/
├── src/
│   ├── schemas/        # Event, Task, Agent, Project, SourceBinding & Workflow DAG schemas
│   ├── storage/        # Pluggable Local & PostgreSQL/Redis stores, AES-GCM secrets, Resumable Migrator
│   ├── workflow/       # DAG parser, Fair-Share scheduler, Cron, Retry/Jitter, Executors, DLQ
│   ├── core/           # Legacy v1 orchestrator, event store, snapshot builder, StacklitBridge
│   ├── api/            # Express REST API (31 endpoints) + SSE live dashboard
│   ├── mcp/            # 19 stdio MCP tools (ds_orient, ds_create_task, ds_plan_step, etc.)
│   ├── cli/            # Commander CLI commands
│   └── __tests__/      # 259 automated unit, security, workflow, migration & API tests
├── scripts/            # Deployment, healthcheck, backup, log rotation & rollback scripts
├── img/                # Architecture & lifecycle SVG diagrams
├── Dockerfile          # Multi-stage Alpine production build (non-root node user)
├── docker-compose.yml  # Containerized deployment with healthcheck & resource limits
└── Jenkinsfile         # Declarative CI/CD pipeline
```

---

## Running Tests & Verification

```bash
npm run typecheck       # Strict TypeScript check
npm test                # Run all 16 test files (259 tests)
npm run test:coverage   # Run tests with V8 coverage thresholds
npm run build           # Compile dist/
```

---

## Roadmap
- [x] **Milestone 1:** Multi-project/source domain, Local & PostgreSQL/Redis pluggable storage, Durable Workflow Engine (DAG, Fair Scheduler, Retries/Jitter, HITL, Saga, DLQ), Crash-Resumable Migrator & Cold Archiver (`259 tests passing`).
- [ ] **Milestone 2:** JWT Auth & Scoped Project Keys (`ds_proj_...`), Anti-IDOR Tenant Guard, HTTP Idempotency & Rate Limiting, Session-Aware Multi-Project MCP, Upgraded SSE Dashboard.
- [ ] **Milestone 3:** SRE Observability (`pino` JSON logs, OpenTelemetry traces, Prometheus `/metrics`, Grafana dashboards & Alertmanager).
- [ ] **Milestone 4:** Switchable AWS Terraform (`managed_aws` ↔ `self_hosted_sre`), ECR/CD GitHub Actions with auto-rollback, and `k6` load & chaos testing.

## License

MIT
