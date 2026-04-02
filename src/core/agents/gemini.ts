import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import {
  AGENT_OUTPUT_SCHEMA,
  type Agent,
  type AgentOutput,
  type AgentResult,
  type AgentRunOptions,
  type TokenUsage,
} from "./types.js";
import {
  setupAbortHandler,
  setupChildProcessHandlers,
} from "./stream-utils.js";

interface GeminiHeadlessResult {
  response?: string;
  stats?: unknown;
  error?: unknown;
}

function buildPrompt(prompt: string): string {
  return [
    prompt,
    "",
    "When you finish, reply with only valid JSON.",
    "Do not wrap the JSON in markdown fences.",
    "Do not include any prose before or after the JSON.",
    `The JSON must match this schema exactly: ${JSON.stringify(AGENT_OUTPUT_SCHEMA)}`,
  ].join("\n");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function firstNumber(
  records: Array<Record<string, unknown> | null>,
  keys: string[],
): number {
  for (const record of records) {
    if (!record) continue;

    for (const key of keys) {
      const value = record[key];
      if (typeof value === "number") return value;
    }
  }

  return 0;
}

function extractUsage(stats: unknown): TokenUsage {
  const statsRecord = asRecord(stats);
  const tokensRecord = asRecord(statsRecord?.tokens);
  const usageRecord = asRecord(statsRecord?.usage);
  const modelsRecord = asRecord(statsRecord?.models);

  let nestedInputTokens = 0;
  let nestedOutputTokens = 0;
  let nestedCacheReadTokens = 0;

  if (modelsRecord) {
    for (const modelStats of Object.values(modelsRecord)) {
      const modelRecord = asRecord(modelStats);
      const modelTokens = asRecord(modelRecord?.tokens);
      if (!modelTokens) continue;

      const input = firstNumber([modelTokens], ["input"]);
      const total = firstNumber([modelTokens], ["total"]);
      const cached = firstNumber([modelTokens], ["cached"]);

      nestedInputTokens += input;
      nestedCacheReadTokens += cached;
      nestedOutputTokens += Math.max(0, total - input - cached);
    }
  }

  return {
    inputTokens:
      nestedInputTokens ||
      firstNumber(
        [statsRecord, tokensRecord, usageRecord],
        [
          "input_tokens",
          "inputTokens",
          "prompt_tokens",
          "promptTokens",
          "input",
        ],
      ),
    outputTokens:
      nestedOutputTokens ||
      firstNumber(
        [statsRecord, tokensRecord, usageRecord],
        [
          "output_tokens",
          "outputTokens",
          "completion_tokens",
          "completionTokens",
          "output",
        ],
      ),
    cacheReadTokens:
      nestedCacheReadTokens ||
      firstNumber(
        [statsRecord, tokensRecord, usageRecord],
        [
          "cache_read_input_tokens",
          "cacheReadInputTokens",
          "cached_input_tokens",
          "cachedInputTokens",
          "cache_read_tokens",
          "cached",
        ],
      ),
    cacheCreationTokens: firstNumber(
      [statsRecord, tokensRecord, usageRecord],
      [
        "cache_creation_input_tokens",
        "cacheCreationInputTokens",
        "cache_write_tokens",
        "cacheWriteTokens",
        "cache_creation_tokens",
        "cache_write",
      ],
    ),
  };
}

function parseOutput(response: string): AgentOutput {
  const trimmed = response.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  const jsonText = (fenced?.[1] ?? trimmed).trim();
  return JSON.parse(jsonText) as AgentOutput;
}

export class GeminiAgent implements Agent {
  name = "gemini";

  run(
    prompt: string,
    cwd: string,
    options?: AgentRunOptions,
  ): Promise<AgentResult> {
    const { onUsage, onMessage, signal, logPath } = options ?? {};

    return new Promise((resolve, reject) => {
      const logStream = logPath ? createWriteStream(logPath) : null;
      let stdout = "";

      const child = spawn(
        "gemini",
        ["-p", buildPrompt(prompt), "--output-format", "json", "--yolo"],
        { cwd, stdio: ["ignore", "pipe", "pipe"], env: process.env },
      );

      if (setupAbortHandler(signal, child, reject)) return;

      child.stdout!.on("data", (data: Buffer) => {
        logStream?.write(data);
        stdout += data.toString();
      });

      setupChildProcessHandlers(child, "gemini", logStream, reject, () => {
        const rawOutput = stdout.trim();
        if (!rawOutput) {
          reject(new Error("gemini returned no output"));
          return;
        }

        let result: GeminiHeadlessResult;
        try {
          result = JSON.parse(rawOutput) as GeminiHeadlessResult;
        } catch (error) {
          reject(
            new Error(
              `Failed to parse gemini output: ${error instanceof Error ? error.message : error}`,
            ),
          );
          return;
        }

        if (result.error) {
          reject(
            new Error(`gemini reported error: ${JSON.stringify(result.error)}`),
          );
          return;
        }

        if (typeof result.response !== "string" || !result.response.trim()) {
          reject(new Error("gemini returned no response"));
          return;
        }

        onMessage?.(result.response);

        let output: AgentOutput;
        try {
          output = parseOutput(result.response);
        } catch (error) {
          reject(
            new Error(
              `Failed to parse gemini response: ${error instanceof Error ? error.message : error}`,
            ),
          );
          return;
        }

        const usage = extractUsage(result.stats);
        onUsage?.(usage);
        resolve({ output, usage });
      });
    });
  }
}
