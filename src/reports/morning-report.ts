import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IssueOutcomeRecord, NightShiftState } from "../types.js";

export interface MorningReportMetrics {
  readonly issuesDiscovered: number;
  readonly issuesAnalysed: number;
  readonly fixesProposed: number;
  readonly fixesCompleted: number;
  readonly testsPassed: number;
  readonly testsFailed: number;
  readonly pendingHumanApprovals: number;
  readonly recoveryEvents: number;
  readonly totalExecutionTimeMs: number;
}

export interface MorningReportInput {
  readonly state: NightShiftState;
  readonly reportsDir: string;
  readonly logFilePath: string;
  readonly scoutSummary: string;
  readonly processedThisRun: readonly IssueOutcomeRecord[];
  readonly metrics?: Partial<MorningReportMetrics>;
}

/**
 * Generates a comprehensive Markdown Morning Report in reports/.
 */
export function generateMorningReport(input: MorningReportInput): string {
  mkdirSync(input.reportsDir, { recursive: true });
  const safeSession = input.state.sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const reportPath = path.join(input.reportsDir, `${safeSession}-morning-report.md`);

  const allOutcomes = Object.values(input.state.processedIssues);
  const fixed = input.processedThisRun.filter((r) => r.status === "fixed");
  const rejected = input.processedThisRun.filter((r) => r.status === "rejected");
  const failed = input.processedThisRun.filter((r) => r.status === "failed");

  const totalTimeMs =
    input.metrics?.totalExecutionTimeMs ??
    Math.max(0, Date.now() - new Date(input.state.startedAt).getTime());
  const reachedSixHours = totalTimeMs >= 6 * 60 * 60 * 1000;
  const modeLabel = input.state.competitionMode ? "competition (unlimited)" : "testing (timed)";

  const metrics: MorningReportMetrics = {
    issuesDiscovered: input.metrics?.issuesDiscovered ?? allOutcomes.length + input.state.pendingIssues.length,
    issuesAnalysed: input.metrics?.issuesAnalysed ?? Object.keys(input.state.agentOutputs).length,
    fixesProposed:
      input.metrics?.fixesProposed ??
      Object.values(input.state.agentOutputs).filter((o) => Boolean(o.plan && o.plan.steps.length > 0)).length,
    fixesCompleted: input.metrics?.fixesCompleted ?? allOutcomes.filter((r) => r.status === "fixed").length,
    testsPassed: input.metrics?.testsPassed ?? allOutcomes.filter((r) => r.testsPassed === true).length,
    testsFailed: input.metrics?.testsFailed ?? allOutcomes.filter((r) => r.testsPassed === false).length,
    pendingHumanApprovals:
      input.metrics?.pendingHumanApprovals ??
      allOutcomes.filter((r) => r.status === "rejected" && r.reason.toLowerCase().includes("approval")).length,
    recoveryEvents: input.metrics?.recoveryEvents ?? 0,
    totalExecutionTimeMs: totalTimeMs
  };

  const lines: string[] = [
    `# SonarSweep Morning Report`,
    ``,
    `- **Session ID:** \`${input.state.sessionId}\``,
    `- **Execution Mode:** ${modeLabel}`,
    `- **Started:** ${input.state.startedAt}`,
    `- **Session Expires:** ${input.state.expiresAt ?? "unlimited (manual stop)"}`,
    `- **Current Stage:** \`${input.state.currentStage}\``,
    `- **Total Execution Time:** ${(metrics.totalExecutionTimeMs / 1000).toFixed(2)}s`,
    `- **Six-Hour Threshold Reached:** ${reachedSixHours ? "yes" : "no"}`,
    `- **Run Log:** \`${input.logFilePath}\``,
    ``,
    `## Session Metrics`,
    `- **Issues discovered:** ${metrics.issuesDiscovered}`,
    `- **Issues analysed:** ${metrics.issuesAnalysed}`,
    `- **Fixes proposed:** ${metrics.fixesProposed}`,
    `- **Fixes completed:** ${metrics.fixesCompleted}`,
    `- **Tests passed:** ${metrics.testsPassed}`,
    `- **Tests failed:** ${metrics.testsFailed}`,
    `- **Pending human approvals:** ${metrics.pendingHumanApprovals}`,
    `- **Recovery events:** ${metrics.recoveryEvents}`,
    ``,
    `## Scout Summary`,
    `${input.scoutSummary}`,
    ``
  ];

  if (fixed.length > 0) {
    lines.push(`## Ready for Human Review (Never Auto-Merged)`);
    for (const item of fixed) {
      lines.push(
        `- **${item.issueKey}** (${item.severity} ${item.category}) in \`${item.filePath}\` -> branch \`${item.branchName ?? "unknown"}\` (tests passed: ${item.testsPassed ? "yes" : "no"})`
      );
    }
    lines.push(``);
  }

  if (rejected.length > 0) {
    lines.push(`## Rejected or Pending Human Approval`);
    for (const item of rejected) {
      lines.push(`- **${item.issueKey}** (${item.severity} ${item.category}) in \`${item.filePath}\`: ${item.reason}`);
    }
    lines.push(``);
  }

  if (failed.length > 0) {
    lines.push(`## Failed Issues`);
    for (const item of failed) {
      lines.push(`- **${item.issueKey}** (${item.severity} ${item.category}) in \`${item.filePath}\`: ${item.reason}`);
    }
    lines.push(``);
  }

  writeFileSync(reportPath, `${lines.join("\n")}\n`, "utf8");
  return reportPath;
}
