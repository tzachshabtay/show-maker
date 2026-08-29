import { useCallback } from "react";
import type {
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
  type ProviderGenerationOption,
  type ProviderMediaReference,
} from "../platform/providers";
import { loadMediaBlob, saveMediaBlob } from "../platform/web/database";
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
  const references: SeedanceReferenceSource[] = [];
  const usedBlobIds = new Set<string>();

  const addSlotReference = async (
    referencedSlot: GeneratorSlot,
    implicit: boolean,
  ) => {
    const candidate = selectedCandidate(referencedSlot);
    const option = referenceOptions.find(
      (reference) => reference.id === `slot:${referencedSlot.id}`,
    );
    const name = option?.label ?? candidate?.fileName ?? candidate?.label ?? "Media reference";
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
    references.push({
      blob,
      blobId: candidate.blobId,
      name,
      mediaKind,
      role: mediaReferenceRole(slot, referencedSlot, implicit),
      description: seedanceReferenceDescription(
        referencedSlot,
        candidate,
        implicit,
        referenceOptions,
      ),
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
    if (!referenceId.startsWith("slot:")) continue;
    const referencedSlot = findGeneratorSlot(show, referenceId.slice(5));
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
          ? { allowMusic: context?.allowMusic === true }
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
          });
        }
        const providerRequest = {
          purpose: currentSlot.purpose,
          prompt: currentSlot.purpose === "scene-video"
            ? stripAttachedReferenceTokens(prompt, referenceOptions)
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
      const blobId = createId("blob");
      await saveMediaBlob(blobId, file);
      const timestamp = nowIso();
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
    [mutate, showId],
  );

  return { generate, select, upload };
}
