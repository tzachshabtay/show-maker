import { describe, expect, it } from "vitest";
import {
  createDialogueLine,
  createEntity,
  createGeneratorSlot,
  createShow,
  createStoryboardBeat,
} from "../domain/factories";
import type {
  GeneratorPurpose,
  GeneratorSlot,
  MediaCandidate,
  MediaKind,
  ReferenceOption,
  ShowConfig,
} from "../domain/model";
import {
  exactAudioCueStarts,
  nativeDialogueCues,
  orderedImagePromptReferences,
  previousStoryboardBeatContext,
  referenceText,
  scenePromptWithExactDialogue,
  seedanceChannelForShow,
  seedanceReferenceDescription,
  verbatimDialogueReferenceName,
} from "./useGenerationActions";

function selectedSlot(
  purpose: GeneratorPurpose,
  prompt: string,
  mediaKind: MediaKind = "image",
): { slot: GeneratorSlot; candidate: MediaCandidate } {
  const slot = createGeneratorSlot(purpose, mediaKind);
  const candidate: MediaCandidate = {
    id: `${purpose}-candidate`,
    mediaKind,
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

  it("gives repeated dialogue text distinct native take reference names", () => {
    const first = verbatimDialogueReferenceName(
      "Rachel",
      "Hold your position.",
      "dialogue-slot-aaaaaaaa",
    );
    const second = verbatimDialogueReferenceName(
      "Rachel",
      "Hold your position.",
      "dialogue-slot-bbbbbbbb",
    );

    expect(first).not.toBe(second);
    expect(first).toContain("aaaaaaaa");
    expect(second).toContain("bbbbbbbb");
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

  it("collects every storyboard reuse time for one selected exact dialogue take", () => {
    const show = createShow("Repeated exact dialogue");
    const scene = createEntity("scenes", 1);
    if (scene.kind !== "scene") throw new Error("Expected a scene");
    scene.durationSeconds = 10;
    scene.audioMode = "exact";
    scene.generationMode = "storyboard";
    const line = createDialogueLine(1);
    line.generator = selectedSlot(
      "dialogue-audio",
      "Hold your positions.",
      "audio",
    ).slot;
    line.spokenText.text = "Hold your positions.";
    scene.dialogueLines.push(line);
    const option: ReferenceOption = {
      id: `slot:${line.generator.id}`,
      stableTargetId: line.generator.id,
      label: line.spokenText.text,
      detail: "Selected audio",
      path: ["Common", "Scenes", scene.name, "Dialog lines"],
      mediaKind: "audio",
      available: true,
      scope: "common",
    };
    const referencedPrompt = (text: string) => ({
      text: `${text} @${option.label}`,
      referenceIds: [option.id],
      referenceAttachments: [{ id: option.id, label: option.label }],
    });
    scene.storyboard = [
      createStoryboardBeat(1, 4, referencedPrompt("The captain raises a hand as")),
      createStoryboardBeat(2, 6, referencedPrompt("The alarm intensifies and she repeats")),
    ];
    show.common.scenes.push(scene);

    expect(exactAudioCueStarts(
      show,
      scene.generator,
      scene.prompt,
      [option],
    ).get(line.generator.id)).toEqual([0, 4]);

    scene.audioMode = "native";
    expect(exactAudioCueStarts(
      show,
      scene.generator,
      scene.prompt,
      [option],
    ).size).toBe(0);
  });

  it("keeps exact dialogue wording and speaker identity in the Seedance scene prompt", () => {
    const show = createShow("Exact dialogue prompt");
    const character = createEntity("characters", 1);
    if (character.kind !== "character") throw new Error("Expected a character");
    character.name = "Rachel";
    show.common.characters.push(character);
    const scene = createEntity("scenes", 1);
    if (scene.kind !== "scene") throw new Error("Expected a scene");
    const line = createDialogueLine(1);
    line.characterId = character.id;
    line.spokenText.text = "Hold your positions.";
    scene.dialogueLines.push(line);
    show.common.scenes.push(scene);
    const option: ReferenceOption = {
      id: `slot:${line.generator.id}`,
      stableTargetId: line.generator.id,
      label: line.spokenText.text,
      detail: "Selected audio",
      path: ["Common", "Scenes", scene.name, "Dialog lines"],
      mediaKind: "audio",
      available: true,
      scope: "common",
    };
    const prompt = {
      text: `Rachel turns toward the crew and says @${option.label}`,
      referenceIds: [option.id],
      referenceAttachments: [{ id: option.id, label: option.label }],
    };

    const prepared = scenePromptWithExactDialogue(show, prompt, [option]);

    expect(prepared).toContain("[Exact dialogue — Rachel: “Hold your positions.”]");
    expect(prepared).not.toContain(`@${option.label}`);

    const nativePrepared = scenePromptWithExactDialogue(show, prompt, [option], false);
    expect(nativePrepared).toContain(
      "[Rachel speaks per timed script]",
    );
    expect(nativePrepared).not.toContain("{Hold your positions.}");
    expect(nativePrepared).not.toContain("[Exact dialogue");
  });

  it("keeps each non-dialogue reference at its inline position as natural provider language", () => {
    const show = createShow("Inline scene references");
    const scene = createEntity("scenes", 1);
    const location = createEntity("locations", 1);
    if (scene.kind !== "scene" || location.kind !== "location") {
      throw new Error("Expected a scene and location");
    }
    location.name = "Command bridge";
    location.generator = selectedSlot(
      "location-image",
      "A circular command bridge.",
    ).slot;
    show.common.locations.push(location);
    show.common.scenes.push(scene);
    const option: ReferenceOption = {
      id: `slot:${location.generator.id}`,
      stableTargetId: location.generator.id,
      label: location.name,
      detail: "Selected image",
      path: ["Common", "Locations", location.name],
      mediaKind: "image",
      available: true,
      scope: "common",
    };
    const prepared = scenePromptWithExactDialogue(show, {
      text: `The captain enters @${option.label} and looks around.`,
      referenceIds: [option.id],
      referenceAttachments: [{ id: option.id, label: option.label }],
    }, [option], false);

    expect(prepared).toContain(
      "[location ref: 'Command bridge']",
    );
    expect(prepared).not.toContain("@Command bridge");
  });

  it("allocates one crowded native beat proportionally to measured take durations", () => {
    const show = createShow("Native speaker timeline");
    const rachel = createEntity("characters", 1);
    const uri = createEntity("characters", 2);
    const scene = createEntity("scenes", 1);
    if (
      rachel.kind !== "character" ||
      uri.kind !== "character" ||
      scene.kind !== "scene"
    ) throw new Error("Expected characters and scene");
    rachel.name = "Rachel";
    uri.name = "Uri";
    show.common.characters.push(rachel, uri);
    scene.audioMode = "native";
    scene.durationSeconds = 6;
    scene.generationMode = "storyboard";

    const rachelLine = createDialogueLine(1);
    rachelLine.characterId = rachel.id;
    rachelLine.spokenText.text = "תחזיקו חזק";
    const selectedRachel = selectedSlot(
      "dialogue-audio",
      rachelLine.spokenText.text,
      "audio",
    );
    selectedRachel.candidate.provider = {
      id: "elevenlabs",
      model: "eleven_multilingual_v2",
      durationSeconds: 6.64,
    };
    rachelLine.generator = selectedRachel.slot;

    const uriLine = createDialogueLine(2);
    uriLine.characterId = uri.id;
    uriLine.spokenText.text = "אני מפעיל את המנועים";
    const selectedUri = selectedSlot(
      "dialogue-audio",
      uriLine.spokenText.text,
      "audio",
    );
    selectedUri.candidate.provider = {
      id: "elevenlabs",
      model: "eleven_multilingual_v2",
      durationSeconds: 1.76,
    };
    uriLine.generator = selectedUri.slot;
    scene.dialogueLines.push(rachelLine, uriLine);

    const options: ReferenceOption[] = [rachelLine, uriLine].map((line) => ({
      id: `slot:${line.generator.id}`,
      stableTargetId: line.generator.id,
      label: line.spokenText.text,
      detail: "Selected audio",
      path: ["Common", "Scenes", scene.name, "Dialog lines"],
      mediaKind: "audio" as const,
      available: true,
      scope: "common" as const,
    }));
    scene.storyboard = [
      createStoryboardBeat(1, 6, {
        text: `Rachel delivers @${rachelLine.spokenText.text}, then Uri delivers @${uriLine.spokenText.text}`,
        referenceIds: options.map((option) => option.id),
        referenceAttachments: [
          { id: options[0]!.id, label: rachelLine.spokenText.text },
          { id: options[1]!.id, label: uriLine.spokenText.text },
        ],
      }),
    ];
    show.common.scenes.push(scene);

    expect(nativeDialogueCues(show, scene.generator, scene.prompt, options)).toEqual([
      expect.objectContaining({
        speaker: "Rachel",
        text: rachelLine.spokenText.text,
        startSeconds: 0,
        endSeconds: 4.743,
        selectedTakeDurationSeconds: 6.64,
      }),
      expect.objectContaining({
        speaker: "Uri",
        text: uriLine.spokenText.text,
        startSeconds: 4.743,
        endSeconds: 6,
        selectedTakeDurationSeconds: 1.76,
      }),
    ]);
    rachelLine.cueStartSeconds = 0.5;
    const explicitlyStarted = nativeDialogueCues(
      show,
      scene.generator,
      scene.prompt,
      options,
    );
    expect(explicitlyStarted[0]).toMatchObject({
      speaker: "Rachel",
      startSeconds: 0.5,
      endSeconds: 5.243,
    });
    expect(explicitlyStarted[1]).toMatchObject({
      speaker: "Uri",
      startSeconds: 5.243,
      endSeconds: 6,
    });
    expect(exactAudioCueStarts(show, scene.generator, scene.prompt, options).size).toBe(0);
  });

  it("uses the selected recording snapshot after the editable line is changed", () => {
    const show = createShow("Locked selected dialogue");
    const rachel = createEntity("characters", 1);
    const uri = createEntity("characters", 2);
    if (rachel.kind !== "character" || uri.kind !== "character") {
      throw new Error("Expected characters");
    }
    rachel.name = "Rachel";
    uri.name = "Uri";
    show.common.characters.push(rachel, uri);
    const scene = createEntity("scenes", 1);
    if (scene.kind !== "scene") throw new Error("Expected a scene");
    const line = createDialogueLine(1);
    const selected = selectedSlot("dialogue-audio", "Hold your positions.", "audio");
    selected.candidate.snapshot = {
      ...selected.candidate.snapshot!,
      dialogueCharacterId: rachel.id,
      dialogueCharacterName: rachel.name,
      dialogueSpokenText: "Hold your positions.",
      dialogueDirection: "Firm, controlled command",
    };
    line.generator = selected.slot;
    line.characterId = uri.id;
    line.spokenText.text = "Take us home.";
    scene.dialogueLines.push(line);
    show.common.scenes.push(scene);
    const option: ReferenceOption = {
      id: `slot:${line.generator.id}`,
      stableTargetId: line.generator.id,
      label: line.spokenText.text,
      detail: "Selected audio",
      path: ["Common", "Scenes", scene.name, "Dialog lines"],
      mediaKind: "audio",
      available: true,
      scope: "common",
    };
    const prompt = {
      text: `The officer speaks @${option.label}`,
      referenceIds: [option.id],
      referenceAttachments: [{ id: option.id, label: option.label }],
    };

    const prepared = scenePromptWithExactDialogue(show, prompt, [option]);

    expect(prepared).toContain("Rachel");
    expect(prepared).toContain("Hold your positions.");
    expect(prepared).not.toContain("Take us home.");
  });

  it("does not treat legacy director notes as words in the selected recording", () => {
    const show = createShow("Legacy selected dialogue");
    const character = createEntity("characters", 1);
    if (character.kind !== "character") throw new Error("Expected a character");
    character.name = "Rachel";
    show.common.characters.push(character);
    const scene = createEntity("scenes", 1);
    if (scene.kind !== "scene") throw new Error("Expected a scene");
    const line = createDialogueLine(1);
    const selected = selectedSlot(
      "dialogue-audio",
      "Hold your positions.\n\nDirector notes: Firm, controlled command",
      "audio",
    );
    line.generator = selected.slot;
    line.characterId = character.id;
    line.spokenText.text = "Edited after selecting.";
    scene.dialogueLines.push(line);
    show.common.scenes.push(scene);
    const option: ReferenceOption = {
      id: `slot:${line.generator.id}`,
      stableTargetId: line.generator.id,
      label: line.spokenText.text,
      detail: "Selected audio",
      path: ["Common", "Scenes", scene.name, "Dialog lines"],
      mediaKind: "audio",
      available: true,
      scope: "common",
    };
    const prompt = {
      text: `Rachel speaks @${option.label}`,
      referenceIds: [option.id],
      referenceAttachments: [{ id: option.id, label: option.label }],
    };

    const prepared = scenePromptWithExactDialogue(show, prompt, [option]);

    expect(prepared).toContain("Hold your positions.");
    expect(prepared).not.toContain("Director notes");
    expect(prepared).not.toContain("Firm, controlled command");
  });

  it("keeps repeated direct-scene uses of one selected recording as separate cues", () => {
    const show = createShow("Repeated direct dialogue");
    const scene = createEntity("scenes", 1);
    if (scene.kind !== "scene") throw new Error("Expected a scene");
    scene.durationSeconds = 10;
    scene.audioMode = "exact";
    scene.generationMode = "direct";
    const line = createDialogueLine(1);
    line.generator = selectedSlot("dialogue-audio", "Again.", "audio").slot;
    scene.dialogueLines.push(line);
    show.common.scenes.push(scene);
    const option: ReferenceOption = {
      id: `slot:${line.generator.id}`,
      stableTargetId: line.generator.id,
      label: "Again.",
      detail: "Selected audio",
      path: ["Common", "Scenes", scene.name, "Dialog lines"],
      mediaKind: "audio",
      available: true,
      scope: "common",
    };
    const prompt = {
      text: `First @${option.label} then later @${option.label}`,
      referenceIds: [option.id],
      referenceAttachments: [
        { id: option.id, label: option.label },
        { id: option.id, label: option.label },
      ],
    };

    expect(exactAudioCueStarts(show, scene.generator, prompt, [option]).get(
      line.generator.id,
    )).toEqual([0, 5]);

    line.cueStartSeconds = 2;
    expect(exactAudioCueStarts(show, scene.generator, prompt, [option]).get(
      line.generator.id,
    )).toEqual([2, 5]);
  });

  it("leaves music in the native bed without shifting exact dialogue", () => {
    const show = createShow("Parallel exact music");
    const scene = createEntity("scenes", 1);
    const music = createEntity("music", 1);
    if (scene.kind !== "scene" || music.kind !== "music") {
      throw new Error("Expected a scene and music asset");
    }
    scene.durationSeconds = 8;
    scene.audioMode = "exact";
    scene.allowMusic = true;
    music.generator = selectedSlot("music-audio", "Long opening score", "audio").slot;
    show.common.music.push(music);
    const line = createDialogueLine(1);
    line.generator = selectedSlot("dialogue-audio", "Launch now.", "audio").slot;
    scene.dialogueLines.push(line);
    show.common.scenes.push(scene);
    const options: ReferenceOption[] = [
      {
        id: `slot:${music.generator.id}`,
        stableTargetId: music.generator.id,
        label: "Opening score",
        detail: "Selected audio",
        path: ["Common", "Music", music.name],
        mediaKind: "audio",
        available: true,
        scope: "common",
      },
      {
        id: `slot:${line.generator.id}`,
        stableTargetId: line.generator.id,
        label: "Launch now.",
        detail: "Selected audio",
        path: ["Common", "Scenes", scene.name, "Dialog lines"],
        mediaKind: "audio",
        available: true,
        scope: "common",
      },
    ];
    const prompt = {
      text: "The score begins @Opening score as the captain says @Launch now.",
      referenceIds: options.map((option) => option.id),
      referenceAttachments: options.map((option) => ({
        id: option.id,
        label: option.label,
      })),
    };

    const cues = exactAudioCueStarts(show, scene.generator, prompt, options);

    expect(cues.get(music.generator.id)).toBeUndefined();
    expect(cues.get(line.generator.id)).toEqual([0]);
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
