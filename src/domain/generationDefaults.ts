import type {
  GenerationOptionCount,
  MediaKind,
  ShowConfig,
  ShowGenerationDefaults,
} from "./model";

export const DEFAULT_GENERATION_OPTIONS: Readonly<ShowGenerationDefaults> = {
  images: 3,
  sounds: 3,
  videos: 3,
};

export function normalizeGenerationOptionCount(
  value: unknown,
): GenerationOptionCount {
  return value === 1 || value === 2 || value === 3 ? value : 3;
}

export function normalizeGenerationDefaults(
  value: unknown,
): ShowGenerationDefaults {
  const defaults = value && typeof value === "object"
    ? value as Partial<Record<keyof ShowGenerationDefaults, unknown>>
    : {};
  return {
    images: normalizeGenerationOptionCount(defaults.images),
    sounds: normalizeGenerationOptionCount(defaults.sounds),
    videos: normalizeGenerationOptionCount(defaults.videos),
  };
}

export function generationOptionCount(
  config: Pick<ShowConfig, "generationDefaults">,
  mediaKind: MediaKind,
): GenerationOptionCount {
  if (mediaKind === "image") return config.generationDefaults.images;
  if (mediaKind === "video") return config.generationDefaults.videos;
  return config.generationDefaults.sounds;
}
