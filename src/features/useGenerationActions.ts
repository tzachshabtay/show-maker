import { useCallback } from "react";
import type {
  DialogueLine,
  GenerationBatch,
  GeneratorSlot,
  MediaCandidate,
  PromptValue,
  ReferenceOption,
  SeedanceReferenceChannel,
  ShowProject,
  StoryboardBeat,
} from "../domain/model";
import { createId, nowIso } from "../domain/factories";
import { generationOptionCount } from "../domain/generationDefaults";
import {
  findCharacter,
  findGenerationContext,
  findGeneratorSlot,
  resolvePromptReference,
} from "../domain/queries";
import {
  imageReferenceRole,
  mediaReferenceRole,
  promptReferenceOccurrences,
  selectedCandidate,
  stripAttachedReferenceTokens,
} from "../domain/references";
import {
  base64ToBlob,
  blobToBase64,
  promoteDesignedVoice,
  releaseProviderMedia,
  requestProviderGeneration,
  stageProviderMedia,
  type GenerationReferencePayload,
  type ProviderNativeDialogueCue,
  type ProviderGenerationOption,
  type ProviderMediaReference,
} from "../platform/providers";
import { loadMediaBlob, saveMediaBlob } from "../platform/web/database";
import { mediaDurationSeconds } from "../platform/web/mediaMetadata";
import { useWorkspace } from "../state/workspace";

const voicePromotionLocks = new Set<string>();
const MAX_IMAGE_REFERENCES = 16;
const MAX_SEEDANCE_REFERENCE_DESCRIPTION_LENGTH = 1_000;

function compactReferenceDescription(value: string, maxLength: number) {
  const normalized = value.trim().replace(/\s+/gu, " ");
  if (normalized.length <= maxLength) return normalized;
  const prefix = normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd();
  const lastSpace = prefix.lastIndexOf(" ");
  const boundary = lastSpace >= Math.floor(maxLength * 0.7)
    ? prefix.slice(0, lastSpace)
    : prefix;
  return `${boundary.trimEnd()}…`;
}

export function seedanceChannelForShow(
  show: ShowProject,
): SeedanceReferenceChannel {
  return show.config.seedance?.referenceChannel === "real" ? "real" : "standard";
}

function finishBatch(slot: GeneratorSlot, batchId: string) {
  const batch = slot.batches.find((candidate) => candidate.id === batchId);
  if (!batch) return;
  const complete = batch.candidates.filter((candidate) => candidate.status === "complete").length;
  const failed = batch.candidates.filter((candidate) => candidate.status === "failed").length;
  const pending = batch.candidates.length - complete - failed;
  if (pending > 0) batch.status = "running";
  else if (complete === batch.candidates.length) batch.status = "complete";
  else if (complete > 0) batch.status = "partial";
  else batch.status = "failed";
}

function candidateInSlot(slot: GeneratorSlot, candidateId: string) {
  return slot.batches
    .flatMap((batch) => batch.candidates)
    .find((candidate) => candidate.id === candidateId);
}

function readableError(error: unknown) {
  return error instanceof Error ? error.message : "Generation failed unexpectedly.";
}

async function referencePayload(
  blobId: string,
  name: string,
  role: GenerationReferencePayload["role"],
  promptToken?: string,
  description?: string,
): Promise<GenerationReferencePayload | undefined> {
  const blob = await loadMediaBlob(blobId);
  if (!blob || !blob.type.startsWith("image/")) return undefined;
  return {
    name,
    promptToken,
    description,
    mimeType: blob.type,
    dataBase64: await blobToBase64(blob),
    role,
  };
}

export function orderedImagePromptReferences(
  prompt: PromptValue,
  stylePrompt: PromptValue,
  referenceOptions: ReferenceOption[],
) {
  const references: Array<{ id: string; promptToken?: string }> = [];
  for (const sourcePrompt of [prompt, stylePrompt]) {
    const occurrences = promptReferenceOccurrences(sourcePrompt, referenceOptions);
    const representedIds = new Set<string>();
    for (const occurrence of occurrences) {
      if (!occurrence.attachment.id.startsWith("slot:")) continue;
      references.push({
        id: occurrence.attachment.id,
        promptToken: occurrence.token,
      });
      representedIds.add(occurrence.attachment.id);
    }
    for (const id of sourcePrompt.referenceIds) {
      if (id.startsWith("slot:") && !representedIds.has(id)) {
        references.push({ id });
      }
    }
  }
  return references;
}

export function previousStoryboardBeatContext(
  beat: StoryboardBeat | undefined,
) {
  const selectedFrame = beat ? selectedCandidate(beat.generator) : undefined;
  const prompt = beat?.prompt.text.trim() || selectedFrame?.snapshot?.prompt.trim();
  if (!beat || !prompt) return undefined;
  return [
    `Immediately preceding storyboard beat (${beat.name}), whose described action has completed before the requested frame:`,
    prompt,
    selectedFrame?.blobId
      ? "The attached selected image is the OPENING frame of that preceding beat, not the requested frame. Use it as the visual source of truth, infer the boundary state after the preceding action has unfolded, and render the first instant of the CURRENT beat before its new action begins. Preserve cast identity, seating and blocking, screen direction, environment layout, wardrobe, lighting, and object placement unless either beat explicitly changes them. Do not replay the preceding opening or action."
      : "No prior frame was selected when this request was assembled, so use this preceding prompt as narrative continuity. Infer the boundary state after its action has unfolded, then render the first instant of the current beat before its new action begins. Do not replay the preceding beat.",
  ].join("\n");
}

