import { describe, expect, it } from "vitest";
import { composeVisualPrompt } from "./providerBridge";

const characterRequest = {
  purpose: "character-sheet" as const,
  prompt: "A guarded orbital signal engineer with a precise, practical presence.",
  stylePrompt: "Hand-painted retro-futurist prestige animation.",
};

describe("visual concept exploration", () => {
  it("gives each candidate a meaningfully different design assignment", () => {
    const prompts = [0, 1, 2].map((index) =>
      composeVisualPrompt(characterRequest, index),
    );

    expect(new Set(prompts).size).toBe(3);
    expect(prompts[0]).toContain("Grounded anchor direction");
    expect(prompts[1]).toContain("Change at least three major unspecified design choices");
    expect(prompts[2]).toContain("Bold direction");
  });

  it("keeps explicit constraints and identity continuity in every direction", () => {
    for (const index of [0, 1, 2]) {
      const prompt = composeVisualPrompt(characterRequest, index);
      expect(prompt).toContain(characterRequest.prompt);
      expect(prompt).toContain(characterRequest.stylePrompt);
      expect(prompt).toContain("Honor all explicit facts and supplied identity references");
    }
  });
});
