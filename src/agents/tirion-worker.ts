import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  CommandSubagentRunner,
  createSandbox,
  createShellSubagentProfile,
  FileSubagentSessionStore,
  SubagentSupervisor,
  type SubagentRunResult
} from "@future-agi/omega-core";
import {
  checkoutNewBranch,
  commitAllChanges,
  defaultGitRunner,
  getCurrentBranch,
  getDiffStat,
  makeIssueBranchName,
  type GitRunner
} from "../integrations/git.js";
import type { FixPlan, WorkerResult } from "../types.js";

const execFileAsync = promisify(execFile);

export interface TestCommandResult {
  readonly passed: boolean;
  readonly output: string;
}

export type TestCommandRunner = (command: string, cwd: string) => Promise<TestCommandResult>;

export const defaultTestRunner: TestCommandRunner = async (command, cwd) => {
  const parts = command.trim().split(/\s+/);
  const bin = parts[0] || "npm";
  const args = parts.slice(1);
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      shell: process.platform === "win32"
    });
    return { passed: true, output: `${stdout}\n${stderr}`.trim() };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      passed: false,
      output: [err.stdout, err.stderr, err.message].filter(Boolean).join("\n").trim()
    };
  }
};

export interface TirionExecInput {
  readonly prompt: string;
  readonly cwd: string;
  readonly tirionBin: string;
  readonly timeoutSeconds: number;
  readonly subagentSessionsFilePath: string;
}

export interface TirionExecOutput {
  readonly sessionId: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly status: string;
}

export type TirionExecutor = (input: TirionExecInput) => Promise<TirionExecOutput>;

/**
 * Runs the official Tirion CLI headlessly under Omega's SubagentSupervisor.
 * Uses documented flags from `tirion --help` and `tirion help headless`:
 *   tirion --prompt "<task>" --mode build --prompt-permission-mode allow-and-record --timeout <sec> -C <dir>
 */
export const defaultTirionExecutor: TirionExecutor = async (input) => {
  const store = new FileSubagentSessionStore(input.subagentSessionsFilePath);
  const runner = new CommandSubagentRunner({
    defaultTimeoutMs: input.timeoutSeconds * 1000
  });
  const supervisor = new SubagentSupervisor({
    runner,
    store,
    maxDepth: 2,
    maxConcurrent: 1
  });

  const args = [
    "--prompt",
    input.prompt,
    "--mode",
    "build",
    "--prompt-permission-mode",
    "allow-and-record",
    "--timeout",
    String(input.timeoutSeconds),
    "-C",
    input.cwd
  ];

  const profile = createShellSubagentProfile({
    id: "tirion-worker",
    name: "Tirion Coding Worker",
    runtime: "code-agent",
    command: input.tirionBin,
    args,
    cwd: input.cwd,
    timeoutMs: input.timeoutSeconds * 1000,
    description: "Executes approved SonarSweep fix plans via Tirion CLI."
  });

  try {
    const sandbox = createSandbox({ mode: "local" });
    const session = await supervisor.start({
      task: input.prompt,
      profile,
      sandbox,
      cwd: input.cwd,
      timeoutMs: input.timeoutSeconds * 1000
    });

    const finished = await supervisor.wait(session.id);
    const result: SubagentRunResult | undefined = finished.result;
    return {
      sessionId: finished.id,
      exitCode: result?.exitCode ?? (finished.status === "succeeded" ? 0 : 1),
      stdout: result?.stdout ?? "",
      stderr: result?.stderr ?? "",
      status: finished.status
    };
  } finally {
    supervisor.dispose();
  }
};

export interface TirionWorkerOptions {
  readonly targetRepo: string;
  readonly baseBranch: string;
  readonly defaultTestCommand?: string;
  readonly tirionBin: string;
  readonly timeoutSeconds: number;
  readonly subagentSessionsFilePath: string;
  readonly humanApproved?: boolean;
  readonly gitRunner?: GitRunner;
  readonly tirionExecutor?: TirionExecutor;
  readonly testRunner?: TestCommandRunner;
}

export function buildTirionPrompt(plan: FixPlan): string {
  return [
    `Fix SonarQube issue ${plan.issueKey}.`,
    `Root cause: ${plan.rootCause}`,
    `Summary: ${plan.summary}`,
    `Target files: ${plan.targetFiles.join(", ")}`,
    "Steps:",
    ...plan.steps.map((step, idx) => `${idx + 1}. ${step}`),
    "Constraints: Make the smallest safe change. Do not modify .env or secrets. Do not merge or push git branches."
  ].join("\n");
}

/**
 * Runs Agent 3 (Tirion Worker):
 * - Enforces plan approval & human-approval gate
 * - Creates a separate Git branch (never modifies or merges into main)
 * - Runs Tirion under Omega SubagentSupervisor
 * - Runs tests after changes and commits only on the separate branch
 */
export async function runTirionWorker(
  plan: FixPlan,
  options: TirionWorkerOptions
): Promise<WorkerResult> {
  const branchName = makeIssueBranchName(plan.issueKey);

  if (!plan.approved && !(plan.requiresHumanApproval && options.humanApproved)) {
    return {
      issueKey: plan.issueKey,
      branchName,
      status: "skipped",
      testsPassed: false,
      summary: plan.rejectionReason || "Skipped: fix plan requires approval before execution."
    };
  }

  const runGit = options.gitRunner ?? defaultGitRunner;
  const runTirion = options.tirionExecutor ?? defaultTirionExecutor;
  const runTests = options.testRunner ?? defaultTestRunner;

  const originalBranch = await getCurrentBranch(options.targetRepo, runGit);

  try {
    await checkoutNewBranch(options.targetRepo, branchName, options.baseBranch, runGit);

    const prompt = buildTirionPrompt(plan);
    const tirionResult = await runTirion({
      prompt,
      cwd: options.targetRepo,
      tirionBin: options.tirionBin,
      timeoutSeconds: options.timeoutSeconds,
      subagentSessionsFilePath: options.subagentSessionsFilePath
    });

    if (tirionResult.exitCode !== 0) {
      return {
        issueKey: plan.issueKey,
        branchName,
        status: "failed",
        testsPassed: false,
        subagentSessionId: tirionResult.sessionId,
        summary: `Tirion exited with code ${tirionResult.exitCode}.`,
        error: tirionResult.stderr || tirionResult.stdout || "Tirion execution failed."
      };
    }

    const diffStat = await getDiffStat(options.targetRepo, runGit);
    const testResult = await runTests(plan.testCommand || options.defaultTestCommand || "npm test", options.targetRepo);

    if (!testResult.passed) {
      return {
        issueKey: plan.issueKey,
        branchName,
        status: "failed",
        testsPassed: false,
        subagentSessionId: tirionResult.sessionId,
        diffStat,
        summary: "Tirion applied changes, but tests failed. Changes left on branch for review.",
        error: testResult.output
      };
    }

    const committed = await commitAllChanges(
      options.targetRepo,
      `fix(sonarsweep): resolve ${plan.issueKey} - ${plan.summary}`,
      runGit
    );

    return {
      issueKey: plan.issueKey,
      branchName,
      status: "fixed",
      testsPassed: true,
      subagentSessionId: tirionResult.sessionId,
      diffStat,
      summary: committed
        ? `Fixed on branch ${branchName} and all tests passed (not merged).`
        : `Tests passed on branch ${branchName} (no file changes needed).`
    };
  } finally {
    // Always switch back to the original branch so the repo isn't left in a dirty checkout state
    try {
      await runGit(["checkout", originalBranch], options.targetRepo);
    } catch {
      // Ignore if checkout back fails during error cleanup
    }
  }
}
