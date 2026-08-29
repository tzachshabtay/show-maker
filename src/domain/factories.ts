import type {
  AppDocument,
  AudioAsset,
  Character,
  DialogueLine,
  Episode,
  EpisodeFolder,
  GeneratorPurpose,
  GeneratorSlot,
  LibraryEntity,
  LibraryKind,
  Location,
  MediaKind,
  ObjectAsset,
  PromptValue,
  ResourceLibrary,
  Scene,
  ShowLanguageCode,
  ShowProject,
  StoryboardBeat,
  Variant,
} from "./model";
import { DEFAULT_GENERATION_OPTIONS } from "./generationDefaults";

export const createId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;
export const nowIso = () => new Date().toISOString();

export const DEFAULT_VOICE_PREVIEW_TEXT: Record<ShowLanguageCode, string> = {
  en: "Welcome aboard. Before we begin, we will check every system and make sure the entire crew is ready for the mission. Even when the path is difficult, we will stay calm, work together, and find our way safely home.",
  he: "ברוכים הבאים לסיפון. לפני שנצא לדרך, נבדוק שכל המערכות פועלות ושכל אנשי הצוות מוכנים למשימה. גם ברגעים הקשים נשמור על קור רוח, נעבוד יחד, ונמצא את הדרך הביתה בשלום.",
};

export function createShowLanguage(code: ShowLanguageCode = "en") {
  return { code, voicePreviewText: DEFAULT_VOICE_PREVIEW_TEXT[code] };
}

export const emptyPrompt = (text = ""): PromptValue => ({ text, referenceIds: [] });

export function createGeneratorSlot(
  purpose: GeneratorPurpose,
  mediaKind: MediaKind,
): GeneratorSlot {
  return {
    id: createId("slot"),
    purpose,
    mediaKind,
    batches: [],
  };
}

export function createEmptyLibrary(): ResourceLibrary {
  return {
    characters: [],
    locations: [],
    objects: [],
    music: [],
    soundEffects: [],
    scenes: [],
  };
}

export function createShow(name: string): ShowProject {
  const timestamp = nowIso();
  return {
    id: createId("show"),
    name: name.trim() || "Untitled Show",
    createdAt: timestamp,
    updatedAt: timestamp,
    config: {
      revision: 1,
      language: createShowLanguage(),
      generationDefaults: { ...DEFAULT_GENERATION_OPTIONS },
      seedance: { referenceChannel: "standard" },
      stylePrompt: emptyPrompt(),
      styleReferences: [],
      canvas: {
        width: 1920,
        height: 1080,
        aspectRatio: "16:9",
        frameRate: 24,
      },
      audio: { sampleRate: 48000, channels: "stereo" },
      export: { container: "mp4", videoCodec: "h264", audioCodec: "aac" },
      providers: {
        image: "OpenAI Images",
        voice: "ElevenLabs",
        video: "Seedance",
      },
    },
    common: createEmptyLibrary(),
    episodeFolders: [],
    episodes: [],
  };
}

export function createEpisode(name: string, number: number, folderId?: string): Episode {
  const timestamp = nowIso();
  return {
    id: createId("episode"),
    name: name.trim() || `Episode ${number}`,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...(folderId ? { folderId } : {}),
    library: createEmptyLibrary(),
    timeline: [],
  };
}

export function createEpisodeFolder(name: string, position: number): EpisodeFolder {
  const timestamp = nowIso();
  return {
    id: createId("episode-folder"),
    name: name.trim() || `Season ${position + 1}`,
    position,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function createVariant(
  parentKind: "character" | "location" | "object" | "music" | "soundEffect",
  index: number,
): Variant {
  const timestamp = nowIso();
  const purposeByKind = {
    character: "outfit-image",
    location: "location-variation-image",
    object: "object-variation-image",
    music: "music-variation-audio",
    soundEffect: "sound-effect-variation-audio",
  } as const;
  const mediaKind = parentKind === "music" || parentKind === "soundEffect" ? "audio" : "image";
  const defaultName = parentKind === "character" ? `Outfit ${index}` : `Variation ${index}`;
  return {
    id: createId("variant"),
    name: defaultName,
    prompt: emptyPrompt(),
    generator: createGeneratorSlot(purposeByKind[parentKind], mediaKind),
    ...(mediaKind === "audio" ? { durationSeconds: 10 } : {}),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function createDialogueLine(index: number): DialogueLine {
  const timestamp = nowIso();
  return {
    id: createId("dialogue"),
    name: `Line ${index}`,
    kind: "dialogueLine",
    spokenText: emptyPrompt(),
    directorNotes: emptyPrompt(),
    generator: createGeneratorSlot("dialogue-audio", "audio"),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function createStoryboardBeat(
  index: number,
  durationSeconds: number,
  prompt: PromptValue,
): StoryboardBeat {
  const timestamp = nowIso();
  return {
    id: createId("storyboard"),
    name: `Beat ${index}`,
    durationSeconds,
    prompt: {
      text: prompt.text,
      referenceIds: [...prompt.referenceIds],
      ...(prompt.referenceAttachments?.length
        ? {
            referenceAttachments: prompt.referenceAttachments.map(
              (attachment) => ({ ...attachment }),
            ),
          }
        : {}),
    },
    generator: createGeneratorSlot("storyboard-image", "image"),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function createEntity(kind: LibraryKind, index: number): LibraryEntity {
  const timestamp = nowIso();
  const base = {
    id: createId(kind.slice(0, -1)),
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  if (kind === "characters") {
    const entity: Character = {
      ...base,
      kind: "character",
      name: `Character ${index}`,
      notes: emptyPrompt(),
      characterSheet: createGeneratorSlot("character-sheet", "image"),
      voice: createGeneratorSlot("character-voice", "voice"),
      outfits: [],
    };
    return entity;
  }

  if (kind === "locations") {
    const entity: Location = {
      ...base,
      kind: "location",
      name: `Location ${index}`,
      prompt: emptyPrompt(),
      generator: createGeneratorSlot("location-image", "image"),
      variations: [],
    };
    return entity;
  }

  if (kind === "objects") {
    const entity: ObjectAsset = {
      ...base,
      kind: "object",
      name: `Object ${index}`,
      prompt: emptyPrompt(),
      generator: createGeneratorSlot("object-image", "image"),
      variations: [],
    };
    return entity;
  }

  if (kind === "music" || kind === "soundEffects") {
    const isMusic = kind === "music";
    const entity: AudioAsset = {
      ...base,
      kind: isMusic ? "music" : "soundEffect",
      name: `${isMusic ? "Music" : "Sound Effect"} ${index}`,
      prompt: emptyPrompt(),
      durationSeconds: isMusic ? 30 : 5,
      generator: createGeneratorSlot(
        isMusic ? "music-audio" : "sound-effect-audio",
        "audio",
      ),
      variations: [],
    };
    return entity;
  }

  const entity: Scene = {
    ...base,
    kind: "scene",
    name: `Scene ${index}`,
    prompt: emptyPrompt(),
    nativeSoundDesign: emptyPrompt(),
    durationSeconds: 8,
    allowMusic: false,
    audioMode: "exact",
    generationMode: "direct",
    storyboard: [],
    generator: createGeneratorSlot("scene-video", "video"),
    dialogueLines: [],
  };
  return entity;
}

export function createEmptyDocument(): AppDocument {
  return { schemaVersion: 4, shows: [] };
}
