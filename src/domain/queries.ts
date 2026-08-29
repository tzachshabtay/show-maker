import type {
  Character,
  DialogueLine,
  GeneratorSlot,
  LibraryEntity,
  LibraryKind,
  PromptValue,
  ResourceLibrary,
  SceneAudioMode,
  ShowProject,
  StoryboardBeat,
} from "./model";

export interface GenerationContext {
  ownerName: string;
  durationSeconds?: number;
  allowMusic?: boolean;
  audioMode?: SceneAudioMode;
  nativeSoundDesign?: PromptValue;
  storyboard?: StoryboardBeat[];
  dialogueLines?: DialogueLine[];
  previousStoryboardBeat?: StoryboardBeat;
  implicitReferenceSlots: GeneratorSlot[];
  dialogue?: {
    spokenText: string;
    direction: string;
    character?: Character;
  };
}

function allLibraries(show: ShowProject) {
  return [show.common, ...show.episodes.map((episode) => episode.library)];
}

export function findCharacter(show: ShowProject, characterId?: string): Character | undefined {
  if (!characterId) return undefined;
  for (const library of allLibraries(show)) {
    const character = library.characters.find((candidate) => candidate.id === characterId);
    if (character) return character;
  }
  return undefined;
}

export function findGenerationContext(
  show: ShowProject,
  slotId: string,
): GenerationContext | undefined {
  for (const library of allLibraries(show)) {
    for (const character of library.characters) {
      if (character.characterSheet.id === slotId || character.voice.id === slotId) {
        return { ownerName: character.name, implicitReferenceSlots: [] };
      }
      for (const outfit of character.outfits) {
        if (outfit.generator.id === slotId) {
          return {
            ownerName: `${character.name} · ${outfit.name}`,
            implicitReferenceSlots: [character.characterSheet],
          };
        }
      }
    }
    for (const location of library.locations) {
      if (location.generator.id === slotId) {
        return { ownerName: location.name, implicitReferenceSlots: [] };
      }
      for (const variation of location.variations) {
        if (variation.generator.id === slotId) {
          return {
            ownerName: `${location.name} · ${variation.name}`,
            implicitReferenceSlots: [location.generator],
          };
        }
      }
    }
    for (const object of library.objects) {
      if (object.generator.id === slotId) {
        return { ownerName: object.name, implicitReferenceSlots: [] };
      }
      for (const variation of object.variations) {
        if (variation.generator.id === slotId) {
          return {
            ownerName: `${object.name} · ${variation.name}`,
            implicitReferenceSlots: [object.generator],
          };
        }
      }
    }
    for (const audio of [...library.music, ...library.soundEffects]) {
      if (audio.generator.id === slotId) {
        return {
          ownerName: audio.name,
          durationSeconds: audio.durationSeconds,
          implicitReferenceSlots: [],
        };
      }
      for (const variation of audio.variations) {
        if (variation.generator.id === slotId) {
          return {
            ownerName: `${audio.name} · ${variation.name}`,
            durationSeconds: variation.durationSeconds ?? audio.durationSeconds,
            implicitReferenceSlots: [audio.generator],
          };
        }
      }
    }
    for (const scene of library.scenes) {
      if (scene.generator.id === slotId) {
        const storyboard = scene.generationMode === "storyboard"
          ? scene.storyboard
          : [];
        return {
          ownerName: scene.name,
          durationSeconds: scene.durationSeconds,
          allowMusic: scene.allowMusic === true,
          audioMode: scene.audioMode ?? "exact",
          nativeSoundDesign: scene.nativeSoundDesign,
          storyboard,
          dialogueLines: scene.dialogueLines,
          implicitReferenceSlots: storyboard.map((beat) => beat.generator),
        };
      }
      for (const [index, beat] of scene.storyboard.entries()) {
        if (beat.generator.id === slotId) {
          const previousStoryboardBeat = scene.storyboard[index - 1];
          return {
            ownerName: `${scene.name} · Storyboard beat ${index + 1}`,
            durationSeconds: beat.durationSeconds,
            previousStoryboardBeat,
            implicitReferenceSlots: previousStoryboardBeat
              ? [previousStoryboardBeat.generator]
              : [],
          };
        }
      }
      for (const line of scene.dialogueLines) {
        if (line.generator.id === slotId) {
          return {
            ownerName: `${scene.name} · ${line.name}`,
            implicitReferenceSlots: [],
            dialogue: {
              spokenText: line.spokenText.text,
              direction: line.directorNotes.text,
              character: findCharacter(show, line.characterId),
            },
          };
        }
      }
    }
  }
  return undefined;
}

