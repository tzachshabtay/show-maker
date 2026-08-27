import { describe, expect, it } from "vitest";
import { createShow } from "./factories";
import {
  generationOptionCount,
  normalizeGenerationDefaults,
  normalizeGenerationOptionCount,
} from "./generationDefaults";

describe("generation defaults", () => {
  it("maps images, sounds, voices, and videos to their show defaults", () => {
    const show = createShow("Configurable options");
    show.config.generationDefaults = { images: 1, sounds: 2, videos: 3 };

    expect(generationOptionCount(show.config, "image")).toBe(1);
    expect(generationOptionCount(show.config, "audio")).toBe(2);
    expect(generationOptionCount(show.config, "voice")).toBe(2);
    expect(generationOptionCount(show.config, "video")).toBe(3);
  });

  it("normalizes partial and invalid persisted values safely", () => {
    expect(normalizeGenerationDefaults({ images: 1, sounds: 0, videos: 2.5 }))
      .toEqual({ images: 1, sounds: 3, videos: 3 });
    expect(normalizeGenerationDefaults(undefined))
      .toEqual({ images: 3, sounds: 3, videos: 3 });
    expect(normalizeGenerationOptionCount(4)).toBe(3);
  });
});
