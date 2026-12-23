# SonarSweep – The Autonomous Tech Debt Night Crew

**SonarSweep** is an autonomous, crash-safe multi-agent system built with **Future AGI Omega**, **Google Gemini**, **Tirion CLI**, and **SonarQube Cloud**.

Think of it as an overnight engineering assistant: while you are away, SonarSweep checks SonarQube Cloud for bugs, security vulnerabilities, and code smells, designs safe fix plans, applies fixes on separate Git branches using Tirion, runs your tests, and writes a clear **Morning Report** (and JSON reports) for you to review. **It never automatically merges or deploys code to `main`.**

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

## How SonarSweep Works (In Plain English)

### 1. Three Specialist Agents (`src/agents/`)
- **Agent 1 – Sonar Scout (`src/agents/sonar-scout.ts`):** Fetches open issues from SonarQube Cloud, groups them into bugs, vulnerabilities, and code smells, removes duplicates, and ranks the most important ones first using Google Gemini (`runAgent` from `@future-agi/omega-sdk`).
- **Agent 2 – Fix Planner (`src/agents/fix-planner.ts`):** Reads the affected source file safely (blocking path traversal and sensitive files like `.env`, `.key`, and `.pem`), figures out the root cause, writes a small step-by-step fix plan, and checks risk. High-risk, `VULNERABILITY`, or `BLOCKER` fixes are held for human approval instead of auto-applying.
- **Agent 3 – Tirion Worker (`src/agents/tirion-worker.ts`):** Runs Tirion CLI headlessly (`tirion --prompt ... --mode build --prompt-permission-mode allow-and-record --timeout ... -C ...`) under Omega's `SubagentSupervisor`. It creates an isolated `sonarsweep/<issue-key>` branch, runs your tests, and commits only if the tests pass.

### 2. Crash-Safe Orchestration & Long-Running Execution (`src/orchestrator/`)
- **Checkpointed Workflows (`src/orchestrator/night-shift.ts`):** Connects all three agents using Future AGI Omega (`createOmega`, `defineWorkflow`, `inputStep`, `toolStep`, `outputStep`, and `createWorkflowCheckpointer`) backed by `FileWorkflowRunStore`.
- **Crash Recovery (`src/storage/state-store.ts`):** Saves completed task IDs, pending issues, agent outputs, and the current stage atomically to disk. If your computer restarts or the process crashes, resuming picks up where it left off without repeating finished work.
- **Multi-Repository & Competition Mode (`src/orchestrator/multi-repo.ts`, `src/night-shift-daemon.ts`):** Supports scanning a single repository, a selected list of repositories (`sonarsweep.repos.json`), or all accessible repositories, either for a timed window (such as 5 minutes, 30 minutes, or 6 hours) or in unlimited competition mode until you stop it.

### 3. Integrations, Logs & Reports
- **SonarQube Cloud (`src/integrations/sonarqube.ts`, `src/utils/check-quality-gate.ts`):** Reads issues and Quality Gate status via `SONARQUBE_TOKEN`. If a repository is not yet verified on SonarCloud (`UNAVAILABLE`), SonarSweep marks it `ERROR` rather than falsely reporting `PASS`.
- **Git & GitHub (`src/integrations/git.ts`, `src/integrations/github.ts`):** Discovers accessible public/private repositories with `GITHUB_TOKEN`, clones isolated workspaces, creates feature branches, blocks direct pushes to `main`/`master`, and prepares Pull Requests for human review.
- **Logs & Reports (`src/storage/run-logger.ts`, `src/reports/morning-report.ts`, `src/reports/json-reports.ts`):** Writes secret-redacted `.jsonl` logs under `runs/`, Markdown Morning Reports under `reports/`, and per-repo + consolidated `summary.json` reports under `runs/multi-repo/<runId>/`.

---

## Safety & Security Rules Built In

- **Secrets stay local:** `GEMINI_API_KEY`, `SONARQUBE_TOKEN`, and `GITHUB_TOKEN` are loaded from `.env` or environment variables and automatically scrubbed from logs and reports via `redactSecrets()`.
- **No auto-merge:** Fixes only go onto isolated `sonarsweep/<issue-key>` branches (or PRs) for you to review.
- **Protected files:** Fix Planner blocks edits to `.env`, `.key`, `.pem`, or any file outside the target repository.

---

## Project Structure

