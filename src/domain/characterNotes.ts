const LEGACY_CHARACTER_HEADINGS = [
  "Appearance:",
  "Personality:",
  "Backstory:",
  "Voice:",
] as const;

/** Clears only the untouched original starter template; authored notes are never rewritten. */
export function removeLegacyCharacterNoteHeadings(text: string) {
  const meaningfulLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return meaningfulLines.length === LEGACY_CHARACTER_HEADINGS.length &&
    meaningfulLines.every((line, index) => line === LEGACY_CHARACTER_HEADINGS[index])
    ? ""
    : text;
}