async function resolveImageReferences(
  show: ShowProject,
  slot: GeneratorSlot,
  prompt: PromptValue,
  referenceOptions: ReferenceOption[],
) {
  if (slot.mediaKind !== "image") return [];
  const context = findGenerationContext(show, slot.id);
  const references: GenerationReferencePayload[] = [];
  const usedBlobIds = new Set<string>();

  const addSlotReference = async (
    referencedSlot: GeneratorSlot,
    implicit: boolean,
    promptToken?: string,
  ) => {
    const candidate = referencedSlot ? selectedCandidate(referencedSlot) : undefined;
    if (!candidate?.blobId || usedBlobIds.has(candidate.blobId)) return;
    const option = referenceOptions.find(
      (reference) => reference.id === `slot:${referencedSlot.id}`,
    );
    const exactPromptToken = promptToken?.trim() || undefined;
    const name = exactPromptToken?.startsWith("@")
      ? exactPromptToken.slice(1)
      : option?.label ?? candidate.fileName ?? candidate.label;
    const payload = await referencePayload(
      candidate.blobId,
      name,
      imageReferenceRole(slot, referencedSlot, implicit),
      exactPromptToken,
      slot.purpose === "storyboard-image" &&
        referencedSlot.purpose === "storyboard-image" &&
        implicit
        ? "This is the selected OPENING frame of the immediately preceding storyboard beat, not the requested frame. The preceding beat prompt supplied in the project notes unfolds from this image and is complete before the requested frame. Infer that boundary state, preserve unchanged cast identities, seating and blocking, screen direction, environment layout, wardrobe, lighting, and object placement, and render the first instant of the CURRENT beat before its action begins. Do not replay the preceding beat or advance into the current action."
        : undefined,
    );
    if (payload) {
      references.push(payload);
      usedBlobIds.add(candidate.blobId);
    }
  };

  for (const referencedSlot of context?.implicitReferenceSlots ?? []) {
    await addSlotReference(referencedSlot, true);
  }

  // Persisted storyboard referenceIds created before this fix may be ordered by
  // @-token length rather than by their position in the beat. Re-resolve the
  // concrete occurrences so existing storyboards upload people in prompt order.
  const explicitReferences = orderedImagePromptReferences(
    prompt,
    show.config.stylePrompt,
    referenceOptions,
  );
  const usedSlotIds = new Set<string>();
  for (const reference of explicitReferences) {
    const referencedSlotId = reference.id.slice(5);
    if (usedSlotIds.has(referencedSlotId)) continue;
    usedSlotIds.add(referencedSlotId);
    const referencedSlot = findGeneratorSlot(show, referencedSlotId);
    if (referencedSlot) {
      await addSlotReference(referencedSlot, false, reference.promptToken);
    }
  }

  for (const styleReference of show.config.styleReferences) {
    if (!styleReference.blobId || usedBlobIds.has(styleReference.blobId)) continue;
    const payload = await referencePayload(
      styleReference.blobId,
      styleReference.name,
      "style",
    );
    if (payload) {
      references.push(payload);
      usedBlobIds.add(styleReference.blobId);
    }
  }

  if (references.length > MAX_IMAGE_REFERENCES) {
    throw new Error(
      `This generation has ${references.length} image references; the provider supports at most ${MAX_IMAGE_REFERENCES}. Remove a style or @ reference and try again.`,
    );
  }
  return references;
}

interface SeedanceReferenceSource
  extends Omit<ProviderMediaReference, "stagingId"> {
  blob: Blob;
  blobId: string;
}

function seedanceMediaKind(
  blob: Blob,
  slot?: GeneratorSlot,
): ProviderMediaReference["mediaKind"] | undefined {
  if (blob.type.startsWith("image/")) return "image";
  if (blob.type.startsWith("video/")) return "video";
  if (blob.type.startsWith("audio/")) return "audio";
  if (slot?.mediaKind === "voice" || slot?.mediaKind === "audio") return "audio";
  if (slot?.mediaKind === "image" || slot?.mediaKind === "video") {
    return slot.mediaKind;
  }
  return undefined;
}

function selectedReferenceDescription(
  candidate: MediaCandidate,
  referenceOptions: ReferenceOption[],
) {
  const sourceDescription = candidate.snapshot
    ? stripAttachedReferenceTokens(
        {
          text: candidate.snapshot.prompt,
          referenceIds: candidate.snapshot.referenceIds,
          referenceAttachments: candidate.snapshot.referenceAttachments,
        },
        referenceOptions,
      ).trim()
    : undefined;
  const conceptBrief = candidate.provider?.conceptBrief?.trim();
  const parts = [sourceDescription, conceptBrief]
    .filter((value): value is string => Boolean(value?.trim()))
    .filter((value, index, values) => values.indexOf(value) === index);
  if (!parts.length) return undefined;
  return compactReferenceDescription(
    parts.join(" "),
    MAX_SEEDANCE_REFERENCE_DESCRIPTION_LENGTH,
  );
}

interface DialogueReference {
  line: DialogueLine;
  characterName: string;
}

interface SelectedDialogueReference extends DialogueReference {
  spokenText: string;
  direction: string;
}

function dialogueReferenceForId(
  show: ShowProject,
  referenceId: string,
): DialogueReference | undefined {
  const rawId = referenceId.replace(/^(?:slot:|text:)/u, "");
  for (const library of [show.common, ...show.episodes.map((episode) => episode.library)]) {
    for (const scene of library.scenes) {
      const line = scene.dialogueLines.find(
        (candidate) => candidate.id === rawId || candidate.generator.id === rawId,
      );
      if (!line) continue;
      return {
        line,
        characterName: findCharacter(show, line.characterId)?.name ?? "Unassigned character",
      };
    }
  }
  return undefined;
}

function selectedDialogueReferenceForSlot(
  show: ShowProject,
  slot: GeneratorSlot,
): SelectedDialogueReference | undefined {
  const current = dialogueReferenceForId(show, `slot:${slot.id}`);
  if (!current) return undefined;
  const snapshot = selectedCandidate(slot)?.snapshot;
  const legacyDialogueDelimiter = "\n\nDirector notes:";
  const legacyDialogueDelimiterIndex = snapshot?.prompt.indexOf(
    legacyDialogueDelimiter,
  ) ?? -1;
  const legacySpokenText = snapshot
    ? (legacyDialogueDelimiterIndex >= 0
        ? snapshot.prompt.slice(0, legacyDialogueDelimiterIndex)
        : snapshot.prompt).trim()
    : undefined;
  const legacyDirection = snapshot && legacyDialogueDelimiterIndex >= 0
    ? snapshot.prompt
        .slice(legacyDialogueDelimiterIndex + legacyDialogueDelimiter.length)
        .trim()
    : undefined;
  const lockedCharacter = snapshot?.dialogueCharacterId
    ? findCharacter(show, snapshot.dialogueCharacterId)
    : undefined;
  return {
    line: current.line,
    characterName:
      lockedCharacter?.name ??
      snapshot?.dialogueCharacterName?.trim() ??
      current.characterName,
    spokenText:
      snapshot?.dialogueSpokenText?.trim() ??
      legacySpokenText ??
      current.line.spokenText.text.trim(),
    direction:
      snapshot?.dialogueDirection?.trim() ??
      legacyDirection ??
      current.line.directorNotes.text.trim(),
  };
}

function referencedSlotForId(
  show: ShowProject,
  referenceId: string,
) {
  if (referenceId.startsWith("slot:")) {
    return findGeneratorSlot(show, referenceId.slice(5));
  }
  return dialogueReferenceForId(show, referenceId)?.line.generator;
}

