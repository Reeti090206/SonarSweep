# SonarSweep – The Autonomous Tech Debt Night Crew

**SonarSweep** is an autonomous, crash-safe multi-agent system built with **Future AGI Omega**, **Google Gemini**, **Tirion CLI**, and **SonarQube Cloud** for the Night Shift competition.

While your team is offline, SonarSweep monitors SonarQube Cloud for bugs, vulnerabilities, and code smells, designs safe fix plans, applies verified fixes on isolated Git branches using Tirion, runs your test suite, and generates a **Morning Report** for human review. **It never automatically merges or deploys code.**

---

## Architecture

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

## What We Built

### 1. Three Specialist Agents (`src/agents/`)
- **Agent 1 – Sonar Scout (`src/agents/sonar-scout.ts`):** Connects to SonarQube Cloud, categorizes issues into `BUG`, `VULNERABILITY`, and `CODE_SMELL`, detects and skips duplicates, and prioritizes issues by severity and impact using Gemini (`runAgent` from `@future-agi/omega-sdk`).
- **Agent 2 – Fix Planner (`src/agents/fix-planner.ts`):** Safely reads the target source file inside the repository (blocking path traversal and sensitive files like `.env`, `.key`, `.pem`), analyzes the root cause, produces a minimal step-by-step fix plan, assesses risk (`low` / `medium` / `high`), and enforces a human-approval gate for high-risk, `VULNERABILITY`, or `BLOCKER` issues.
- **Agent 3 – Tirion Worker (`src/agents/tirion-worker.ts`):** Runs Tirion CLI headlessly (`tirion --prompt ... --mode build --prompt-permission-mode allow-and-record --timeout ... -C ...`) supervised by Omega's `SubagentSupervisor` and `FileSubagentSessionStore`. It creates an isolated `sonarsweep/<issue-key>` branch, runs the repository's test suite after changes, and commits only if tests pass.

### 2. Crash-Safe Omega Orchestration & 6-Hour Night Shift (`src/orchestrator/`)
- **Checkpointed Workflows (`src/orchestrator/night-shift.ts`):** Coordinates all three agents using Omega's `createOmega`, `defineWorkflow`, `inputStep`, `toolStep`, `outputStep`, and `createWorkflowCheckpointer` backed by `FileWorkflowRunStore` (`runs/state/workflow-runs.json`).
- **Persistent State & Deduplication (`src/storage/state-store.ts`):** Atomically persists `completedTaskIds`, `pendingTaskIds`, `pendingIssues`, `agentOutputs`, `currentStage`, `lastCheckpoint`, and timestamps to `runs/state/nightshift-state.json` so interrupted runs resume cleanly without repeating completed tasks.
- **6-Hour Autonomous Session (`src/night-shift-daemon.ts`):** Runs continuous scheduled polling cycles for up to 6 hours (`21600000` ms) with configurable retry policies, API call budgets, controlled concurrency, and graceful shutdown (`src/stop.ts` or `SIGINT`/`SIGTERM`).

### 3. External Integrations, Logging & Reporting
- **SonarQube Cloud (`src/integrations/sonarqube.ts`):** Authenticates via `SONARQUBE_TOKEN` to fetch open issues, severities, and statuses, and checks the Quality Gate (`src/utils/check-quality-gate.ts`).
- **Git & GitHub (`src/integrations/git.ts`, `src/integrations/github.ts`):** Creates isolated feature branches, blocks direct pushes to `main` or `master`, and opens Pull Requests for human review using `GITHUB_TOKEN`.
- **Timestamped Logs & Morning Reports (`src/storage/run-logger.ts`, `src/reports/morning-report.ts`):** Writes secret-redacted JSONL logs (`sessionId`, `timestamp`, `agentName`, `taskId`, `stage`, `status`, `error`) into `runs/` and generates a Markdown Morning Report in `reports/` summarizing discovered, analyzed, proposed, completed, rejected, and failed items.

---

## Security & Safety Guarantees

- **No hardcoded secrets:** All keys (`GEMINI_API_KEY`, `SONARQUBE_TOKEN`, `GITHUB_TOKEN`) are read from `.env` / environment variables and redacted from logs and reports via `redactSecrets()`.
- **No auto-merge or auto-deploy:** All fixes stay on isolated `sonarsweep/<issue-key>` branches (or open PRs) for human review.
- **Sensitive file protection:** Fix Planner automatically rejects changes to `.env`, `.key`, `.pem`, or paths outside the target repository.

