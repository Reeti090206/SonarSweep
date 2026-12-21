# SonarSweep – The Autonomous Tech Debt Night Crew

**SonarSweep** is an autonomous, crash-safe multi-agent system built for the **Night Shift** competition using **Future AGI Omega**, **Google Gemini**, **Tirion CLI**, and **SonarQube Cloud**.

While your team sleeps, SonarSweep monitors SonarQube Cloud for bugs, vulnerabilities, and code smells, triages and prioritizes them, designs safe fix plans with human-approval gating for high-risk changes, applies verified fixes on isolated Git branches using Tirion, runs your test suite, and leaves a **Morning Report** for human review. **It never automatically merges or deploys code.**

---

## 1. Architecture Diagram

```mermaid
flowchart TD
    SQ["SonarQube Cloud (/api/issues/search)"] -->|"Open Issues"| ORCH["Omega Night Shift Orchestrator (src/orchestrator/night-shift.ts)"]
    ORCH -->|"Step 1: Triage & Deduplicate"| SCOUT["Agent 1: Sonar Scout (Gemini via Omega SDK)"]
    SCOUT -->|"Prioritized Queue"| PLANNER["Agent 2: Fix Planner (Gemini via Omega SDK)"]
    PLANNER -->|"Safe & Approved"| GATE{"Human Approval Gate"}
    PLANNER -->|"Unsafe / Sensitive Path"| REJECT["Rejected & Logged"]
    GATE -->|"Needs Human Review"| REJECT
    GATE -->|"Approved"| WORKER["Agent 3: Tirion Worker (Omega SubagentSupervisor + Tirion CLI)"]
    WORKER -->|"Checkout sonarsweep/<issue>"| GIT["Isolated Git Branch"]
    GIT -->|"Run Tests"| TESTS{"Tests Pass?"}
    TESTS -->|"Yes"| COMMIT["Commit on Branch (Never Merge)"]
    TESTS -->|"No"| FAIL["Record Failure on Branch"]
    ORCH <-->|"Superstep Checkpoints"| STORE["FileWorkflowRunStore + NightShiftStateStore"]
    ORCH -->|"JSONL Logs"| RUNS["runs/*.jsonl"]
    COMMIT --> REPORT["Morning Report (reports/*-morning-report.md)"]
    REJECT --> REPORT
    FAIL --> REPORT
```

---

## 2. Installation Instructions (Windows 11)

### Prerequisites
1. **Node.js `>= 22.18.0`** (verified on `v22.24.0`): <https://nodejs.org/>
2. **Git for Windows**: <https://git-scm.com/download/win>
3. **Tirion CLI** (coding worker):
   ```powershell
   $installer = (iwr -UseBasicParsing -ErrorAction Stop 'https://raw.githubusercontent.com/tirioncode/tirion/main/install.ps1').Content; & ([scriptblock]::Create([string] $installer))
   ```

### Clone & Install
```powershell
git clone https://github.com/Reeti090206/SonarSweep.git
cd SonarSweep
npm install
```

---

## 3. Environment-Variable Configuration

1. Copy the template file:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Open `.env` and fill in your credentials (never commit `.env` — it is excluded in `.gitignore`):

| Variable | Description |
| :--- | :--- |
| `GEMINI_API_KEY` | Google AI Studio API key for Gemini |
| `OMEGA_MODEL` | Model identifier (e.g., `google:gemini-3.5-flash` or `google:gemini-2.5-flash`) |
| `SONARQUBE_URL` | `https://sonarcloud.io` (or your SonarQube server URL) |
| `SONARQUBE_TOKEN` | SonarQube Cloud User Token |
| `SONARQUBE_PROJECT_KEY` | Project key from SonarQube Cloud **Information** page |
| `SONARQUBE_ORGANIZATION` | Organization key from SonarQube Cloud |
| `GITHUB_TOKEN` | Fine-grained GitHub PAT (`Contents` + `Pull requests` read/write) |
| `GITHUB_OWNER` | GitHub username or org (e.g., `Reeti090206`) |
| `GITHUB_REPO` | Repository name (e.g., `SonarSweep`) |
| `SONARSWEEP_TARGET_REPO` | Local path to the Git repo to fix (default `.`) |
| `SONARSWEEP_BASE_BRANCH` | Base branch to branch from (default `main`) |
| `SONARSWEEP_SESSION_MS` | Session duration in ms (default `21600000` = 6 hours) |
| `SONARSWEEP_POLL_INTERVAL_MS` | Polling interval in ms (default `300000` = 5 minutes) |
| `SONARSWEEP_MAX_RETRIES` | Max retries for transient failures (default `2`) |
| `SONARSWEEP_MAX_ISSUES_PER_CYCLE` | Max issues processed per polling cycle (default `5`) |

