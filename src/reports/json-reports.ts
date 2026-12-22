import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  AggregateSummaryReport,
  IssueSeverity,
  MultiRepoRunState,
  RepoJsonReport
} from "../types.js";

export function toRepoReportSlug(fullName: string): string {
  return fullName.toLowerCase().replace(/[^a-z0-9._-]+/g, "--");
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

/**
 * Writes an individual repository JSON report inside runs/multi-repo/<runId>/repos/.
 */
export function writeRepoJsonReport(runDir: string, report: RepoJsonReport): string {
  const slug = toRepoReportSlug(report.repoName);
  const filePath = path.join(runDir, "repos", `${slug}.json`);
  writeJsonAtomic(filePath, report);
  return filePath;
}

/**
 * Builds and writes the aggregate summary.json inside runs/multi-repo/<runId>/summary.json.
 */
export function writeAggregateSummaryReport(
  runDir: string,
  state: MultiRepoRunState,
  repoReports: readonly RepoJsonReport[],
  endedAt: string
): { summary: AggregateSummaryReport; filePath: string } {
  const issuesBySeverity: Record<IssueSeverity, number> = {
    BLOCKER: 0,
    CRITICAL: 0,
    MAJOR: 0,
    MINOR: 0,
    INFO: 0
  };

  let totalBugsFound = 0;
  let totalVulnerabilitiesFound = 0;
  let totalCodeSmellsFound = 0;
  let fixesProposed = 0;
  let fixesAttempted = 0;
  let testsPassed = 0;
  let testsFailed = 0;
  const qualityGateResults: Record<string, string> = {};

  for (const repoReport of repoReports) {
    qualityGateResults[repoReport.repoName] = repoReport.sonarQubeVerificationStatus;
    for (const issue of repoReport.issues) {
      issuesBySeverity[issue.severity] += 1;
      if (issue.category === "BUG") totalBugsFound += 1;
      else if (issue.category === "VULNERABILITY") totalVulnerabilitiesFound += 1;
      else totalCodeSmellsFound += 1;

      if (issue.suggestedFix) fixesProposed += 1;
      if (issue.fixStatus === "fixed" || issue.fixStatus === "failed") fixesAttempted += 1;
      if (issue.testResult === "passed") testsPassed += 1;
      if (issue.testResult === "failed") testsFailed += 1;
    }
  }

  const startMs = new Date(state.startedAt).getTime();
  const endMs = new Date(endedAt).getTime();
  const elapsedMs = Math.max(0, endMs - startMs);

  const summary: AggregateSummaryReport = {
    runId: state.runId,
    startedAt: state.startedAt,
    endedAt,
    executionMode: state.competitionMode ? "competition" : "testing",
    configuredDurationMinutes: state.configuredDurationMinutes,
    elapsedMs,
    reachedSixHours: elapsedMs >= 6 * 60 * 60 * 1000,
    cyclesExecuted: state.cyclesExecuted ?? 1,
    totalRepositoriesSelected: state.selectedRepos.length,
    repositoriesCompleted: state.completedRepos.length,
    repositoriesFailed: state.failedRepos.length,
    repositoriesPending: state.pendingRepos.length,
    totalBugsFound,
    totalVulnerabilitiesFound,
    totalCodeSmellsFound,
    issuesBySeverity,
    fixesProposed,
    fixesAttempted,
    testsPassed,
    testsFailed,
    qualityGateResults
  };

  const filePath = path.join(runDir, "summary.json");
  writeJsonAtomic(filePath, summary);
  return { summary, filePath };
}