```text
SonarSweep/
├── src/
│   ├── agents/                 # Sonar Scout, Fix Planner, Tirion Worker
│   ├── orchestrator/           # Omega single-repo & multi-repo workflows
│   ├── integrations/           # SonarQube Cloud, Git, and GitHub clients
│   ├── storage/                # Crash-safe state store & JSONL logger
│   ├── reports/                # Morning Report & JSON report generators
│   ├── ui/                     # Web dashboard server & HTML UI
│   ├── worker/                 # Detached background worker manager
│   ├── utils/                  # Connectivity, QA, security, and demo helpers
│   ├── config.ts               # Environment & secret-redaction config
│   ├── multi-repo-config.ts    # Loader for sonarsweep.repos.json
│   ├── multi-repo-cli.ts       # Multi-repository CLI entry point
│   ├── types.ts                # Shared TypeScript types
│   ├── index.ts                # Single-cycle entry point
│   ├── night-shift-daemon.ts   # Timed / competition session runner
│   ├── stop.ts                 # Graceful stop command
│   └── resume.ts               # Crash-recovery resume command
├── tests/                      # Unit, integration, security & recovery tests
├── runs/                       # Logs, checkpoints, and multi-repo JSON reports
├── reports/                    # Generated Markdown Morning Reports
├── data/                       # Cloned repository workspaces
├── sonarsweep.repos.json       # Selected repositories for multi-repo scans
├── .env.example                # Environment variable template (copy to .env)
├── .gitignore                  # Excludes .env, node_modules, dist, coverage, logs
├── sonar-project.properties
├── package.json
└── tsconfig.json
```

---

## Step-by-Step Setup (Windows PowerShell)

### Step 1: Get Your API Keys
1. **Gemini API Key (Google AI Studio):** Visit <https://aistudio.google.com/apikey>, sign in, click **Create API key**, and copy it.
2. **SonarQube Cloud Token & Project Key:** Sign in at <https://sonarcloud.io>, go to **My Account → Security → Generate Tokens** for `SONARQUBE_TOKEN`, and copy your project key from **Information** into `SONARQUBE_PROJECT_KEY`.
3. **GitHub Token:** Go to <https://github.com/settings/tokens?type=beta> and create a Fine-grained Personal Access Token with **Contents** and **Pull requests** (`Read and write`).

### Step 2: Clone, Install & Configure `.env`
Run these commands from PowerShell (requires **Node.js >= 22.18.0**):

```powershell
# 1. Clone SonarSweep and install dependencies
git clone https://github.com/Reeti090206/SonarSweep.git
cd SonarSweep
npm install

# 2. Create your local .env file (never committed to Git)
Copy-Item .env.example .env
```

Open `.env` and fill in your keys, or set them in your current PowerShell session:

```powershell
$env:GEMINI_API_KEY="your_gemini_api_key"
$env:GITHUB_REPO_URL="https://github.com/your-username/your-repo"
$env:GITHUB_TOKEN="your_github_token"
$env:SONARQUBE_URL="https://sonarcloud.io"
$env:SONARQUBE_TOKEN="your_sonarqube_token"
$env:SONARQUBE_PROJECT_KEY="your_sonarqube_project_key"
$env:SONARSWEEP_TARGET_REPO="C:\path\to\your\local-repo"
```

---

## All Commands (Run from `C:\Users\reeti\SonarSweep`)

### 1. Check Connections & Run Tests
```powershell
npm run check:gemini         # Verify Gemini + Omega connectivity
npm run check:integrations   # Verify GitHub + SonarQube Cloud access
npm run check:quality-gate   # Check SonarCloud Quality Gate & open issues
npm run qa                   # Run TypeScript check + all tests + coverage
npm run demo                 # Run a live end-to-end demo on a temporary repo
```

### 2. Single-Repository Mode
```powershell
npm start                    # Run one Night Shift cycle
npm run test:5m              # Run for 5 minutes (testing)
npm run test:30m             # Run for 30 minutes (testing)
npm run competition          # Unlimited competition mode (until stopped)
npm run stop                 # Gracefully stop the running session
npm run resume               # Resume an interrupted session from checkpoint
```

### 3. Multi-Repository Mode (Configured in `sonarsweep.repos.json`)
```powershell
# Discover all GitHub repositories your token can access (does not scan them)
npm run multi-repo -- --discover

# Run using sonarsweep.repos.json (6-hour / 360-min default in config)
npm run multi-repo                    # Foreground
npm run multi-repo -- --once          # Single pass (writes summary.json right away)
npm run multi-repo -- --detach        # Background worker (keeps running if terminal closes)

# Scan specific repos or all accessible repos
npm run multi-repo -- --repos owner/repo-a,owner/repo-b --duration 30
npm run multi-repo:5m                 # 5-minute test across all accessible repos
npm run multi-repo:30m                # 30-minute test across all accessible repos

# Unlimited competition mode (multi-repo, runs until stopped)
npm run multi-repo -- --competition --detach    # Uses sonarsweep.repos.json
npm run multi-repo:competition                  # Uses all accessible repos (--all)

# Monitor, stop, or resume multi-repo runs
npm run multi-repo:status             # Check active background worker & recent runs
npm run multi-repo -- --stop          # Gracefully stop the detached worker
npm run multi-repo:resume             # Resume an interrupted multi-repo run
```

### 4. Web Dashboard UI
```powershell
npm run ui                            # Open http://localhost:4310 in your browser
```