function orderedReferencedSlots(
  show: ShowProject,
  prompt: PromptValue,
  referenceOptions: ReferenceOption[],
) {
  const occurrences = promptReferenceOccurrences(prompt, referenceOptions);
  const ids = occurrences.map((occurrence) => occurrence.attachment.id);
  const represented = new Set(ids);
  for (const referenceId of prompt.referenceIds) {
    if (!represented.has(referenceId)) ids.push(referenceId);
  }
  return ids
    .map((referenceId) => referencedSlotForId(show, referenceId))
    .filter((slot): slot is GeneratorSlot => Boolean(slot));
}

function exactAudioRole(role: ProviderMediaReference["role"]) {
  return role === "dialogue" || role === "music" || role === "sound-effect";
}

function sceneAudioCueStarts(
  show: ShowProject,
  sceneSlot: GeneratorSlot,
  prompt: PromptValue,
  referenceOptions: ReferenceOption[],
  includeRole: (role: ProviderMediaReference["role"]) => boolean = exactAudioRole,
) {
  const context = findGenerationContext(show, sceneSlot.id);
  const cues = new Map<string, number[]>();
  if (sceneSlot.purpose !== "scene-video") {
    return cues;
  }
  const sceneDuration = context?.durationSeconds ?? 0;
  const addCue = (slot: GeneratorSlot, startSeconds: number) => {
    if (!Number.isFinite(startSeconds) || startSeconds < 0 || sceneDuration <= 0) {
      return undefined;
    }
    const bounded = Math.min(startSeconds, Math.max(0, sceneDuration - 0.001));
    const rounded = Math.round(bounded * 1000) / 1000;
    const existing = cues.get(slot.id) ?? [];
    if (!existing.includes(rounded)) cues.set(slot.id, [...existing, rounded]);
    return rounded;
  };
  const explicitDialogueCue = (slot: GeneratorSlot) => {
    const cue = context?.dialogueLines?.find(
      (line) => line.generator.id === slot.id,
    )?.cueStartSeconds;
    return Number.isFinite(cue) ? cue as number : undefined;
  };
  const explicitCueApplied = new Set<string>();

  let beatStart = 0;
  for (const beat of context?.storyboard ?? []) {
    const exactEntries = orderedReferencedSlots(show, beat.prompt, referenceOptions)
      .map((referencedSlot) => ({
        referencedSlot,
        role: mediaReferenceRole(sceneSlot, referencedSlot, false),
      }))
      .filter(({ role }) => includeRole(role));
    for (const { referencedSlot, role } of exactEntries) {
      if (role === "music") addCue(referencedSlot, beatStart);
    }
    const timedEntries = exactEntries.filter(({ role }) => role !== "music");
    const spacing = beat.durationSeconds / Math.max(1, timedEntries.length);
    let previousStart = beatStart;
    timedEntries.forEach(({ referencedSlot }, index) => {
      const explicit = explicitDialogueCue(referencedSlot);
      if (explicit !== undefined && !explicitCueApplied.has(referencedSlot.id)) {
        addCue(referencedSlot, explicit);
        explicitCueApplied.add(referencedSlot.id);
        previousStart = Math.max(previousStart, explicit);
        return;
      }
      previousStart = addCue(
        referencedSlot,
        Math.max(
          beatStart + index * spacing,
          index === 0 ? beatStart : previousStart + 0.001,
        ),
      ) ?? previousStart;
    });
    beatStart += beat.durationSeconds;
  }

  const fallbackEntries = orderedReferencedSlots(show, prompt, referenceOptions)
    .map((referencedSlot) => ({
      referencedSlot,
      role: mediaReferenceRole(sceneSlot, referencedSlot, false),
    }))
    .filter(({ role }) => includeRole(role));
  const storyboardSlotIds = new Set(cues.keys());
  const directEntries = fallbackEntries.filter(
    ({ referencedSlot }) => !storyboardSlotIds.has(referencedSlot.id),
  );
  for (const { referencedSlot, role } of directEntries) {
    if (role === "music") addCue(referencedSlot, 0);
  }
  const timedDirectEntries = directEntries.filter(({ role }) => role !== "music");
  const fallbackSpacing = sceneDuration / Math.max(1, timedDirectEntries.length);
  let previousStart = 0;
  timedDirectEntries.forEach(({ referencedSlot }, index) => {
    const explicit = explicitDialogueCue(referencedSlot);
    if (explicit !== undefined && !explicitCueApplied.has(referencedSlot.id)) {
      addCue(referencedSlot, explicit);
      explicitCueApplied.add(referencedSlot.id);
      previousStart = Math.max(previousStart, explicit);
      return;
    }
    previousStart = addCue(
      referencedSlot,
      Math.max(index * fallbackSpacing, index === 0 ? 0 : previousStart + 0.001),
    ) ?? previousStart;
  });
  return cues;
}

export function exactAudioCueStarts(
  show: ShowProject,
  sceneSlot: GeneratorSlot,
  prompt: PromptValue,
  referenceOptions: ReferenceOption[],
) {
  if (findGenerationContext(show, sceneSlot.id)?.audioMode === "native") {
    return new Map<string, number[]>();
  }
  return sceneAudioCueStarts(show, sceneSlot, prompt, referenceOptions);
}

export interface NativeDialogueCuePlan extends ProviderNativeDialogueCue {
  sourceSlotId: string;
  sourceBlobId?: string;
  selectedTakeDurationSeconds?: number;
}

/**
 * Seedance native dialogue is text-driven, but selected line readings remain
 * useful locally for timing-fit diagnostics. They are deliberately not uploaded
 * as dialogue media references: native speech and mouth motion are synthesized
 * together from this timed script.
 */
