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
  ReferenceOption,
  ShowConfig,
} from "../domain/model";
import {
  orderedImagePromptReferences,
  previousStoryboardBeatContext,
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
  it("repairs legacy length-sorted IDs into visible beat order", () => {
    const optionEntries: Array<[string, string]> = [
      ["captain", "Captain"],
      ["uri", "Uri"],
      ["nathan", "Nathan the science officer"],
    ];
    const options: ReferenceOption[] = optionEntries.map(([id, label]) => ({
      id: `slot:${id}`,
      stableTargetId: id,
      label,
      detail: "Selected image",
      path: ["Common", "Characters", label],
      mediaKind: "image" as const,
      available: true,
      scope: "common" as const,
    }));
    const prompt = {
      text:
        "@Captain sits in the center, @Uri is beside him, and @Nathan the science officer remains behind them.",
      // This is the broken order produced by the old longest-token-first planner.
      referenceIds: ["slot:nathan", "slot:captain", "slot:uri"],
      referenceAttachments: [
        { id: "slot:captain", label: "Captain" },
        { id: "slot:uri", label: "Uri" },
        { id: "slot:nathan", label: "Nathan the science officer" },
      ],
    };

    expect(orderedImagePromptReferences(
      prompt,
      { text: "", referenceIds: [] },
      options,
    )).toEqual([
      { id: "slot:captain", promptToken: "@Captain" },
      { id: "slot:uri", promptToken: "@Uri" },
      { id: "slot:nathan", promptToken: "@Nathan the science officer" },
    ]);
  });

  it("describes the selected preceding frame as an opening-state continuity anchor", () => {
    const previous = createStoryboardBeat(1, 4, {
      text: "The crew finishes taking their assigned seats.",
      referenceIds: [],
    });
    const selected = selectedSlot(
      "storyboard-image",
      "An older source prompt captured when the frame was generated.",
    );
    previous.generator = selected.slot;

    const context = previousStoryboardBeatContext(previous);
    expect(context).toContain("The crew finishes taking their assigned seats.");
    expect(context).not.toContain("An older source prompt");
    expect(context).toContain("OPENING frame");
    expect(context).toContain("action has completed");
    expect(context).toContain("first instant of the CURRENT beat");
    expect(context).toContain("Do not replay the preceding opening or action");

    previous.prompt.text = "";
    expect(previousStoryboardBeatContext(previous)).toContain(
      "An older source prompt captured when the frame was generated.",
    );

    previous.prompt.text = "The crew finishes taking their assigned seats.";
    previous.generator.selectedCandidateId = undefined;
    const promptOnlyContext = previousStoryboardBeatContext(previous);
    expect(promptOnlyContext).toContain("No prior frame was selected");
    expect(promptOnlyContext).toContain("The crew finishes taking their assigned seats.");
  });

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

  it("bounds generated media descriptions while prioritizing normalized source direction", () => {
    const sourcePrompt = [
      "SOURCE_PRIORITY: preserve the exact seated blocking from the approved frame.",
      "Keep Rachel on the captain's right.   Keep Uri on the captain's left.",
      "source-detail ".repeat(42),
    ].join("\n");
    const reference = selectedSlot("location-image", sourcePrompt);
    reference.candidate.provider = {
      id: "openai",
      model: "gpt-image-2",
      conceptBrief: `CONCEPT_SECONDARY: ${"visual-detail ".repeat(55)}`,
    };

    const description = seedanceReferenceDescription(
      reference.slot,
      reference.candidate,
      false,
      [],
    );

    expect(description).toBeDefined();
    expect(description?.length).toBeLessThanOrEqual(1000);
    expect(description).toMatch(/^SOURCE_PRIORITY:/);
    expect(description).toContain("CONCEPT_SECONDARY:");
    expect(description).not.toMatch(/\s{2,}/u);
  });

  it("can omit selected media notes without dropping attached text-only notes", () => {
    const show = createShow("Concise Seedance notes");
    const location = createEntity("locations", 1);
    if (location.kind !== "location") throw new Error("Expected a location");
    location.prompt.text = "The bridge has a circular command dais and blue practical lights.";
    show.common.locations.push(location);

    const character = createEntity("characters", 1);
    if (character.kind !== "character") throw new Error("Expected a character");
    const selectedCharacter = selectedSlot(
      "character-sheet",
      "A bald navigator in a fitted navy flight uniform.",
    );
    character.characterSheet = selectedCharacter.slot;
    show.common.characters.push(character);
    const characterOption: ReferenceOption = {
      id: `slot:${selectedCharacter.slot.id}`,
      stableTargetId: selectedCharacter.slot.id,
      label: "Uri sheet",
      detail: "Selected image",
      path: ["Common", "Characters", "Uri"],
      mediaKind: "image",
      available: true,
      scope: "common",
    };

    expect(referenceText(
      show,
      {
        text: "Use the bridge description and Uri's approved appearance.",
        referenceIds: [`text:${location.id}`, characterOption.id],
      },
      [],
      [characterOption],
      false,
    )).toEqual([
      "The bridge has a circular command dais and blue practical lights.",
    ]);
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

  it("labels selected concept notes with the same @ reference name", () => {
    const show = createShow("Named reference notes");
    const character = selectedSlot("character-sheet", "A calm navigator.");
    character.candidate.provider = {
      id: "openai",
      model: "gpt-image-2",
      conceptTitle: "Focused pilot",
      conceptBrief: "A bald pilot in a navy uniform.",
    };
    const option: ReferenceOption = {
      id: `slot:${character.slot.id}`,
      stableTargetId: character.slot.id,
      label: "Uri sheet",
      detail: "Selected image",
      path: ["Common", "Characters", "Uri"],
      mediaKind: "image",
      available: true,
      scope: "common",
    };

    expect(referenceText(
      show,
      {
        text: "@Uri sheet stands beside the captain.",
        referenceIds: [option.id],
        referenceAttachments: [{ id: option.id, label: option.label }],
      },
      [character.slot],
      [option],
    )).toEqual([
      "Reference notes for @Uri sheet: Selected visual concept (Focused pilot): A bald pilot in a navy uniform.",
      "Reference notes for @Uri sheet: A calm navigator.",
    ]);
  });
});
