import { describe, expect, it } from "vitest";
import {
  createEntity,
  createEpisode,
  createShow,
  createStoryboardBeat,
} from "../domain/factories";
import type {
  AppDocument,
  Scene,
  ShowConfig,
  WorkspaceHistory,
} from "../domain/model";
import { migrateWorkspaceHistory } from "./workspace";

function legacyDocument(showId: string, name: string): AppDocument {
  const show = createShow(name);
  show.id = showId;
  delete (show.config as Partial<ShowConfig>).language;
  delete (show.config as Partial<ShowConfig>).generationDefaults;
  delete (show.config as Partial<ShowConfig>).seedance;
  const commonScene = createEntity("scenes", 1) as Scene;
  delete (commonScene as Partial<Scene>).allowMusic;
  delete (commonScene as Partial<Scene>).generationMode;
  delete (commonScene as Partial<Scene>).storyboard;
  show.common.scenes.push(commonScene);
  const episode = createEpisode("Pilot", 1);
  const episodeScene = createEntity("scenes", 1) as Scene;
  delete (episodeScene as Partial<Scene>).allowMusic;
  delete (episodeScene as Partial<Scene>).generationMode;
  delete (episodeScene as Partial<Scene>).storyboard;
  episode.library.scenes.push(episodeScene);
  show.episodes.push(episode);
  return {
    schemaVersion: 1,
    shows: [show],
  } as unknown as AppDocument;
}

