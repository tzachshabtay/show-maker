import { describe, expect, it } from "vitest";
import {
  createDialogueLine,
  createEntity,
  createEpisode,
  createGeneratorSlot,
  createShow,
  createStoryboardBeat,
} from "./factories";
import type {
  AudioAsset,
  Character,
  DialogueLine,
  Location,
  MediaCandidate,
  ObjectAsset,
  Scene,
} from "./model";
import {
  getReferenceOptions,
  imageReferenceRole,
  mediaReferenceRole,
  promptReferenceOccurrences,
  stripAttachedReferenceTokens,
} from "./references";

function selectMockCandidate(character: Character) {
  const option: MediaCandidate = {
    id: "candidate-sheet",
    mediaKind: "image",
    source: "generated",
    status: "complete",
    label: "Option 1",
    createdAt: new Date().toISOString(),
    previewSeed: "sheet",
    blobId: "blob-sheet",
  };
  character.characterSheet.batches.push({
    id: "batch-sheet",
    requestedAt: new Date().toISOString(),
    status: "complete",
    candidates: [option],
  });
  character.characterSheet.selectedCandidateId = option.id;
}

function selectMockDialogueCandidate(line: DialogueLine) {
  const option: MediaCandidate = {
    id: "candidate-dialogue",
    mediaKind: "audio",
    source: "generated",
    status: "complete",
    label: "Option 1",
    createdAt: new Date().toISOString(),
    previewSeed: "dialogue",
    blobId: "blob-dialogue",
  };
  line.generator.batches.push({
    id: "batch-dialogue",
    requestedAt: new Date().toISOString(),
    status: "complete",
    candidates: [option],
  });
  line.generator.selectedCandidateId = option.id;
}