export function resolvePromptReference(
  show: ShowProject,
  referenceId: string,
): PromptValue | undefined {
  const id = referenceId.startsWith("text:") ? referenceId.slice(5) : referenceId;
  for (const library of allLibraries(show)) {
    for (const character of library.characters) {
      if (character.id === id) return character.notes;
    }
    for (const location of library.locations) {
      if (location.id === id) return location.prompt;
    }
    for (const object of library.objects) {
      if (object.id === id) return object.prompt;
    }
    for (const audio of [...library.music, ...library.soundEffects]) {
      if (audio.id === id) return audio.prompt;
    }
    for (const scene of library.scenes) {
      if (scene.id === id) return scene.prompt;
      const beat = scene.storyboard.find((candidate) => candidate.id === id);
      if (beat) return beat.prompt;
      const line = scene.dialogueLines.find((candidate) => candidate.id === id);
      if (line) return line.spokenText;
    }
  }
  return undefined;
}

export function resolveTextReference(show: ShowProject, referenceId: string): string | undefined {
  return resolvePromptReference(show, referenceId)?.text;
}

export function libraryForKind(library: ResourceLibrary, kind: LibraryKind): LibraryEntity[] {
  return library[kind] as LibraryEntity[];
}

export function findLibraryEntity(
  library: ResourceLibrary,
  kind: LibraryKind,
  entityId: string,
): LibraryEntity | undefined {
  return libraryForKind(library, kind).find((entity) => entity.id === entityId);
}

export function findGeneratorSlot(show: ShowProject, slotId: string): GeneratorSlot | undefined {
  let found: GeneratorSlot | undefined;
  forEachGeneratorSlot(show, (slot) => {
    if (!found && slot.id === slotId) found = slot;
  });
  return found;
}

export function selectedOrLatestBatchId(slot: GeneratorSlot): string | undefined {
  if (slot.selectedCandidateId) {
    const selectedBatch = slot.batches.find((batch) =>
      batch.candidates.some((candidate) => candidate.id === slot.selectedCandidateId),
    );
    if (selectedBatch) return selectedBatch.id;
  }
  return slot.batches.at(-1)?.id;
}

export function forEachGeneratorSlot(
  show: ShowProject,
  visit: (slot: GeneratorSlot) => void,
) {
  const libraries = [show.common, ...show.episodes.map((episode) => episode.library)];
  for (const library of libraries) {
    for (const character of library.characters) {
      visit(character.characterSheet);
      visit(character.voice);
      for (const outfit of character.outfits) {
        visit(outfit.generator);
      }
    }
    for (const location of library.locations) {
      visit(location.generator);
      for (const variation of location.variations) {
        visit(variation.generator);
      }
    }
    for (const object of library.objects) {
      visit(object.generator);
      for (const variation of object.variations) {
        visit(variation.generator);
      }
    }
    for (const audio of [...library.music, ...library.soundEffects]) {
      visit(audio.generator);
      for (const variation of audio.variations) {
        visit(variation.generator);
      }
    }
    for (const scene of library.scenes) {
      visit(scene.generator);
      for (const beat of scene.storyboard) {
        visit(beat.generator);
      }
      for (const line of scene.dialogueLines) {
        visit(line.generator);
      }
    }
  }
}

export function generationCount(show: ShowProject): number {
  let count = 0;
  forEachGeneratorSlot(show, (slot) => {
    count += slot.batches.filter((batch) => batch.status === "running" || batch.status === "queued").length;
  });
  return count;
}
