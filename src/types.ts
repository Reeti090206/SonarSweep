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

export type WorkflowStage =
  | "idle"
  | "scouting"
  | "planning"
  | "executing"
  | "reporting"
  | "completed";

export interface SavedAgentOutputs {
  readonly scoutRationale?: string;
  readonly plan?: FixPlan;
  readonly workerResult?: WorkerResult;
}

export interface CheckpointSummary {
  readonly taskId: string;
  readonly issueKey: string;
  readonly stage: WorkflowStage;
  readonly superstep?: number;
  readonly savedAt: string;
}

export interface NightShiftState {
  readonly sessionId: string;
  readonly startedAt: string;
  readonly expiresAt?: string;
  readonly competitionMode?: boolean;
  readonly currentStage: WorkflowStage;
  readonly lastCheckpointAt?: string;
  readonly lastCheckpoint?: CheckpointSummary;
  readonly activeWorkflowRunId?: string;
  readonly completedTaskIds: readonly string[];
  readonly pendingTaskIds: readonly string[];
  readonly pendingIssues: readonly PrioritizedIssue[];
  readonly agentOutputs: Record<string, SavedAgentOutputs>;
  readonly processedIssues: Record<string, IssueOutcomeRecord>;
}

export interface RepoScanTarget {
  readonly fullName: string;
  readonly owner: string;
  readonly repo: string;
  readonly htmlUrl: string;
  readonly defaultBranch: string;
  readonly isPrivate?: boolean;
  readonly sonarQubeProjectKey?: string;
  readonly sonarQubeUrl?: string;
  readonly sonarQubeOrganization?: string;
  readonly sonarQubeTokenEnv?: string;
  readonly githubTokenEnv?: string;
  readonly localPath?: string;
}

export type RepoScanStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface RepoIssueReportItem {
  readonly issueKey: string;
  readonly category: IssueCategory;
  readonly severity: IssueSeverity;
  readonly filePath: string;
  readonly line?: number;
  readonly description: string;
  readonly suggestedFix?: string;
  readonly fixStatus: IssueOutcomeStatus | "not_attempted";
  readonly testResult: "passed" | "failed" | "not_run";
  readonly branchName?: string;
}

export type ReportOutcomeStatus = "PASS" | "FAIL" | "ERROR";

export interface ReportSeverityCounts {
  readonly critical: number;
  readonly high: number;
  readonly medium: number;
  readonly low: number;
}

export interface ReportCategoryCounts {
  readonly security: number;
  readonly reliability: number;
  readonly maintainability: number;
}

export interface RepoJsonReport {
  readonly runId: string;
  readonly repoUrl: string;
  readonly repoName: string;
  readonly scanStatus: RepoScanStatus;
  readonly reportStatus?: ReportOutcomeStatus;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly sonarQubeVerificationStatus: string;
  readonly totalIssues?: number;
  readonly severityCounts?: ReportSeverityCounts;
  readonly findingsByCategory?: ReportCategoryCounts;
  readonly issues: readonly RepoIssueReportItem[];
  readonly error?: string;
  readonly errors?: readonly string[];
}

export interface AggregateRepoSummaryItem {
  readonly repoName: string;
  readonly repoUrl: string;
  readonly scanStatus: RepoScanStatus;
  readonly reportStatus: ReportOutcomeStatus;
  readonly totalIssues: number;
  readonly severityCounts: ReportSeverityCounts;
  readonly findingsByCategory: ReportCategoryCounts;
  readonly sonarQubeVerificationStatus: string;
  readonly error?: string;
}

export interface AggregateSummaryReport {
  readonly runId: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly executionMode: "testing" | "competition";
  readonly configuredDurationMinutes: number | null;
  readonly elapsedMs: number;
  readonly reachedSixHours: boolean;
  readonly cyclesExecuted: number;
  readonly totalRepositoriesSelected: number;
  readonly repositoriesCompleted: number;
  readonly repositoriesFailed: number;
  readonly repositoriesPending: number;
  readonly totalIssues?: number;
  readonly totalBugsFound: number;
  readonly totalVulnerabilitiesFound: number;
  readonly totalCodeSmellsFound: number;
  readonly severityCounts?: ReportSeverityCounts;
  readonly findingsByCategory?: ReportCategoryCounts;
  readonly issuesBySeverity: Record<IssueSeverity, number>;
  readonly fixesProposed: number;
  readonly fixesAttempted: number;
  readonly testsPassed: number;
  readonly testsFailed: number;
  readonly qualityGateResults: Record<string, string>;
  readonly repositories?: readonly AggregateRepoSummaryItem[];
  readonly errors?: readonly { readonly repoName: string; readonly message: string }[];
}

export interface MultiRepoRunState {
  readonly runId: string;
  readonly startedAt: string;
  readonly expiresAt?: string;
  readonly endedAt?: string;
  readonly competitionMode?: boolean;
  readonly configuredDurationMinutes: number | null;
  readonly cyclesExecuted?: number;
  readonly status: "running" | "completed" | "stopped" | "failed";
  readonly selectedRepos: readonly RepoScanTarget[];
  readonly completedRepos: readonly string[];
  readonly failedRepos: readonly string[];
  readonly pendingRepos: readonly string[];
  readonly repoStatuses: Record<string, RepoScanStatus>;
  readonly recoveryEvents: number;
  readonly lastCheckpointAt: string;
}
