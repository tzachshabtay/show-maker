import { describe, expect, it } from "vitest";
import {
  isSeedanceReferenceExtension,
  normalizeMediaMimeType,
  seedanceReferenceExtension,
  seedanceReferenceFormat,
  seedanceReferenceFormatLabel,
  type SeedanceReferenceMediaKind,
} from "./mediaFormats";

describe("Seedance reference media formats", () => {
  it.each([
    ["image/jpeg", "image", "jpg"],
    ["image/jpg", "image", "jpg"],
    ["image/pjpeg", "image", "jpg"],
    ["image/png", "image", "png"],
    ["image/webp", "image", "webp"],
    ["image/bmp", "image", "bmp"],
    ["image/x-ms-bmp", "image", "bmp"],
    ["image/tiff", "image", "tiff"],
    ["image/x-tiff", "image", "tiff"],
    ["image/gif", "image", "gif"],
    ["image/heic", "image", "heic"],
    ["image/heif", "image", "heif"],
    ["audio/mpeg", "audio", "mp3"],
    ["audio/mp3", "audio", "mp3"],
    ["audio/wav", "audio", "wav"],
    ["audio/x-wav", "audio", "wav"],
    ["audio/wave", "audio", "wav"],
    ["audio/vnd.wave", "audio", "wav"],
    ["video/mp4", "video", "mp4"],
    ["video/quicktime", "video", "mov"],
  ] satisfies Array<[string, SeedanceReferenceMediaKind, string]>) (
    "maps %s to a canonical %s .%s reference",
    (mimeType, mediaKind, extension) => {
      expect(seedanceReferenceFormat(mimeType)).toEqual({ mediaKind, extension });
      expect(seedanceReferenceExtension(mimeType, mediaKind)).toBe(extension);
      expect(isSeedanceReferenceExtension(extension)).toBe(true);
    },
  );

  it("normalizes case, whitespace, and Content-Type parameters", () => {
    expect(normalizeMediaMimeType("  IMAGE/WEBP; charset=binary ")).toBe("image/webp");
    expect(seedanceReferenceExtension(" IMAGE/WEBP; charset=binary ", "image"))
      .toBe("webp");
  });

  it.each([
    ["image/svg+xml", "image"],
    ["audio/ogg", "audio"],
    ["video/webm", "video"],
    ["application/octet-stream", "video"],
    ["", "image"],
  ] satisfies Array<[string, SeedanceReferenceMediaKind]>) (
    "rejects unsupported %s references",
    (mimeType, mediaKind) => {
      expect(seedanceReferenceFormat(mimeType)).toBeUndefined();
      expect(seedanceReferenceExtension(mimeType, mediaKind)).toBeUndefined();
    },
  );

  it("rejects a supported MIME type when its declared media kind disagrees", () => {
    expect(seedanceReferenceExtension("image/png", "video")).toBeUndefined();
    expect(seedanceReferenceExtension("audio/mpeg", "image")).toBeUndefined();
  });

  it.each(["", "jpeg", "exe", "webp.png", "PNG", "../png", "toolongext"])(
    "rejects a non-canonical URL extension: %s",
    (extension) => {
      expect(isSeedanceReferenceExtension(extension)).toBe(false);
    },
  );

  it("describes each supported media-kind family", () => {
    expect(seedanceReferenceFormatLabel("image")).toContain("WebP");
    expect(seedanceReferenceFormatLabel("audio")).toBe("MP3 or WAV");
    expect(seedanceReferenceFormatLabel("video")).toBe("MP4 or MOV");
  });
});
