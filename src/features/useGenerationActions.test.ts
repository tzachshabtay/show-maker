import { describe, expect, it } from "vitest";
import {
  createEntity,
  createGeneratorSlot,
  createShow,
  createStoryboardBeat,
} from "../domain/factories";
import type {
  GeneratorPurpose,
  GeneratorSlot,
  MediaCandidate,
  ShowConfig,
} from "../domain/model";
import {
  referenceText,
  seedanceChannelForShow,
  seedanceReferenceDescription,
} from "./useGenerationActions";

function selectedSlot(
  purpose: GeneratorPurpose,
  prompt: string,
): { slot: GeneratorSlot; candidate: MediaCandidate } {
  const slot = createGeneratorSlot(purpose, "image");
  const candidate: MediaCandidate = {
    id: `${purpose}-candidate`,
    mediaKind: "image",
    source: "generated",
    status: "complete",
    label: "Option 1",
    createdAt: "2026-08-28T00:00:00.000Z",
    previewSeed: purpose,
    blobId: `${purpose}-blob`,
    snapshot: {
      prompt,
      referenceIds: [],
      stylePrompt: "",
      styleReferenceIds: [],
      configRevision: 1,
      capturedAt: "2026-08-28T00:00:00.000Z",
    },
  };
  slot.batches.push({
    id: `${purpose}-batch`,
    requestedAt: "2026-08-28T00:00:00.000Z",
    status: "complete",
    candidates: [candidate],
  });
  slot.selectedCandidateId = candidate.id;
  return { slot, candidate };
}

describe("Seedance request configuration", () => {
  it("passes through the real-person channel and safely defaults legacy shows", () => {
    const show = createShow("Reference channels");
    expect(seedanceChannelForShow(show)).toBe("standard");

    show.config.seedance.referenceChannel = "real";
    expect(seedanceChannelForShow(show)).toBe("real");

    delete (show.config as Partial<ShowConfig>).seedance;
    expect(seedanceChannelForShow(show)).toBe("standard");
  });
});

describe("storyboard generation references", () => {
  it("does not repeat implicit storyboard beat prompts as generic reference text", () => {
    const show = createShow("Storyboard references");
    const storyboard = selectedSlot(
      "storyboard-image",
      "The captain crosses the bridge toward the viewport.",
    );
    const continuity = selectedSlot(
      "location-image",
      "A circular bridge with a panoramic forward viewport.",
    );

    expect(
      referenceText(
        show,
        { text: "Scene prompt with its own timed storyboard.", referenceIds: [] },
        [storyboard.slot, continuity.slot],
      ),
    ).toEqual(["A circular bridge with a panoramic forward viewport."]);
  });

  it("uses concise timed-storyboard direction instead of copying the beat prompt", () => {
    const storyboard = selectedSlot(
      "storyboard-image",
      "A very long beat prompt that already appears in the timed timeline.",
    );

    const description = seedanceReferenceDescription(
      storyboard.slot,
      storyboard.candidate,
      true,
      [],
    );

    expect(description).toContain("Opening frame");
    expect(description).toContain("matching timeline entry");
    expect(description).not.toContain("very long beat prompt");
  });

  it("keeps an explicitly reused storyboard frame's source description", () => {
    const show = createShow("Explicit storyboard reference");
    const scene = createEntity("scenes", 1);
    if (scene.kind !== "scene") throw new Error("Expected a scene");
    const storyboard = selectedSlot(
      "storyboard-image",
      "The dog waits beside the red front door.",
    );
    const beat = createStoryboardBeat(1, 4, {
      text: "The dog waits beside the red front door.",
      referenceIds: [],
    });
    beat.generator = storyboard.slot;
    scene.storyboard.push(beat);
    show.common.scenes.push(scene);

    expect(
      referenceText(
        show,
        {
          text: "Reuse the prior composition.",
          referenceIds: [`slot:${storyboard.slot.id}`],
        },
        [],
      ),
    ).toEqual(["The dog waits beside the red front door."]);
  });
});
