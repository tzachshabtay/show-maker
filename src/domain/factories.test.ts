import { describe, expect, it } from "vitest";
import {
  createEntity,
  createEpisode,
  createEpisodeFolder,
  createShow,
  createStoryboardBeat,
  createVariant,
} from "./factories";

describe("domain factories", () => {
  it("creates a show with production-safe defaults", () => {
    const show = createShow("Signal House");
    expect(show.name).toBe("Signal House");
    expect(show.config.canvas).toMatchObject({ width: 1920, height: 1080, frameRate: 24 });
    expect(show.config.language.code).toBe("en");
    expect(show.config.language.voicePreviewText.trim().length).toBeGreaterThanOrEqual(100);
    expect(show.config.language.voicePreviewText.trim().length).toBeLessThanOrEqual(1000);
    expect(show.config.generationDefaults).toEqual({ images: 3, sounds: 3, videos: 3 });
    expect(show.config.seedance).toEqual({ referenceChannel: "standard" });
    expect(show.common.scenes).toEqual([]);
    expect(show.episodeFolders).toEqual([]);
    expect(show.episodes).toEqual([]);
  });

  it("gives each show an independent set of generation defaults", () => {
    const first = createShow("First");
    const second = createShow("Second");
    first.config.generationDefaults.images = 1;

    expect(second.config.generationDefaults.images).toBe(3);
  });

  it("can create an episode directly inside a folder", () => {
    const folder = createEpisodeFolder("Season 1", 0);
    const episode = createEpisode("Pilot", 1, folder.id);
    expect(folder.name).toBe("Season 1");
    expect(episode.folderId).toBe(folder.id);
  });

  it("gives independent character sheet and voice slots", () => {
    const character = createEntity("characters", 1);
    expect(character.kind).toBe("character");
    if (character.kind !== "character") throw new Error("Expected a character");
    expect(character.characterSheet.id).not.toBe(character.voice.id);
    expect(character.characterSheet.mediaKind).toBe("image");
    expect(character.voice.mediaKind).toBe("voice");
    expect(character.notes).toEqual({ text: "", referenceIds: [] });
  });

  it("creates scenes in direct mode with exact audio and music disabled by default", () => {
    const scene = createEntity("scenes", 1);
    expect(scene.kind).toBe("scene");
    if (scene.kind !== "scene") throw new Error("Expected a scene");
    expect(scene.allowMusic).toBe(false);
    expect(scene.audioMode).toBe("exact");
    expect(scene.generationMode).toBe("direct");
    expect(scene.storyboard).toEqual([]);
  });

  it("creates storyboard beats with independent image slots", () => {
    const beat = createStoryboardBeat(2, 3, {
      text: "The dog waits beside @House",
      referenceIds: ["slot:house"],
    });

    expect(beat.name).toBe("Beat 2");
    expect(beat.durationSeconds).toBe(3);
    expect(beat.prompt).toEqual({
      text: "The dog waits beside @House",
      referenceIds: ["slot:house"],
    });
    expect(beat.generator).toMatchObject({
      purpose: "storyboard-image",
      mediaKind: "image",
      batches: [],
    });
  });

  it("keeps episode resources separate from the Common library", () => {
    const show = createShow("Signal House");
    const episode = createEpisode("Pilot", 1);
    episode.library.locations.push(createEntity("locations", 1) as never);
    show.episodes.push(episode);
    expect(show.common.locations).toHaveLength(0);
    expect(show.episodes[0]?.library.locations).toHaveLength(1);
  });

  it("maps variation output type to its parent", () => {
    expect(createVariant("location", 1).generator.mediaKind).toBe("image");
    expect(createVariant("music", 1).generator.mediaKind).toBe("audio");
  });
});
