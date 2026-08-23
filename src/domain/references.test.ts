import { describe, expect, it } from "vitest";
import { createEntity, createEpisode, createShow } from "./factories";
import type { Character, MediaCandidate, Scene } from "./model";
import { getReferenceOptions } from "./references";

function selectMockCandidate(character: Character) {
  const option: MediaCandidate = {
    id: "candidate-sheet",
    mediaKind: "image",
    source: "generated",
    status: "complete",
    label: "Option 1",
    createdAt: new Date().toISOString(),
    previewSeed: "sheet",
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
});

