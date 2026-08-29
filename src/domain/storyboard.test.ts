import { describe, expect, it } from "vitest";
import { createStoryboardBeat } from "./factories";
import {
  composeNativeSoundDesignPrompt,
  composeStoryboardPrompt,
  initialStoryboardFrameBeatIds,
  storyboardBeatContinuityReady,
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

  it("appends mandatory native sound direction and preserves its reference pills", () => {
    expect(composeNativeSoundDesignPrompt(
      { text: "The ship crosses frame.", referenceIds: ["slot:ship"] },
      {
        text: "Engine hum and @Laser shot",
        referenceIds: ["slot:laser"],
        referenceAttachments: [{ id: "slot:laser", label: "Laser shot" }],
      },
    )).toEqual({
      text: [
        "The ship crosses frame.",
        "Mandatory native sound design (clearly audible and synchronized):\nEngine hum and @Laser shot",
      ].join("\n\n"),
      referenceIds: ["slot:ship", "slot:laser"],
      referenceAttachments: [{ id: "slot:laser", label: "Laser shot" }],
    });
  });

  it("starts only the first frame automatically and gates each later beat on the preceding selection", () => {
    expect(initialStoryboardFrameBeatIds(beats)).toEqual([beats[0]!.id]);
    expect(storyboardBeatContinuityReady(beats, 0)).toBe(true);
    expect(storyboardBeatContinuityReady(beats, 1)).toBe(false);

    const selected = {
      id: "selected-frame",
      mediaKind: "image" as const,
      source: "generated" as const,
      status: "complete" as const,
      label: "Selected frame",
      createdAt: "2026-08-28T00:00:00.000Z",
      previewSeed: "selected-frame",
      blobId: "selected-frame-blob",
    };
    beats[0]!.generator.batches.push({
      id: "selected-batch",
      requestedAt: "2026-08-28T00:00:00.000Z",
      status: "complete",
      candidates: [selected],
    });
    beats[0]!.generator.selectedCandidateId = selected.id;

    expect(storyboardBeatContinuityReady(beats, 1)).toBe(true);
    expect(storyboardBeatContinuityReady(beats, 2)).toBe(false);
  });
});