export function nativeDialogueCues(
  show: ShowProject,
  sceneSlot: GeneratorSlot,
  prompt: PromptValue,
  referenceOptions: ReferenceOption[],
  durationOverrides: Readonly<Record<string, number>> = {},
): NativeDialogueCuePlan[] {
  const context = findGenerationContext(show, sceneSlot.id);
  if (
    sceneSlot.purpose !== "scene-video" ||
    context?.audioMode !== "native"
  ) return [];

  const sceneDuration = context.durationSeconds ?? 0;
  type NativeEntry = Omit<NativeDialogueCuePlan, "startSeconds" | "endSeconds"> & {
    referencedSlot: GeneratorSlot;
    explicitStartSeconds?: number;
  };
  const explicitCueApplied = new Set<string>();
  const entryForSlot = (referencedSlot: GeneratorSlot): NativeEntry | undefined => {
    if (mediaReferenceRole(sceneSlot, referencedSlot, false) !== "dialogue") {
      return undefined;
    }
    const dialogue = selectedDialogueReferenceForSlot(show, referencedSlot);
    const text = dialogue?.spokenText.replace(/\s+/gu, " ").trim();
    if (!dialogue || !text) return undefined;
    const selectedTake = selectedCandidate(referencedSlot);
    const selectedTakeDurationSeconds = durationOverrides[referencedSlot.id] ??
      selectedTake?.sourceDurationSeconds ??
      selectedTake?.provider?.durationSeconds;
    const cueStartSeconds = dialogue.line.cueStartSeconds;
    const useExplicitCue = Number.isFinite(cueStartSeconds) &&
      !explicitCueApplied.has(referencedSlot.id);
    if (useExplicitCue) explicitCueApplied.add(referencedSlot.id);
    return {
      referencedSlot,
      speaker: dialogue.characterName,
      text,
      sourceSlotId: referencedSlot.id,
      ...(selectedTake?.blobId ? { sourceBlobId: selectedTake.blobId } : {}),
      ...(dialogue.direction ? { direction: dialogue.direction } : {}),
      ...(Number.isFinite(selectedTakeDurationSeconds) &&
          (selectedTakeDurationSeconds as number) > 0
        ? { selectedTakeDurationSeconds }
        : {}),
      ...(useExplicitCue ? { explicitStartSeconds: cueStartSeconds as number } : {}),
    };
  };
  const plans: NativeDialogueCuePlan[] = [];
  const scheduleEntries = (
    entries: NativeEntry[],
    windowStart: number,
    windowEnd: number,
  ) => {
    if (!entries.length || windowEnd <= windowStart) return;
    const available = windowEnd - windowStart;
    const knownDurations = entries.map((entry) => entry.selectedTakeDurationSeconds);
    const allDurationsKnown = knownDurations.every(
      (duration) => duration !== undefined && duration > 0,
    );
    const numericDurations = knownDurations.map((duration) => duration ?? 0);
    const totalDuration = allDurationsKnown
      ? numericDurations.reduce((total, duration) => total + duration, 0)
      : 0;
    const allocatedDurations = allDurationsKnown && totalDuration > 0
      ? totalDuration <= available
        ? numericDurations
        : numericDurations.map((duration) =>
            available * duration / totalDuration
          )
      : entries.map(() => available / entries.length);
    const trailingGap = allDurationsKnown && totalDuration < available
      ? (available - totalDuration) / entries.length
      : 0;
    let cursor = windowStart;
    const provisional = entries.map((entry, index) => {
      const duration = allocatedDurations[index] ?? available / entries.length;
      const startSeconds = entry.explicitStartSeconds ?? cursor;
      cursor = Math.max(cursor, startSeconds) + duration + trailingGap;
      return {
        entry,
        startSeconds,
        requestedEndSeconds: startSeconds + duration,
        boundaryEnd: entry.explicitStartSeconds === undefined
          ? windowEnd
          : sceneDuration,
      };
    }).sort((left, right) => left.startSeconds - right.startSeconds);
    provisional.forEach((item, index) => {
      const nextStart = provisional[index + 1]?.startSeconds ?? item.boundaryEnd;
      const rawEnd = Math.min(item.requestedEndSeconds, nextStart, item.boundaryEnd);
      const startSeconds = Math.round(item.startSeconds * 1000) / 1000;
      const endSeconds = Math.round(
        Math.max(item.startSeconds + 0.001, rawEnd) * 1000,
      ) / 1000;
      const {
        referencedSlot: _referencedSlot,
        explicitStartSeconds: _explicitStartSeconds,
        ...cue
      } = item.entry;
      plans.push({ ...cue, startSeconds, endSeconds });
    });
  };

  const storyboardSlotIds = new Set<string>();
  let beatStart = 0;
  for (const beat of context.storyboard ?? []) {
    const entries = orderedReferencedSlots(show, beat.prompt, referenceOptions)
      .map(entryForSlot)
      .filter((entry): entry is NativeEntry => Boolean(entry));
    entries.forEach((entry) => storyboardSlotIds.add(entry.referencedSlot.id));
    scheduleEntries(entries, beatStart, beatStart + beat.durationSeconds);
    beatStart += beat.durationSeconds;
  }

  const directEntries = orderedReferencedSlots(show, prompt, referenceOptions)
    .filter((referencedSlot) => !storyboardSlotIds.has(referencedSlot.id))
    .map(entryForSlot)
    .filter((entry): entry is NativeEntry => Boolean(entry));
  scheduleEntries(directEntries, 0, sceneDuration);
  return plans.sort((left, right) => left.startSeconds - right.startSeconds);
}

async function nativeDialogueCuesWithMeasuredDurations(
  show: ShowProject,
  sceneSlot: GeneratorSlot,
  prompt: PromptValue,
  referenceOptions: ReferenceOption[],
) {
  const initial = nativeDialogueCues(show, sceneSlot, prompt, referenceOptions);
  const overrides: Record<string, number> = {};
  const missingBySlot = new Map(
    initial
      .filter((cue) => cue.selectedTakeDurationSeconds === undefined)
      .map((cue) => [cue.sourceSlotId, cue] as const),
  );
  await Promise.all([...missingBySlot.values()].map(async (cue) => {
    if (!cue.sourceBlobId) {
      throw new Error(
        `${cue.speaker}'s selected line take has no local audio for native timing. Select or regenerate the line first.`,
      );
    }
    const blob = await loadMediaBlob(cue.sourceBlobId);
    const duration = blob ? await mediaDurationSeconds(blob) : undefined;
    if (duration === undefined) {
      throw new Error(
        `${cue.speaker}'s selected line take duration could not be measured. Re-upload or regenerate the take before native generation.`,
      );
    }
    overrides[cue.sourceSlotId] = duration;
  }));
  return Object.keys(overrides).length
    ? nativeDialogueCues(
        show,
        sceneSlot,
        prompt,
        referenceOptions,
        overrides,
      )
    : initial;
}

