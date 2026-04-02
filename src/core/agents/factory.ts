import type { Agent } from "./types.js";
import {
  getConfiguredAgents,
  getConfiguredStrategy,
  type AgentName,
  type Config,
} from "../config.js";
import type { RunInfo } from "../run.js";
import { ClaudeAgent } from "./claude.js";
import { CodexAgent } from "./codex.js";
import { GeminiAgent } from "./gemini.js";
import { OpenCodeAgent } from "./opencode.js";
import { FallbackAgent, ParallelAgent, RoundRobinAgent } from "./policy.js";
import { RovoDevAgent } from "./rovodev.js";

export function createAgent(
  name: AgentName,
  runInfo: RunInfo,
): Agent {
  switch (name) {
    case "claude":
      return new ClaudeAgent();
    case "codex":
      return new CodexAgent(runInfo.schemaPath);
    case "gemini":
      return new GeminiAgent();
    case "opencode":
      return new OpenCodeAgent();
    case "rovodev":
      return new RovoDevAgent(runInfo.schemaPath);
  }
}

export function createAgentFromConfig(config: Config, runInfo: RunInfo): Agent {
  const names = getConfiguredAgents(config);
  const agents = names.map((name) => createAgent(name, runInfo));

  switch (getConfiguredStrategy(config)) {
    case "single":
      return agents[0]!;
    case "round_robin":
      return new RoundRobinAgent(agents);
    case "fallback":
      return new FallbackAgent(agents);
    case "parallel":
      return new ParallelAgent(agents);
  }
}
