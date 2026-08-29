export const LIBRARY_KINDS = [
  "characters",
  "locations",
  "objects",
  "music",
  "soundEffects",
  "scenes",
] as const;

export type LibraryKind = (typeof LIBRARY_KINDS)[number];
export type MediaKind = "image" | "audio" | "video" | "voice";
export type GenerationOptionCount = 1 | 2 | 3;
export type GenerationReferenceRole =
  | "style"
  | "character-identity"
  | "continuity"
  | "content";
export type GeneratorPurpose =
  | "character-sheet"
  | "character-voice"
  | "outfit-image"
  | "location-image"
  | "location-variation-image"
  | "object-image"
  | "object-variation-image"
  | "music-audio"
  | "music-variation-audio"
  | "sound-effect-audio"
  | "sound-effect-variation-audio"
  | "storyboard-image"
  | "scene-video"
  | "dialogue-audio";

export interface PromptReferenceAttachment {
  id: string;
  /** Label captured when this particular @ occurrence was inserted. */
  label: string;
}

export interface PromptValue {
  text: string;
  referenceIds: string[];
  /**
   * Ordered, per-occurrence label snapshots. Optional for projects created
   * before inline reference pills were introduced.
   */
  referenceAttachments?: PromptReferenceAttachment[];
}

export interface GenerationSnapshot {
  prompt: string;
  referenceIds: string[];
  /** Optional on batches created before occurrence-aware reference pills. */
  referenceAttachments?: PromptReferenceAttachment[];
  stylePrompt: string;
  styleReferenceIds: string[];
  /** Optional on batches created before schema v2. */
  languageCode?: ShowLanguageCode;
  /** Optional on batches created before schema v2. */
  voicePreviewText?: string;
  /** Optional on batches created before schema v2. */
  explorationKey?: string;
  /** Optional on batches created before schema v3. */
  optionCount?: GenerationOptionCount;
  /** Optional on batches created before Seedance reference-channel configuration. */
  seedanceChannel?: SeedanceReferenceChannel;
  /** Optional on batches created before per-scene music control. */
  allowMusic?: boolean;
  /** Optional on batches created before exact referenced-audio mixing. */
  audioMode?: SceneAudioMode;
  /** Locked dialog metadata for the selected recording, if this is a line-reading batch. */
  dialogueCharacterId?: string;
  dialogueCharacterName?: string;
  dialogueSpokenText?: string;
  dialogueDirection?: string;
  configRevision: number;
  capturedAt: string;
}

export type CandidateStatus = "queued" | "generating" | "complete" | "failed";

export interface MediaCandidate {
  id: string;
  mediaKind: MediaKind;
  source: "generated" | "uploaded";
  status: CandidateStatus;
  label: string;
  createdAt: string;
  previewSeed: string;
  blobId?: string;
  fileName?: string;
  mimeType?: string;
  byteLength?: number;
  /** Duration of the original local asset before any provider-only padding or conversion. */
  sourceDurationSeconds?: number;
  errorMessage?: string;
  provider?: {
    id: string;
    model: string;
    generatedVoiceId?: string;
    voiceId?: string;
    durationSeconds?: number;
    conceptTitle?: string;
    conceptBrief?: string;
    conceptSource?: "planned" | "fallback";
    previewText?: string;
    languageCode?: string;
    promotionStatus?: "saving" | "failed";
  };
  snapshot?: GenerationSnapshot;
}

export interface GenerationBatch {
  id: string;
  requestedAt: string;
  status: "queued" | "running" | "complete" | "partial" | "failed";
  candidates: MediaCandidate[];
}

export interface GeneratorSlot {
  id: string;
  purpose: GeneratorPurpose;
  mediaKind: MediaKind;
  selectedCandidateId?: string;
  activeBatchId?: string;
  batches: GenerationBatch[];
}

