import { describe, expect, it } from "vitest";
import { removeLegacyCharacterNoteHeadings } from "./characterNotes";

const legacyTemplate = "Appearance:\n\nPersonality:\n\nBackstory:\n\nVoice:";

describe("legacy character notes", () => {
  it("clears the untouched starter template, including whitespace and CRLF variants", () => {
    expect(removeLegacyCharacterNoteHeadings(legacyTemplate)).toBe("");
    expect(
      removeLegacyCharacterNoteHeadings(
        "  Appearance:  \r\n \r\nPersonality:\r\n\r\nBackstory:\r\n\r\nVoice:  ",
      ),
    ).toBe("");
  });

  it("preserves authored notes byte-for-byte", () => {
    const notes = "Appearance: Tall\n\nPersonality: Dry\n\nBackstory:\nClassified\n\nVoice: Quiet";
    expect(removeLegacyCharacterNoteHeadings(notes)).toBe(notes);
  });
});