---

## 4. Gemini API Setup

1. Visit Google AI Studio: <https://aistudio.google.com/apikey> and create an API key.
2. Add `GEMINI_API_KEY=...` and `OMEGA_MODEL=google:gemini-3.5-flash` to `.env`.
3. Verify live connectivity through Omega:
   ```powershell
   npm run check:gemini
   ```
   Expected output: `SONARSWEEP_GEMINI_OK`.

---

## 5. Integrations

### Future AGI Omega (`@future-agi/omega-core` & `@future-agi/omega-sdk`)
- **Agents:** Defined using `agent()` and executed via `runAgent()` in `src/agents/sonar-scout.ts` and `src/agents/fix-planner.ts`.
- **Crash-Safe Workflows:** `src/orchestrator/night-shift.ts` uses `createOmega()`, `defineWorkflow()`, `inputStep()`, `toolStep()`, `outputStep()`, `createWorkflowCheckpointer()`, and `FileWorkflowRunStore` so every completed superstep is persisted to `runs/state/workflow-runs.json`.
- **Subagent Supervision:** `src/agents/tirion-worker.ts` supervises Tirion CLI runs using `SubagentSupervisor`, `CommandSubagentRunner`, `FileSubagentSessionStore`, `createShellSubagentProfile`, and `createSandbox({ mode: "local" })`.

### Tirion CLI
- Invoked headlessly by **Tirion Worker** on an isolated `sonarsweep/<issue-key>` branch using documented flags:
  `tirion --prompt "<plan>" --mode build --prompt-permission-mode allow-and-record --timeout <seconds> -C <repoDir>`
- Changes are tested immediately afterward and committed **only** to the feature branch (never merged or pushed to `main`).

### SonarQube Cloud
- `src/integrations/sonarqube.ts` fetches open issues from `/api/issues/search` with Bearer authentication.
- `src/utils/check-quality-gate.ts` (`npm run check:quality-gate`) inspects `/api/qualitygates/project_status` and open issues.
- `sonar-project.properties` configures coverage (`coverage/lcov.info`) and excludes `node_modules/`, `dist/`, `runs/`, `reports/`, `coverage/`, and `.env*`.

---

## 6. Specialist Agents

1. **Agent 1: Sonar Scout** (`src/agents/sonar-scout.ts`)
   - Fetches open SonarQube issues, categorizes them into `BUG`, `VULNERABILITY`, and `CODE_SMELL`, detects duplicates, prioritizes by severity + category, and outputs structured JSON rationales via Gemini.
2. **Agent 2: Fix Planner** (`src/agents/fix-planner.ts`)
   - Safely reads the target source file (blocking path traversal and sensitive `.env`/`.key`/`.pem` files), identifies root cause, proposes minimal fix steps, assesses risk (`low` / `medium` / `high`), rejects unsafe changes, and flags `high`-risk, `VULNERABILITY`, or `BLOCKER` fixes for human approval.
3. **Agent 3: Tirion Worker** (`src/agents/tirion-worker.ts`)
   - Enforces the approval gate, creates an isolated `sonarsweep/<issue-key>` Git branch, runs Tirion CLI under Omega's `SubagentSupervisor`, runs the project's test suite, and commits only if tests pass.

---

## 7. Crash-Recovery & Six-Hour Execution

### Commands
- **Start 6-hour autonomous Night Shift:** `npm run night-shift`
- **Stop gracefully (from another terminal):** `npm run stop`
- **Resume after an unexpected crash:** `npm run resume`
- **Run a single cycle:** `npm start`
- **Run live Gemini demo on a temporary repo:** `npm run demo`

### How Crash Recovery Works
1. `NightShiftStateStore` (`src/storage/state-store.ts`) atomically writes `runs/state/nightshift-state.json` (`.tmp` + rename) with `completedTaskIds`, `pendingTaskIds`, `pendingIssues`, `agentOutputs`, `currentStage`, `lastCheckpoint`, and timestamps.
2. Omega's `createWorkflowCheckpointer` persists each workflow superstep to `runs/state/workflow-runs.json`.
3. Running `npm run resume` reloads the saved state, checks `workflowThreadState()`, skips all completed tasks, and processes only the remaining pending tasks.