describe("workspace schema migration", () => {
  it("upgrades every history lane and adds missing show and scene defaults without changing show IDs", () => {
    const history: WorkspaceHistory = {
      past: [
        {
          document: legacyDocument("show-past", "Past Show"),
          label: "Past edit",
          timestamp: 1,
        },
      ],
      present: legacyDocument("show-present", "Present Show"),
      future: [
        {
          document: legacyDocument("show-future", "Future Show"),
          label: "Future edit",
          timestamp: 2,
        },
      ],
    };

    const migrated = migrateWorkspaceHistory(history);
    const documents = [
      migrated.past[0]?.document,
      migrated.present,
      migrated.future[0]?.document,
    ];

    expect(documents.map((document) => document?.schemaVersion)).toEqual([5, 5, 5]);
    expect(documents.map((document) => document?.shows[0]?.id)).toEqual([
      "show-past",
      "show-present",
      "show-future",
    ]);
    documents.forEach((document) => {
      const language = document?.shows[0]?.config.language;
      expect(language?.code).toBe("en");
      expect(language?.voicePreviewText.trim().length).toBeGreaterThanOrEqual(100);
      expect(language?.voicePreviewText.trim().length).toBeLessThanOrEqual(1000);
      expect(document?.shows[0]?.config.generationDefaults).toEqual({
        images: 3,
        sounds: 3,
        videos: 3,
      });
      expect(document?.shows[0]?.config.seedance).toEqual({
        referenceChannel: "standard",
      });
      expect(document?.shows[0]?.common.scenes[0]?.allowMusic).toBe(false);
      expect(document?.shows[0]?.episodes[0]?.library.scenes[0]?.allowMusic).toBe(false);
      expect(document?.shows[0]?.common.scenes[0]?.generationMode).toBe("direct");
      expect(document?.shows[0]?.common.scenes[0]?.storyboard).toEqual([]);
      expect(document?.shows[0]?.episodes[0]?.library.scenes[0]?.generationMode).toBe("direct");
      expect(document?.shows[0]?.episodes[0]?.library.scenes[0]?.storyboard).toEqual([]);
    });
  });

  it("removes legacy scene and snapshot audio modes across common, episodes, undo, and redo", () => {
    const makeDocument = (suffix: string, audioMode: "exact" | "native") => {
      const show = createShow(`Legacy audio ${suffix}`);
      const commonScene = createEntity("scenes", 1) as Scene;
      const episodeScene = createEntity("scenes", 1) as Scene;
      (commonScene as Scene & { audioMode?: string }).audioMode = audioMode;
      (episodeScene as Scene & { audioMode?: string }).audioMode = audioMode;
      commonScene.generator.batches.push({
        id: `batch-${suffix}`,
        requestedAt: "2026-08-29T00:00:00.000Z",
        status: "complete",
        candidates: [{
          id: `candidate-${suffix}`,
          mediaKind: "video",
          source: "generated",
          status: "complete",
          label: "Option 1",
          createdAt: "2026-08-29T00:00:00.000Z",
          previewSeed: suffix,
          snapshot: {
            prompt: "Legacy scene",
            referenceIds: [],
            stylePrompt: "",
            styleReferenceIds: [],
            configRevision: 1,
            capturedAt: "2026-08-29T00:00:00.000Z",
            audioMode,
          } as unknown as NonNullable<
            typeof commonScene.generator.batches[number]["candidates"][number]["snapshot"]
          >,
        }],
      });
      show.common.scenes.push(commonScene);
      const episode = createEpisode("Pilot", 1);
      episode.library.scenes.push(episodeScene);
      show.episodes.push(episode);
      return {
        schemaVersion: 4,
        shows: [show],
      } as unknown as AppDocument;
    };
    const history: WorkspaceHistory = {
      past: [{
        document: makeDocument("past", "exact"),
        label: "Past edit",
        timestamp: 1,
      }],
      present: makeDocument("present", "native"),
      future: [{
        document: makeDocument("future", "exact"),
        label: "Future edit",
        timestamp: 2,
      }],
    };

    const migrated = migrateWorkspaceHistory(history);
    for (const document of [
      migrated.past[0]?.document,
      migrated.present,
      migrated.future[0]?.document,
    ]) {
      expect(document?.schemaVersion).toBe(5);
      expect(document?.shows[0]?.common.scenes[0]).not.toHaveProperty("audioMode");
      expect(document?.shows[0]?.episodes[0]?.library.scenes[0])
        .not.toHaveProperty("audioMode");
      expect(
        document?.shows[0]?.common.scenes[0]?.generator.batches[0]
          ?.candidates[0]?.snapshot,
      ).not.toHaveProperty("audioMode");
    }
  });

  it("preserves valid generation defaults and repairs invalid persisted values", () => {
    const validShow = createShow("Valid counts");
    validShow.config.revision = 8;
    validShow.config.generationDefaults = { images: 1, sounds: 2, videos: 3 };
    validShow.config.seedance.referenceChannel = "real";
    const musicScene = createEntity("scenes", 1) as Scene;
    musicScene.allowMusic = true;
    musicScene.generationMode = "storyboard";
    musicScene.storyboard.push(createStoryboardBeat(1, 8, {
      text: "Opening frame",
      referenceIds: [],
    }));
    validShow.common.scenes.push(musicScene);
    const invalidShow = createShow("Invalid counts");
    invalidShow.config.revision = 5;
    invalidShow.config.generationDefaults = {
      images: 0,
      sounds: 2,
      videos: 4,
    } as unknown as ShowConfig["generationDefaults"];
    invalidShow.config.seedance = {
      referenceChannel: "wild",
    } as unknown as ShowConfig["seedance"];
    const history = {
      past: [],
      present: {
        schemaVersion: 2,
        shows: [validShow, invalidShow],
      },
      future: [],
    } as unknown as WorkspaceHistory;

    const migrated = migrateWorkspaceHistory(history);
    expect(migrated.present.schemaVersion).toBe(5);
    expect(migrated.present.shows[0]?.config.generationDefaults).toEqual({
      images: 1,
      sounds: 2,
      videos: 3,
    });
    expect(migrated.present.shows[0]?.config.seedance.referenceChannel).toBe("real");
    expect(migrated.present.shows[0]?.config.revision).toBe(8);
    expect(migrated.present.shows[0]?.common.scenes[0]?.allowMusic).toBe(true);
    expect(migrated.present.shows[0]?.common.scenes[0]?.generationMode).toBe("storyboard");
    expect(migrated.present.shows[0]?.common.scenes[0]?.storyboard[0]?.prompt.text)
      .toBe("Opening frame");
    expect(migrated.present.shows[1]?.config.generationDefaults).toEqual({
      images: 3,
      sounds: 2,
      videos: 3,
    });
    expect(migrated.present.shows[1]?.config.seedance.referenceChannel).toBe("standard");
    expect(migrated.present.shows[1]?.config.revision).toBe(5);
    expect(migrateWorkspaceHistory(migrated)).toEqual(migrated);
  });

  it("preserves an in-progress audition-script edit even while it is temporarily invalid", () => {
    const show = createShow("Draft Script");
    show.config.language.voicePreviewText = "עדיין בעריכה";
    const document: AppDocument = { schemaVersion: 5, shows: [show] };
    const history: WorkspaceHistory = { past: [], present: document, future: [] };

    expect(
      migrateWorkspaceHistory(history).present.shows[0]?.config.language.voicePreviewText,
    ).toBe("עדיין בעריכה");
  });

  it("removes untouched character-note templates across Common, episodes, undo, and redo", () => {
    const makeDocument = (suffix: string) => {
      const show = createShow(`Show ${suffix}`);
      const commonCharacter = createEntity("characters", 1);
      const episodeCharacter = createEntity("characters", 1);
      if (commonCharacter.kind !== "character" || episodeCharacter.kind !== "character") {
        throw new Error("Expected character fixtures");
      }
      commonCharacter.notes.text = "Appearance:\n\nPersonality:\n\nBackstory:\n\nVoice:";
      episodeCharacter.notes.text = "Appearance:\r\n\r\nPersonality:\r\n\r\nBackstory:\r\n\r\nVoice:";
      show.common.characters.push(commonCharacter);
      const episode = createEpisode("Pilot", 1);
      episode.library.characters.push(episodeCharacter);
      show.episodes.push(episode);
      return { schemaVersion: 3 as const, shows: [show] };
    };
    const history = {
      past: [{ document: makeDocument("past"), label: "Past", timestamp: 1 }],
      present: makeDocument("present"),
      future: [{ document: makeDocument("future"), label: "Future", timestamp: 2 }],
    } as unknown as WorkspaceHistory;

    const migrated = migrateWorkspaceHistory(history);
    for (const document of [
      migrated.past[0]?.document,
      migrated.present,
      migrated.future[0]?.document,
    ]) {
      expect(document?.shows[0]?.common.characters[0]?.notes.text).toBe("");
      expect(document?.shows[0]?.episodes[0]?.library.characters[0]?.notes.text).toBe("");
    }
  });

  it("does not rewrite authored character notes that use those headings", () => {
    const show = createShow("Authored notes");
    const character = createEntity("characters", 1);
    if (character.kind !== "character") throw new Error("Expected character fixture");
    const authored = "Appearance: Tall\nPersonality: Patient\nBackstory: Unknown\nVoice: Quiet";
    character.notes.text = authored;
    show.common.characters.push(character);
    const history: WorkspaceHistory = {
      past: [],
      present: { schemaVersion: 5, shows: [show] },
      future: [],
    };

    expect(
      migrateWorkspaceHistory(history).present.shows[0]?.common.characters[0]?.notes.text,
    ).toBe(authored);
  });
});