export interface BaseEntity {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface Variant extends BaseEntity {
  prompt: PromptValue;
  generator: GeneratorSlot;
  durationSeconds?: number;
}

export interface Character extends BaseEntity {
  kind: "character";
  notes: PromptValue;
  characterSheet: GeneratorSlot;
  voice: GeneratorSlot;
  outfits: Variant[];
}

export interface Location extends BaseEntity {
  kind: "location";
  prompt: PromptValue;
  generator: GeneratorSlot;
  variations: Variant[];
}

export interface ObjectAsset extends BaseEntity {
  kind: "object";
  prompt: PromptValue;
  generator: GeneratorSlot;
  variations: Variant[];
}

export interface AudioAsset extends BaseEntity {
  kind: "music" | "soundEffect";
  prompt: PromptValue;
  durationSeconds: number;
  generator: GeneratorSlot;
  variations: Variant[];
}

export interface DialogueLine extends BaseEntity {
  kind: "dialogueLine";
  characterId?: string;
  /** Optional exact placement in the scene; omitted lets the renderer infer timing. */
  cueStartSeconds?: number;
  spokenText: PromptValue;
  directorNotes: PromptValue;
  generator: GeneratorSlot;
}

export type SceneGenerationMode = "direct" | "storyboard";
export type SceneAudioMode = "exact" | "native";

export interface StoryboardBeat extends BaseEntity {
  durationSeconds: number;
  prompt: PromptValue;
  generator: GeneratorSlot;
}

export interface Scene extends BaseEntity {
  kind: "scene";
  prompt: PromptValue;
  /** Optional native soundtrack direction; absent on projects saved before native audio directing. */
  nativeSoundDesign?: PromptValue;
  durationSeconds: number;
  allowMusic: boolean;
  /** Optional for projects created before exact referenced-audio mixing. */
  audioMode?: SceneAudioMode;
  generationMode: SceneGenerationMode;
  storyboard: StoryboardBeat[];
  generator: GeneratorSlot;
  dialogueLines: DialogueLine[];
}

export interface ResourceLibrary {
  characters: Character[];
  locations: Location[];
  objects: ObjectAsset[];
  music: AudioAsset[];
  soundEffects: AudioAsset[];
  scenes: Scene[];
}

export type LibraryEntity =
  | Character
  | Location
  | ObjectAsset
  | AudioAsset
  | Scene;

export interface TimelineItem {
  id: string;
  source: "episode" | "common";
  sceneId: string;
  createdAt: string;
}

export interface EpisodeFolder extends BaseEntity {
  /** User-defined ordering for season/folder groups. */
  position: number;
}

export interface Episode extends BaseEntity {
  /** Missing or unknown folder IDs are treated as Unfiled for schema-v1 compatibility. */
  folderId?: string;
  library: ResourceLibrary;
  timeline: TimelineItem[];
}

export interface StyleReference {
  id: string;
  name: string;
  createdAt: string;
  blobId?: string;
  mimeType?: string;
  byteLength?: number;
  previewSeed: string;
}

export type ShowLanguageCode = "en" | "he";

export interface ShowLanguageConfig {
  code: ShowLanguageCode;
  voicePreviewText: string;
}

export interface ShowGenerationDefaults {
  images: GenerationOptionCount;
  sounds: GenerationOptionCount;
  videos: GenerationOptionCount;
}

export type SeedanceReferenceChannel = "standard" | "real";

export interface ShowConfig {
  revision: number;
  language: ShowLanguageConfig;
  generationDefaults: ShowGenerationDefaults;
  seedance: {
    /** Use `real` whenever an attached image or video contains a real person. */
    referenceChannel: SeedanceReferenceChannel;
  };
  stylePrompt: PromptValue;
  styleReferences: StyleReference[];
  canvas: {
    width: number;
    height: number;
    aspectRatio: "16:9" | "9:16" | "1:1" | "4:3";
    frameRate: 24 | 25 | 30 | 60;
  };
  audio: {
    sampleRate: 44100 | 48000;
    channels: "mono" | "stereo";
  };
  export: {
    container: "mp4" | "mov" | "webm";
    videoCodec: "h264" | "h265" | "vp9";
    audioCodec: "aac" | "opus";
  };
  providers: {
    image: string;
    voice: string;
    video: string;
  };
}

export interface ShowProject extends BaseEntity {
  config: ShowConfig;
  common: ResourceLibrary;
  /** Optional so schema-v1 documents saved before folders continue to load unchanged. */
  episodeFolders?: EpisodeFolder[];
  episodes: Episode[];
}

export interface AppDocument {
  schemaVersion: 4;
  shows: ShowProject[];
}

export interface HistoryEntry {
  document: AppDocument;
  label: string;
  timestamp: number;
  coalesceKey?: string;
}

export interface WorkspaceHistory {
  past: HistoryEntry[];
  present: AppDocument;
  future: HistoryEntry[];
}

export type ScopeRef =
  | { type: "common" }
  | { type: "episode"; episodeId: string };

export type NavigationTarget =
  | { screen: "library" }
  | { screen: "config"; showId: string }
  | { screen: "common"; showId: string; kind: LibraryKind; entityId?: string }
  | { screen: "episodes"; showId: string; episodeId?: string; section?: "timeline" | LibraryKind; entityId?: string };

export interface ReferenceOption {
  id: string;
  stableTargetId: string;
  label: string;
  detail: string;
  path: string[];
  mediaKind: MediaKind | "text";
  available: boolean;
  /** False for legacy attachments that must still resolve but should not appear in the explorer. */
  selectable?: boolean;
  /** Previous generated labels that may still exist in persisted prompt text. */
  legacyLabels?: string[];
  scope: "common" | "episode";
  episodeId?: string;
}
