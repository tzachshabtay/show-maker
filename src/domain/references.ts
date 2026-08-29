import type {
  Character,
  GenerationReferenceRole,
  GeneratorSlot,
  LibraryKind,
  MediaKind,
  PromptReferenceAttachment,
  PromptValue,
  ReferenceOption,
  ResourceLibrary,
  ScopeRef,
  ShowProject,
} from "./model";

export type GenerationMediaReferenceRole =
  | GenerationReferenceRole
  | "location"
  | "object"
  | "audio"
  | "dialogue"
  | "verbatim-dialogue"
  | "music"
  | "sound-effect"
  | "voice"
  | "motion"
  | "storyboard";

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const REFERENCE_BOUNDARY = "(?=$|[\\s.,!?;:…)}\\]،؟])";

interface ReferenceTokenOccurrence {
  label: string;
  token: string;
  start: number;
  end: number;
}

export interface PromptReferenceOccurrence extends ReferenceTokenOccurrence {
  attachment: PromptReferenceAttachment;
  option?: ReferenceOption;
}

function optionLabels(option: ReferenceOption) {
  return Array.from(new Set([option.label, ...(option.legacyLabels ?? [])].filter(Boolean)));
}

function exactReferenceTokens(text: string, labels: string[]) {
  const uniqueLabels = Array.from(new Set(labels.filter(Boolean)))
    .sort((left, right) => right.length - left.length);
  if (!uniqueLabels.length) return [];
  const matcher = new RegExp(
    `@(${uniqueLabels.map(escapeRegExp).join("|")})${REFERENCE_BOUNDARY}`,
    "gu",
  );
  return [...text.matchAll(matcher)].map((match): ReferenceTokenOccurrence => ({
    label: match[1] ?? "",
    token: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

function fallbackReferenceTokens(text: string, occupied: ReferenceTokenOccurrence[]) {
  const matcher = /@([^\s@.,!?;:…)}\]،؟]+)/gu;
  return [...text.matchAll(matcher)]
    .map((match): ReferenceTokenOccurrence => ({
      label: match[1] ?? "",
      token: match[0],
      start: match.index,
      end: match.index + match[0].length,
    }))
    .filter((occurrence) => !occupied.some(
      (claimed) => claimed.start < occurrence.end && claimed.end > occurrence.start,
    ));
}

/**
 * Resolves the concrete @ occurrences attached to a prompt. New values use
 * their persisted occurrence snapshots. Older values fall back to current and
 * legacy option labels, then pair otherwise-unclaimed @ tokens with unresolved
 * IDs in deterministic order so deleted references remain removable.
 */
export function promptReferenceOccurrences(
  prompt: PromptValue,
  options: ReferenceOption[],
): PromptReferenceOccurrence[] {
  const optionById = new Map(options.map((option) => [option.id, option]));
  const snapshots = (prompt.referenceAttachments ?? [])
    .filter((attachment) => Boolean(attachment.id && attachment.label));
  const legacyIds = prompt.referenceIds.filter(
    (id) => !snapshots.some((attachment) => attachment.id === id),
  );
  const legacyOptions = legacyIds
    .map((id) => optionById.get(id))
    .filter((option): option is ReferenceOption => Boolean(option));
  const tokens = exactReferenceTokens(prompt.text, [
    ...snapshots.map((attachment) => attachment.label),
    ...legacyOptions.flatMap(optionLabels),
  ]);
  const claimed = new Set<number>();
  const resolved: PromptReferenceOccurrence[] = [];

  const claim = (
    attachment: PromptReferenceAttachment,
    predicate: (token: ReferenceTokenOccurrence) => boolean,
  ) => {
    const tokenIndex = tokens.findIndex(
      (token, index) => !claimed.has(index) && predicate(token),
    );
    const token = tokens[tokenIndex];
    if (tokenIndex < 0 || !token) return false;
    claimed.add(tokenIndex);
    resolved.push({ ...token, attachment, option: optionById.get(attachment.id) });
    return true;
  };

  for (const attachment of snapshots) {
    claim(attachment, (token) => token.label === attachment.label);
  }

  const representedLegacyIds: string[] = [];
  for (const id of legacyIds) {
    const option = optionById.get(id);
    if (!option) continue;
    const labels = optionLabels(option);
    if (claim({ id, label: option.label }, (token) => labels.includes(token.label))) {
      representedLegacyIds.push(id);
    }
  }

  // Legacy PromptValue only stored one ID even when the same reference token
  // appeared more than once. Preserve those additional concrete occurrences.
  for (const [tokenIndex, token] of tokens.entries()) {
    if (claimed.has(tokenIndex)) continue;
    const candidates = representedLegacyIds.filter((id) => {
      const option = optionById.get(id);
      return option ? optionLabels(option).includes(token.label) : false;
    });
    if (!candidates.length) continue;
    const id = candidates.reduce((best, candidate) => {
      const count = resolved.filter((occurrence) => occurrence.attachment.id === candidate).length;
      const bestCount = resolved.filter((occurrence) => occurrence.attachment.id === best).length;
      return count < bestCount ? candidate : best;
    });
    claimed.add(tokenIndex);
    resolved.push({
      ...token,
      attachment: { id, label: token.label },
      option: optionById.get(id),
    });
  }

  const representedIds = new Set(resolved.map((occurrence) => occurrence.attachment.id));
  const unresolvedIds = legacyIds.filter((id) => !representedIds.has(id));
  const occupied = tokens.filter((_, index) => claimed.has(index));
  const fallbacks = fallbackReferenceTokens(prompt.text, occupied);
  for (const [index, id] of unresolvedIds.entries()) {
    const token = fallbacks[index];
    if (!token) break;
    resolved.push({
      ...token,
      attachment: { id, label: token.label },
      option: optionById.get(id),
    });
  }

  return resolved.sort((left, right) => left.start - right.start);
}

export function stripAttachedReferenceTokens(
  prompt: PromptValue,
  options: ReferenceOption[],
) {
  let result = prompt.text;
  const occurrences = promptReferenceOccurrences(prompt, options);
  for (const occurrence of [...occurrences].sort((left, right) => right.start - left.start)) {
    result = `${result.slice(0, occurrence.start)}${result.slice(occurrence.end)}`;
  }
  return result
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/[ \t]+([.,!?;:…)}\]،؟])/gu, "$1")
    .trim();
}