function providerSafeReferenceLabel(value: string) {
  return value
    .replace(/@/gu, "")
    .replace(/[“”"]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 160) || "selected media";
}

function inlineSeedanceReference(
  role: ProviderMediaReference["role"] | undefined,
  label: string,
) {
  const safeLabel = providerSafeReferenceLabel(label);
  switch (role) {
    case "character-identity":
      return `(matching the supplied character identity reference '${safeLabel}')`;
    case "location":
      return `(matching the supplied location reference '${safeLabel}')`;
    case "object":
      return `(matching the supplied object reference '${safeLabel}')`;
    case "sound-effect":
      return `(using the supplied sound-effect reference '${safeLabel}')`;
    case "music":
      return `(using the supplied music reference '${safeLabel}')`;
    case "voice":
      return `(using the supplied voice-timbre reference '${safeLabel}')`;
    case "motion":
      return `(following the supplied motion reference '${safeLabel}')`;
    case "storyboard":
      return `(beginning from the supplied storyboard frame '${safeLabel}')`;
    case "style":
      return `(matching the supplied style reference '${safeLabel}')`;
    default:
      return `(using the supplied project reference '${safeLabel}')`;
  }
}

export function scenePromptWithExactDialogue(
  show: ShowProject,
  prompt: PromptValue,
  referenceOptions: ReferenceOption[],
  preserveExactAudio = true,
) {
  let result = prompt.text;
  const occurrences = promptReferenceOccurrences(prompt, referenceOptions);
  for (const occurrence of [...occurrences].sort((left, right) => right.start - left.start)) {
    const referencedSlot = referencedSlotForId(show, occurrence.attachment.id);
    const dialogue = referencedSlot
      ? selectedDialogueReferenceForSlot(show, referencedSlot)
      : undefined;
    const spokenText = dialogue?.spokenText.replace(/\s+/gu, " ");
    const replacement = dialogue && spokenText
      ? preserveExactAudio
        ? `[Exact dialogue — ${dialogue.characterName}: “${spokenText}”]`
        : `[${dialogue.characterName} speaks here; use this speaker's line from the authoritative timed native-dialogue script]`
      : inlineSeedanceReference(
          referencedSlot
            ? mediaReferenceRole(
                { ...referencedSlot, purpose: "scene-video", mediaKind: "video" },
                referencedSlot,
                false,
              )
            : undefined,
          occurrence.option?.label ?? occurrence.attachment.label,
        );
    result = `${result.slice(0, occurrence.start)}${replacement}${result.slice(occurrence.end)}`;
  }
  return result
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/[ \t]+([.,!?;:…)}\]،؟])/gu, "$1")
    .trim();
}

export function seedanceReferenceDescription(
  referencedSlot: GeneratorSlot,
  candidate: MediaCandidate,
  implicit: boolean,
  referenceOptions: ReferenceOption[],
) {
  if (referencedSlot.purpose === "storyboard-image" && implicit) {
    return "Opening frame for the corresponding numbered storyboard beat; follow the matching timeline entry for its timed action.";
  }
  return selectedReferenceDescription(candidate, referenceOptions);
}

async function resolveSeedanceReferenceSources(
  show: ShowProject,
  slot: GeneratorSlot,
  prompt: PromptValue,
  referenceOptions: ReferenceOption[],
): Promise<SeedanceReferenceSource[]> {
  if (slot.purpose !== "scene-video") return [];
  const context = findGenerationContext(show, slot.id);
  const cueStarts = exactAudioCueStarts(show, slot, prompt, referenceOptions);
  const references: SeedanceReferenceSource[] = [];
  const usedBlobIds = new Set<string>();
  const usedNativeVoiceCharacters = new Set<string>();

  const addSlotReference = async (
    referencedSlot: GeneratorSlot,
    implicit: boolean,
  ) => {
    const requestedRole = mediaReferenceRole(slot, referencedSlot, implicit);
    const dialogue = selectedDialogueReferenceForSlot(show, referencedSlot);
    const nativeVoiceAnchor = context?.audioMode === "native" &&
      requestedRole === "dialogue" && dialogue;
    const nativeVoiceKey = dialogue?.line.characterId ?? dialogue?.characterName;
    if (nativeVoiceAnchor && nativeVoiceKey) {
      if (usedNativeVoiceCharacters.has(nativeVoiceKey)) return;
      usedNativeVoiceCharacters.add(nativeVoiceKey);
    }
    const role = nativeVoiceAnchor ? "voice" : requestedRole;
    const candidate = selectedCandidate(referencedSlot);
    const option = referenceOptions.find(
      (reference) => reference.id === `slot:${referencedSlot.id}`,
    );
    const sentence = dialogue?.spokenText.replace(/\s+/gu, " ");
    const name = nativeVoiceAnchor
      ? `${dialogue.characterName} native voice anchor`
      : dialogue && sentence
      ? `${dialogue.characterName} — ${sentence}`
      : option?.label ?? candidate?.fileName ?? candidate?.label ?? "Media reference";
    if (!candidate?.blobId) {
      throw new Error(`${name} is selected but its local media file is unavailable.`);
    }
    if (usedBlobIds.has(candidate.blobId)) return;
    const blob = await loadMediaBlob(candidate.blobId);
    if (!blob) {
      throw new Error(`${name} is selected but its local media file could not be loaded.`);
    }
    const mediaKind = seedanceMediaKind(blob, referencedSlot);
    if (!mediaKind) {
      throw new Error(`${name} is not an image, audio clip, or video supported by Seedance 2.5.`);
    }
    if (role === "music" && context?.allowMusic !== true) {
      throw new Error(
        `${name} is a music reference, but Allow music is off. Enable Allow music or remove that reference.`,
      );
    }
    const exactCueStarts = cueStarts.get(referencedSlot.id);
    const preserveExactAudio =
      mediaKind === "audio" &&
      context?.audioMode !== "native" &&
      exactAudioRole(role) &&
      Boolean(exactCueStarts?.length);
    const description = nativeVoiceAnchor
      ? compactReferenceDescription(
          [
            `Voice and timbre anchor for ${dialogue.characterName}.`,
            dialogue.direction
              ? `Performance character: ${dialogue.direction}.`
              : undefined,
            "Use only this speaker's vocal identity, accent, resonance, and delivery character. Ignore the anchor recording's words and timing; speak only the authoritative timed dialogue written in braces in the scene prompt.",
          ].filter(Boolean).join(" "),
          MAX_SEEDANCE_REFERENCE_DESCRIPTION_LENGTH,
        )
      : dialogue && sentence
      ? compactReferenceDescription(
          preserveExactAudio
            ? [
                `Verbatim selected performance by ${dialogue.characterName}: “${sentence}”.`,
                dialogue.direction
                  ? `Director notes: ${dialogue.direction}.`
                  : undefined,
                "Match mouth movement and timing to this recording. Do not paraphrase, translate, recast, or invent speech.",
              ].filter(Boolean).join(" ")
            : [
                `Requested dialogue by ${dialogue.characterName}: “${sentence}”.`,
                dialogue.direction
                  ? `Director notes: ${dialogue.direction}.`
                  : undefined,
                "Use the selected take as generative speaker, emotion, cadence, and timing guidance.",
              ].filter(Boolean).join(" "),
          MAX_SEEDANCE_REFERENCE_DESCRIPTION_LENGTH,
        )
      : seedanceReferenceDescription(
          referencedSlot,
          candidate,
          implicit,
          referenceOptions,
        );
    references.push({
      blob,
      blobId: candidate.blobId,
      name,
      mediaKind,
      role,
      description,
      ...(preserveExactAudio
        ? { preserveExactAudio: true, cueStartSeconds: exactCueStarts }
        : {}),
    });
    usedBlobIds.add(candidate.blobId);
  };

  for (const referencedSlot of context?.implicitReferenceSlots ?? []) {
    await addSlotReference(referencedSlot, true);
  }
  for (const referenceId of [
    ...show.config.stylePrompt.referenceIds,
    ...prompt.referenceIds,
  ]) {
    const referencedSlot = referencedSlotForId(show, referenceId);
    if (referencedSlot) await addSlotReference(referencedSlot, false);
  }

  for (const styleReference of show.config.styleReferences) {
    if (!styleReference.blobId) {
      throw new Error(`${styleReference.name} is configured as a style reference but has no local image.`);
    }
    if (usedBlobIds.has(styleReference.blobId)) continue;
    const blob = await loadMediaBlob(styleReference.blobId);
    if (!blob || !blob.type.startsWith("image/")) {
      throw new Error(`${styleReference.name} could not be loaded as a Seedance image reference.`);
    }
    references.push({
      blob,
      blobId: styleReference.blobId,
      name: styleReference.name,
      mediaKind: "image",
      role: "style",
      description: "Shared visual style reference for this show.",
    });
    usedBlobIds.add(styleReference.blobId);
  }

  return references;
}

