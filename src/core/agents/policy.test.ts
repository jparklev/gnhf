import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Agent, AgentResult, TokenUsage } from "./types.js";
import {
  FallbackAgent,
  ParallelAgent,
  RoundRobinAgent,
  sumUsage,
} from "./policy.js";

function createResult(summary: string): AgentResult {
  return {
    output: {
      success: true,
      summary,
      key_changes_made: [summary],
      key_learnings: [],
    },
    usage: {
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheCreationTokens: 4,
    },
  };
}

function createAgent(name: string, run: Agent["run"]): Agent {
  return { name, run };
}

describe("sumUsage", () => {
  it("sums token usage across multiple attempts", () => {
    const total = sumUsage([
      {
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheCreationTokens: 4,
      },
      {
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheCreationTokens: 40,
      },
    ]);

    expect(total).toEqual({
      inputTokens: 11,
      outputTokens: 22,
      cacheReadTokens: 33,
      cacheCreationTokens: 44,
    });
  });
});

describe("RoundRobinAgent", () => {
  it("cycles through agents across runs", async () => {
    const first = createAgent("gemini", vi.fn(async () => createResult("first")));
    const second = createAgent("codex", vi.fn(async () => createResult("second")));
    const agent = new RoundRobinAgent([first, second]);

    await agent.run("prompt", "/repo");
    await agent.run("prompt", "/repo");
    await agent.run("prompt", "/repo");

    expect(first.run).toHaveBeenCalledTimes(2);
    expect(second.run).toHaveBeenCalledTimes(1);
  });
});

describe("FallbackAgent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resets the repo and falls through to the next agent after an error", async () => {
    const resetHard = vi.fn();
    const failing = createAgent("gemini", vi.fn(async () => {
      throw new Error("boom");
    }));
    const succeeding = createAgent(
      "codex",
      vi.fn(async () => createResult("second")),
    );
    const agent = new FallbackAgent([failing, succeeding], { resetHard });

    const result = await agent.run("prompt", "/repo");

    expect(resetHard).toHaveBeenCalledWith("/repo");
    expect(result.output.summary).toBe("second");
    expect(result.usage).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheCreationTokens: 4,
    });
  });

  it("returns the last unsuccessful result when all agents report failure", async () => {
    const resetHard = vi.fn();
    const first = createAgent(
      "gemini",
      vi.fn(async () => ({
        output: {
          success: false,
          summary: "first fail",
          key_changes_made: [],
          key_learnings: [],
        },
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
      })),
    );
    const second = createAgent(
      "codex",
      vi.fn(async () => ({
        output: {
          success: false,
          summary: "second fail",
          key_changes_made: [],
          key_learnings: [],
        },
        usage: {
          inputTokens: 2,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
      })),
    );
    const agent = new FallbackAgent([first, second], { resetHard });

    const result = await agent.run("prompt", "/repo");

    expect(result.output.summary).toBe("second fail");
    expect(result.usage).toEqual({
      inputTokens: 3,
      outputTokens: 3,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
    expect(resetHard).toHaveBeenCalledTimes(2);
  });
});

describe("ParallelAgent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("runs agents in isolated worktrees and applies the first successful patch in agent order", async () => {
    const createWorktree = vi
      .fn()
      .mockReturnValueOnce("/tmp/gemini")
      .mockReturnValueOnce("/tmp/codex");
    const addDetachedWorktree = vi.fn();
    const removeWorktree = vi.fn();
    const stageAll = vi.fn();
    const getStagedDiff = vi
      .fn()
      .mockReturnValueOnce("patch-gemini")
      .mockReturnValueOnce("patch-codex");
    const applyPatch = vi.fn();

    const first = createAgent("gemini", vi.fn(async () => createResult("gemini")));
    const second = createAgent("codex", vi.fn(async () => createResult("codex")));
    const agent = new ParallelAgent([first, second], {
      createWorktree,
      addDetachedWorktree,
      removeWorktree,
      stageAll,
      getStagedDiff,
      applyPatch,
    });

    const result = await agent.run("prompt", "/repo");

    expect(addDetachedWorktree).toHaveBeenCalledWith("/tmp/gemini", "/repo");
    expect(addDetachedWorktree).toHaveBeenCalledWith("/tmp/codex", "/repo");
    expect(first.run).toHaveBeenCalledWith("prompt", "/tmp/gemini", expect.any(Object));
    expect(second.run).toHaveBeenCalledWith("prompt", "/tmp/codex", expect.any(Object));
    expect(applyPatch).toHaveBeenCalledWith("patch-gemini", "/repo");
    expect(removeWorktree).toHaveBeenCalledTimes(2);
    expect(result.output.summary).toBe("gemini");
    expect(result.usage).toEqual({
      inputTokens: 2,
      outputTokens: 4,
      cacheReadTokens: 6,
      cacheCreationTokens: 8,
    });
  });

  it("rejects when every parallel agent fails", async () => {
    const createWorktree = vi
      .fn()
      .mockReturnValueOnce("/tmp/gemini")
      .mockReturnValueOnce("/tmp/codex");
    const addDetachedWorktree = vi.fn();
    const removeWorktree = vi.fn();
    const stageAll = vi.fn();
    const getStagedDiff = vi.fn();
    const applyPatch = vi.fn();
    const first = createAgent("gemini", vi.fn(async () => {
      throw new Error("gemini failed");
    }));
    const second = createAgent("codex", vi.fn(async () => {
      throw new Error("codex failed");
    }));
    const agent = new ParallelAgent([first, second], {
      createWorktree,
      addDetachedWorktree,
      removeWorktree,
      stageAll,
      getStagedDiff,
      applyPatch,
    });

    await expect(agent.run("prompt", "/repo")).rejects.toThrow("gemini failed");
    expect(applyPatch).not.toHaveBeenCalled();
    expect(removeWorktree).toHaveBeenCalledTimes(2);
  });
});
