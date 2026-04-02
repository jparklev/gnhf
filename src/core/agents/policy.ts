import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addDetachedWorktree,
  applyPatch,
  getStagedDiff,
  removeWorktree,
  resetHard,
  stageAll,
} from "../git.js";
import type { Agent, AgentResult, AgentRunOptions, TokenUsage } from "./types.js";

interface FallbackDeps {
  resetHard: (cwd: string) => void;
}

interface ParallelDeps {
  createWorktree: () => string;
  addDetachedWorktree: (path: string, cwd: string) => void;
  removeWorktree: (path: string, cwd: string) => void;
  stageAll: (cwd: string) => void;
  getStagedDiff: (baseCommit: string, cwd: string) => string;
  applyPatch: (patch: string, cwd: string) => void;
}

const ZERO_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
};

const defaultFallbackDeps: FallbackDeps = {
  resetHard,
};

const defaultParallelDeps: ParallelDeps = {
  createWorktree: () => mkdtempSync(join(tmpdir(), "gnhf-parallel-")),
  addDetachedWorktree,
  removeWorktree,
  stageAll,
  getStagedDiff,
  applyPatch,
};

function prefixMessage(agentName: string, options?: AgentRunOptions) {
  return (text: string) => {
    options?.onMessage?.(`[${agentName}] ${text}`);
  };
}

function makeAttemptLogPath(
  logPath: string | undefined,
  index: number,
  agentName: string,
): string | undefined {
  if (!logPath || index === 0) return logPath;
  return `${logPath}.${index + 1}-${agentName}`;
}

export function sumUsage(usages: TokenUsage[]): TokenUsage {
  return usages.reduce(
    (total, usage) => ({
      inputTokens: total.inputTokens + usage.inputTokens,
      outputTokens: total.outputTokens + usage.outputTokens,
      cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
      cacheCreationTokens:
        total.cacheCreationTokens + usage.cacheCreationTokens,
    }),
    ZERO_USAGE,
  );
}

export class RoundRobinAgent implements Agent {
  name = "round_robin";
  private nextIndex = 0;

  constructor(private agents: Agent[]) {}

  async close(): Promise<void> {
    await Promise.all(this.agents.map((agent) => agent.close?.()));
  }

  run(
    prompt: string,
    cwd: string,
    options?: AgentRunOptions,
  ): Promise<AgentResult> {
    const agent = this.agents[this.nextIndex]!;
    this.nextIndex = (this.nextIndex + 1) % this.agents.length;
    return agent.run(prompt, cwd, {
      ...options,
      onMessage: prefixMessage(agent.name, options),
    });
  }
}

export class FallbackAgent implements Agent {
  name = "fallback";

  constructor(
    private agents: Agent[],
    private deps: FallbackDeps = defaultFallbackDeps,
  ) {}

  async close(): Promise<void> {
    await Promise.all(this.agents.map((agent) => agent.close?.()));
  }

  async run(
    prompt: string,
    cwd: string,
    options?: AgentRunOptions,
  ): Promise<AgentResult> {
    const completedUsages: TokenUsage[] = [];
    let lastFailureResult: AgentResult | null = null;
    let lastError: Error | null = null;

    for (const [index, agent] of this.agents.entries()) {
      let currentUsage = ZERO_USAGE;

      try {
        const result = await agent.run(prompt, cwd, {
          ...options,
          logPath: makeAttemptLogPath(options?.logPath, index, agent.name),
          onMessage: prefixMessage(agent.name, options),
          onUsage: (usage) => {
            currentUsage = usage;
            options?.onUsage?.(sumUsage([...completedUsages, usage]));
          },
        });

        completedUsages.push(result.usage);
        const totalUsage = sumUsage(completedUsages);
        options?.onUsage?.(totalUsage);

        if (result.output.success) {
          return { output: result.output, usage: totalUsage };
        }

        lastFailureResult = { output: result.output, usage: totalUsage };
        this.deps.resetHard(cwd);
      } catch (error) {
        completedUsages.push(currentUsage);
        options?.onUsage?.(sumUsage(completedUsages));
        lastError = error instanceof Error ? error : new Error(String(error));
        this.deps.resetHard(cwd);
      }
    }

    if (lastFailureResult) return lastFailureResult;
    throw lastError ?? new Error("fallback agent failed without an error");
  }
}

type ParallelOutcome =
  | {
      kind: "success";
      result: AgentResult;
      usage: TokenUsage;
      patch: string;
    }
  | {
      kind: "failure";
      result: AgentResult;
      usage: TokenUsage;
    }
  | {
      kind: "error";
      error: Error;
      usage: TokenUsage;
    };

export class ParallelAgent implements Agent {
  name = "parallel";

  constructor(
    private agents: Agent[],
    private deps: ParallelDeps = defaultParallelDeps,
  ) {}

  async close(): Promise<void> {
    await Promise.all(this.agents.map((agent) => agent.close?.()));
  }

  async run(
    prompt: string,
    cwd: string,
    options?: AgentRunOptions,
  ): Promise<AgentResult> {
    const currentUsages = new Map<number, TokenUsage>();

    const outcomes = await Promise.all(
      this.agents.map(async (agent, index): Promise<ParallelOutcome> => {
        const worktree = this.deps.createWorktree();
        let latestUsage = ZERO_USAGE;

        this.deps.addDetachedWorktree(worktree, cwd);

        try {
          const result = await agent.run(prompt, worktree, {
            ...options,
            logPath: makeAttemptLogPath(options?.logPath, index, agent.name),
            onMessage: prefixMessage(agent.name, options),
            onUsage: (usage) => {
              latestUsage = usage;
              currentUsages.set(index, usage);
              options?.onUsage?.(sumUsage([...currentUsages.values()]));
            },
          });

          if (!result.output.success) {
            return { kind: "failure", result, usage: result.usage };
          }

          this.deps.stageAll(worktree);
          return {
            kind: "success",
            result,
            usage: result.usage,
            patch: this.deps.getStagedDiff("HEAD", worktree),
          };
        } catch (error) {
          return {
            kind: "error",
            error: error instanceof Error ? error : new Error(String(error)),
            usage: latestUsage,
          };
        } finally {
          currentUsages.delete(index);
          this.deps.removeWorktree(worktree, cwd);
        }
      }),
    );

    const totalUsage = sumUsage(outcomes.map((outcome) => outcome.usage));
    options?.onUsage?.(totalUsage);
    const winner = outcomes.find(
      (outcome): outcome is Extract<ParallelOutcome, { kind: "success" }> =>
        outcome.kind === "success",
    );

    if (winner) {
      this.deps.applyPatch(winner.patch, cwd);
      return { output: winner.result.output, usage: totalUsage };
    }

    const failure = outcomes.find(
      (outcome): outcome is Extract<ParallelOutcome, { kind: "failure" }> =>
        outcome.kind === "failure",
    );
    if (failure) {
      return { output: failure.result.output, usage: totalUsage };
    }

    const error = outcomes.find(
      (outcome): outcome is Extract<ParallelOutcome, { kind: "error" }> =>
        outcome.kind === "error",
    );
    throw error?.error ?? new Error("parallel agent failed without an error");
  }
}