export function referenceText(
  show: ShowProject,
  prompt: PromptValue,
  implicitSlots: GeneratorSlot[] = [],
  referenceOptions: ReferenceOption[] = [],
  includeSlotNotes = true,
) {
  const promptOccurrences = promptReferenceOccurrences(prompt, referenceOptions);
  const values = prompt.referenceIds
    .filter((id) => id.startsWith("text:"))
    .map((id) => resolvePromptReference(show, id))
    .map((value) => value && stripAttachedReferenceTokens(value, referenceOptions).trim())
    .filter((value): value is string => Boolean(value));
  if (!includeSlotNotes) return Array.from(new Set(values));
  const implicitStoryboardSlotIds = new Set(
    implicitSlots
      .filter((slot) => slot.purpose === "storyboard-image")
      .map((slot) => slot.id),
  );
  const orderedSlotReferenceIds = promptOccurrences
    .map((occurrence) => occurrence.attachment.id)
    .filter((id) => id.startsWith("slot:"));
  for (const id of prompt.referenceIds) {
    if (id.startsWith("slot:") && !orderedSlotReferenceIds.includes(id)) {
      orderedSlotReferenceIds.push(id);
    }
  }
  const referencedSlots = [
    ...implicitSlots,
    ...orderedSlotReferenceIds
      .map((id) => findGeneratorSlot(show, id.slice(5)))
      .filter((slot): slot is GeneratorSlot => Boolean(slot)),
  ];
  for (const slot of referencedSlots) {
    // The final scene prompt already includes every beat's timed text. Repeating
    // it as generic continuity prose makes the timing less clear and can push
    // otherwise valid storyboards over Seedance's prompt limit.
    if (implicitStoryboardSlotIds.has(slot.id)) continue;
    const candidate = selectedCandidate(slot);
    const option = referenceOptions.find(
      (reference) => reference.id === `slot:${slot.id}`,
    );
    const promptToken = promptOccurrences.find(
      (occurrence) => occurrence.attachment.id === `slot:${slot.id}`,
    )?.token;
    const referenceToken = promptToken ?? (option ? `@${option.label}` : undefined);
    const notePrefix = referenceToken
      ? `Reference notes for ${referenceToken}: `
      : "";
    if (candidate?.provider?.conceptBrief) {
      values.push(
        `${notePrefix}Selected visual concept${candidate.provider.conceptTitle ? ` (${candidate.provider.conceptTitle})` : ""}: ${candidate.provider.conceptBrief}`,
      );
    }
    const sourceDescription = candidate?.snapshot
      ? stripAttachedReferenceTokens(
          {
            text: candidate.snapshot.prompt,
            referenceIds: candidate.snapshot.referenceIds,
            referenceAttachments: candidate.snapshot.referenceAttachments,
          },
          referenceOptions,
        ).trim()
      : undefined;
    if (sourceDescription) values.push(`${notePrefix}${sourceDescription}`);
    else if (candidate?.fileName || candidate?.label) {
      values.push(`Selected project reference: ${candidate.fileName ?? candidate.label}`);
    }
  }
  return Array.from(new Set(values));
}

