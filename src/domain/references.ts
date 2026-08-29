import type {
  Character,
  GenerationReferenceRole,
  GeneratorSlot,
  LibraryKind,
  MediaKind,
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
  | "motion"
  | "storyboard";

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function stripAttachedReferenceTokens(
  prompt: PromptValue,
  options: ReferenceOption[],
) {
  const attachedLabels = prompt.referenceIds
    .map((id) => options.find((option) => option.id === id)?.label)
    .filter((label): label is string => Boolean(label))
    .sort((left, right) => right.length - left.length);
  let result = prompt.text;
  for (const label of new Set(attachedLabels)) {
    result = result.replace(
      new RegExp(`@${escapeRegExp(label)}(?=$|[\\s.,!?;:…)}\\]])`, "gu"),
      "",
    );
  }
  return result.replace(/[ \t]{2,}/gu, " ").trim();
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
    case "music-audio":
    case "music-variation-audio":
    case "sound-effect-audio":
    case "sound-effect-variation-audio":
    case "dialogue-audio":
      return "audio";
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
): ReferenceOption {
  return {
    id: `text:${id}`,
    stableTargetId: id,
    label,
    detail,
    path,
    mediaKind: "text",
    available,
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
      textReference(location.id, `${location.name} description`, "Location prompt", path, scope, Boolean(location.prompt.text.trim()), episodeId),
      mediaReference(location.generator, location.name, path, scope, episodeId),
    );
    for (const variation of location.variations) {
      options.push(mediaReference(variation.generator, variation.name, [...path, "Variations", variation.name], scope, episodeId));
    }
  }

  for (const object of library.objects) {
    const path = [...rootPath, kindLabels.objects, object.name];
    options.push(
      textReference(object.id, `${object.name} description`, "Object prompt", path, scope, Boolean(object.prompt.text.trim()), episodeId),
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
        textReference(audio.id, `${audio.name} description`, kind === "music" ? "Music prompt" : "Sound effect prompt", path, scope, Boolean(audio.prompt.text.trim()), episodeId),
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
      textReference(scene.id, `${scene.name} description`, "Scene prompt", path, scope, Boolean(scene.prompt.text.trim()), episodeId),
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
      const linePath = [...path, "Dialog lines", line.name];
      options.push(
        textReference(line.id, line.spokenText.text || line.name, "Dialog text", linePath, scope, Boolean(line.spokenText.text.trim()), episodeId),
        mediaReference(line.generator, `${line.name} take`, linePath, scope, episodeId),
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
