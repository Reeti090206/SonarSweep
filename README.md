# SonarSweep – The Autonomous Tech Debt Night Crew

**SonarSweep** is an autonomous, crash-safe multi-agent system built with **Future AGI Omega**, **Google Gemini**, **Tirion CLI**, and **SonarQube Cloud** for the Night Shift competition.

It monitors SonarQube Cloud for bugs, vulnerabilities, and code smells, designs safe fix plans, applies verified fixes on isolated Git branches using Tirion, runs tests, and generates a Morning Report for human review. It never automatically merges or deploys code.

---

## What We Built

- **Agent 1 – Sonar Scout (`src/agents/sonar-scout.ts`):** Fetches open SonarQube issues, categorizes them (`BUG`, `VULNERABILITY`, `CODE_SMELL`), removes duplicates, and prioritizes them using Gemini via Future AGI Omega.
- **Agent 2 – Fix Planner (`src/agents/fix-planner.ts`):** Inspects target source files safely, identifies root causes, assesses risk, rejects unsafe/sensitive paths (such as `.env` or secret files), and requires human approval for high-risk or security-sensitive changes.
- **Agent 3 – Tirion Worker (`src/agents/tirion-worker.ts`):** Runs Tirion CLI headlessly under Omega's `SubagentSupervisor` on isolated `sonarsweep/<issue-key>` branches, runs the test suite, and commits only on the feature branch.
- **Crash-Safe Omega Orchestrator (`src/orchestrator/night-shift.ts`):** Coordinates all three agents using Omega workflows (`defineWorkflow`, `createWorkflowCheckpointer`, `FileWorkflowRunStore`), saves persistent checkpoints (`src/storage/state-store.ts`), supports 6-hour autonomous sessions (`src/night-shift-daemon.ts`), graceful stop (`src/stop.ts`), and crash recovery (`src/resume.ts`).
- **External Integrations (`src/integrations/`):** Connects to SonarQube Cloud (`sonarqube.ts`), local Git (`git.ts`), and GitHub (`github.ts`) to open Pull Requests for human review.
- **Logging, Reports & QA (`src/storage/run-logger.ts`, `src/reports/morning-report.ts`):** Writes redacted JSONL execution logs to `runs/`, generates Morning Reports in `reports/`, and includes TypeScript checks, unit/integration/crash-recovery tests (`tests/`), and SonarQube configuration (`sonar-project.properties`).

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

## Setup & Commands

```powershell
# 1. Install dependencies
npm install

# 2. Configure local environment variables
Copy-Item .env.example .env

# 3. Run TypeScript checks, tests, and coverage
npm run qa

# 4. Run SonarSweep
npm start              # Single Night Shift cycle
npm run night-shift    # 6-hour autonomous session
npm run stop           # Graceful shutdown
npm run resume         # Resume from last saved checkpoint
```