export function useGenerationActions(showId: string) {
  const { document, mutate, systemMutate } = useWorkspace();

  const generate = useCallback(
    async (
      slotId: string,
      prompt: PromptValue,
      referenceOptions: ReferenceOption[] = [],
    ) => {
      const currentShow = document.shows.find((show) => show.id === showId);
      if (!currentShow) return;
      const currentSlot = findGeneratorSlot(currentShow, slotId);
      if (!currentSlot) return;

      const context = findGenerationContext(currentShow, slotId);
      if (
        currentSlot.purpose === "storyboard-image" &&
        context?.previousStoryboardBeat &&
        !selectedCandidate(context.previousStoryboardBeat.generator)?.blobId
      ) {
        // The UI explains this dependency, and this guard prevents any other
        // caller from spending on a frame that cannot honor visual continuity.
        return;
      }
      const optionCount = generationOptionCount(
        currentShow.config,
        currentSlot.mediaKind,
      );
      const batchId = createId("batch");
      const timestamp = nowIso();
      const snapshot = {
        prompt: prompt.text,
        referenceIds: [...prompt.referenceIds],
        ...(prompt.referenceAttachments?.length
          ? {
              referenceAttachments: prompt.referenceAttachments.map(
                (attachment) => ({ ...attachment }),
              ),
            }
          : {}),
        stylePrompt: currentShow.config.stylePrompt.text,
        styleReferenceIds: currentShow.config.styleReferences.map((reference) => reference.id),
        languageCode: currentShow.config.language?.code ?? "en",
        voicePreviewText: currentShow.config.language?.voicePreviewText ?? "",
        explorationKey: batchId,
        optionCount,
        seedanceChannel: seedanceChannelForShow(currentShow),
        ...(currentSlot.purpose === "scene-video"
          ? {
              allowMusic: context?.allowMusic === true,
              audioMode: context?.audioMode ?? "exact",
            }
          : {}),
        ...(currentSlot.purpose === "dialogue-audio" && context?.dialogue
          ? {
              dialogueCharacterId: context.dialogue.character?.id,
              dialogueCharacterName: context.dialogue.character?.name,
              dialogueSpokenText: context.dialogue.spokenText,
              dialogueDirection: context.dialogue.direction,
            }
          : {}),
        configRevision: currentShow.config.revision,
        capturedAt: timestamp,
      };
      const candidates: MediaCandidate[] = Array.from({ length: optionCount }, (_, index) => ({
        id: createId("candidate"),
        mediaKind: currentSlot.mediaKind,
        source: "generated",
        status: "generating",
        label: `Option ${index + 1}`,
        createdAt: timestamp,
        previewSeed: `${batchId}-${index}`,
        snapshot,
      }));
      const batch: GenerationBatch = {
        id: batchId,
        requestedAt: timestamp,
        status: "running",
        candidates,
      };

      mutate(
        (draft) => {
          const show = draft.shows.find((candidate) => candidate.id === showId);
          if (!show) return;
          const slot = findGeneratorSlot(show as ShowProject, slotId);
          if (!slot) return;
          slot.batches.push(batch);
          slot.activeBatchId = batchId;
          show.updatedAt = timestamp;
        },
        { label: `Generate ${currentSlot.mediaKind} options` },
      );

      const stagedReferenceIds: string[] = [];
      try {
        const voiceCandidate = context?.dialogue?.character
          ? selectedCandidate(context.dialogue.character.voice)
          : undefined;
        const imageReferences = await resolveImageReferences(
          currentShow,
          currentSlot,
          prompt,
          referenceOptions,
        );
        const mediaReferences: ProviderMediaReference[] = [];
        const seedanceSources = await resolveSeedanceReferenceSources(
          currentShow,
          currentSlot,
          prompt,
          referenceOptions,
        );
        for (const source of seedanceSources) {
          const staged = await stageProviderMedia(source.blob, source.mediaKind);
          stagedReferenceIds.push(staged.stagingId);
          mediaReferences.push({
            stagingId: staged.stagingId,
            name: source.name,
            mediaKind: source.mediaKind,
            role: source.role,
            description: source.description,
            preserveExactAudio: source.preserveExactAudio,
            cueStartSeconds: source.cueStartSeconds,
          });
        }
        const nativeDialogue = currentSlot.purpose === "scene-video" &&
            context?.audioMode === "native"
          ? (await nativeDialogueCuesWithMeasuredDurations(
              currentShow,
              currentSlot,
              prompt,
              referenceOptions,
            )).map((cue) => ({
              speaker: cue.speaker,
              text: cue.text,
              ...(cue.direction ? { direction: cue.direction } : {}),
              startSeconds: cue.startSeconds,
              endSeconds: cue.endSeconds,
            }))
          : undefined;
        const providerRequest = {
          purpose: currentSlot.purpose,
          prompt: currentSlot.purpose === "scene-video"
            ? scenePromptWithExactDialogue(
                currentShow,
                prompt,
                referenceOptions,
                context?.audioMode !== "native",
              )
            : prompt.text,
          stylePrompt: currentSlot.purpose === "scene-video"
            ? stripAttachedReferenceTokens(currentShow.config.stylePrompt, referenceOptions)
            : currentShow.config.stylePrompt.text,
          referenceText: Array.from(new Set([
            previousStoryboardBeatContext(context?.previousStoryboardBeat),
            ...referenceText(
              currentShow,
              prompt,
              context?.implicitReferenceSlots,
              referenceOptions,
              currentSlot.purpose !== "scene-video",
            ),
            ...referenceText(
              currentShow,
              currentShow.config.stylePrompt,
              [],
              referenceOptions,
              currentSlot.purpose !== "scene-video",
            ),
          ].filter((value): value is string => Boolean(value)))),
          references: imageReferences,
          mediaReferences,
          seedanceChannel: seedanceChannelForShow(currentShow),
          optionCount,
          totalOptionCount: optionCount,
          canvas: {
            width: currentShow.config.canvas.width,
            height: currentShow.config.canvas.height,
          },
          durationSeconds: context?.durationSeconds,
          allowMusic: currentSlot.purpose === "scene-video"
            ? context?.allowMusic === true
            : undefined,
          audioMode: currentSlot.purpose === "scene-video"
            ? context?.audioMode ?? "exact"
            : undefined,
          nativeDialogue,
          voiceId: voiceCandidate?.provider?.voiceId,
          speechText: context?.dialogue?.spokenText,
          direction: context?.dialogue?.direction,
          languageCode: currentShow.config.language?.code ?? "en",
          voicePreviewText: currentShow.config.language?.voicePreviewText ?? "",
          explorationKey: batchId,
        };

        const persistOption = async (
          candidate: MediaCandidate,
          index: number,
          option?: ProviderGenerationOption,
        ) => {
          if (!option?.dataBase64 || !option.mimeType || option.error) {
            systemMutate((draft) => {
              const show = draft.shows.find((item) => item.id === showId);
              if (!show) return;
              const slot = findGeneratorSlot(show as ShowProject, slotId);
              const target = slot ? candidateInSlot(slot, candidate.id) : undefined;
              if (!slot || !target) return;
              if (option?.conceptTitle) target.label = option.conceptTitle;
              target.status = "failed";
              target.errorMessage = option?.error ?? "The provider returned no media for this option.";
              if (option) {
                target.provider = {
                  id: option.provider,
                  model: option.model,
                  conceptTitle: option.conceptTitle,
                  conceptBrief: option.conceptBrief,
                  conceptSource: option.conceptSource,
                  previewText: option.previewText,
                  languageCode: option.languageCode,
                };
              }
              finishBatch(slot, batchId);
            });
            return;
          }

          const blob = base64ToBlob(option.dataBase64, option.mimeType);
          const sourceDurationSeconds = option.durationSeconds ??
            await mediaDurationSeconds(blob);
          const blobId = createId("blob");
          await saveMediaBlob(blobId, blob);
          systemMutate((draft) => {
            const show = draft.shows.find((item) => item.id === showId);
            if (!show) return;
            const slot = findGeneratorSlot(show as ShowProject, slotId);
            const target = slot ? candidateInSlot(slot, candidate.id) : undefined;
            if (!slot || !target) return;
            target.status = "complete";
            target.label = option.conceptTitle ?? target.label;
            target.blobId = blobId;
            target.mimeType = option.mimeType;
            target.byteLength = blob.size;
            target.sourceDurationSeconds = sourceDurationSeconds;
            target.fileName = `${context?.ownerName ?? currentSlot.purpose} · ${option.conceptTitle ?? `Option ${index + 1}`}`;
            target.provider = {
              id: option.provider,
              model: option.model,
              generatedVoiceId: option.generatedVoiceId,
              durationSeconds: option.durationSeconds,
              conceptTitle: option.conceptTitle,
              conceptBrief: option.conceptBrief,
              conceptSource: option.conceptSource,
              previewText: option.previewText,
              languageCode: option.languageCode,
            };
            target.errorMessage = undefined;
            finishBatch(slot, batchId);
          });
        };

        if (currentSlot.purpose === "scene-video") {
          await Promise.all(
            candidates.map(async (candidate, index) => {
              try {
                const [option] = await requestProviderGeneration({
                  ...providerRequest,
                  optionCount: 1,
                  optionIndex: index,
                });
                await persistOption(candidate, index, option);
              } catch (error) {
                await persistOption(candidate, index, {
                  provider: "seedance",
                  model: "Seedance 2.5",
                  error: readableError(error),
                });
              }
            }),
          );
        } else {
          const options = await requestProviderGeneration(providerRequest);
          await Promise.all(
            candidates.map((candidate, index) =>
              persistOption(candidate, index, options[index]),
            ),
          );
        }
      } catch (error) {
        const message = readableError(error);
        systemMutate((draft) => {
          const show = draft.shows.find((item) => item.id === showId);
          if (!show) return;
          const slot = findGeneratorSlot(show as ShowProject, slotId);
          const targetBatch = slot?.batches.find((item) => item.id === batchId);
          if (!slot || !targetBatch) return;
          targetBatch.candidates.forEach((candidate) => {
            if (candidate.status === "generating" || candidate.status === "queued") {
              candidate.status = "failed";
              candidate.errorMessage = message;
            }
          });
          finishBatch(slot, batchId);
        });
      } finally {
        if (stagedReferenceIds.length) {
          try {
            await releaseProviderMedia(stagedReferenceIds);
          } catch (error) {
            console.warn("Show Maker could not remove staged Seedance references:", error);
          }
        }
      }
    },
    [document.shows, mutate, showId, systemMutate],
  );

  const select = useCallback(
    async (slotId: string, candidateId: string) => {
      const currentShow = document.shows.find((show) => show.id === showId);
      const currentSlot = currentShow ? findGeneratorSlot(currentShow, slotId) : undefined;
      const candidate = currentSlot ? candidateInSlot(currentSlot, candidateId) : undefined;
      if (!currentShow || !currentSlot || !candidate) return;

      if (
        currentSlot.purpose === "character-voice" &&
        candidate.provider?.generatedVoiceId &&
        !candidate.provider.voiceId
      ) {
        const promotionLockKey = `${showId}:${slotId}`;
        if (voicePromotionLocks.has(promotionLockKey)) return;
        voicePromotionLocks.add(promotionLockKey);
        systemMutate((draft) => {
          const show = draft.shows.find((item) => item.id === showId);
          if (!show) return;
          const slot = findGeneratorSlot(show as ShowProject, slotId);
          const target = slot ? candidateInSlot(slot, candidateId) : undefined;
          if (!target?.provider) return;
          target.provider.promotionStatus = "saving";
          target.errorMessage = undefined;
        });
        try {
          const context = findGenerationContext(currentShow, slotId);
          const voiceId = await promoteDesignedVoice({
            name: context?.ownerName ?? "Show Maker character",
            description: candidate.snapshot?.prompt ?? "Designed character voice for Show Maker",
            generatedVoiceId: candidate.provider.generatedVoiceId,
          });
          systemMutate((draft) => {
            const show = draft.shows.find((item) => item.id === showId);
            if (!show) return;
            const slot = findGeneratorSlot(show as ShowProject, slotId);
            const target = slot ? candidateInSlot(slot, candidateId) : undefined;
            if (!target?.provider) return;
            target.provider.voiceId = voiceId;
            target.provider.promotionStatus = undefined;
            target.errorMessage = undefined;
          });
        } catch (error) {
          systemMutate((draft) => {
            const show = draft.shows.find((item) => item.id === showId);
            if (!show) return;
            const slot = findGeneratorSlot(show as ShowProject, slotId);
            const target = slot ? candidateInSlot(slot, candidateId) : undefined;
            if (target) {
              if (target.provider) target.provider.promotionStatus = "failed";
              target.errorMessage = `Could not save this voice: ${readableError(error)}`;
            }
          });
          return;
        } finally {
          voicePromotionLocks.delete(promotionLockKey);
        }
      }

      mutate(
        (draft) => {
          const show = draft.shows.find((item) => item.id === showId);
          if (!show) return;
          const slot = findGeneratorSlot(show as ShowProject, slotId);
          if (!slot) return;
          slot.selectedCandidateId = candidateId;
          show.updatedAt = nowIso();
        },
        { label: "Select media option" },
      );
    },
    [document.shows, mutate, showId, systemMutate],
  );

  const upload = useCallback(
    async (slotId: string, file: File) => {
      const currentShow = document.shows.find((show) => show.id === showId);
      const currentSlot = currentShow ? findGeneratorSlot(currentShow, slotId) : undefined;
      if (!currentShow || !currentSlot) return;
      const context = findGenerationContext(currentShow, slotId);
      const blobId = createId("blob");
      await saveMediaBlob(blobId, file);
      const sourceDurationSeconds = await mediaDurationSeconds(file);
      const timestamp = nowIso();
      const dialogueSnapshot = currentSlot.purpose === "dialogue-audio" && context?.dialogue
        ? {
            prompt: `${context.dialogue.spokenText}\n\nDirector notes: ${context.dialogue.direction}`,
            referenceIds: [],
            stylePrompt: currentShow.config.stylePrompt.text,
            styleReferenceIds: currentShow.config.styleReferences.map(
              (reference) => reference.id,
            ),
            languageCode: currentShow.config.language?.code ?? "en" as const,
            dialogueCharacterId: context.dialogue.character?.id,
            dialogueCharacterName: context.dialogue.character?.name,
            dialogueSpokenText: context.dialogue.spokenText,
            dialogueDirection: context.dialogue.direction,
            configRevision: currentShow.config.revision,
            capturedAt: timestamp,
          }
        : undefined;
      mutate(
        (draft) => {
          const show = draft.shows.find((candidate) => candidate.id === showId);
          if (!show) return;
          const slot = findGeneratorSlot(show as ShowProject, slotId);
          if (!slot) return;
          const candidateId = createId("candidate");
          const batchId = createId("batch");
          slot.batches.push({
            id: batchId,
            requestedAt: timestamp,
            status: "complete",
            candidates: [
              {
                id: candidateId,
                mediaKind: slot.mediaKind,
                source: "uploaded",
                status: "complete",
                label: file.name,
                createdAt: timestamp,
                previewSeed: blobId,
                blobId,
                fileName: file.name,
                mimeType: file.type,
                byteLength: file.size,
                sourceDurationSeconds,
                snapshot: dialogueSnapshot,
              },
            ],
          });
          slot.activeBatchId = batchId;
          slot.selectedCandidateId = candidateId;
          show.updatedAt = timestamp;
        },
        { label: `Upload ${file.name}` },
      );
    },
    [document.shows, mutate, showId],
  );

  return { generate, select, upload };
}
