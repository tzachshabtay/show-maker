export type SeedanceReferenceMediaKind = "image" | "audio" | "video";

export interface SeedanceReferenceFormat {
  mediaKind: SeedanceReferenceMediaKind;
  extension: string;
}

const formats = new Map<string, SeedanceReferenceFormat>([
  ["image/jpeg", { mediaKind: "image", extension: "jpg" }],
  ["image/jpg", { mediaKind: "image", extension: "jpg" }],
  ["image/pjpeg", { mediaKind: "image", extension: "jpg" }],
  ["image/png", { mediaKind: "image", extension: "png" }],
  ["image/webp", { mediaKind: "image", extension: "webp" }],
  ["image/bmp", { mediaKind: "image", extension: "bmp" }],
  ["image/x-ms-bmp", { mediaKind: "image", extension: "bmp" }],
  ["image/tiff", { mediaKind: "image", extension: "tiff" }],
  ["image/x-tiff", { mediaKind: "image", extension: "tiff" }],
  ["image/gif", { mediaKind: "image", extension: "gif" }],
  ["image/heic", { mediaKind: "image", extension: "heic" }],
  ["image/heif", { mediaKind: "image", extension: "heif" }],
  ["audio/mpeg", { mediaKind: "audio", extension: "mp3" }],
  ["audio/mp3", { mediaKind: "audio", extension: "mp3" }],
  ["audio/wav", { mediaKind: "audio", extension: "wav" }],
  ["audio/x-wav", { mediaKind: "audio", extension: "wav" }],
  ["audio/wave", { mediaKind: "audio", extension: "wav" }],
  ["audio/vnd.wave", { mediaKind: "audio", extension: "wav" }],
  ["video/mp4", { mediaKind: "video", extension: "mp4" }],
  ["video/quicktime", { mediaKind: "video", extension: "mov" }],
]);

const extensions = new Set(
  [...formats.values()].map((format) => format.extension),
);

export function normalizeMediaMimeType(mimeType: string) {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function seedanceReferenceFormat(
  mimeType: string,
): SeedanceReferenceFormat | undefined {
  return formats.get(normalizeMediaMimeType(mimeType));
}

export function seedanceReferenceExtension(
  mimeType: string,
  expectedKind?: SeedanceReferenceMediaKind,
) {
  const format = seedanceReferenceFormat(mimeType);
  return format && (!expectedKind || format.mediaKind === expectedKind)
    ? format.extension
    : undefined;
}

export function isSeedanceReferenceExtension(value: string) {
  return /^[a-z0-9]{1,8}$/.test(value) && extensions.has(value);
}

export function seedanceReferenceFormatLabel(
  mediaKind: SeedanceReferenceMediaKind,
) {
  if (mediaKind === "image") {
    return "JPEG, PNG, WebP, BMP, TIFF, GIF, HEIC, or HEIF";
  }
  if (mediaKind === "audio") return "MP3 or WAV";
  return "MP4 or MOV";
}
