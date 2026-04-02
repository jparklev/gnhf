import { describe, it, expect } from "vitest";
import { buildIterationPrompt } from "./iteration-prompt.js";

describe("buildIterationPrompt", () => {
  it("includes the iteration number", () => {
    const result = buildIterationPrompt({
      n: 3,
      notesPath: "/repo/.gnhf/runs/test-run-123/notes.md",
      prompt: "fix all bugs",
    });
    expect(result).toContain("iteration 3");
  });

  it("includes the notes path", () => {
    const result = buildIterationPrompt({
      n: 1,
      notesPath: "/repo/.gnhf/runs/my-run-abc/notes.md",
      prompt: "do stuff",
    });
    expect(result).toContain("/repo/.gnhf/runs/my-run-abc/notes.md");
  });

  it("includes the objective prompt at the end", () => {
    const prompt = "improve test coverage";
    const result = buildIterationPrompt({
      n: 1,
      notesPath: "/repo/.gnhf/runs/run-1/notes.md",
      prompt,
    });
    expect(result).toContain("## Objective");
    expect(result.trimEnd().endsWith(prompt)).toBe(true);
  });

  it("includes instructions about reading notes and focusing on small units", () => {
    const result = buildIterationPrompt({
      n: 1,
      notesPath: "/repo/.gnhf/runs/run-1/notes.md",
      prompt: "test",
    });
    expect(result).toContain("Read /repo/.gnhf/runs/run-1/notes.md");
    expect(result).toContain("smallest logical unit");
  });
});
