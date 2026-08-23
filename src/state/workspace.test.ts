import { describe, expect, it } from "vitest";
import { createEntity, createEpisode, createShow } from "../domain/factories";
import type {
  AppDocument,
  ShowConfig,
  WorkspaceHistory,
} from "../domain/model";
import { migrateWorkspaceHistory } from "./workspace";

function legacyDocument(showId: string, name: string): AppDocument {
  const show = createShow(name);
  show.id = showId;
  delete (show.config as Partial<ShowConfig>).language;
  return {
    schemaVersion: 1,
    shows: [show],
  } as unknown as AppDocument;
}

describe("workspace schema migration", () => {
  it("upgrades every history lane to v2 and adds language defaults without changing show IDs", () => {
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

    expect(documents.map((document) => document?.schemaVersion)).toEqual([2, 2, 2]);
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
    });
  });

  it("preserves an in-progress audition-script edit even while it is temporarily invalid", () => {
    const show = createShow("Draft Script");
    show.config.language.voicePreviewText = "עדיין בעריכה";
    const document: AppDocument = { schemaVersion: 2, shows: [show] };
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
      return { schemaVersion: 2 as const, shows: [show] };
    };
    const history: WorkspaceHistory = {
      past: [{ document: makeDocument("past"), label: "Past", timestamp: 1 }],
      present: makeDocument("present"),
      future: [{ document: makeDocument("future"), label: "Future", timestamp: 2 }],
    };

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
      present: { schemaVersion: 2, shows: [show] },
      future: [],
    };

    expect(
      migrateWorkspaceHistory(history).present.shows[0]?.common.characters[0]?.notes.text,
    ).toBe(authored);
  });
});
