import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IssueOutcomeRecord, NightShiftState } from "../types.js";

export interface MorningReportInput {
  readonly state: NightShiftState;
  readonly reportsDir: string;
  readonly logFilePath: string;
  readonly scoutSummary: string;
  readonly processedThisRun: readonly IssueOutcomeRecord[];
}

/**
 * Generates a Markdown Morning Report in reports/ summarizing what the Night Crew did.
 */
export function generateMorningReport(input: MorningReportInput): string {
  mkdirSync(input.reportsDir, { recursive: true });
  const safeSession = input.state.sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const reportPath = path.join(input.reportsDir, `${safeSession}-morning-report.md`);

  const fixed = input.processedThisRun.filter((r) => r.status === "fixed");
  const rejected = input.processedThisRun.filter((r) => r.status === "rejected");
  const failed = input.processedThisRun.filter((r) => r.status === "failed");

  const lines: string[] = [
    `# SonarSweep Morning Report`,
    ``,
    `- **Session ID:** \`${input.state.sessionId}\``,
    `- **Started:** ${input.state.startedAt}`,
    `- **Session Expires:** ${input.state.expiresAt}`,
    `- **Run Log:** \`${input.logFilePath}\``,
    ``,
    `## Scout Summary`,
    `${input.scoutSummary}`,
    ``,
    `## Outcomes This Run`,
    `- **Fixed on separate branches (ready for review):** ${fixed.length}`,
    `- **Rejected / Awaiting human approval:** ${rejected.length}`,
    `- **Failed:** ${failed.length}`,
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
    lines.push(`## Rejected or Requiring Human Approval`);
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
