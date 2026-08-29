import type { PromptValue, StoryboardBeat } from "./model";

export function storyboardDuration(beats: StoryboardBeat[]) {
  return beats.reduce((total, beat) => total + beat.durationSeconds, 0);
}

export function storyboardTimecode(seconds: number) {
  const safeSeconds = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(safeSeconds / 60);
  return `${minutes}:${String(safeSeconds % 60).padStart(2, "0")}`;
}

export function storyboardTimeline(beats: StoryboardBeat[]) {
  let elapsed = 0;
  return beats.map((beat) => {
    const start = elapsed;
    elapsed += beat.durationSeconds;
    return `${storyboardTimecode(start)}-${storyboardTimecode(elapsed)} ${beat.prompt.text.trim()}`;
  }).join("\n");
}

export function composeStoryboardPrompt(
  scenePrompt: PromptValue,
  beats: StoryboardBeat[],
): PromptValue {
  const referenceAttachments = [
    ...(scenePrompt.referenceAttachments ?? []),
    ...beats.flatMap((beat) => beat.prompt.referenceAttachments ?? []),
  ].map((attachment) => ({ ...attachment }));
  return {
    text: [
      scenePrompt.text.trim(),
      `Storyboard timeline:\n${storyboardTimeline(beats)}`,
    ].filter(Boolean).join("\n\n"),
    referenceIds: Array.from(new Set([
      ...scenePrompt.referenceIds,
      ...beats.flatMap((beat) => beat.prompt.referenceIds),
    ])),
    ...(referenceAttachments.length ? { referenceAttachments } : {}),
  };
}
