import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

import { spawn } from "node:child_process";
import { GeminiAgent } from "./gemini.js";

const mockSpawn = vi.mocked(spawn);

function createMockProcess() {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: null,
  });
  return proc as typeof proc & ReturnType<typeof spawn>;
}

function emitStdout(
  proc: ReturnType<typeof createMockProcess>,
  value: unknown,
) {
  proc.stdout.emit("data", Buffer.from(JSON.stringify(value)));
}

describe("GeminiAgent", () => {
  let agent: GeminiAgent;

  beforeEach(() => {
    vi.clearAllMocks();
    agent = new GeminiAgent();
  });

  it("has name 'gemini'", () => {
    expect(agent.name).toBe("gemini");
  });

  it("spawns gemini in headless JSON mode", () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    agent.run("test prompt", "/work/dir");

    expect(mockSpawn).toHaveBeenCalledWith(
      "gemini",
      [
        "-p",
        expect.stringContaining("test prompt"),
        "--output-format",
        "json",
        "--yolo",
      ],
      {
        cwd: "/work/dir",
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      },
    );
  });

  it("resolves with parsed output and usage on success", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = agent.run("prompt", "/cwd");

    emitStdout(proc, {
      response: JSON.stringify({
        success: true,
        summary: "done",
        key_changes_made: ["a"],
        key_learnings: ["b"],
      }),
      stats: {
        input_tokens: 100,
        output_tokens: 200,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 10,
      },
    });
    proc.emit("close", 0);

    const result = await promise;
    expect(result.output).toEqual({
      success: true,
      summary: "done",
      key_changes_made: ["a"],
      key_learnings: ["b"],
    });
    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 200,
      cacheReadTokens: 50,
      cacheCreationTokens: 10,
    });
  });

  it("calls onMessage and onUsage on success", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    const onMessage = vi.fn();
    const onUsage = vi.fn();

    const promise = agent.run("prompt", "/cwd", { onMessage, onUsage });

    emitStdout(proc, {
      response: JSON.stringify({
        success: true,
        summary: "done",
        key_changes_made: [],
        key_learnings: [],
      }),
      stats: {
        input_tokens: 10,
        output_tokens: 3,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 1,
      },
    });
    proc.emit("close", 0);

    await promise;

    expect(onMessage).toHaveBeenCalledWith(
      '{"success":true,"summary":"done","key_changes_made":[],"key_learnings":[]}',
    );
    expect(onUsage).toHaveBeenCalledWith({
      inputTokens: 10,
      outputTokens: 3,
      cacheReadTokens: 2,
      cacheCreationTokens: 1,
    });
  });

  it("derives usage from Gemini's nested per-model stats", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = agent.run("prompt", "/cwd");

    emitStdout(proc, {
      response: JSON.stringify({
        success: true,
        summary: "done",
        key_changes_made: [],
        key_learnings: [],
      }),
      stats: {
        models: {
          "gemini-3.1-pro-preview": {
            tokens: {
              input: 15100,
              total: 21422,
              cached: 5535,
            },
          },
        },
      },
    });
    proc.emit("close", 0);

    await expect(promise).resolves.toMatchObject({
      usage: {
        inputTokens: 15100,
        outputTokens: 787,
        cacheReadTokens: 5535,
        cacheCreationTokens: 0,
      },
    });
  });

  it("rejects when process exits with non-zero code", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = agent.run("prompt", "/cwd");

    proc.stderr.emit("data", Buffer.from("something broke"));
    proc.emit("close", 1);

    await expect(promise).rejects.toThrow(
      "gemini exited with code 1: something broke",
    );
  });

  it("rejects when process fails to spawn", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = agent.run("prompt", "/cwd");

    proc.emit("error", new Error("ENOENT"));

    await expect(promise).rejects.toThrow("Failed to spawn gemini: ENOENT");
  });

  it("rejects when gemini response is not valid JSON", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = agent.run("prompt", "/cwd");

    proc.stdout.emit("data", Buffer.from("not json"));
    proc.emit("close", 0);

    await expect(promise).rejects.toThrow("Failed to parse gemini output");
  });

  it("rejects when response is missing response text", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = agent.run("prompt", "/cwd");

    emitStdout(proc, { stats: {} });
    proc.emit("close", 0);

    await expect(promise).rejects.toThrow("gemini returned no response");
  });

  it("rejects when response text is not valid agent output JSON", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = agent.run("prompt", "/cwd");

    emitStdout(proc, {
      response: "not agent json",
      stats: {},
    });
    proc.emit("close", 0);

    await expect(promise).rejects.toThrow("Failed to parse gemini response");
  });

  it("accepts JSON wrapped in fenced code blocks", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = agent.run("prompt", "/cwd");

    emitStdout(proc, {
      response:
        '```json\n{"success":true,"summary":"done","key_changes_made":[],"key_learnings":[]}\n```',
      stats: {},
    });
    proc.emit("close", 0);

    await expect(promise).resolves.toMatchObject({
      output: {
        success: true,
        summary: "done",
      },
    });
  });
});