export function imageReferenceRole(
  target: GeneratorSlot,
  referenced: GeneratorSlot,
  implicit: boolean,
): GenerationReferenceRole {
  if (target.purpose === "storyboard-image") {
    if (
      referenced.purpose === "character-sheet" ||
      referenced.purpose === "outfit-image"
    ) {
      return "character-identity";
    }
    if (
      referenced.purpose === "location-image" ||
      referenced.purpose === "location-variation-image" ||
      referenced.purpose === "object-image" ||
      referenced.purpose === "object-variation-image" ||
      referenced.purpose === "storyboard-image"
    ) {
      return "continuity";
    }
  }
  if (referenced.purpose === "character-sheet") {
    if (implicit || target.purpose === "character-sheet" || target.mediaKind === "video") {
      return "character-identity";
    }
  }
  if (implicit) {
    return "continuity";
  }
  if (
    target.mediaKind === "video" &&
    (
      referenced.purpose === "location-image" ||
      referenced.purpose === "location-variation-image" ||
      referenced.purpose === "object-image" ||
      referenced.purpose === "object-variation-image"
    )
  ) {
    return "continuity";
  }
  if (
    target.purpose === "character-sheet" &&
    referenced.purpose === "character-sheet"
  ) {
    return "character-identity";
  }
  return "content";
}

/**
 * Maps a selected project asset to the role Seedance should apply to it.
 * Image-generation roles intentionally remain handled by imageReferenceRole.
 */
