import { describe, expect, it } from "vitest";
import { createEntity, createShow } from "./factories";
import type { GenerationBatch, GeneratorSlot } from "./model";
import { findGenerationContext, selectedOrLatestBatchId } from "./queries";

function batch(id: string, candidateIds: string[]): GenerationBatch {
  return {
    id,
    requestedAt: "2026-08-25T00:00:00.000Z",
    status: "complete",
    candidates: candidateIds.map((candidateId) => ({
      id: candidateId,
      mediaKind: "image",
      source: "generated",
      status: "complete",
      label: candidateId,
      createdAt: "2026-08-25T00:00:00.000Z",
      previewSeed: candidateId,
    })),
  };
}

function slot(selectedCandidateId?: string): GeneratorSlot {
  return {
    id: "slot-character-sheet",
    purpose: "character-sheet",
    mediaKind: "image",
    selectedCandidateId,
    activeBatchId: "batch-3",
    batches: [
      batch("batch-1", ["candidate-1"]),
      batch("batch-2", ["candidate-2"]),
      batch("batch-3", ["candidate-3"]),
    ],
  };
}

describe("selectedOrLatestBatchId", () => {
  it("opens the batch containing an older selected generation", () => {
    expect(selectedOrLatestBatchId(slot("candidate-1"))).toBe("batch-1");
  });

  it("opens the newest batch when nothing is selected", () => {
    const generator = slot();
    generator.activeBatchId = "batch-1";

    expect(selectedOrLatestBatchId(generator)).toBe("batch-3");
  });

  it("falls back to the newest batch for a dangling selection", () => {
    expect(selectedOrLatestBatchId(slot("missing-candidate"))).toBe("batch-3");
  });

  it("returns undefined when the slot has no generation history", () => {
    const emptySlot = slot();
    emptySlot.batches = [];
    emptySlot.activeBatchId = undefined;

    expect(selectedOrLatestBatchId(emptySlot)).toBeUndefined();
  });
});

describe("scene generation context", () => {
  it("carries the scene music preference to generation", () => {
    const show = createShow("Music settings");
    const scene = createEntity("scenes", 1);
    if (scene.kind !== "scene") throw new Error("Expected a scene");
    show.common.scenes.push(scene);

    expect(findGenerationContext(show, scene.generator.id)?.allowMusic).toBe(false);
    scene.allowMusic = true;
    expect(findGenerationContext(show, scene.generator.id)?.allowMusic).toBe(true);
  });
});
