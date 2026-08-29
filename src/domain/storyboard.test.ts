import { describe, expect, it } from "vitest";
import { createStoryboardBeat } from "./factories";
import {
  composeStoryboardPrompt,
  storyboardDuration,
  storyboardTimecode,
  storyboardTimeline,
} from "./storyboard";

describe("storyboard timeline", () => {
  const beats = [
    createStoryboardBeat(1, 4, {
      text: "The dog runs to @House",
      referenceIds: ["slot:dog", "slot:house"],
    }),
    createStoryboardBeat(2, 3, {
      text: "The dog barks with @Bark sound",
      referenceIds: ["slot:dog", "slot:bark"],
    }),
    createStoryboardBeat(3, 3, {
      text: "The dog runs to @Jungle",
      referenceIds: ["slot:dog", "slot:jungle"],
    }),
  ];

  it("formats cumulative time ranges and totals", () => {
    expect(storyboardTimecode(0)).toBe("0:00");
    expect(storyboardTimecode(67)).toBe("1:07");
    expect(storyboardDuration(beats)).toBe(10);
    expect(storyboardTimeline(beats)).toBe([
      "0:00-0:04 The dog runs to @House",
      "0:04-0:07 The dog barks with @Bark sound",
      "0:07-0:10 The dog runs to @Jungle",
    ].join("\n"));
  });

  it("appends the timeline and deduplicates all attached references", () => {
    expect(composeStoryboardPrompt({
      text: "A continuous dog journey",
      referenceIds: ["slot:dog", "slot:house"],
    }, beats)).toEqual({
      text: [
        "A continuous dog journey",
        "Storyboard timeline:\n0:00-0:04 The dog runs to @House\n0:04-0:07 The dog barks with @Bark sound\n0:07-0:10 The dog runs to @Jungle",
      ].join("\n\n"),
      referenceIds: ["slot:dog", "slot:house", "slot:bark", "slot:jungle"],
    });
  });
});
