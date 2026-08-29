import { describe, expect, it } from "vitest";
import {
  createEntity,
  createEpisode,
  createGeneratorSlot,
  createShow,
} from "./factories";
import type { Character, MediaCandidate, Scene } from "./model";
import {
  getReferenceOptions,
  imageReferenceRole,
  mediaReferenceRole,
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

describe("reference explorer projection", () => {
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
    ["character-voice", "voice", "audio"],
    ["music-audio", "audio", "audio"],
    ["music-variation-audio", "audio", "audio"],
    ["sound-effect-audio", "audio", "audio"],
    ["sound-effect-variation-audio", "audio", "audio"],
    ["dialogue-audio", "audio", "audio"],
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