export function mediaReferenceRole(
  target: GeneratorSlot,
  referenced: GeneratorSlot,
  implicit: boolean,
): GenerationMediaReferenceRole {
  if (target.purpose !== "scene-video") {
    return imageReferenceRole(target, referenced, implicit);
  }

  switch (referenced.purpose) {
    case "character-sheet":
    case "outfit-image":
      return "character-identity";
    case "location-image":
    case "location-variation-image":
      return "location";
    case "object-image":
    case "object-variation-image":
      return "object";
    case "character-voice":
      return "voice";
    case "dialogue-audio":
      return "dialogue";
    case "music-audio":
    case "music-variation-audio":
      return "music";
    case "sound-effect-audio":
    case "sound-effect-variation-audio":
      return "sound-effect";
    case "scene-video":
      return "motion";
    case "storyboard-image":
      return "storyboard";
    default:
      return imageReferenceRole(target, referenced, implicit);
  }
}

const kindLabels: Record<LibraryKind, string> = {
  characters: "Characters",
  locations: "Locations",
  objects: "Objects",
  music: "Music",
  soundEffects: "Sound effects",
  scenes: "Scenes",
};

export function selectedCandidate(slot: GeneratorSlot) {
  if (!slot.selectedCandidateId) return undefined;
  return slot.batches
    .flatMap((batch) => batch.candidates)
    .find((candidate) => candidate.id === slot.selectedCandidateId);
}

function mediaReference(
  slot: GeneratorSlot,
  label: string,
  path: string[],
  scope: "common" | "episode",
  episodeId?: string,
  selectable = true,
  legacyLabels?: string[],
): ReferenceOption {
  const selected = selectedCandidate(slot);
  return {
    id: `slot:${slot.id}`,
    stableTargetId: slot.id,
    label,
    detail: selected ? `Selected ${slot.mediaKind}` : `No ${slot.mediaKind} selected yet`,
    path,
    mediaKind: slot.mediaKind,
    available: Boolean(selected?.blobId),
    selectable,
    legacyLabels,
    scope,
    episodeId,
  };
}

function textReference(
  id: string,
  label: string,
  detail: string,
  path: string[],
  scope: "common" | "episode",
  available: boolean,
  episodeId?: string,
  selectable = true,
): ReferenceOption {
  return {
    id: `text:${id}`,
    stableTargetId: id,
    label,
    detail,
    path,
    mediaKind: "text",
    available,
    selectable,
    scope,
    episodeId,
  };
}

