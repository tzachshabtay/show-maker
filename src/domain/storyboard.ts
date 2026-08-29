import type { PromptValue, StoryboardBeat } from "./model";
import { selectedCandidate } from "./references";

export function initialStoryboardFrameBeatIds(beats: StoryboardBeat[]) {
  return beats.length ? [beats[0]!.id] : [];
}

export function storyboardBeatContinuityReady(
  beats: StoryboardBeat[],
  index: number,
) {
  if (index <= 0) return true;
  const previousBeat = beats[index - 1];
  return Boolean(previousBeat && selectedCandidate(previousBeat.generator)?.blobId);
}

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

export function composeNativeSoundDesignPrompt(
  scenePrompt: PromptValue,
  soundDesign: PromptValue | undefined,
): PromptValue {
  const direction = soundDesign?.text.trim();
  if (!direction) return scenePrompt;
  const referenceAttachments = [
    ...(scenePrompt.referenceAttachments ?? []),
    ...(soundDesign?.referenceAttachments ?? []),
  ].map((attachment) => ({ ...attachment }));
  return {
    text: [
      scenePrompt.text.trim(),
      `Mandatory native sound design (clearly audible and synchronized):\n${direction}`,
    ].filter(Boolean).join("\n\n"),
    referenceIds: Array.from(new Set([
      ...scenePrompt.referenceIds,
      ...(soundDesign?.referenceIds ?? []),
    ])),
    ...(referenceAttachments.length ? { referenceAttachments } : {}),
  };
}