---

## 8. Example Execution Logs (`runs/*.jsonl`)

```json
{"sessionId":"nightshift-2026-12-21T16-28-18-794Z","timestamp":"2026-12-21T16:28:18.805Z","level":"info","agentName":"orchestrator","taskId":"session","stage":"idle","status":"running","message":"Started Night Shift session nightshift-2026-12-21T16-28-18-794Z"}
{"sessionId":"nightshift-2026-12-21T16-28-18-794Z","timestamp":"2026-12-21T16:28:18.928Z","level":"info","agentName":"omega-workflow","taskId":"task-nightshift-2026-12-21T16-28-18-794Z-BUG-1","stage":"idle","status":"running","message":"workflow.started"}
{"sessionId":"nightshift-2026-12-21T16-28-18-794Z","timestamp":"2026-12-21T16:28:19.251Z","level":"info","agentName":"orchestrator","taskId":"task-nightshift-2026-12-21T16-28-18-794Z-BUG-1","stage":"completed","status":"succeeded","message":"Completed task task-nightshift-2026-12-21T16-28-18-794Z-BUG-1 with status=fixed","data":{"issueKey":"BUG-1","branchName":"sonarsweep/bug-1"}}
```

---

## 9. Example Morning Report (`reports/*-morning-report.md`)

```markdown
# SonarSweep Morning Report

- **Session ID:** `nightshift-2026-12-21T16-28-18-794Z`
- **Current Stage:** `completed`
- **Total Execution Time:** 1.84s

## Session Metrics
- **Issues discovered:** 3
- **Issues analysed:** 3
- **Fixes proposed:** 2
- **Fixes completed:** 2
- **Tests passed:** 2
- **Tests failed:** 0
- **Pending human approvals:** 1
- **Recovery events:** 1

## Ready for Human Review (Never Auto-Merged)
- **BUG-1** (MAJOR BUG) in `src/app.ts` -> branch `sonarsweep/bug-1` (tests passed: yes)
```

---

## 10. Testing & Verification

```powershell
# TypeScript check + all unit, integration, and crash-recovery tests
npm test

# Full QA suite with LCOV coverage report (coverage/lcov.info)
npm run qa

# Live connectivity checks (requires .env)
npm run check:gemini
npm run check:integrations
npm run check:quality-gate
```

### Observed Verification Evidence
- `npm run qa`: **13/13 tests passed** across 7 suites (`91.47%` line coverage, `0` TypeScript errors).
- `npm run check:gemini`: Connected to `google:gemini-3.5-flash` and received `SONARSWEEP_GEMINI_OK`.
- `npm run check:integrations`: Connected to `https://sonarcloud.io` (`Reeti090206_SonarSweep`) and `https://api.github.com/repos/Reeti090206/SonarSweep`.
- `npm audit --omit=dev`: `0` vulnerabilities.
- **Note:** Only accelerated multi-cycle Night Shift tests have been executed; a full 6-hour wall-clock run has not yet been completed.

---

## 11. Demo Video Script (Under 3 Minutes)

- **0:00 – 0:30 | Problem & Vision:** Introduce **SonarSweep – The Autonomous Tech Debt Night Crew**. Explain how tech debt piles up in SonarQube while engineers focus on features, and how SonarSweep safely fixes low-risk issues overnight without ever auto-merging.
- **0:30 – 1:10 | Architecture:** Show the 3-agent pipeline: **Sonar Scout** (triage & deduplication) → **Fix Planner** (risk assessment & human-approval gate) → **Tirion Worker** (supervised CLI coding on isolated Git branches), all orchestrated by **Future AGI Omega**.
- **1:10 – 1:50 | Live Verification:** Run `npm run check:gemini`, `npm run check:integrations`, and `npm run qa` in PowerShell, showing real Gemini, SonarQube Cloud, GitHub connectivity, and 13/13 passing tests.
- **1:50 – 2:30 | Crash-Safe Recovery:** Highlight `tests/crash-recovery.test.ts` and `npm run resume` using Omega's `FileWorkflowRunStore` checkpoints, showing completed tasks are never repeated.
- **2:30 – 3:00 | Morning Report & Wrap-up:** Show a generated Morning Report in `reports/` and `runs/*.jsonl` logs, emphasizing human-in-the-loop branch review.
