import { describe, expect, it } from "vitest";
import { createShow } from "../domain/factories";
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
});
