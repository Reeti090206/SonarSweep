export type IssueCategory = "BUG" | "VULNERABILITY" | "CODE_SMELL";

export type IssueSeverity = "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly category: IssueCategory;
  readonly severity: IssueSeverity;
  readonly message: string;
  readonly filePath: string;
  readonly line?: number;
  readonly effort?: string;
  readonly status: string;
}

export interface PrioritizedIssue extends SonarIssue {
  readonly priorityScore: number;
  readonly scoutRationale: string;
}

export type RiskLevel = "low" | "medium" | "high";

export interface FixPlan {
  readonly issueKey: string;
  readonly approved: boolean;
  readonly requiresHumanApproval: boolean;
  readonly riskLevel: RiskLevel;
  readonly rejectionReason?: string;
  readonly summary: string;
  readonly rootCause: string;
  readonly targetFiles: readonly string[];
  readonly steps: readonly string[];
  readonly testCommand?: string;
}

export interface WorkerResult {
  readonly issueKey: string;
  readonly branchName: string;
  readonly status: "fixed" | "failed" | "skipped";
  readonly testsPassed: boolean;
  readonly summary: string;
  readonly subagentSessionId?: string;
  readonly diffStat?: string;
  readonly error?: string;
}

export type IssueOutcomeStatus = "fixed" | "rejected" | "failed";

export interface IssueOutcomeRecord {
  readonly issueKey: string;
  readonly category: IssueCategory;
  readonly severity: IssueSeverity;
  readonly filePath: string;
  readonly status: IssueOutcomeStatus;
  readonly branchName?: string;
  readonly testsPassed?: boolean;
  readonly reason: string;
  readonly processedAt: string;
}

export interface NightShiftState {
  readonly sessionId: string;
  readonly startedAt: string;
  readonly expiresAt: string;
  readonly lastCheckpointAt?: string;
  readonly activeWorkflowRunId?: string;
  readonly processedIssues: Record<string, IssueOutcomeRecord>;
}