---

## Project Structure

```text
SonarSweep/
├── src/
│   ├── agents/          # Sonar Scout, Fix Planner, Tirion Worker
│   ├── orchestrator/    # Omega crash-safe workflow & 6-hour session loop
│   ├── integrations/    # SonarQube Cloud, Git, and GitHub clients
│   ├── storage/         # Persistent state store & timestamped JSONL logger
│   ├── reports/         # Morning Report generator
│   ├── utils/           # Connectivity, QA, demo, and helper utilities
│   ├── config.ts        # Environment & secret-redaction configuration
│   ├── types.ts         # Shared TypeScript interfaces
│   ├── index.ts         # Single-cycle entry point
│   ├── night-shift-daemon.ts  # 6-hour autonomous session runner
│   ├── stop.ts          # Graceful stop signal command
│   └── resume.ts        # Crash-recovery resume command
├── tests/               # Unit, integration, orchestrator & crash-recovery tests
├── runs/                # Timestamped JSONL logs & persistent checkpoint state
├── reports/             # Generated Morning Reports
├── data/                # Local data directory
├── .env.example         # Environment variable template (copy to .env)
├── .gitignore           # Excludes .env, node_modules, dist, coverage, runtime logs
├── sonar-project.properties
├── package.json
└── tsconfig.json
```

---

## Setup & Commands (For Any Developer / Any Repository)

Every user and repository gets an isolated workspace under `runs/<owner>-<repo>/` and `reports/<owner>-<repo>/`, so different repositories and credentials never mix.

### Getting Your Own API Keys (Fresh Clone)
1. **Gemini API Key (Google AI Studio):**
   - Go to <https://aistudio.google.com/apikey>, sign in, and click **Create API key**.
   - Copy the key into `GEMINI_API_KEY` in `.env` (never commit `.env`).
2. **SonarQube Cloud Token & Project Key:**
   - Sign in at <https://sonarcloud.io>, open **My Account → Security → Generate Tokens** for `SONARQUBE_TOKEN`, and copy your project's key from **Information** into `SONARQUBE_PROJECT_KEY`.
3. **GitHub Token:**
   - Create a Fine-grained Personal Access Token at <https://github.com/settings/tokens?type=beta> with **Contents** and **Pull requests** (`Read and write`) for your target repository.

```powershell
# 1. Clone SonarSweep and install dependencies (Node.js >= 22.18.0)
git clone https://github.com/Reeti090206/SonarSweep.git
cd SonarSweep
npm install

# 2. Create your local .env (excluded from Git)
Copy-Item .env.example .env

# 3. Configure your own repository and credentials in .env (or in PowerShell):
$env:GEMINI_API_KEY="your_gemini_api_key"
$env:GITHUB_REPO_URL="https://github.com/your-username/your-repo"
$env:GITHUB_TOKEN="your_github_token"
$env:SONARQUBE_URL="https://sonarcloud.io"
$env:SONARQUBE_TOKEN="your_sonarqube_token"
$env:SONARQUBE_PROJECT_KEY="your_sonarqube_project_key"
$env:SONARSWEEP_TARGET_REPO="C:\path\to\your\local-repo"

# 4. Verify live connections
npm run check:gemini
npm run check:integrations

# 5. Run TypeScript checks, unit/integration/crash-recovery tests, and coverage
npm run qa

# 6. Run SonarSweep (Windows PowerShell)
npm start                    # Single Night Shift cycle

# 5-minute testing
npm run test:5m              # Single-repo 5-minute test
npm run multi-repo:5m        # Multi-repo 5-minute test

# 30-minute testing
npm run test:30m             # Single-repo 30-minute test
npm run multi-repo:30m       # Multi-repo 30-minute test

# Unlimited competition mode (no 6h auto-shutdown; runs until manually stopped)
npm run competition          # Single-repo unlimited competition mode
npm run multi-repo:competition  # Multi-repo unlimited detached background worker

# Multi-repo discovery, status, resume & Dashboard UI
npm run multi-repo -- --discover
npm run multi-repo -- --repos owner/repo-a,owner/repo-b --duration 30
npm run multi-repo:status
npm run multi-repo:resume
npm run ui                   # Web Dashboard UI at http://localhost:4310

npm run stop                 # Graceful shutdown
npm run resume               # Resume single-repo run from last saved checkpoint
```