function collectLibrary(
  library: ResourceLibrary,
  rootPath: string[],
  scope: "common" | "episode",
  episodeId?: string,
): ReferenceOption[] {
  const options: ReferenceOption[] = [];

  for (const character of library.characters) {
    const path = [...rootPath, kindLabels.characters, character.name];
    options.push(
      textReference(
        character.id,
        `${character.name} notes`,
        "Character description",
        path,
        scope,
        character.notes.text.trim().length > 0,
        episodeId,
        false,
      ),
      mediaReference(character.characterSheet, `${character.name} sheet`, path, scope, episodeId),
      mediaReference(character.voice, `${character.name} voice`, path, scope, episodeId),
    );
    for (const outfit of character.outfits) {
      options.push(
        mediaReference(
          outfit.generator,
          outfit.name,
          [...path, "Outfits", outfit.name],
          scope,
          episodeId,
        ),
      );
    }
  }

  for (const location of library.locations) {
    const path = [...rootPath, kindLabels.locations, location.name];
    options.push(
      textReference(
        location.id,
        `${location.name} description`,
        "Location prompt",
        path,
        scope,
        Boolean(location.prompt.text.trim()),
        episodeId,
        false,
      ),
      mediaReference(location.generator, location.name, path, scope, episodeId),
    );
    for (const variation of location.variations) {
      options.push(mediaReference(variation.generator, variation.name, [...path, "Variations", variation.name], scope, episodeId));
    }
  }

  for (const object of library.objects) {
    const path = [...rootPath, kindLabels.objects, object.name];
    options.push(
      textReference(
        object.id,
        `${object.name} description`,
        "Object prompt",
        path,
        scope,
        Boolean(object.prompt.text.trim()),
        episodeId,
        false,
      ),
      mediaReference(object.generator, object.name, path, scope, episodeId),
    );
    for (const variation of object.variations) {
      options.push(mediaReference(variation.generator, variation.name, [...path, "Variations", variation.name], scope, episodeId));
    }
  }

  for (const [kind, entries] of [
    ["music", library.music],
    ["soundEffects", library.soundEffects],
  ] as const) {
    for (const audio of entries) {
      const path = [...rootPath, kindLabels[kind], audio.name];
      options.push(
        textReference(
          audio.id,
          `${audio.name} description`,
          kind === "music" ? "Music prompt" : "Sound effect prompt",
          path,
          scope,
          Boolean(audio.prompt.text.trim()),
          episodeId,
          false,
        ),
        mediaReference(audio.generator, audio.name, path, scope, episodeId),
      );
      for (const variation of audio.variations) {
        options.push(mediaReference(variation.generator, variation.name, [...path, "Variations", variation.name], scope, episodeId));
      }
    }
  }

  for (const scene of library.scenes) {
    const path = [...rootPath, kindLabels.scenes, scene.name];
    options.push(
      textReference(
        scene.id,
        `${scene.name} description`,
        "Scene prompt",
        path,
        scope,
        Boolean(scene.prompt.text.trim()),
        episodeId,
        false,
      ),
      mediaReference(scene.generator, scene.name, path, scope, episodeId),
    );
    for (const [index, beat] of scene.storyboard.entries()) {
      const beatPath = [...path, "Storyboard", `Beat ${index + 1}`];
      options.push(
        textReference(
          beat.id,
          `${scene.name} beat ${index + 1}`,
          "Storyboard beat prompt",
          beatPath,
          scope,
          Boolean(beat.prompt.text.trim()),
          episodeId,
          false,
        ),
        mediaReference(
          beat.generator,
          `${scene.name} beat ${index + 1} frame`,
          beatPath,
          scope,
          episodeId,
        ),
      );
    }
    for (const line of scene.dialogueLines) {
      const sentence = line.spokenText.text.trim().replace(/\s+/gu, " ");
      const dialogueLabel = sentence || "Untitled dialog";
      const linePath = [...path, "Dialog lines"];
      options.push(
        textReference(
          line.id,
          dialogueLabel,
          "Dialog text",
          linePath,
          scope,
          Boolean(sentence),
          episodeId,
          false,
        ),
        mediaReference(
          line.generator,
          dialogueLabel,
          linePath,
          scope,
          episodeId,
          Boolean(sentence),
          [`${line.name} take`],
        ),
      );
    }
  }

  return options;
}

function isCompatible(destination: MediaKind, option: ReferenceOption): boolean {
  if (option.mediaKind === "text") return true;
  if (destination === "video") return true;
  if (destination === "image") return option.mediaKind === "image" || option.mediaKind === "video";
  if (destination === "audio" || destination === "voice") {
    return option.mediaKind === "audio" || option.mediaKind === "voice";
  }
  return false;
}

export function getReferenceOptions(
  show: ShowProject,
  scope: ScopeRef,
  destination: MediaKind,
): ReferenceOption[] {
  const options = collectLibrary(show.common, ["Common"], "common");
  if (scope.type === "episode") {
    const episode = show.episodes.find((candidate) => candidate.id === scope.episodeId);
    if (episode) {
      options.push(
        ...collectLibrary(
          episode.library,
          ["Episodes", episode.name],
          "episode",
          episode.id,
        ),
      );
    }
  }
  return options.filter((option) => isCompatible(destination, option));
}

export function getCharacterChoices(
  show: ShowProject,
  scope: ScopeRef,
): Character[] {
  if (scope.type === "common") return show.common.characters;
  const episode = show.episodes.find((candidate) => candidate.id === scope.episodeId);
  return [...show.common.characters, ...(episode?.library.characters ?? [])];
}