describe("reference explorer projection", () => {
  it("offers media without exposing ordinary asset descriptions or prompts", () => {
    const show = createShow("Test Show");
    const character = createEntity("characters", 1) as Character;
    character.notes.text = "A guarded detective with a silver coat.";
    const location = createEntity("locations", 1) as Location;
    location.prompt.text = "A rain-soaked station.";
    const object = createEntity("objects", 1) as ObjectAsset;
    object.prompt.text = "An antique brass compass.";
    const music = createEntity("music", 1) as AudioAsset;
    music.prompt.text = "A sparse string motif.";
    const soundEffect = createEntity("soundEffects", 1) as AudioAsset;
    soundEffect.prompt.text = "A heavy steel door closes.";
    const scene = createEntity("scenes", 1) as Scene;
    scene.prompt.text = "The detective enters the station.";
    scene.storyboard.push(
      createStoryboardBeat(1, 4, {
        text: "The detective pauses under the clock.",
        referenceIds: [],
      }),
    );
    show.common.characters.push(character);
    show.common.locations.push(location);
    show.common.objects.push(object);
    show.common.music.push(music);
    show.common.soundEffects.push(soundEffect);
    show.common.scenes.push(scene);

    const options = getReferenceOptions(show, { type: "common" }, "video");

    expect(
      options.filter(
        (option) => option.mediaKind === "text" && option.selectable !== false,
      ),
    ).toEqual([]);
    expect(options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stableTargetId: character.id, selectable: false }),
        expect.objectContaining({ stableTargetId: location.id, selectable: false }),
        expect.objectContaining({ stableTargetId: object.id, selectable: false }),
        expect.objectContaining({ stableTargetId: music.id, selectable: false }),
        expect.objectContaining({ stableTargetId: soundEffect.id, selectable: false }),
        expect.objectContaining({ stableTargetId: scene.id, selectable: false }),
        expect.objectContaining({
          stableTargetId: scene.storyboard[0]?.id,
          selectable: false,
        }),
      ]),
    );
    expect(options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stableTargetId: character.characterSheet.id }),
        expect.objectContaining({ stableTargetId: location.generator.id }),
        expect.objectContaining({ stableTargetId: object.generator.id }),
        expect.objectContaining({ stableTargetId: music.generator.id }),
        expect.objectContaining({ stableTargetId: soundEffect.generator.id }),
        expect.objectContaining({ stableTargetId: scene.generator.id }),
        expect.objectContaining({ stableTargetId: scene.storyboard[0]?.generator.id }),
      ]),
    );
  });

  it("uses the spoken sentence as the only selectable dialog reference label", () => {
    const show = createShow("Test Show");
    const scene = createEntity("scenes", 1) as Scene;
    const dialogue = createDialogueLine(1);
    dialogue.spokenText.text = "  We leave at dawn.\nDo not be late.  ";
    selectMockDialogueCandidate(dialogue);
    scene.dialogueLines.push(dialogue);
    show.common.scenes.push(scene);

    const options = getReferenceOptions(show, { type: "common" }, "video");
    const dialogOptions = options.filter((option) => option.path.includes("Dialog lines"));
    const selectableOptions = dialogOptions.filter((option) => option.selectable !== false);

    expect(selectableOptions).toHaveLength(1);
    expect(selectableOptions[0]).toMatchObject({
      id: `slot:${dialogue.generator.id}`,
      stableTargetId: dialogue.generator.id,
      label: "We leave at dawn. Do not be late.",
      mediaKind: "audio",
      detail: "Selected audio",
      available: true,
      selectable: true,
    });
    expect(selectableOptions[0]?.path.at(-1)).toBe("Dialog lines");
    expect(selectableOptions[0]?.path).not.toContain("We leave at dawn. Do not be late.");
    expect(selectableOptions[0]?.path).not.toContain("Line 1");
    expect(dialogOptions).toContainEqual(
      expect.objectContaining({
        id: `text:${dialogue.id}`,
        label: "We leave at dawn. Do not be late.",
        selectable: false,
      }),
    );
    expect(
      dialogOptions.some((option) => /Line 1|take/iu.test(option.label)),
    ).toBe(false);
  });

  it("does not offer an unavailable text reference for a blank dialog line", () => {
    const show = createShow("Test Show");
    const scene = createEntity("scenes", 1) as Scene;
    const dialogue = createDialogueLine(1);
    scene.dialogueLines.push(dialogue);
    show.common.scenes.push(scene);

    const options = getReferenceOptions(show, { type: "common" }, "video");

    expect(options).toContainEqual(
      expect.objectContaining({
        id: `text:${dialogue.id}`,
        label: "Untitled dialog",
        available: false,
        selectable: false,
      }),
    );
    expect(options).toContainEqual(
      expect.objectContaining({
        stableTargetId: dialogue.generator.id,
        label: "Untitled dialog",
        selectable: false,
      }),
    );
    expect(options.some((option) => option.label.includes("Line 1"))).toBe(false);
  });

  it("limits Common prompts to Common content", () => {
    const show = createShow("Test Show");
    const commonCharacter = createEntity("characters", 1) as Character;
    commonCharacter.name = "Recurring Lead";
    selectMockCandidate(commonCharacter);
    show.common.characters.push(commonCharacter);

    const episode = createEpisode("Pilot", 1);
    const guest = createEntity("characters", 1) as Character;
    guest.name = "Episode Guest";
    episode.library.characters.push(guest);
    show.episodes.push(episode);

    const options = getReferenceOptions(show, { type: "common" }, "video");
    expect(options.some((option) => option.label.includes("Recurring Lead"))).toBe(true);
    expect(options.some((option) => option.label.includes("Episode Guest"))).toBe(false);
  });

  it("lets an episode reference Common and its own content", () => {
    const show = createShow("Test Show");
    const commonScene = createEntity("scenes", 1) as Scene;
    commonScene.name = "Opening";
    show.common.scenes.push(commonScene);
    const episode = createEpisode("Pilot", 1);
    const localScene = createEntity("scenes", 1) as Scene;
    localScene.name = "Cold Open";
    episode.library.scenes.push(localScene);
    show.episodes.push(episode);

    const options = getReferenceOptions(
      show,
      { type: "episode", episodeId: episode.id },
      "video",
    );
    expect(options.some((option) => option.label.includes("Opening"))).toBe(true);
    expect(options.some((option) => option.label.includes("Cold Open"))).toBe(true);
  });

  it("filters incompatible audio from image generation", () => {
    const show = createShow("Test Show");
    show.common.music.push(createEntity("music", 1) as never);
    const imageOptions = getReferenceOptions(show, { type: "common" }, "image");
    const videoOptions = getReferenceOptions(show, { type: "common" }, "video");

    expect(imageOptions.some((option) => option.mediaKind === "audio")).toBe(false);
    expect(videoOptions.some((option) => option.mediaKind === "audio")).toBe(true);
  });

  it("keeps a stable reference ID when an entity is renamed", () => {
    const show = createShow("Test Show");
    const character = createEntity("characters", 1) as Character;
    selectMockCandidate(character);
    show.common.characters.push(character);
    const before = getReferenceOptions(show, { type: "common" }, "image").find(
      (option) => option.stableTargetId === character.characterSheet.id,
    );
    character.name = "Renamed Lead";
    const after = getReferenceOptions(show, { type: "common" }, "image").find(
      (option) => option.stableTargetId === character.characterSheet.id,
    );

    expect(before?.id).toBe(after?.id);
    expect(after?.label).toContain("Renamed Lead");
  });

  it("does not offer a selected candidate whose local blob is missing", () => {
    const show = createShow("Test Show");
    const character = createEntity("characters", 1) as Character;
    selectMockCandidate(character);
    const candidate = character.characterSheet.batches[0]?.candidates[0];
    if (candidate) candidate.blobId = undefined;
    show.common.characters.push(character);

    const sheet = getReferenceOptions(show, { type: "common" }, "video").find(
      (option) => option.stableTargetId === character.characterSheet.id,
    );

    expect(sheet?.available).toBe(false);
  });

  it("removes only attached inline reference labels from provider text", () => {
    const show = createShow("Test Show");
    const character = createEntity("characters", 1) as Character;
    character.name = "Captain (A)";
    selectMockCandidate(character);
    show.common.characters.push(character);
    const options = getReferenceOptions(show, { type: "common" }, "video");
    const sheet = options.find(
      (option) => option.stableTargetId === character.characterSheet.id,
    );
    expect(sheet).toBeDefined();

    const result = stripAttachedReferenceTokens(
      {
        text: `@${sheet?.label} crosses the bridge. Keep @unattached and test@example.com.`,
        referenceIds: [sheet?.id ?? ""],
      },
      options,
    );

    expect(result).toBe("crosses the bridge. Keep @unattached and test@example.com.");
  });

  it("uses captured occurrence labels after a reference is renamed", () => {
    const option = {
      id: "slot:captain",
      stableTargetId: "captain",
      label: "Starship captain",
      detail: "Selected image",
      path: ["Common", "Characters", "Starship captain"],
      mediaKind: "image" as const,
      available: true,
      scope: "common" as const,
    };
    const prompt = {
      text: "@Captain crosses the bridge.",
      referenceIds: [option.id],
      referenceAttachments: [{ id: option.id, label: "Captain" }],
    };

    expect(promptReferenceOccurrences(prompt, [option])).toEqual([
      expect.objectContaining({
        token: "@Captain",
        attachment: { id: option.id, label: "Captain" },
        option,
      }),
    ]);
    expect(stripAttachedReferenceTokens(prompt, [option])).toBe("crosses the bridge.");
  });

  it("keeps captured and legacy deleted references as removable tombstone occurrences", () => {
    const captured = {
      text: "Wait for @OldCaptain outside.",
      referenceIds: ["slot:deleted"],
      referenceAttachments: [{ id: "slot:deleted", label: "OldCaptain" }],
    };
    const legacy = {
      text: "Wait for @OldCaptain outside.",
      referenceIds: ["slot:legacy-deleted"],
    };

    expect(promptReferenceOccurrences(captured, [])).toEqual([
      expect.objectContaining({
        token: "@OldCaptain",
        attachment: { id: "slot:deleted", label: "OldCaptain" },
        option: undefined,
      }),
    ]);
    expect(promptReferenceOccurrences(legacy, [])).toEqual([
      expect.objectContaining({
        token: "@OldCaptain",
        attachment: { id: "slot:legacy-deleted", label: "OldCaptain" },
        option: undefined,
      }),
    ]);
    expect(stripAttachedReferenceTokens(captured, [])).toBe("Wait for outside.");
    expect(stripAttachedReferenceTokens(legacy, [])).toBe("Wait for outside.");
  });

  it("does not collapse different IDs or repeated IDs that share one label", () => {
    const options = ["first", "second"].map((id) => ({
      id: `slot:${id}`,
      stableTargetId: id,
      label: "Dog",
      detail: "Selected image",
      path: ["Common", "Characters", id],
      mediaKind: "image" as const,
      available: true,
      scope: "common" as const,
    }));
    const prompt = {
      text: "@Dog follows @Dog beside @Dog.",
      referenceIds: options.map((option) => option.id),
      referenceAttachments: [
        { id: options[0]!.id, label: "Dog" },
        { id: options[1]!.id, label: "Dog" },
        { id: options[0]!.id, label: "Dog" },
      ],
    };

    expect(
      promptReferenceOccurrences(prompt, options)
        .map((occurrence) => occurrence.attachment.id),
    ).toEqual([options[0]!.id, options[1]!.id, options[0]!.id]);
    expect(stripAttachedReferenceTokens(prompt, options)).toBe("follows beside.");
  });

  it("resolves legacy dialog text and take tokens even though the picker now shares a sentence label", () => {
    const show = createShow("Test Show");
    const scene = createEntity("scenes", 1) as Scene;
    const dialogue = createDialogueLine(1);
    dialogue.spokenText.text = "We leave at dawn.";
    selectMockDialogueCandidate(dialogue);
    scene.dialogueLines.push(dialogue);
    show.common.scenes.push(scene);
    const options = getReferenceOptions(show, { type: "common" }, "video");
    const prompt = {
      text: "@We leave at dawn. then @Line 1 take",
      referenceIds: [`text:${dialogue.id}`, `slot:${dialogue.generator.id}`],
    };

    expect(
      promptReferenceOccurrences(prompt, options)
        .map((occurrence) => [occurrence.attachment.id, occurrence.token]),
    ).toEqual([
      [`text:${dialogue.id}`, "@We leave at dawn."],
      [`slot:${dialogue.generator.id}`, "@Line 1 take"],
    ]);
    expect(stripAttachedReferenceTokens(prompt, options)).toBe("then");
  });
});

