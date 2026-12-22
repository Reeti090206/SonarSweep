import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  AggregateRepoSummaryItem,
  AggregateSummaryReport,
  IssueSeverity,
  MultiRepoRunState,
  RepoIssueReportItem,
  RepoJsonReport,
  ReportCategoryCounts,
  ReportOutcomeStatus,
  ReportSeverityCounts
} from "../types.js";

export function toRepoReportSlug(fullName: string): string {
  return fullName.toLowerCase().replace(/[^a-z0-9._-]+/g, "--");
}

export function deriveReportStatus(
  scanStatus: RepoJsonReport["scanStatus"],
  sonarQubeVerificationStatus: string,
  error?: string
): ReportOutcomeStatus {
  const normalizedGate = sonarQubeVerificationStatus.toUpperCase();
  if (
    scanStatus === "failed" ||
    Boolean(error) ||
    normalizedGate === "UNAVAILABLE" ||
    normalizedGate === "UNKNOWN"
  ) {
    return "ERROR";
  }
  if (normalizedGate === "ERROR" || normalizedGate === "FAILED" || normalizedGate === "FAIL") {
    return "FAIL";
  }
  return "PASS";
}

export function summarizeIssuesForReport(issues: readonly RepoIssueReportItem[]): {
  totalIssues: number;
  severityCounts: ReportSeverityCounts;
  findingsByCategory: ReportCategoryCounts;
} {
  let critical = 0;
  let high = 0;
  let medium = 0;
  let low = 0;
  let security = 0;
  let reliability = 0;
  let maintainability = 0;

  for (const issue of issues) {
    if (issue.severity === "BLOCKER" || issue.severity === "CRITICAL") critical += 1;
    else if (issue.severity === "MAJOR") high += 1;
    else if (issue.severity === "MINOR") medium += 1;
    else low += 1;

    if (issue.category === "VULNERABILITY") security += 1;
    else if (issue.category === "BUG") reliability += 1;
    else maintainability += 1;
  }

  return {
    totalIssues: issues.length,
    severityCounts: { critical, high, medium, low },
    findingsByCategory: { security, reliability, maintainability }
  };
}

function enrichRepoReport(report: RepoJsonReport): RepoJsonReport {
  const { totalIssues, severityCounts, findingsByCategory } = summarizeIssuesForReport(report.issues);
  const reportStatus =
    report.reportStatus ??
    deriveReportStatus(report.scanStatus, report.sonarQubeVerificationStatus, report.error);
  const errors =
    report.errors ?? (report.error ? [report.error] : []);

  return {
    ...report,
    reportStatus,
    totalIssues,
    severityCounts,
    findingsByCategory,
    errors
  };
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
  const enriched = enrichRepoReport(report);
  const slug = toRepoReportSlug(enriched.repoName);
  const filePath = path.join(runDir, "repos", `${slug}.json`);
  writeJsonAtomic(filePath, enriched);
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
  const repositories: AggregateRepoSummaryItem[] = [];
  const errors: Array<{ repoName: string; message: string }> = [];

  for (const rawRepoReport of repoReports) {
    const repoReport = enrichRepoReport(rawRepoReport);
    qualityGateResults[repoReport.repoName] = repoReport.sonarQubeVerificationStatus;
    repositories.push({
      repoName: repoReport.repoName,
      repoUrl: repoReport.repoUrl,
      scanStatus: repoReport.scanStatus,
      reportStatus: repoReport.reportStatus!,
      totalIssues: repoReport.totalIssues!,
      severityCounts: repoReport.severityCounts!,
      findingsByCategory: repoReport.findingsByCategory!,
      sonarQubeVerificationStatus: repoReport.sonarQubeVerificationStatus,
      ...(repoReport.error ? { error: repoReport.error } : {})
    });
    const errorMessage =
      repoReport.error ??
      (repoReport.reportStatus === "ERROR"
        ? `SonarQube verification status: ${repoReport.sonarQubeVerificationStatus}`
        : undefined);
    if (errorMessage) {
      errors.push({ repoName: repoReport.repoName, message: errorMessage });
    }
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

  const totalIssues = totalBugsFound + totalVulnerabilitiesFound + totalCodeSmellsFound;
  const severityCounts: ReportSeverityCounts = {
    critical: issuesBySeverity.BLOCKER + issuesBySeverity.CRITICAL,
    high: issuesBySeverity.MAJOR,
    medium: issuesBySeverity.MINOR,
    low: issuesBySeverity.INFO
  };
  const findingsByCategory: ReportCategoryCounts = {
    security: totalVulnerabilitiesFound,
    reliability: totalBugsFound,
    maintainability: totalCodeSmellsFound
  };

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
    totalIssues,
    totalBugsFound,
    totalVulnerabilitiesFound,
    totalCodeSmellsFound,
    severityCounts,
    findingsByCategory,
    issuesBySeverity,
    fixesProposed,
    fixesAttempted,
    testsPassed,
    testsFailed,
    qualityGateResults,
    repositories,
    errors
  };

  const filePath = path.join(runDir, "summary.json");
  writeJsonAtomic(filePath, summary);
  return { summary, filePath };
}