describe("reference roles", () => {
  it("treats an explicit character-sheet reference as content for object and location generation", () => {
    const characterSheet = createGeneratorSlot("character-sheet", "image");

    expect(
      imageReferenceRole(
        createGeneratorSlot("object-image", "image"),
        characterSheet,
        false,
      ),
    ).toBe("content");
    expect(
      imageReferenceRole(
        createGeneratorSlot("location-image", "image"),
        characterSheet,
        false,
      ),
    ).toBe("content");
  });

  it("uses an explicit sheet reference as character identity only for a character sheet", () => {
    expect(
      imageReferenceRole(
        createGeneratorSlot("character-sheet", "image"),
        createGeneratorSlot("character-sheet", "image"),
        false,
      ),
    ).toBe("character-identity");
  });

  it("uses the implicit base character sheet as outfit identity", () => {
    expect(
      imageReferenceRole(
        createGeneratorSlot("outfit-image", "image"),
        createGeneratorSlot("character-sheet", "image"),
        true,
      ),
    ).toBe("character-identity");
  });

  it("uses implicit location and object bases for continuity", () => {
    expect(
      imageReferenceRole(
        createGeneratorSlot("location-variation-image", "image"),
        createGeneratorSlot("location-image", "image"),
        true,
      ),
    ).toBe("continuity");
    expect(
      imageReferenceRole(
        createGeneratorSlot("object-variation-image", "image"),
        createGeneratorSlot("object-image", "image"),
        true,
      ),
    ).toBe("continuity");
  });

  it("keeps image-generation roles unchanged", () => {
    expect(
      mediaReferenceRole(
        createGeneratorSlot("location-variation-image", "image"),
        createGeneratorSlot("location-image", "image"),
        true,
      ),
    ).toBe("continuity");
  });

  it.each([
    ["character-sheet", "image", "character-identity"],
    ["outfit-image", "image", "character-identity"],
    ["location-image", "image", "location"],
    ["location-variation-image", "image", "location"],
    ["object-image", "image", "object"],
    ["object-variation-image", "image", "object"],
    ["character-voice", "voice", "voice"],
    ["music-audio", "audio", "music"],
    ["music-variation-audio", "audio", "music"],
    ["sound-effect-audio", "audio", "sound-effect"],
    ["sound-effect-variation-audio", "audio", "sound-effect"],
    ["dialogue-audio", "audio", "dialogue"],
    ["scene-video", "video", "motion"],
  ] as const)(
    "maps a %s (%s) scene reference to the %s role",
    (purpose, mediaKind, expectedRole) => {
      expect(
        mediaReferenceRole(
          createGeneratorSlot("scene-video", "video"),
          createGeneratorSlot(purpose, mediaKind),
          false,
        ),
      ).toBe(expectedRole);
    },
  );

  it("maps character image references for scenes to identity", () => {
    const scene = createGeneratorSlot("scene-video", "video");

    expect(
      mediaReferenceRole(
        scene,
        createGeneratorSlot("character-sheet", "image"),
        false,
      ),
    ).toBe("character-identity");
  });

  it.each([
    ["character-sheet", "character-identity"],
    ["outfit-image", "character-identity"],
    ["location-image", "continuity"],
    ["location-variation-image", "continuity"],
    ["object-image", "continuity"],
    ["object-variation-image", "continuity"],
    ["storyboard-image", "continuity"],
  ] as const)(
    "uses a %s reference with the right role for storyboard opening frames",
    (purpose, expectedRole) => {
      expect(
        imageReferenceRole(
          createGeneratorSlot("storyboard-image", "image"),
          createGeneratorSlot(purpose, "image"),
          false,
        ),
      ).toBe(expectedRole);
    },
  );

  it("marks storyboard frames as storyboard references for final scene generation", () => {
    expect(
      mediaReferenceRole(
        createGeneratorSlot("scene-video", "video"),
        createGeneratorSlot("storyboard-image", "image"),
        true,
      ),
    ).toBe("storyboard");
  });
});
