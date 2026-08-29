import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { imageSize as readImageSize } from "image-size";
import type { Plugin } from "vite";
import { LocalMediaServer } from "./localMediaServer.ts";
import {
  seedanceReferenceExtension,
  seedanceReferenceFormat,
  seedanceReferenceFormatLabel,
} from "./mediaFormats.ts";
import {
  createQuickTunnelManager,
  resolveCloudflaredAssetName,
  type QuickTunnelLease,
} from "./quickTunnel.ts";
import { isPrivateNetworkAddress } from "./networkSafety.ts";
import {
  probeTryCloudflareMedia,
  waitForTryCloudflareAddresses,
} from "./tunnelProbe.ts";

export { isPrivateNetworkAddress } from "./networkSafety.ts";

const SHOW_MAKER_ENV = path.resolve(process.cwd(), ".env");
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const MAX_REFERENCE_BYTES = 12 * 1024 * 1024;
const MAX_REFERENCES = 16;
const MAX_STORYBOARD_BEATS = 8;
const MAX_STORYBOARD_REFERENCES = 32;
const MAX_STORYBOARD_PROMPT_LENGTH = 12_000;
const MAX_STORYBOARD_BEAT_PROMPT_LENGTH = 2_000;
const MAX_SEEDANCE_PROMPT_LENGTH = 10_000;
const MAX_MEDIA_REFERENCE_DESCRIPTION_LENGTH = 1_000;
const MAX_EXACT_AUDIO_CUES = 64;
const EXACT_AUDIO_SAMPLE_RATE = 48_000;
const MAX_MIXED_SEEDANCE_VIDEO_BYTES = 160 * 1024 * 1024;
const STORYBOARD_PLANNER_TIMEOUT_MS = 60_000;
const SEEDANCE_API_BASE = "https://www.seedance2ai.io/api/v1";
const SEEDANCE_MODEL = "seedance25";
const SEEDANCE_POLL_INTERVAL_MS = 10_000;
const SEEDANCE_POLL_TIMEOUT_MS = 20 * 60 * 1000;
const MAX_SEEDANCE_VIDEO_BYTES = 128 * 1024 * 1024;
const SEEDANCE_REFERENCE_LIMITS = {
  image: { bytes: 30 * 1024 * 1024, count: 30 },
  video: { bytes: 200 * 1024 * 1024, count: 10 },
  audio: { bytes: 15 * 1024 * 1024, count: 10 },
} as const;
const MIN_REFERENCE_DURATION_SECONDS = 2;
const PADDED_AUDIO_DURATION_SECONDS = 2.05;
const MAX_REFERENCE_DURATION_SECONDS = 30;
const MAX_COMBINED_TIMED_REFERENCE_SECONDS = 30;
export const NO_BACKGROUND_MUSIC_INSTRUCTION =
  "No background music, no score, no soundtrack, no ambient musical pad, only diegetic tone and sound effects";
const DEFAULT_STAGING_URL_TTL_SECONDS = 6 * 60 * 60;
const execFileAsync = promisify(execFile);

type GeneratorPurpose =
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

interface ProviderReference {
  name: string;
  /** Exact inline @ token attached to this image, when one exists. */
  promptToken?: string;
  /** Relationship-specific direction for this input image. */
  description?: string;
  mimeType: string;
  dataBase64: string;
  role: "style" | "character-identity" | "continuity" | "content";
}

export type GenerationMediaKind = "image" | "audio" | "video";

export interface GenerationMediaReference {
  stagingId: string;
  name: string;
  mediaKind: GenerationMediaKind;
  role: string;
  description?: string;
  /** Assigned exclusively by the provider bridge after resolving stagingId. */
  mediaUrl?: string;
  /** Assigned exclusively by the provider bridge after validating staged media. */
  durationSeconds?: number;
  /** Selected audio is mixed back after video generation instead of regenerated. */
  preserveExactAudio?: boolean;
  /** A selected clip may be reused at multiple scene times. */
  cueStartSeconds?: number[];
  /** Trusted original staged bytes; never accepted from the client. */
  sourceBytes?: Buffer;
  /** Trusted original staged MIME type; never accepted from the client. */
  sourceMimeType?: string;
}

export interface GenerationRequest {
  purpose: GeneratorPurpose;
  prompt: string;
  stylePrompt?: string;
  referenceText?: string[];
  references?: ProviderReference[];
  mediaReferences?: GenerationMediaReference[];
  optionCount?: number;
  totalOptionCount?: number;
  optionIndex?: number;
  canvas?: { width: number; height: number };
  durationSeconds?: number;
  allowMusic?: boolean;
  audioMode?: "exact" | "native";
  nativeDialogue?: Array<{
    speaker: string;
    text: string;
    direction?: string;
    referenceName?: string;
    startSeconds: number;
    endSeconds: number;
  }>;
  voiceId?: string;
  speechText?: string;
  direction?: string;
  languageCode?: "en" | "he";
  seedanceChannel?: "standard" | "real";
  voicePreviewText?: string;
  explorationKey?: string;
}

export interface StoryboardPlanReference {
  id: string;
  token: string;
}

export interface StoryboardPlanRequest {
  prompt: string;
  durationSeconds: number;
  languageCode: "en" | "he";
  references: StoryboardPlanReference[];
}

export interface StoryboardPlanBeat {
  durationSeconds: number;
  prompt: string;
  referenceIds: string[];
}

interface PromoteVoiceRequest {
  name: string;
  description: string;
  generatedVoiceId: string;
  playedNotSelectedVoiceIds?: string[];
}

export interface ProviderEnvironment {
  openAiApiKey?: string;
  elevenLabsApiKey?: string;
  seedanceApiKey?: string;
  openAiImageModel: string;
  openAiConceptModel: string;
  elevenLabsOutputFormat: string;
  referenceStaging?: ReferenceStagingConfiguration;
  referenceStagingError?: string;
  source: string;
}

export interface ReferenceStagingConfiguration {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  urlTtlSeconds: number;
}

interface StagedMediaRecord {
  stagingId: string;
  objectKey: string;
  mediaKind: GenerationMediaKind;
  mimeType: string;
  durationSeconds?: number;
  sourceBytes?: Buffer;
  sourceMimeType?: string;
  runtime: ReferenceStagingRuntime;
}

interface ReferenceStagingRuntime {
  client: S3Client;
  config: ReferenceStagingConfiguration;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  duration?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
}

export interface FfprobeMetadata {
  format?: { duration?: string };
  streams?: FfprobeStream[];
}

interface CharacterConcept {
  title: string;
  visualBrief: string;
  source: "planned" | "fallback";
}

interface GeneratedOption {
  dataBase64?: string;
  mimeType?: string;
  provider: "openai" | "elevenlabs" | "seedance";
  model: string;
  generatedVoiceId?: string;
  durationSeconds?: number;
  conceptTitle?: string;
  conceptBrief?: string;
  conceptSource?: CharacterConcept["source"];
  previewText?: string;
  languageCode?: string;
  error?: string;
}

class HttpError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

function parseEnv(raw: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

async function loadProviderEnvironment(): Promise<ProviderEnvironment> {
  let fileValues: Record<string, string> = {};
  let source = "Show Maker .env";

  try {
    fileValues = parseEnv(await readFile(SHOW_MAKER_ENV, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    source = "Process environment";
  }

  const value = (key: string) => (process.env[key] ?? fileValues[key])?.trim();
  const endpoint = value("MEDIA_STAGING_S3_ENDPOINT");
  const bucket = value("MEDIA_STAGING_S3_BUCKET");
  const accessKeyId = value("MEDIA_STAGING_S3_ACCESS_KEY_ID");
  const secretAccessKey = value("MEDIA_STAGING_S3_SECRET_ACCESS_KEY");
  const stagingValues = [endpoint, bucket, accessKeyId, secretAccessKey];
  const stagingRequested = stagingValues.some(Boolean);
  const forcePathStyleValue = value("MEDIA_STAGING_S3_FORCE_PATH_STYLE") ?? "false";
  const ttlValue = value("MEDIA_STAGING_URL_TTL_SECONDS");
  const urlTtlSeconds = ttlValue === undefined
    ? DEFAULT_STAGING_URL_TTL_SECONDS
    : Number(ttlValue);
  let referenceStaging: ReferenceStagingConfiguration | undefined;
  let referenceStagingError: string | undefined;

  if (stagingRequested && stagingValues.some((entry) => !entry)) {
    referenceStagingError =
      "Reference staging needs endpoint, bucket, access-key ID, and secret-access-key settings.";
  } else if (stagingRequested && !["true", "false"].includes(forcePathStyleValue)) {
    referenceStagingError = "MEDIA_STAGING_S3_FORCE_PATH_STYLE must be true or false.";
  } else if (
    stagingRequested &&
    (!Number.isInteger(urlTtlSeconds) || urlTtlSeconds < 60 || urlTtlSeconds > 604_800)
  ) {
    referenceStagingError =
      "MEDIA_STAGING_URL_TTL_SECONDS must be a whole number from 60 to 604800.";
  } else if (stagingRequested) {
    try {
      const endpointUrl = new URL(endpoint as string);
      if (
        endpointUrl.protocol !== "https:" ||
        endpointUrl.username ||
        endpointUrl.password ||
        endpointUrl.search ||
        endpointUrl.hash
      ) {
        throw new Error("invalid endpoint");
      }
      referenceStaging = {
        endpoint: endpointUrl.href.replace(/\/$/, ""),
        region: value("MEDIA_STAGING_S3_REGION") || "auto",
        bucket: bucket as string,
        accessKeyId: accessKeyId as string,
        secretAccessKey: secretAccessKey as string,
        forcePathStyle: forcePathStyleValue === "true",
        urlTtlSeconds,
      };
    } catch {
      referenceStagingError = "MEDIA_STAGING_S3_ENDPOINT must be a credential-free HTTPS URL.";
    }
  }

  return {
    openAiApiKey: process.env.OPENAI_API_KEY ?? fileValues.OPENAI_API_KEY,
    elevenLabsApiKey: process.env.ELEVENLABS_API_KEY ?? fileValues.ELEVENLABS_API_KEY,
    seedanceApiKey: process.env.SEEDANCE_API_KEY ?? fileValues.SEEDANCE_API_KEY,
    openAiImageModel:
      process.env.OPENAI_IMAGE_MODEL ?? fileValues.OPENAI_IMAGE_MODEL ?? "gpt-image-2",
    openAiConceptModel:
      process.env.OPENAI_CONCEPT_MODEL ??
      fileValues.OPENAI_CONCEPT_MODEL ??
      "gpt-5.4-mini",
    elevenLabsOutputFormat:
      process.env.ELEVENLABS_OUTPUT_FORMAT ??
      fileValues.ELEVENLABS_OUTPUT_FORMAT ??
      "mp3_44100_128",
    referenceStaging,
    referenceStagingError,
    source,
  };
}

function quickTunnelSupportError(
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch,
) {
  try {
    resolveCloudflaredAssetName(platform, architecture);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "Automatic reference tunneling is unavailable.";
  }
}

export function providerStatus(
  environment: ProviderEnvironment,
  runtime: { platform: NodeJS.Platform; architecture: string } = {
    platform: process.platform,
    architecture: process.arch,
  },
) {
  const tunnelError = quickTunnelSupportError(runtime.platform, runtime.architecture);
  const usesS3 = Boolean(environment.referenceStaging);
  return {
    bridge: "ready" as const,
    credentialSource: environment.source,
    referenceStaging: {
      available: usesS3 || !tunnelError,
      readiness: usesS3 ? "ready" as const : tunnelError ? "unavailable" as const : "on-demand" as const,
      label: usesS3 ? "Private S3/R2" : "Automatic secure tunnel",
      detail: usesS3
        ? "Private S3/R2 staging is configured; staged references are deleted after each generation batch."
        : tunnelError
          ? tunnelError
          : environment.referenceStagingError
            ? `${environment.referenceStagingError} Using the zero-config temporary tunnel instead.`
            : "No setup required. First use downloads an official checksum-verified cloudflared binary; references stay local and are relayed temporarily through Cloudflare while Seedance reads them. Keep Show Maker open; Cloudflare terms apply.",
    },
    providers: {
      openai: {
        available: Boolean(environment.openAiApiKey),
        label: "OpenAI",
        detail: `Images and visual development · ${environment.openAiConceptModel} casting plans`,
        model: environment.openAiImageModel,
      },
      elevenlabs: {
        available: Boolean(environment.elevenLabsApiKey),
        label: "ElevenLabs",
        detail: "Voice design, dialog, music, and sound",
        model: "Eleven v3 / Music / SFX",
      },
      seedance: {
        available: Boolean(environment.seedanceApiKey),
        credentialDetected: Boolean(environment.seedanceApiKey),
        label: "Seedance2AI",
        detail: environment.seedanceApiKey
          ? "Seedance 2.5 scene video generation"
          : "Scene video generation via Seedance2AI",
        model: environment.seedanceApiKey ? "Seedance 2.5" : "Not configured",
      },
    },
  };
}

async function readJson<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.byteLength;
    if (total > MAX_REQUEST_BYTES) throw new HttpError("Generation request is too large.", 413);
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  } catch {
    throw new HttpError("Request body must be valid JSON.");
  }
}

function parseGenerationMediaKind(value: unknown): GenerationMediaKind {
  if (value === "image" || value === "audio" || value === "video") return value;
  throw new HttpError(
    "X-Show-Maker-Media-Kind must be image, audio, or video.",
  );
}

function parseMediaContentType(request: IncomingMessage, mediaKind: GenerationMediaKind) {
  const raw = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  const format = raw ? seedanceReferenceFormat(raw) : undefined;
  if (!raw || format?.mediaKind !== mediaKind) {
    throw new HttpError(
      `Seedance 2.5 ${mediaKind} references must use ${seedanceReferenceFormatLabel(mediaKind)}.`,
    );
  }
  return raw;
}

export function validateSeedanceReferenceSize(
  mediaKind: GenerationMediaKind,
  byteLength: number,
) {
  const limit = SEEDANCE_REFERENCE_LIMITS[mediaKind].bytes;
  if (!Number.isInteger(byteLength) || byteLength < 1) {
    throw new HttpError(`Reference ${mediaKind} is empty.`);
  }
  if (byteLength > limit) {
    throw new HttpError(
      `Seedance 2.5 ${mediaKind} references must be no larger than ${Math.round(limit / 1024 / 1024)} MB.`,
      413,
    );
  }
}

async function readRawMedia(
  request: IncomingMessage,
  mediaKind: GenerationMediaKind,
) {
  const limit = SEEDANCE_REFERENCE_LIMITS[mediaKind].bytes;
  const declaredLength = request.headers["content-length"]
    ? Number(request.headers["content-length"])
    : undefined;
  if (
    declaredLength !== undefined &&
    (!Number.isFinite(declaredLength) || declaredLength < 0 || declaredLength > limit)
  ) {
    throw new HttpError(
      `Seedance 2.5 ${mediaKind} references must be no larger than ${Math.round(limit / 1024 / 1024)} MB.`,
      413,
    );
  }
  const chunks: Buffer[] = [];
  let byteLength = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteLength += bytes.byteLength;
    if (byteLength > limit) {
      throw new HttpError(
        `Seedance 2.5 ${mediaKind} references must be no larger than ${Math.round(limit / 1024 / 1024)} MB.`,
        413,
      );
    }
    chunks.push(bytes);
  }
  validateSeedanceReferenceSize(mediaKind, byteLength);
  return Buffer.concat(chunks, byteLength);
}

export function validateSeedanceImageDimensions(width?: number, height?: number) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    (width as number) < 300 ||
    (width as number) > 6000 ||
    (height as number) < 300 ||
    (height as number) > 6000
  ) {
    throw new HttpError(
      "Seedance 2.5 image references must be between 300 and 6000 pixels on each side.",
    );
  }
  return { width: width as number, height: height as number };
}

function parseFiniteNumber(value: string | undefined) {
  const parsed = value === undefined ? Number.NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseFrameRate(value: string | undefined) {
  if (!value) return undefined;
  const [numeratorValue, denominatorValue] = value.split("/", 2);
  const numerator = Number(numeratorValue);
  const denominator = denominatorValue === undefined ? 1 : Number(denominatorValue);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return undefined;
  }
  const framesPerSecond = numerator / denominator;
  return Number.isFinite(framesPerSecond) && framesPerSecond > 0
    ? framesPerSecond
    : undefined;
}

function mediaDurationSeconds(probe: FfprobeMetadata, stream: FfprobeStream) {
  return parseFiniteNumber(probe.format?.duration) ?? parseFiniteNumber(stream.duration);
}

function timedMediaProbeDetails(
  mediaKind: "audio" | "video",
  byteLength: number,
  probe: FfprobeMetadata,
) {
  validateSeedanceReferenceSize(mediaKind, byteLength);
  const stream = probe.streams?.find((candidate) => candidate.codec_type === mediaKind);
  if (!stream) {
    throw new HttpError(`The uploaded ${mediaKind} does not contain a readable ${mediaKind} stream.`);
  }
  const durationSeconds = mediaDurationSeconds(probe, stream);
  if (durationSeconds === undefined || durationSeconds <= 0) {
    throw new HttpError(
      `Seedance 2.5 ${mediaKind} references must be between 2 and 30 seconds long.`,
    );
  }
  return { stream, durationSeconds };
}

export function validateSeedanceTimedMediaProbe(
  mediaKind: "audio" | "video",
  byteLength: number,
  probe: FfprobeMetadata,
) {
  const { stream, durationSeconds } = timedMediaProbeDetails(
    mediaKind,
    byteLength,
    probe,
  );
  if (
    durationSeconds < MIN_REFERENCE_DURATION_SECONDS ||
    durationSeconds > MAX_REFERENCE_DURATION_SECONDS
  ) {
    throw new HttpError(
      `Seedance 2.5 ${mediaKind} references must be between 2 and 30 seconds long.`,
    );
  }
  if (mediaKind === "video") {
    const codec = stream.codec_name?.toLowerCase();
    if (codec !== "h264" && codec !== "hevc" && codec !== "h265") {
      throw new HttpError("Seedance 2.5 video references must use H.264 or H.265 video.");
    }
    const framesPerSecond =
      parseFrameRate(stream.avg_frame_rate) ?? parseFrameRate(stream.r_frame_rate);
    if (framesPerSecond === undefined || framesPerSecond < 24 || framesPerSecond > 60) {
      throw new HttpError(
        "Seedance 2.5 video references must have a frame rate from 24 to 60 fps.",
      );
    }
  }
  return durationSeconds;
}

async function probeTimedMedia(bytes: Buffer, mimeType: string) {
  const suffix = mimeType.replace(/^[^/]+\//, "").replace(/[^a-z0-9]/gi, "").slice(0, 12);
  const directory = await mkdtemp(path.join(tmpdir(), "show-maker-reference-"));
  const filename = path.join(directory, `input.${suffix || "media"}`);
  try {
    await writeFile(filename, bytes);
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_entries",
          "format=duration:stream=codec_type,codec_name,duration,avg_frame_rate,r_frame_rate",
          "-of",
          "json",
          filename,
        ],
        { timeout: 30_000, maxBuffer: 1024 * 1024, encoding: "utf8" },
      ));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new HttpError(
          "ffprobe is required to validate Seedance audio and video references.",
          503,
        );
      }
      throw new HttpError("The uploaded media could not be read by ffprobe.");
    }
    try {
      return JSON.parse(stdout) as FfprobeMetadata;
    } catch {
      throw new HttpError("ffprobe returned invalid reference metadata.");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function padShortAudioReference(
  bytes: Buffer,
  mimeType: string,
) {
  const sourceExtension = seedanceReferenceExtension(mimeType, "audio");
  if (!sourceExtension) {
    throw new HttpError("Seedance 2.5 audio references must use MP3 or WAV.");
  }
  const directory = await mkdtemp(path.join(tmpdir(), "show-maker-audio-padding-"));
  const inputFilename = path.join(directory, `input.${sourceExtension}`);
  const outputFilename = path.join(directory, "padded.wav");
  try {
    await writeFile(inputFilename, bytes);
    try {
      await execFileAsync(
        "ffmpeg",
        [
          "-nostdin",
          "-v",
          "error",
          "-y",
          "-i",
          inputFilename,
          "-map",
          "0:a:0",
          "-vn",
          "-af",
          `apad=whole_dur=${PADDED_AUDIO_DURATION_SECONDS}`,
          "-t",
          String(PADDED_AUDIO_DURATION_SECONDS),
          "-ar",
          "48000",
          "-ac",
          "2",
          "-c:a",
          "pcm_s16le",
          outputFilename,
        ],
        { timeout: 30_000, maxBuffer: 1024 * 1024 },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new HttpError(
          "ffmpeg is required to pad short Seedance audio references with silence.",
          503,
        );
      }
      throw new HttpError("The short audio reference could not be padded with silence.");
    }
    return {
      bytes: await readFile(outputFilename),
      mimeType: "audio/wav",
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function prepareStagedMedia(
  mediaKind: GenerationMediaKind,
  mimeType: string,
  bytes: Buffer,
) {
  validateSeedanceReferenceSize(mediaKind, bytes.byteLength);
  if (mediaKind === "image") {
    let dimensions: ReturnType<typeof readImageSize>;
    try {
      dimensions = readImageSize(bytes);
    } catch {
      throw new HttpError("The uploaded image format could not be read.");
    }
    validateSeedanceImageDimensions(dimensions.width, dimensions.height);
    return { bytes, mimeType };
  }
  let preparedBytes = bytes;
  let preparedMimeType = mimeType;
  let probe = await probeTimedMedia(preparedBytes, preparedMimeType);
  const initial = timedMediaProbeDetails(mediaKind, preparedBytes.byteLength, probe);
  if (
    mediaKind === "audio" &&
    initial.durationSeconds < MIN_REFERENCE_DURATION_SECONDS
  ) {
    const padded = await padShortAudioReference(preparedBytes, preparedMimeType);
    preparedBytes = padded.bytes;
    preparedMimeType = padded.mimeType;
    probe = await probeTimedMedia(preparedBytes, preparedMimeType);
  }
  return {
    bytes: preparedBytes,
    mimeType: preparedMimeType,
    durationSeconds: validateSeedanceTimedMediaProbe(
      mediaKind,
      preparedBytes.byteLength,
      probe,
    ),
  };
}

export interface ExactAudioOverlay {
  bytes: Buffer;
  mimeType: string;
  startSeconds: number;
}

interface ExactAudioTemporaryInput {
  filename: string;
  overlay: ExactAudioOverlay;
}

function normalizedExactAudioOverlays(
  overlays: ExactAudioOverlay[],
  durationSeconds: number,
) {
  if (
    !Number.isInteger(durationSeconds) ||
    durationSeconds < 4 ||
    durationSeconds > 30
  ) {
    throw new HttpError(
      "Exact audio mixing requires a whole-second scene duration from 4 to 30 seconds.",
    );
  }
  if (!overlays.length || overlays.length > MAX_EXACT_AUDIO_CUES) {
    throw new HttpError(
      `Exact audio mixing requires between 1 and ${MAX_EXACT_AUDIO_CUES} cues.`,
    );
  }
  return overlays.map((overlay) => {
    if (
      !Buffer.isBuffer(overlay.bytes) ||
      overlay.bytes.byteLength < 1 ||
      overlay.bytes.byteLength > SEEDANCE_REFERENCE_LIMITS.audio.bytes
    ) {
      throw new HttpError("An exact audio cue has invalid or oversized source data.");
    }
    const mimeType = overlay.mimeType.trim().toLowerCase();
    if (!seedanceReferenceExtension(mimeType, "audio")) {
      throw new HttpError("Exact audio cues must use MP3 or WAV source files.");
    }
    if (
      !Number.isFinite(overlay.startSeconds) ||
      overlay.startSeconds < 0 ||
      overlay.startSeconds >= durationSeconds
    ) {
      throw new HttpError(
        "Every exact audio cue must start at or after 0 and before the end of the scene.",
      );
    }
    const startSeconds = Math.round(overlay.startSeconds * 1000) / 1000;
    if (startSeconds >= durationSeconds) {
      throw new HttpError(
        "Every exact audio cue must start before the end of the scene after millisecond normalization.",
      );
    }
    return {
      bytes: overlay.bytes,
      mimeType,
      startSeconds,
    };
  });
}

function exactAudioFilterGraph(
  inputs: ExactAudioTemporaryInput[],
  durationSeconds: number,
  inputOffset: number,
  includeSourceBed = false,
) {
  const sceneSamples = durationSeconds * EXACT_AUDIO_SAMPLE_RATE;
  const filters = [
    `anullsrc=r=${EXACT_AUDIO_SAMPLE_RATE}:cl=stereo,atrim=end_sample=${sceneSamples},asetpts=N/SR/TB[silence]`,
  ];
  if (includeSourceBed) {
    filters.push(
      `[0:a:0]aresample=${EXACT_AUDIO_SAMPLE_RATE}:async=0:first_pts=0,` +
        `aformat=sample_fmts=fltp:sample_rates=${EXACT_AUDIO_SAMPLE_RATE}:channel_layouts=stereo,` +
        `atrim=end_sample=${sceneSamples},asetpts=N/SR/TB,volume=0.75[bed]`,
    );
  }
  inputs.forEach(({ overlay }, index) => {
    const startSamples = Math.round(overlay.startSeconds * EXACT_AUDIO_SAMPLE_RATE);
    const playableSamples = Math.max(1, sceneSamples - startSamples);
    filters.push(
      `[${index + inputOffset}:a:0]` +
        `aresample=${EXACT_AUDIO_SAMPLE_RATE}:async=0:first_pts=0,` +
        `aformat=sample_fmts=fltp:sample_rates=${EXACT_AUDIO_SAMPLE_RATE}:channel_layouts=stereo,` +
        `atrim=end_sample=${playableSamples},asetpts=N/SR/TB,` +
        `adelay=delays=${startSamples}S:all=1[a${index}]`,
    );
  });
  const mixInputs = [
    "[silence]",
    ...(includeSourceBed ? ["[bed]"] : []),
    ...inputs.map((_, index) => `[a${index}]`),
  ].join("");
  const mixInputCount = inputs.length + 1 + (includeSourceBed ? 1 : 0);
  filters.push(
    `${mixInputs}amix=inputs=${mixInputCount}:duration=first:` +
      "dropout_transition=0:normalize=0," +
      "alimiter=limit=0.891251:attack=5:release=50:level=disabled:latency=1," +
      `atrim=end_sample=${sceneSamples},asetpts=N/SR/TB[aout]`,
  );
  return filters.join(";");
}

async function mediaFileHasAudioStream(filename: string) {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=index",
        "-of",
        "csv=p=0",
        filename,
      ],
      { timeout: 30_000, maxBuffer: 1024 * 1024, encoding: "utf8" },
    );
    return Boolean(stdout.trim());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new HttpError(
        "ffprobe is required for exact dialogue with native effects. Install ffmpeg and restart Show Maker.",
        503,
      );
    }
    throw exactAudioFfmpegError(error, "The generated Seedance soundtrack could not be inspected");
  }
}

async function withExactAudioTemporaryInputs<T>(
  overlays: ExactAudioOverlay[],
  durationSeconds: number,
  operation: (inputs: ExactAudioTemporaryInput[], directory: string) => Promise<T>,
) {
  const normalized = normalizedExactAudioOverlays(overlays, durationSeconds);
  const directory = await mkdtemp(path.join(tmpdir(), "show-maker-exact-audio-"));
  const filenames = new Map<Buffer, string>();
  try {
    const inputs: ExactAudioTemporaryInput[] = [];
    for (const overlay of normalized) {
      let filename = filenames.get(overlay.bytes);
      if (!filename) {
        const extension = seedanceReferenceExtension(overlay.mimeType, "audio");
        if (!extension) {
          throw new HttpError("Exact audio cues must use MP3 or WAV source files.");
        }
        filename = path.join(directory, `audio-${filenames.size}.${extension}`);
        await writeFile(filename, overlay.bytes, { mode: 0o600 });
        filenames.set(overlay.bytes, filename);
      }
      inputs.push({ filename, overlay });
    }
    return await operation(inputs, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function exactAudioFfmpegError(error: unknown, action: string) {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") {
    return new HttpError(
      "ffmpeg is required for exact referenced audio. Install ffmpeg and restart Show Maker.",
      503,
    );
  }
  const stderr = (error as { stderr?: Buffer | string }).stderr;
  const detail = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : stderr;
  const compactDetail = detail?.trim().replace(/\s+/gu, " ").slice(0, 240);
  return new HttpError(
    `${action}${compactDetail ? `: ${compactDetail}` : "."}`,
    422,
  );
}

async function preflightExactAudioMix(
  overlays: ExactAudioOverlay[],
  durationSeconds: number,
) {
  await withExactAudioTemporaryInputs(overlays, durationSeconds, async (inputs) => {
    const args = ["-nostdin", "-hide_banner", "-loglevel", "error"];
    for (const input of inputs) args.push("-i", input.filename);
    args.push(
      "-filter_complex_threads",
      "1",
      "-filter_complex",
      exactAudioFilterGraph(inputs, durationSeconds, 0),
      "-map",
      "[aout]",
      "-f",
      "null",
      "-",
    );
    try {
      await execFileAsync("ffmpeg", args, {
        timeout: Math.max(30_000, durationSeconds * 4_000),
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (error) {
      throw exactAudioFfmpegError(
        error,
        "The selected exact audio could not be decoded and mixed",
      );
    }
  });
}

export async function mixExactAudioIntoSeedanceVideo(
  videoBytes: Buffer,
  overlays: ExactAudioOverlay[],
  durationSeconds: number,
) {
  if (!Buffer.isBuffer(videoBytes) || !videoBytes.byteLength) {
    throw new HttpError("Seedance returned an empty video for exact audio mixing.", 502);
  }
  if (videoBytes.byteLength > MAX_SEEDANCE_VIDEO_BYTES) {
    throw new HttpError("Seedance returned a video larger than 128 MB.", 502);
  }
  return withExactAudioTemporaryInputs(
    overlays,
    durationSeconds,
    async (inputs, directory) => {
      const inputVideo = path.join(directory, "seedance-input.mp4");
      const outputVideo = path.join(directory, "show-maker-exact-audio.mp4");
      await writeFile(inputVideo, videoBytes, { mode: 0o600 });
      const includeSourceBed = await mediaFileHasAudioStream(inputVideo);
      const args = [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        inputVideo,
      ];
      for (const input of inputs) args.push("-i", input.filename);
      args.push(
        "-filter_complex_threads",
        "1",
        "-filter_complex",
        exactAudioFilterGraph(inputs, durationSeconds, 1, includeSourceBed),
        "-map",
        "0:v:0",
        "-map",
        "[aout]",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-profile:a",
        "aac_low",
        "-b:a",
        "192k",
        "-ar",
        String(EXACT_AUDIO_SAMPLE_RATE),
        "-ac",
        "2",
        "-threads:a",
        "1",
        "-t",
        String(durationSeconds),
        "-sn",
        "-dn",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-movflags",
        "+faststart",
        outputVideo,
      );
      try {
        await execFileAsync("ffmpeg", args, {
          timeout: Math.max(60_000, durationSeconds * 8_000),
          maxBuffer: 4 * 1024 * 1024,
        });
      } catch (error) {
        throw exactAudioFfmpegError(
          error,
          "The exact recordings could not be added to the Seedance video",
        );
      }
      const mixed = await readFile(outputVideo);
      if (!mixed.byteLength || mixed.byteLength > MAX_MIXED_SEEDANCE_VIDEO_BYTES) {
        throw new HttpError(
          "The exact-audio video is empty or exceeds Show Maker's 160 MB limit.",
          502,
        );
      }
      const probe = await probeTimedMedia(mixed, "video/mp4");
      const videoStream = probe.streams?.find((stream) => stream.codec_type === "video");
      const hasAudio = probe.streams?.some((stream) => stream.codec_type === "audio");
      const mixedDuration = parseFiniteNumber(probe.format?.duration);
      const mixedVideoDuration = parseFiniteNumber(videoStream?.duration);
      if (
        !videoStream ||
        !hasAudio ||
        mixedDuration === undefined ||
        mixedVideoDuration === undefined ||
        Math.abs(mixedDuration - durationSeconds) > 0.15 ||
        Math.abs(mixedVideoDuration - durationSeconds) > 0.15
      ) {
        throw new HttpError(
          "The exact-audio video failed its final media verification.",
          502,
        );
      }
      return mixed;
    },
  );
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

function assertLocalRequest(request: IncomingMessage) {
  const origin = request.headers.origin;
  if (!origin) return;
  let hostname: string;
  try {
    hostname = new URL(origin).hostname;
  } catch {
    throw new HttpError("Invalid request origin.", 403);
  }
  if (!["127.0.0.1", "localhost", "tauri.localhost"].includes(hostname)) {
    throw new HttpError("Provider bridge only accepts local app requests.", 403);
  }
}

function assertAuthorizedMutation(request: IncomingMessage, bridgeToken: string) {
  const origin = request.headers.origin;
  if (!origin) throw new HttpError("Provider mutations require an app origin.", 403);
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw new HttpError("Invalid request origin.", 403);
  }
  const allowed = new Set([
    "http://127.0.0.1:1420",
    "http://localhost:1420",
  ]);
  if (!allowed.has(parsedOrigin.origin)) {
    throw new HttpError("Provider mutation origin is not allowed.", 403);
  }
  if (request.headers["x-show-maker-provider-token"] !== bridgeToken) {
    throw new HttpError("Provider bridge authorization failed.", 401);
  }
}

function normalizeOptionCount(value?: number) {
  if (value === undefined) return 3;
  if (!Number.isInteger(value) || value < 1 || value > 3) {
    throw new HttpError("optionCount must be between 1 and 3.");
  }
  return value;
}

function totalOptionCount(request: GenerationRequest) {
  return normalizeOptionCount(request.totalOptionCount ?? request.optionCount);
}

function optionPosition(
  request: GenerationRequest,
  optionIndex: number,
  label: string,
) {
  const total = totalOptionCount(request);
  return total === 1
    ? `${label} 1`
    : `${label} ${optionIndex + 1} of ${total}`;
}

function normalizeOptionIndex(value?: number) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0 || value > 2) {
    throw new HttpError("optionIndex must be between 0 and 2.");
  }
  return value;
}

function requirePrompt(value: string, minimum = 1) {
  const prompt = value.trim();
  if (prompt.length < minimum) {
    throw new HttpError(
      minimum > 1
        ? `This provider needs at least ${minimum} characters of description.`
        : "Write a prompt before generating.",
    );
  }
  return prompt;
}

export function safeApiMessage(body: string, fallback: string) {
  try {
    const parsed = JSON.parse(body) as {
      detail?: unknown;
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    const detailMessage =
      parsed.detail && typeof parsed.detail === "object" && "message" in parsed.detail
        ? (parsed.detail as { message?: unknown }).message
        : parsed.detail;
    const errorMessage =
      parsed.error && typeof parsed.error === "object"
        ? parsed.error.message
        : parsed.error;
    const candidate = errorMessage ?? detailMessage ?? parsed.message;
    if (typeof candidate === "string" && candidate.trim()) return candidate.slice(0, 500);
  } catch {
    // Upstream HTML and malformed responses intentionally fall back to a stable message.
  }
  return fallback;
}

async function assertUpstream(response: Response, provider: string) {
  if (response.ok) return;
  const requestId = response.headers.get("x-request-id") ?? response.headers.get("request-id");
  const body = await response.text();
  const detail = safeApiMessage(body, `${provider} could not complete the request.`);
  throw new HttpError(
    `${detail}${requestId ? ` (request ${requestId})` : ""}`,
    response.status >= 500 ? 502 : response.status,
  );
}

function imageSize(canvas?: GenerationRequest["canvas"]) {
  const ratio = canvas && canvas.height > 0 ? canvas.width / canvas.height : 16 / 9;
  if (ratio > 1.18) return "1536x1024";
  if (ratio < 0.85) return "1024x1536";
  return "1024x1024";
}

type SeedanceAspectRatio = "1:1" | "21:9" | "4:3" | "3:4" | "16:9" | "9:16";
type SeedanceResolution = "720p" | "1080p" | "1080p-plus";

export interface SeedanceVideoPayload {
  mode: "text-to-video" | "media-to-video";
  channel: "standard" | "real";
  prompt: string;
  media_urls?: string[];
  aspect_ratio: SeedanceAspectRatio;
  duration: string;
  resolution: SeedanceResolution;
  generate_audio: boolean;
}

export interface ResolvedStagingMedia {
  mediaKind: GenerationMediaKind;
  mediaUrl: string;
  durationSeconds?: number;
  sourceBytes?: Buffer;
  sourceMimeType?: string;
}

type StagedMediaResolver = (
  stagingId: string,
) => Promise<ResolvedStagingMedia | undefined>;

function normalizedReferenceField(value: unknown, label: string, maxLength: number) {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(`Every staged media reference needs a ${label}.`);
  }
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length > maxLength) {
    throw new HttpError(`Media reference ${label} must be ${maxLength} characters or fewer.`);
  }
  return normalized;
}

function compactNormalizedText(value: string, maxLength: number) {
  const normalized = value.trim().replace(/\s+/gu, " ");
  if (!normalized || maxLength <= 0) return undefined;
  if (normalized.length <= maxLength) return normalized;
  if (maxLength === 1) return "…";
  const prefix = normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd();
  const lastSpace = prefix.lastIndexOf(" ");
  const boundary = lastSpace >= Math.floor(maxLength * 0.7)
    ? prefix.slice(0, lastSpace)
    : prefix;
  return `${boundary.trimEnd()}…`;
}

function normalizedExactAudioCues(
  reference: GenerationMediaReference,
  mediaKind: GenerationMediaKind,
  sceneDurationSeconds?: number,
) {
  if (reference.preserveExactAudio !== true) return undefined;
  if (mediaKind !== "audio") {
    throw new HttpError("Only audio references can be preserved in the exact scene mix.");
  }
  if (
    !Number.isInteger(sceneDurationSeconds) ||
    (sceneDurationSeconds as number) < 4 ||
    (sceneDurationSeconds as number) > 30
  ) {
    throw new HttpError(
      "Exact audio references require a whole-second scene duration from 4 to 30 seconds.",
    );
  }
  const rawCueValue = reference.cueStartSeconds as unknown;
  const rawCues = Array.isArray(rawCueValue)
    ? rawCueValue
    : typeof rawCueValue === "number"
      ? [rawCueValue]
      : [];
  if (!rawCues.length || rawCues.length > MAX_EXACT_AUDIO_CUES) {
    throw new HttpError(
      `Exact audio references need between 1 and ${MAX_EXACT_AUDIO_CUES} cue times.`,
    );
  }
  const cues = rawCues.map((value) => {
    if (
      !Number.isFinite(value) ||
      value < 0 ||
      value >= (sceneDurationSeconds as number)
    ) {
      throw new HttpError(
        "Exact audio cue starts must be at or after 0 and before the end of the scene.",
      );
    }
    const rounded = Math.round(value * 1000) / 1000;
    if (rounded >= (sceneDurationSeconds as number)) {
      throw new HttpError(
        "Exact audio cue starts must remain before the end of the scene after millisecond normalization.",
      );
    }
    return rounded;
  });
  return [...new Set(cues)].sort((left, right) => left - right);
}

function assertHttpsMediaUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError("Reference staging returned an invalid media URL.", 500);
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new HttpError("Reference staging must provide credential-free HTTPS media URLs.", 500);
  }
  return url.href;
}

export function validateSeedanceMediaReferences(
  references: GenerationMediaReference[] | undefined,
) {
  const resolved = references ?? [];
  const counts: Record<GenerationMediaKind, number> = { image: 0, audio: 0, video: 0 };
  let timedDurationSeconds = 0;
  for (const reference of resolved) {
    const kind = parseGenerationMediaKind(reference.mediaKind);
    counts[kind] += 1;
    if (counts[kind] > SEEDANCE_REFERENCE_LIMITS[kind].count) {
      throw new HttpError(
        `Seedance 2.5 accepts at most ${SEEDANCE_REFERENCE_LIMITS[kind].count} ${kind} references per scene.`,
      );
    }
    if (!reference.mediaUrl) {
      throw new HttpError(
        `Reference ${reference.name || reference.stagingId || "media"} has not been staged for Seedance.`,
      );
    }
    assertHttpsMediaUrl(reference.mediaUrl);
    if (kind !== "image") {
      if (
        !Number.isFinite(reference.durationSeconds) ||
        (reference.durationSeconds as number) < MIN_REFERENCE_DURATION_SECONDS ||
        (reference.durationSeconds as number) > MAX_REFERENCE_DURATION_SECONDS
      ) {
        throw new HttpError(`Reference ${reference.name} has invalid duration metadata.`);
      }
      timedDurationSeconds += reference.durationSeconds as number;
    }
  }
  if (timedDurationSeconds > MAX_COMBINED_TIMED_REFERENCE_SECONDS) {
    throw new HttpError(
      "Seedance 2.5 video and audio references may be at most 30 seconds long in total.",
    );
  }
  return resolved;
}

export async function hydrateGenerationMediaReferences(
  references: GenerationMediaReference[] | undefined,
  resolveStagedMedia: StagedMediaResolver,
  sceneDurationSeconds?: number,
) {
  if (!references?.length) return [];
  const hydrated: GenerationMediaReference[] = [];
  for (const rawReference of references) {
    const stagingId = normalizedReferenceField(rawReference.stagingId, "staging ID", 128);
    if (!/^[a-zA-Z0-9_-]+$/.test(stagingId)) {
      throw new HttpError("A media reference has an invalid staging ID.");
    }
    const requestedKind = parseGenerationMediaKind(rawReference.mediaKind);
    const staged = await resolveStagedMedia(stagingId);
    if (!staged) {
      throw new HttpError(
        `Staged reference ${rawReference.name || stagingId} is missing or has expired. Upload it again.`,
      );
    }
    if (staged.mediaKind !== requestedKind) {
      throw new HttpError(`Reference ${rawReference.name || stagingId} has the wrong media type.`);
    }
    const cueStartSeconds = normalizedExactAudioCues(
      rawReference,
      requestedKind,
      sceneDurationSeconds,
    );
    if (cueStartSeconds && (!staged.sourceBytes?.byteLength || !staged.sourceMimeType)) {
      throw new HttpError(
        `Reference ${rawReference.name || stagingId} no longer has its original audio bytes. Upload it again.`,
        500,
      );
    }
    const description = typeof rawReference.description === "string"
      ? compactNormalizedText(
          rawReference.description,
          MAX_MEDIA_REFERENCE_DESCRIPTION_LENGTH,
        )
      : undefined;
    hydrated.push({
      stagingId,
      name: normalizedReferenceField(rawReference.name, "name", 200),
      mediaKind: requestedKind,
      role: normalizedReferenceField(rawReference.role, "role", 100),
      description: description || undefined,
      mediaUrl: assertHttpsMediaUrl(staged.mediaUrl),
      durationSeconds: staged.durationSeconds,
      preserveExactAudio: cueStartSeconds ? true : undefined,
      cueStartSeconds,
      sourceBytes: cueStartSeconds ? staged.sourceBytes : undefined,
      sourceMimeType: cueStartSeconds ? staged.sourceMimeType : undefined,
    });
  }
  const exactCueCount = hydrated.reduce(
    (total, reference) => total + (reference.cueStartSeconds?.length ?? 0),
    0,
  );
  if (exactCueCount > MAX_EXACT_AUDIO_CUES) {
    throw new HttpError(
      `A scene can contain at most ${MAX_EXACT_AUDIO_CUES} exact audio cues.`,
    );
  }
  return validateSeedanceMediaReferences(hydrated);
}

function referenceRoleRule(reference: GenerationMediaReference) {
  const role = reference.role.toLowerCase().replace(/[_-]+/g, " ");
  if (role.includes("dialogue")) {
    if (role.includes("verbatim")) {
      return ["verbatim-dialogue", "use this supplied recording itself unchanged as final dialogue; preserve waveform, voice, words, timing, pitch, and cadence; animate exact lip-sync; never resynthesize or replace"] as const;
    }
    return reference.preserveExactAudio === true
      ? ["locked-dialogue", "use exact speaker, words, performance, and timing; lip-sync to the recording; never replace or paraphrase"] as const
      : ["dialogue", "match the named speaker, words, emotion, cadence, and timing"] as const;
  }
  if (role.includes("music")) {
    return reference.preserveExactAudio === true
      ? ["locked-music", "align scene rhythm to this exact post-production cue; do not replace it"] as const
      : ["music", "match rhythm, instrumentation, mood, and structure"] as const;
  }
  if (role.includes("sound effect")) {
    return reference.preserveExactAudio === true
      ? ["locked-sfx", "synchronize the visible cause and reaction to this exact post-production cue"] as const
      : ["sfx", "match sonic identity and synchronize the visible cause and reaction"] as const;
  }
  if (role.includes("voice")) {
    return ["voice", "match only the named speaker's voice/timbre; ignore recorded words and timing"] as const;
  }
  if (role.includes("character") || role.includes("identity")) {
    return ["character", "preserve face, body, costume, and defining identity"] as const;
  }
  if (role.includes("location") || role.includes("setting")) {
    return ["location", "preserve architecture, layout, materials, lighting logic, and landmarks"] as const;
  }
  if (role.includes("object") || role.includes("prop")) {
    return ["object", "preserve design, proportions, materials, and recognizable details"] as const;
  }
  if (role.includes("style")) {
    return ["style", "match visual language while preserving the scene brief's content"] as const;
  }
  if (role.includes("storyboard")) {
    return ["storyboard", "use as its numbered beat's opening frame; preserve composition, subjects, setting, and continuity, then animate that timeline beat"] as const;
  }
  if (role.includes("sound") || role.includes("audio") || role.includes("music")) {
    return ["audio", "preserve requested sonic identity, rhythm, texture, and performance cues"] as const;
  }
  if (role.includes("motion") || role.includes("scene") || role.includes("video")) {
    return ["motion", "preserve relevant subject design, movement, staging, and timing"] as const;
  }
  return [role || "reference", "preserve every relevant continuity detail for its stated role"] as const;
}

function referenceRoleInstruction(reference: GenerationMediaReference) {
  const role = reference.role.toLowerCase().replace(/[_-]+/g, " ");
  if (role.includes("dialogue")) {
    if (role.includes("verbatim")) {
      return "Use this supplied recording itself unchanged as the final scene dialogue: preserve its exact waveform, voice, words, timing, pitch, cadence, and delivery; animate the named speaker's mouth to it exactly; never resynthesize, paraphrase, translate, time-stretch, or replace it.";
    }
    return reference.preserveExactAudio === true
      ? "Treat it as a verbatim locked dialogue performance: animate the named speaker's mouth, expression, and timing to this exact recording; never paraphrase, translate, recast, merge, or invent words."
      : "Treat it as dialogue performance guidance: synthesize intelligible speech in the requested language while matching the named speaker, wording, emotion, cadence, and timing as closely as possible.";
  }
  if (role.includes("music")) {
    return reference.preserveExactAudio === true
      ? "Treat it as the exact music cue for post-production: align the scene's rhythm to it without composing a replacement."
      : "Treat it as generative music guidance: follow its rhythm, instrumentation, mood, and structure while creating the scene soundtrack.";
  }
  if (role.includes("sound effect")) {
    return reference.preserveExactAudio === true
      ? "Treat it as the exact sound-effect cue for post-production: synchronize the visible cause and reaction to its timing."
      : "Treat it as generative sound-effect guidance: match its sonic identity and synchronize the visible cause and reaction.";
  }
  if (role.includes("voice")) {
    return "Treat it only as voice and timbre guidance for the named character; do not use its audition wording as scene dialogue.";
  }
  if (role.includes("character") || role.includes("identity")) {
    return "Treat it as an identity reference: preserve the character's face, body, costume, and defining visual traits.";
  }
  if (role.includes("location") || role.includes("setting")) {
    return "Treat it as a location reference: preserve the architecture, layout, materials, lighting logic, and defining landmarks.";
  }
  if (role.includes("object") || role.includes("prop")) {
    return "Treat it as an object reference: preserve the object's exact design, proportions, materials, and recognizable details.";
  }
  if (role.includes("style")) {
    return "Treat it as a style reference: match its visual language while preserving the scene brief's content.";
  }
  if (role.includes("storyboard")) {
    return "Treat it as the opening frame for the corresponding numbered storyboard beat: match its composition, subjects, setting, and continuity at that beat's start, then animate the timed action in the matching timeline entry.";
  }
  if (role.includes("sound") || role.includes("audio") || role.includes("music")) {
    return "Treat it as an audio reference: preserve its requested sonic identity, rhythm, texture, or performance cues.";
  }
  if (role.includes("motion") || role.includes("scene") || role.includes("video")) {
    return "Treat it as a motion and continuity reference: preserve the relevant subject design, movement, staging, and temporal cues.";
  }
  return `Use it as the scene's ${role} reference and preserve all relevant continuity details.`;
}

export function composeSeedanceMediaReferenceInstructions(
  references: GenerationMediaReference[] | undefined,
  descriptionBudget = Number.POSITIVE_INFINITY,
  profile: "full" | "compact" = "full",
) {
  const resolved = validateSeedanceMediaReferences(references);
  if (!resolved.length) return undefined;
  const indexes: Record<GenerationMediaKind, number> = { image: 0, audio: 0, video: 0 };
  const descriptionPrefix = " Note: ";
  let remainingDescriptionBudget = Number.isFinite(descriptionBudget)
    ? Math.max(0, Math.floor(descriptionBudget))
    : Number.POSITIVE_INFINITY;
  let remainingDescriptions = resolved.filter(
    (reference) => Boolean(reference.description?.trim()),
  ).length;
  const roleRules = new Map<string, string>();
  const lines = resolved.map((reference, mediaUrlIndex) => {
    const kind = reference.mediaKind;
    indexes[kind] += 1;
    const label = `${kind[0]?.toUpperCase()}${kind.slice(1)} ${indexes[kind]}`;
    const [roleTag, roleRule] = referenceRoleRule(reference);
    if (profile === "compact") roleRules.set(roleTag, roleRule);
    const rawDescription = reference.description?.trim();
    let description = "";
    if (rawDescription) {
      const allottedExtra = Number.isFinite(remainingDescriptionBudget)
        ? Math.floor(remainingDescriptionBudget / Math.max(1, remainingDescriptions))
        : descriptionPrefix.length + MAX_MEDIA_REFERENCE_DESCRIPTION_LENGTH;
      const textBudget = Math.min(
        MAX_MEDIA_REFERENCE_DESCRIPTION_LENGTH,
        Math.max(0, allottedExtra - descriptionPrefix.length),
      );
      const compacted = compactNormalizedText(rawDescription, textBudget);
      if (compacted) {
        description = `${descriptionPrefix}${compacted}`;
        if (Number.isFinite(remainingDescriptionBudget)) {
          remainingDescriptionBudget -= description.length;
        }
      }
      remainingDescriptions -= 1;
    }
    const exactCueStarts = reference.preserveExactAudio === true
      ? (reference.cueStartSeconds ?? []).filter((seconds) => Number.isFinite(seconds))
      : [];
    const exactCueInstruction = exactCueStarts.length
      ? profile === "compact"
        ? ` Cue${exactCueStarts.length === 1 ? "" : "s"}: ${exactCueStarts
            .map((seconds) => `${seconds.toFixed(3)}s`)
            .join(", ")}.`
        : ` Exact scene cue start${exactCueStarts.length === 1 ? "" : "s"}: ${exactCueStarts
            .map((seconds) => `${seconds.toFixed(3)}s`)
            .join(", ")}. Begin the corresponding visible action and lip-sync precisely at ${exactCueStarts.length === 1 ? "this time" : "these times"}.`
      : "";
    if (profile === "full") {
      return `${label} (media_urls item ${mediaUrlIndex + 1}, “${reference.name}”): ${referenceRoleInstruction(reference)}${exactCueInstruction}${description}`;
    }
    const name = compactNormalizedText(reference.name, 120) ?? reference.name;
    return `${label} = media_urls[${mediaUrlIndex}] “${name}” [${roleTag}].${exactCueInstruction}${description}`;
  });
  if (profile === "full") {
    return [
      "Seedance media references, listed in the exact same order as media_urls:",
      ...lines,
      "Use every listed reference for its stated role. Do not substitute a merely similar character, location, object, sound, or shot.",
    ].join("\n");
  }
  return [
    "Media manifest (exact media_urls order):",
    ...lines,
    "Role rules:",
    ...Array.from(roleRules, ([tag, rule]) => `[${tag}] ${rule}.`),
    "Use every reference; never substitute a merely similar identity, place, object, sound, or shot.",
  ].join("\n");
}

interface SeedanceTask {
  id?: string;
  status?: "processing" | "completed" | "failed" | string;
  model?: string;
  output?: {
    video_url?: string;
    last_frame_url?: string;
    seed?: number | null;
  } | null;
  error?: { code?: string; message?: string } | string | null;
}

const seedanceAspectRatios: Array<{ value: SeedanceAspectRatio; ratio: number }> = [
  { value: "1:1", ratio: 1 },
  { value: "21:9", ratio: 21 / 9 },
  { value: "4:3", ratio: 4 / 3 },
  { value: "3:4", ratio: 3 / 4 },
  { value: "16:9", ratio: 16 / 9 },
  { value: "9:16", ratio: 9 / 16 },
];

export function seedanceAspectRatio(
  canvas?: GenerationRequest["canvas"],
): SeedanceAspectRatio {
  if (
    !canvas ||
    !Number.isFinite(canvas.width) ||
    !Number.isFinite(canvas.height) ||
    canvas.width <= 0 ||
    canvas.height <= 0
  ) {
    return "16:9";
  }
  const ratio = canvas.width / canvas.height;
  return seedanceAspectRatios.reduce((closest, candidate) =>
    Math.abs(Math.log(ratio / candidate.ratio)) <
    Math.abs(Math.log(ratio / closest.ratio))
      ? candidate
      : closest,
  ).value;
}

export function seedanceResolution(
  canvas?: GenerationRequest["canvas"],
): SeedanceResolution {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) return "720p";
  const shortEdge = Math.min(canvas.width, canvas.height);
  if (shortEdge >= 1_400) return "1080p-plus";
  if (shortEdge >= 1_000) return "1080p";
  return "720p";
}

function seedanceDuration(durationSeconds?: number) {
  const duration = durationSeconds ?? 5;
  if (!Number.isInteger(duration) || duration < 4 || duration > 30) {
    throw new HttpError(
      "Seedance 2.5 supports whole-second scene durations from 4 to 30 seconds.",
    );
  }
  return String(duration);
}

function seedanceReferenceChannel(
  value?: GenerationRequest["seedanceChannel"],
): SeedanceVideoPayload["channel"] {
  if (value === undefined || value === "standard") return "standard";
  if (value === "real") return "real";
  throw new HttpError("Seedance reference channel must be standard or real.");
}

const sceneExplorationBriefs = [
  "Grounded coverage: favor clear geography, motivated camera movement, and restrained production-ready staging.",
  "Dynamic coverage: use a visibly different camera path, blocking pattern, and visual rhythm wherever the brief leaves those choices open.",
  "Bold coverage: pursue the most cinematic credible staging allowed by the brief, with a distinct composition and progression of action.",
] as const;

interface NormalizedNativeDialogueCue {
  speaker: string;
  text: string;
  direction?: string;
  referenceName?: string;
  startSeconds: number;
  endSeconds: number;
}

function compactNativeDialogueField(
  value: unknown,
  label: string,
  maxLength: number,
) {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(`Every native dialogue cue needs ${label}.`);
  }
  const normalized = value.trim().replace(/\s+/gu, " ");
  if (normalized.length > maxLength) {
    throw new HttpError(`A native dialogue cue ${label} is too long.`);
  }
  return normalized;
}

function normalizedNativeDialogueCues(
  request: GenerationRequest,
): NormalizedNativeDialogueCue[] {
  if (request.audioMode !== "native" || request.nativeDialogue === undefined) {
    return [];
  }
  if (!Array.isArray(request.nativeDialogue) || request.nativeDialogue.length > 32) {
    throw new HttpError("A scene can contain at most 32 native dialogue cues.");
  }
  const sceneDuration = request.durationSeconds ?? 0;
  const cues = request.nativeDialogue.map((rawCue) => {
    const startSeconds = Number(rawCue?.startSeconds);
    const endSeconds = Number(rawCue?.endSeconds);
    if (
      !Number.isFinite(startSeconds) ||
      !Number.isFinite(endSeconds) ||
      startSeconds < 0 ||
      endSeconds <= startSeconds ||
      endSeconds > sceneDuration + 0.001
    ) {
      throw new HttpError(
        "Every native dialogue cue must have a valid time range inside the scene.",
      );
    }
    const direction = typeof rawCue?.direction === "string" && rawCue.direction.trim()
      ? compactNativeDialogueField(rawCue.direction, "direction", 400)
      : undefined;
    const referenceName = typeof rawCue?.referenceName === "string" && rawCue.referenceName.trim()
      ? compactNativeDialogueField(rawCue.referenceName, "reference name", 200)
      : undefined;
    const roundedStart = Math.round(startSeconds * 1000) / 1000;
    const roundedEnd = Math.round(endSeconds * 1000) / 1000;
    if (roundedEnd <= roundedStart || roundedEnd > sceneDuration) {
      throw new HttpError(
        "Every native dialogue cue must remain a valid scene interval after millisecond rounding.",
      );
    }
    return {
      speaker: compactNativeDialogueField(rawCue?.speaker, "a speaker", 120),
      text: compactNativeDialogueField(rawCue?.text, "spoken text", 700),
      ...(direction ? { direction } : {}),
      ...(referenceName ? { referenceName } : {}),
      startSeconds: roundedStart,
      endSeconds: roundedEnd,
    };
  }).sort((left, right) => left.startSeconds - right.startSeconds);
  cues.forEach((cue, index) => {
    const previous = cues[index - 1];
    if (previous && cue.startSeconds < previous.endSeconds) {
      throw new HttpError(
        "Native dialogue cues cannot overlap; give each speaker a distinct time window.",
      );
    }
  });
  return cues;
}

function seedanceDialogueSyntax(value: string) {
  return value.replace(/[{}]/gu, (character) => character === "{" ? "(" : ")");
}

function composeNativeAudioPlan(
  request: GenerationRequest,
  language: string,
  profile: "full" | "compact" = "full",
) {
  if (request.audioMode !== "native") return undefined;
  const cues = normalizedNativeDialogueCues(request);
  const lines = cues.map((cue) => {
    const dialogueReferenceName = cue.referenceName ?? `${cue.speaker} native voice anchor`;
    const dialogueReferenceIndex = request.mediaReferences?.findIndex((reference) =>
      reference.name === dialogueReferenceName &&
      (
        cue.referenceName
          ? reference.role.toLowerCase().replace(/[_-]+/g, " ").includes("dialogue")
          : reference.role.toLowerCase().replace(/[_-]+/g, " ").includes("voice")
      )
    ) ?? -1;
    const dialogueReference = dialogueReferenceIndex >= 0
      ? request.mediaReferences?.[dialogueReferenceIndex]
      : undefined;
    const direction = cue.direction
      ? ` Delivery: ${seedanceDialogueSyntax(cue.direction)}.`
      : "";
    const referenceDirection = dialogueReference
      ? cue.referenceName
        ? profile === "compact"
          ? ` Audio: media_urls[${dialogueReferenceIndex}] “${compactNormalizedText(dialogueReference.name, 120) ?? dialogueReference.name}”; use this recording itself unchanged as final dialogue and lip-sync exactly to it—never resynthesize or replace it.`
          : ` Use the supplied dialogue recording named “${dialogueReference.name}” itself, unchanged, as the final scene audio for this line. Preserve its exact waveform, voice, words, timing, pitch, cadence, and delivery; begin it at ${cue.startSeconds.toFixed(3)}s, animate the named speaker's mouth to it exactly, and never resynthesize, paraphrase, translate, time-stretch, or replace it.`
        : profile === "compact"
          ? ` Voice: media_urls[${dialogueReferenceIndex}] “${compactNormalizedText(dialogueReference.name, 120) ?? dialogueReference.name}” (timbre only; ignore its words/timing).`
          : ` Use the supplied voice-timbre reference named “${dialogueReference.name}” only for this speaker's vocal identity; ignore its recorded words and timing.`
      : "";
    const line = `${cue.startSeconds.toFixed(3)}-${cue.endSeconds.toFixed(3)}s — ONLY ${cue.speaker} speaks in ${language}: {${seedanceDialogueSyntax(cue.text)}}.${direction}${referenceDirection}`;
    return profile === "compact"
      ? line
      : `${line} Every other character is silent with a closed, still mouth; show natural lip movement only on the named speaker.`;
  });
  const usesVerbatimDialogue = cues.some((cue) =>
    Boolean(cue.referenceName) &&
    request.mediaReferences?.some((reference) =>
      reference.name === cue.referenceName &&
      reference.role.toLowerCase().replace(/[_-]+/g, " ").includes("dialogue")
    )
  );
  if (profile === "full") {
    return [
      usesVerbatimDialogue
        ? "Native soundtrack plan — generate picture, mouth motion, ambience, foley, and physical sound effects jointly in one pass; play the supplied dialogue recordings themselves instead of synthesizing replacement speech."
        : "Native soundtrack plan — generate picture, speech, mouth motion, ambience, foley, and physical sound effects jointly in one pass.",
      request.languageCode === "he"
        ? "כל הדיאלוג חייב להיאמר בעברית ישראלית טבעית וברורה, בדיוק במילים שבין הסוגריים המסולסלים. אין לתרגם, לנסח מחדש, להוסיף או להמציא מילים."
        : "All dialogue must be natural, intelligible English using exactly the words inside braces. Do not translate, paraphrase, add, or invent words.",
      lines.length
        ? `Authoritative timed dialogue script:\n${lines.join("\n")}`
        : "There is no authorized dialogue script. Do not invent speech, singing, muttering, or pseudo-language.",
      "Native soundtrack: render every audible event requested in the scene brief or storyboard as a clear, synchronized diegetic effect <like this>, together with continuous room tone, environmental ambience, and action-appropriate foley. Keep effects and ambience audible under speech; dialogue must not erase them.",
    ].join("\n");
  }
  return [
    usesVerbatimDialogue
      ? "Native audio: generate picture, mouth motion, ambience, foley, and physical sound effects; play supplied dialogue recordings unchanged instead of synthesizing speech."
      : "Native audio: generate speech, mouth motion, ambience, foley, and physical sound effects jointly with picture.",
    request.languageCode === "he"
      ? "כל הדיאלוג חייב להיאמר בעברית ישראלית טבעית וברורה, בדיוק במילים שבין הסוגריים המסולסלים. אין לתרגם, לנסח מחדש, להוסיף או להמציא מילים."
      : "All dialogue must be natural, intelligible English using exactly the words inside braces. Do not translate, paraphrase, add, or invent words.",
    lines.length
      ? `Timed dialogue — exact words:\n${lines.join("\n")}\nDuring each interval, every character except the named speaker is silent with a closed, still mouth; lip-sync only the named speaker.`
      : "There is no authorized dialogue script. Do not invent speech, singing, muttering, or pseudo-language.",
    "Render every audible event in the scene/storyboard as a clear synchronized diegetic effect <like this>, with room tone, ambience, and action foley audible under speech.",
  ].join("\n");
}

export function composeSeedancePrompt(
  request: GenerationRequest,
  optionIndex: number,
) {
  const style = request.stylePrompt?.trim();
  const references = request.referenceText?.filter((value) => value.trim());
  const hasExactAudioReferences = request.mediaReferences?.some(
    (reference) => reference.preserveExactAudio === true,
  ) ?? false;
  const exactAudioMode = request.audioMode === "exact" || hasExactAudioReferences;
  const language = request.languageCode === "he" ? "Hebrew (Israel)" : "English";
  const assemblePrompt = (
    mediaReferenceInstructions: string | undefined,
    profile: "full" | "compact",
  ) =>
    [
      mediaReferenceInstructions,
      "Create one continuous, polished television scene clip.",
      `Scene and director brief:\n${requirePrompt(request.prompt, 3)}`,
      style ? `Shared show style:\n${style}` : undefined,
      references?.length
        ? `Project references and continuity notes:\n${references.join("\n\n")}`
        : undefined,
      exactAudioMode
        ? hasExactAudioReferences
          ? "Exact dialogue with native effects: generate a synchronized NON-VOCAL sound bed containing room tone, environmental ambience, action foley, and every requested diegetic <sound effect>. Do not synthesize, speak, sing, whisper, mutter, chant, or include any human voice or pseudo-language in the output soundtrack. Use each supplied exact dialogue recording only to drive the named speaker's mouth, face, breath, and performance timing; Show Maker will mix those original recordings into the generated effects bed afterward."
          : "Exact dialogue with native effects: generate synchronized room tone, environmental ambience, action foley, and every requested diegetic <sound effect>, but no synthesized speech, singing, whispering, muttering, chanting, human vocalization, or pseudo-language. Show Maker will add dialogue separately."
        : undefined,
      composeNativeAudioPlan(request, language, profile),
      exactAudioMode
        ? `Exact lip-sync language: ${language}. For each dialogue recording, keep every mouth closed and still before its cue; start the named speaker's first mouth movement exactly at the listed cue time; follow that recording's phoneme rhythm, syllables, pauses, cadence, and duration frame by frame; close the mouth when the recording ends; every non-speaker remains closed and still. Never put replacement speech in the output audio track.`
        : `Spoken language: ${language}. Any requested dialogue must be intelligible, natural ${language}; preserve supplied wording and do not invent pseudo-language.`,
      `${optionPosition(request, optionIndex, "Generation option")}:\n${sceneExplorationBriefs[optionIndex] ?? sceneExplorationBriefs[0]}`,
      "Honor every explicit story, character, location, action, dialogue, style, and camera constraint. Vary only choices that the brief leaves unspecified.",
      exactAudioMode
        ? "Use stable faces, consistent character identity, natural motion, coherent anatomy, cinematic detail, precise mouth animation, and a clean non-vocal native effects bed. No deformation, duplicate characters, watermarks, logos, captions, or subtitles unless explicitly requested."
        : "Use stable faces, consistent character identity, natural motion, coherent anatomy, cinematic detail, and clean native audio. No deformation, duplicate characters, watermarks, logos, captions, or subtitles unless explicitly requested.",
      request.allowMusic === true ? undefined : NO_BACKGROUND_MUSIC_INSTRUCTION,
    ]
      .filter(Boolean)
      .join("\n\n");
  const promptForProfile = (profile: "full" | "compact") => {
    const promptWithoutDescriptions = assemblePrompt(
      composeSeedanceMediaReferenceInstructions(request.mediaReferences, 0, profile),
      profile,
    );
    if (promptWithoutDescriptions.length > MAX_SEEDANCE_PROMPT_LENGTH) {
      return undefined;
    }
    return assemblePrompt(
      composeSeedanceMediaReferenceInstructions(
        request.mediaReferences,
        MAX_SEEDANCE_PROMPT_LENGTH - promptWithoutDescriptions.length,
        profile,
      ),
      profile,
    );
  };
  const prompt = promptForProfile("full") ?? promptForProfile("compact");
  if (!prompt) {
    throw new HttpError(
      "The scene/storyboard and authoritative dialogue cannot fit Seedance 2.5's 10,000-character limit even after compacting internal instructions. Shorten the scene or beat prompts; no Seedance task was started.",
    );
  }
  if (prompt.includes("@")) {
    throw new HttpError(
      "Seedance scene prompts cannot contain unresolved @ references. Remove or reattach the highlighted reference and try again.",
    );
  }
  if (prompt.length > MAX_SEEDANCE_PROMPT_LENGTH) {
    throw new HttpError(
      "The scene prompt and its references exceed Seedance 2.5's 10,000-character limit.",
    );
  }
  return prompt;
}

export function buildSeedanceVideoPayload(
  request: GenerationRequest,
  optionIndex: number,
): SeedanceVideoPayload {
  const mediaReferences = validateSeedanceMediaReferences(request.mediaReferences);
  if (
    request.allowMusic !== true &&
    mediaReferences.some((reference) =>
      reference.role.toLowerCase().replace(/[_-]+/g, " ").includes("music")
    )
  ) {
    throw new HttpError(
      "This scene references music while Allow music is off. Enable Allow music or remove the music reference.",
    );
  }
  return {
    mode: mediaReferences.length ? "media-to-video" : "text-to-video",
    channel: seedanceReferenceChannel(request.seedanceChannel),
    prompt: composeSeedancePrompt(request, optionIndex),
    ...(mediaReferences.length
      ? { media_urls: mediaReferences.map((reference) => reference.mediaUrl as string) }
      : {}),
    aspect_ratio: seedanceAspectRatio(request.canvas),
    duration: seedanceDuration(request.durationSeconds),
    resolution: seedanceResolution(request.canvas),
    // Exact mode still asks Seedance for a non-vocal ambience/foley/SFX bed;
    // selected dialogue recordings are mixed into that bed after download.
    generate_audio: true,
  };
}

const visualDirections: Partial<Record<GeneratorPurpose, string>> = {
  "character-sheet":
    "Create a production-ready television character reference sheet with a clear full-body view, useful supporting angles, consistent facial identity, and costume details.",
  "outfit-image":
    "Create a production-ready outfit reference. Preserve the referenced character's face, body, age, and identity exactly while changing only the described wardrobe.",
  "location-image":
    "Create a cinematic location reference image suitable for maintaining continuity across television shots.",
  "location-variation-image":
    "Create the requested variation of the referenced location while preserving its architecture and spatial identity.",
  "object-image":
    "Create a clear production reference image of the described story object, showing its materials, form, scale, and distinctive details.",
  "object-variation-image":
    "Create the requested variation of the referenced object while preserving its recognizable identity and proportions.",
  "storyboard-image":
    "Create one cinematic storyboard opening frame for this timeline beat. Depict the precise instant at the beginning of the beat—before its described action unfolds—with production-ready composition, clear geography, and exact continuity for every referenced character, outfit, location, and object.",
};

const visualExplorationBriefs = [
  "Grounded anchor direction: make the most faithful, restrained interpretation of the brief with a clean, production-practical silhouette.",
  "Contrasting direction: explore a clearly different design language within the brief. Change at least three major unspecified design choices—not merely pose, crop, expression, or camera angle.",
  "Bold direction: pursue the most surprising credible interpretation allowed by the brief. Use a distinctly different silhouette, visual rhythm, materials, and accent palette while preserving every explicit constraint.",
] as const;

const fallbackCharacterConceptPool = [
  {
    title: "Weathered utilitarian veteran",
    visualBrief:
      "Every explicit user constraint is locked and overrides this fallback. If apparent age is unspecified, use an older-adult casting lane; otherwise preserve the specified age exactly. If demeanor is unspecified, use a weathered veteran presence; otherwise preserve the specified demeanor exactly. If body build is unspecified, use a compact sturdy build; otherwise preserve the specified build exactly. If body proportions are unspecified, use a low grounded silhouette; otherwise preserve the specified proportions exactly. If facial geometry is unspecified, use an angular lived-in face with a strong brow; otherwise preserve the specified face exactly. If hair is unspecified, use close-cropped textured hair; otherwise preserve the specified hair exactly. If costume construction is unspecified, use a worn modular command uniform with a broad utility jacket; otherwise preserve the specified wardrobe exactly. If color palette is unspecified, use charcoal, oxidized-steel, and restrained amber; otherwise preserve the specified colors exactly. If material is unspecified, use matte technical fabric and worn metal; otherwise preserve the specified materials exactly. On every remaining free axis, make this a distinct person rather than the same actor in another pose.",
  },
  {
    title: "Elegant technical prodigy",
    visualBrief:
      "Every explicit user constraint is locked and overrides this fallback. If apparent age is unspecified, use a young-adult casting lane; otherwise preserve the specified age exactly. If demeanor is unspecified, use an alert technical-prodigy presence; otherwise preserve the specified demeanor exactly. If body build is unspecified, use a lithe build; otherwise preserve the specified build exactly. If body proportions are unspecified, use a tall long-limbed silhouette; otherwise preserve the specified proportions exactly. If facial geometry is unspecified, use a soft oval face with fine features; otherwise preserve the specified face exactly. If hair is unspecified, use voluminous long curls; otherwise preserve the specified hair exactly. If costume construction is unspecified, use a sleek asymmetric command uniform with a fitted inner layer; otherwise preserve the specified wardrobe exactly. If color palette is unspecified, use ivory, cool blue, and vivid vermilion; otherwise preserve the specified colors exactly. If material is unspecified, use smooth ceramic-like panels and lightly reflective technical fabric; otherwise preserve the specified materials exactly. On every remaining free axis, make this a distinct person rather than the same actor in another pose.",
  },
  {
    title: "Imposing ceremonial tactician",
    visualBrief:
      "Every explicit user constraint is locked and overrides this fallback. If apparent age is unspecified, use a middle-aged casting lane; otherwise preserve the specified age exactly. If demeanor is unspecified, use an imposing ceremonial-tactician presence; otherwise preserve the specified demeanor exactly. If body build is unspecified, use a broad statuesque build; otherwise preserve the specified build exactly. If body proportions are unspecified, use a strong triangular silhouette; otherwise preserve the specified proportions exactly. If facial geometry is unspecified, use a geometric face with high cheek structure; otherwise preserve the specified face exactly. If hair is unspecified, use a shaved or sculptural treatment; otherwise preserve the specified hair exactly. If costume construction is unspecified, use a formal layered command costume with a high collar and offset mantle; otherwise preserve the specified wardrobe exactly. If color palette is unspecified, use deep aubergine, burnished brass, and black; otherwise preserve the specified colors exactly. If material is unspecified, use rich woven cloth and polished hard accents; otherwise preserve the specified materials exactly. On every remaining free axis, make this a distinct person rather than the same actor in another pose.",
  },
  {
    title: "Unassuming civic commander",
    visualBrief:
      "Every explicit user constraint is locked and overrides this fallback. If apparent age is unspecified, use an adult casting lane; otherwise preserve the specified age exactly. If demeanor is unspecified, use a calm, approachable civic-leader presence; otherwise preserve the specified demeanor exactly. If body build is unspecified, use a soft heavyset build; otherwise preserve the specified build exactly. If facial geometry is unspecified, use a broad round face with gentle features; otherwise preserve the specified face exactly. If hair is unspecified, use neat medium-length straight hair; otherwise preserve the specified hair exactly. If costume construction is unspecified, use a softly structured wrap-front command uniform; otherwise preserve the specified wardrobe exactly. If color palette is unspecified, use sea green, warm copper, and midnight blue; otherwise preserve the specified colors exactly. If material is unspecified, use technical knit, brushed wool, and understated enamel; otherwise preserve the specified materials exactly. On every remaining free axis, make this a distinct person rather than the same actor in another pose.",
  },
  {
    title: "Kinetic frontier pilot",
    visualBrief:
      "Every explicit user constraint is locked and overrides this fallback. If apparent age is unspecified, use a young-adult casting lane; otherwise preserve the specified age exactly. If demeanor is unspecified, use an energetic, improvisational frontier-pilot presence; otherwise preserve the specified demeanor exactly. If body build is unspecified, use an athletic spring-loaded build; otherwise preserve the specified build exactly. If facial geometry is unspecified, use a long expressive face; otherwise preserve the specified face exactly. If hair is unspecified, use shaved sides with a sculptural top; otherwise preserve the specified hair exactly. If costume construction is unspecified, use a cropped flight jacket over a visible safety harness; otherwise preserve the specified wardrobe exactly. If color palette is unspecified, use saffron, cobalt, and graphite; otherwise preserve the specified colors exactly. If material is unspecified, use ripstop fabric, molded composite, and rubberized trim; otherwise preserve the specified materials exactly. On every remaining free axis, make this a distinct person rather than the same actor in another pose.",
  },
  {
    title: "Severe minimalist strategist",
    visualBrief:
      "Every explicit user constraint is locked and overrides this fallback. If apparent age is unspecified, use an elderly casting lane; otherwise preserve the specified age exactly. If demeanor is unspecified, use a severe, analytical strategist presence; otherwise preserve the specified demeanor exactly. If body build is unspecified, use a tall lean build; otherwise preserve the specified build exactly. If facial geometry is unspecified, use a square planar face; otherwise preserve the specified face exactly. If hair is unspecified, use a completely bald head treatment; otherwise preserve the specified hair exactly. If costume construction is unspecified, use a long architectural command tunic with almost no ornament; otherwise preserve the specified wardrobe exactly. If color palette is unspecified, use chalk white, ink black, and a narrow electric-cyan accent; otherwise preserve the specified colors exactly. If material is unspecified, use bonded technical fabric and satin metal; otherwise preserve the specified materials exactly. On every remaining free axis, make this a distinct person rather than the same actor in another pose.",
  },
] as const;

const identityLockedCharacterConceptPool = [
  {
    title: "Identity-faithful baseline",
    visualBrief:
      "The supplied identity image and every explicit user fact are absolute constraints. Preserve the same person's face, facial geometry, apparent age, ancestry, skin tone, body build, proportions, hair, and recognizable silhouette exactly; do not recast or beautify them. Produce the clearest production-faithful interpretation of the brief. Change only a wardrobe, accessory, material, or presentation detail that is genuinely left unspecified.",
  },
  {
    title: "Identity-safe material study",
    visualBrief:
      "The supplied identity image and every explicit user fact are absolute constraints. Preserve the same person's face, facial geometry, apparent age, ancestry, skin tone, body build, proportions, hair, and recognizable silhouette exactly; do not invent a new person. Where the brief leaves freedom, explore a visibly different construction, layering, surface material, or accent treatment without changing identity or any specified wardrobe fact.",
  },
  {
    title: "Identity-safe presentation study",
    visualBrief:
      "The supplied identity image and every explicit user fact are absolute constraints. Preserve the same person's face, facial geometry, apparent age, ancestry, skin tone, body build, proportions, hair, and recognizable silhouette exactly. Use only free production-reference choices—supporting angle, stance, expression range, garment finish, or small continuity detail—to create a useful alternative while keeping the person and all specified design facts unchanged.",
  },
] as const;

export function fallbackCharacterConceptBriefs(optionCount = 3): string[] {
  const count = Math.min(3, Math.max(1, Math.floor(optionCount)));
  return fallbackCharacterConceptPool.slice(0, count).map((concept) => concept.visualBrief);
}

function fallbackCharacterConcepts(
  optionCount: number,
  identityLocked = false,
  explorationKey?: string,
): CharacterConcept[] {
  const count = Math.min(3, Math.max(1, Math.floor(optionCount)));
  const pool = identityLocked
    ? identityLockedCharacterConceptPool
    : fallbackCharacterConceptPool;
  const offset = !identityLocked && explorationKey
    ? Array.from(explorationKey).reduce(
        (hash, character) => (hash * 31 + character.charCodeAt(0)) >>> 0,
        0,
      ) % pool.length
    : 0;
  return Array.from({ length: count }, (_, index) => pool[(offset + index) % pool.length])
    .filter((concept): concept is (typeof pool)[number] => Boolean(concept))
    .map((concept) => ({
    ...concept,
    source: "fallback" as const,
  }));
}

const purposeVariationFocus: Partial<Record<GeneratorPurpose, string>> = {
  "character-sheet":
    "Every output in the batch must feel like a genuinely different casting/concept candidate. Vary facial geometry, body silhouette, hair treatment, costume construction, material language, and color accents wherever the user did not specify them.",
  "outfit-image":
    "Keep the referenced person's identity exact, but make this wardrobe concept distinct through silhouette, layering, materials, construction details, and accent colors.",
  "location-image":
    "Vary architectural vocabulary, spatial layout, dominant shapes, material mix, and practical-light design—not only framing or time of day.",
  "location-variation-image":
    "Preserve the referenced place, but explore clearly different treatments of the requested variation through camera position, staging, light, weather, activity, or set dressing.",
  "object-image":
    "Vary silhouette, proportions, construction logic, material hierarchy, era cues, and signature details while retaining the described function.",
  "object-variation-image":
    "Preserve the referenced object's recognizable identity, but make the requested variation distinctly different in treatment, condition, configuration, or presentation.",
  "storyboard-image":
    "Keep all supplied identities and continuity exact, while making each option a genuinely different, brief-faithful opening-frame composition through camera placement, lens feel, blocking, depth, and lighting choices the beat leaves unspecified.",
};

function displayVisualReferenceLabel(reference: ProviderReference) {
  const value = reference.promptToken?.trim() || reference.name.trim() || "unnamed reference";
  return value
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s{2,}/gu, " ")
    .slice(0, 220);
}

function displayVisualReferenceDescription(reference: ProviderReference) {
  const value = reference.description?.trim();
  if (!value) return undefined;
  return value
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s{2,}/gu, " ")
    .slice(0, 1000);
}

function visualReferenceInstruction(reference: ProviderReference) {
  const label = displayVisualReferenceLabel(reference);
  if (reference.role === "style") {
    return "Use only its rendering medium, lighting, texture, and overall art direction. Never copy a depicted person's face, body, hair, or costume from this style reference.";
  }
  if (reference.role === "character-identity") {
    return `This is the exact visual identity for ${label}. Preserve that person's face, body, apparent age, hair, costume, and recognizable traits, and use this image only for that named character.`;
  }
  if (reference.role === "continuity") {
    return "Preserve this named location, object, or prior frame's recognizable design, proportions, layout, and continuity.";
  }
  return "Use this named costume, prop, place, or visual element as story content. Do not copy the face, body, hair, age, or identity of a person incidentally shown in it.";
}

function referenceRoleContract(request: GenerationRequest) {
  const references = request.references ?? [];
  if (!references.length) return undefined;
  const identityCount = references.filter(
    (reference) => reference.role === "character-identity",
  ).length;
  return [
    "Exact reference-image manifest (the numbering below is the exact image[] upload order):",
    ...references.map((reference, index) => {
      const description = displayVisualReferenceDescription(reference);
      return `Input image ${index + 1} — “${displayVisualReferenceLabel(reference)}” [${reference.role}]: ${visualReferenceInstruction(reference)}${description ? ` Additional direction: ${description}` : ""}`;
    }),
    identityCount > 1
      ? "Each named character-identity input represents a different character unless the subject brief explicitly says otherwise. Bind every @name only to its matching numbered input. Never swap, merge, average, duplicate, or substitute identities. Follow foreground/background, seat, side, and other blocking assignments exactly; never promote a background character into another named character's position."
      : undefined,
    "Use every input only for its stated role. The manifest and explicit subject brief are authoritative even when filenames, project notes, or incidental people in another reference could be ambiguous.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function composeVisualPrompt(
  request: GenerationRequest,
  optionIndex: number,
  characterConceptBrief?: string,
) {
  const style = request.stylePrompt?.trim();
  const references = request.referenceText?.filter((value) => value.trim());
  const requestedOptionCount = totalOptionCount(request);
  const identityLocked = request.references?.some((reference) => reference.role === "character-identity") ?? false;
  const assignedCharacterBrief = request.purpose === "character-sheet"
    ? characterConceptBrief ?? fallbackCharacterConceptBriefs(requestedOptionCount)[optionIndex]
    : undefined;
  const conceptAssignment = assignedCharacterBrief
    ? [
        `${optionPosition(request, optionIndex, "Assigned casting concept for option")}:\n${assignedCharacterBrief}`,
        identityLocked
          ? "An identity reference is present: preserve that person's identity, and apply contrast only to attributes the brief and reference leave free."
          : "No character-identity reference is present: render this exact casting concept as its own person. Do not average it with, anticipate, or borrow traits from any other option in the batch.",
      ].join("\n\n")
    : undefined;
  const variationFocus = request.purpose === "character-sheet" && identityLocked
    ? "Identity is locked by a supplied reference. Do not vary facial geometry, apparent age, ancestry, skin tone, body shape, proportions, hair, or recognizable silhouette. Contrast only genuinely unspecified wardrobe, material, accessory, expression-range, or reference-sheet presentation choices."
    : purposeVariationFocus[request.purpose];
  return [
    visualDirections[request.purpose] ?? "Create a polished television production reference image.",
    `Subject and creative brief:\n${requirePrompt(request.prompt)}`,
    style ? `Shared show style:\n${style}` : undefined,
    references?.length ? `Referenced project notes:\n${references.join("\n\n")}` : undefined,
    referenceRoleContract(request),
    conceptAssignment ??
      `${optionPosition(request, optionIndex, "Concept exploration assignment for option")}:\n${visualExplorationBriefs[optionIndex] ?? visualExplorationBriefs[0]}`,
    variationFocus,
    "Treat the shared show style as the visual rendering language, not as a reason to repeat the same subject design. Honor all explicit facts and supplied identity references. Explicit user facts are authoritative; concept-plan choices fill only unspecified attributes.",
    "Do not add captions, labels, borders, contact-sheet UI, or watermarks unless the brief explicitly requests text.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const characterConceptPlannerInstructions = `You are the casting and character-concept director for an AI television production tool.

Create exactly the requested number of visually concrete, mutually exclusive character candidates before any images are generated. Treat the user's creative brief, referenced project notes, and every stated appearance fact as authoritative data. Never weaken or contradict explicit age, ancestry, gender, body, hair, wardrobe, role, or story constraints. Fill only attributes the user left unspecified.

When no identity image is supplied, the concepts must represent genuinely different people—not one actor in different poses, expressions, camera angles, or costumes. Make the candidates materially different across at least five available axes, including at least two person-level axes: apparent age band, gender expression, ancestry/skin tone, facial geometry, body build/proportions, hair/head treatment, demeanor, costume silhouette/construction, material language, and palette. Use casting variety thoughtfully and without stereotypes. The shared show style controls rendering language, not who the person is.

Set identityDiversityPossible to true when at least two categorical identity axes are free to differ. Set it to false only when the user's explicit facts already lock nearly all person-level appearance; never use false merely to avoid making decisions for an underspecified brief. For each identityAxisCodes value, use "locked" when the user explicitly fixed that exact axis. Otherwise choose the single listed category that best matches the concept. The candidates must differ on at least two non-locked categorical identity axes pairwise whenever identityDiversityPossible is true. Use "other" only when no listed visual category honestly applies.

When an identity image is supplied, preserve that person's identity and use only genuinely free design axes. Do not name real actors or copyrighted characters. Each field must contain concrete visual decisions that an image model can render; avoid vague words such as "different," "bold," or "interesting" unless followed by specific visible traits.`;

interface RawCharacterConcept {
  title?: unknown;
  identityAxisCodes?: unknown;
  castingIdentity?: unknown;
  faceAndHair?: unknown;
  bodyAndSilhouette?: unknown;
  wardrobe?: unknown;
  paletteAndMaterials?: unknown;
  distinctiveDetails?: unknown;
}

const identityAxisValues = {
  apparentAgeBand: [
    "child",
    "teen",
    "young-adult",
    "adult",
    "middle-aged",
    "older-adult",
    "elderly",
    "nonhuman",
    "other",
    "locked",
  ],
  genderPresentation: [
    "feminine",
    "masculine",
    "androgynous",
    "mixed",
    "nonhuman",
    "other",
    "locked",
  ],
  skinToneRange: [
    "very-light",
    "light",
    "medium",
    "tan",
    "brown",
    "dark",
    "very-dark",
    "nonhuman",
    "other",
    "locked",
  ],
  facialGeometry: [
    "angular",
    "oval",
    "round",
    "square",
    "long",
    "heart",
    "nonhuman",
    "other",
    "locked",
  ],
  bodySilhouette: [
    "compact",
    "lithe",
    "average",
    "broad",
    "statuesque",
    "heavyset",
    "athletic",
    "nonhuman",
    "other",
    "locked",
  ],
  hairSilhouette: [
    "bald",
    "shaved",
    "close-cropped",
    "short",
    "medium",
    "long-straight",
    "long-curly",
    "voluminous",
    "sculptural",
    "covered",
    "nonhuman",
    "other",
    "locked",
  ],
} as const;

type IdentityAxisName = keyof typeof identityAxisValues;
type IdentityAxisCodes = Record<IdentityAxisName, string>;

function parseIdentityAxisCodes(value: unknown): IdentityAxisCodes {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Character concept identity axis codes are missing.");
  }
  const source = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(identityAxisValues).map(([axis, allowed]) => {
      const candidate = source[axis];
      if (typeof candidate !== "string" || !(allowed as readonly string[]).includes(candidate)) {
        throw new Error(`Character concept identity axis ${axis} is invalid.`);
      }
      return [axis, candidate];
    }),
  ) as IdentityAxisCodes;
}

interface CharacterConceptResponse {
  status?: unknown;
  output_text?: unknown;
  output?: Array<{
    content?: Array<{ type?: unknown; text?: unknown; refusal?: unknown }>;
  }>;
}

function responseOutputText(body: CharacterConceptResponse) {
  if (typeof body.output_text === "string" && body.output_text.trim()) {
    return body.output_text.trim();
  }
  const chunks: string[] = [];
  for (const output of body.output ?? []) {
    for (const content of output.content ?? []) {
      if (content.type === "refusal") {
        throw new Error(
          typeof content.refusal === "string" && content.refusal.trim()
            ? `Character concept planning was refused: ${content.refusal.trim().slice(0, 240)}`
            : "Character concept planning was refused.",
        );
      }
      if (content.type === "output_text" && typeof content.text === "string") {
        chunks.push(content.text);
      }
    }
  }
  const text = chunks.join("\n").trim();
  if (!text) throw new Error("OpenAI returned no character concept plan.");
  return text;
}

function conceptText(value: unknown, label: string, maximum = 700) {
  if (typeof value !== "string") throw new Error(`Character concept ${label} is missing.`);
  const text = value.trim();
  if (text.length < 3 || text.length > maximum) {
    throw new Error(`Character concept ${label} is not usable.`);
  }
  return text;
}

function normalizeConceptFingerprint(value: string) {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function parseCharacterConceptResponse(
  value: unknown,
  originalPrompt: string,
  optionCount: number,
): CharacterConcept[] {
  const body = value as CharacterConceptResponse;
  if (body.status !== undefined && body.status !== "completed") {
    throw new Error(`Character concept planning ended with status ${String(body.status)}.`);
  }
  const parsed = JSON.parse(responseOutputText(body)) as {
    lockedFacts?: unknown;
    identityDiversityPossible?: unknown;
    concepts?: RawCharacterConcept[];
  };
  if (!Array.isArray(parsed.concepts) || parsed.concepts.length !== optionCount) {
    throw new Error("OpenAI returned the wrong number of character concepts.");
  }
  if (typeof parsed.identityDiversityPossible !== "boolean") {
    throw new Error("OpenAI did not classify the available identity diversity.");
  }
  const plannedLockedFacts = typeof parsed.lockedFacts === "string"
    ? parsed.lockedFacts.trim()
    : "";
  const lockedFacts = plannedLockedFacts
    ? plannedLockedFacts.slice(0, 1000)
    : `Every explicit fact in the original creative brief: ${requirePrompt(originalPrompt).slice(0, 850)}`;
  const validated = parsed.concepts.map((raw) => ({
    title: conceptText(raw.title, "title", 100),
    identityAxisCodes: parseIdentityAxisCodes(raw.identityAxisCodes),
    castingIdentity: conceptText(raw.castingIdentity, "casting identity"),
    faceAndHair: conceptText(raw.faceAndHair, "face and hair"),
    bodyAndSilhouette: conceptText(raw.bodyAndSilhouette, "body and silhouette"),
    wardrobe: conceptText(raw.wardrobe, "wardrobe"),
    paletteAndMaterials: conceptText(raw.paletteAndMaterials, "palette and materials"),
    distinctiveDetails: conceptText(raw.distinctiveDetails, "distinctive details"),
  }));
  if (parsed.identityDiversityPossible) {
    for (let left = 0; left < validated.length; left += 1) {
      for (let right = left + 1; right < validated.length; right += 1) {
        const differentIdentityAxes = (Object.keys(identityAxisValues) as IdentityAxisName[])
          .filter((axis) => {
            const leftValue = validated[left].identityAxisCodes[axis];
            const rightValue = validated[right].identityAxisCodes[axis];
            return !["locked", "other"].includes(leftValue) &&
              !["locked", "other"].includes(rightValue) &&
              leftValue !== rightValue;
          }).length;
        if (differentIdentityAxes < 2) {
          throw new Error("OpenAI returned character concepts without enough person-level variance.");
        }
      }
    }
  }
  const concepts = validated.map((raw) => {
    const title = raw.title;
    const identityAxisSummary = (Object.entries(raw.identityAxisCodes) as Array<[
      IdentityAxisName,
      string,
    ]>)
      .map(([axis, code]) => `${axis}: ${code}`)
      .join("; ");
    const visualBrief = [
      `Preserve these explicit user constraints in full: ${lockedFacts}`,
      `Structured identity axes for this candidate: ${identityAxisSummary}.`,
      `Casting identity and demeanor: ${raw.castingIdentity}`,
      `Facial design and hair/head treatment: ${raw.faceAndHair}`,
      `Body build, proportions, and silhouette: ${raw.bodyAndSilhouette}`,
      `Command costume and wardrobe construction: ${raw.wardrobe}`,
      `Color palette and materials: ${raw.paletteAndMaterials}`,
      `Distinctive visible details: ${raw.distinctiveDetails}`,
      "Every concept-plan choice applies only where the user did not already specify that attribute.",
    ].join(" ");
    return { title, visualBrief, source: "planned" as const };
  });
  const titles = new Set(concepts.map((concept) => normalizeConceptFingerprint(concept.title)));
  const briefs = new Set(concepts.map((concept) => normalizeConceptFingerprint(concept.visualBrief)));
  if (titles.size !== optionCount || briefs.size !== optionCount) {
    throw new Error("OpenAI returned duplicate character concepts.");
  }
  return concepts;
}

async function planCharacterConcepts(
  environment: ProviderEnvironment,
  request: GenerationRequest,
  optionCount: number,
): Promise<CharacterConcept[]> {
  if (!environment.openAiApiKey) {
    throw new Error("OpenAI key is unavailable for character concept planning.");
  }
  const identityLocked = request.references?.some(
    (reference) => reference.role === "character-identity",
  ) ?? false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  let response: Response;
  try {
    response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${environment.openAiApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: environment.openAiConceptModel,
        store: false,
        reasoning: { effort: "none" },
        max_output_tokens: 3000,
        instructions: characterConceptPlannerInstructions,
        input: [
          {
            role: "user",
            content: [
              {
                type: "input_text",
                text: [
                  `Create ${optionCount} character concepts.`,
                  `Identity image supplied: ${identityLocked ? "yes—lock the person" : "no—cast different people"}.`,
                  request.explorationKey
                    ? `Creative exploration key: ${request.explorationKey}. Treat this only as a nonce for choosing fresh design lanes; it is not a story fact and must not appear in the image.`
                    : undefined,
                  `USER CREATIVE BRIEF:\n${requirePrompt(request.prompt)}`,
                  request.stylePrompt?.trim()
                    ? `SHARED RENDERING STYLE (not identity):\n${request.stylePrompt.trim()}`
                    : undefined,
                  request.referenceText?.length
                    ? `REFERENCED PROJECT NOTES:\n${request.referenceText.filter(Boolean).join("\n\n")}`
                    : undefined,
                ]
                  .filter(Boolean)
                  .join("\n\n"),
              },
            ],
          },
        ],
        text: {
          format: {
            type: "json_schema",
            name: "character_concepts",
            strict: true,
            schema: {
              type: "object",
              properties: {
                lockedFacts: { type: "string" },
                identityDiversityPossible: { type: "boolean" },
                concepts: {
                  type: "array",
                  minItems: optionCount,
                  maxItems: optionCount,
                  items: {
                    type: "object",
                    properties: {
                      title: { type: "string" },
                      identityAxisCodes: {
                        type: "object",
                        properties: Object.fromEntries(
                          Object.entries(identityAxisValues).map(([axis, values]) => [
                            axis,
                            { type: "string", enum: values },
                          ]),
                        ),
                        required: Object.keys(identityAxisValues),
                        additionalProperties: false,
                      },
                      castingIdentity: { type: "string" },
                      faceAndHair: { type: "string" },
                      bodyAndSilhouette: { type: "string" },
                      wardrobe: { type: "string" },
                      paletteAndMaterials: { type: "string" },
                      distinctiveDetails: { type: "string" },
                    },
                    required: [
                      "title",
                      "identityAxisCodes",
                      "castingIdentity",
                      "faceAndHair",
                      "bodyAndSilhouette",
                      "wardrobe",
                      "paletteAndMaterials",
                      "distinctiveDetails",
                    ],
                    additionalProperties: false,
                  },
                },
              },
              required: ["lockedFacts", "identityDiversityPossible", "concepts"],
              additionalProperties: false,
            },
          },
        },
      }),
    });
  } finally {
    clearTimeout(timeout);
  }

  await assertUpstream(response, "OpenAI concept planner");
  const body = (await response.json()) as CharacterConceptResponse;
  return parseCharacterConceptResponse(body, request.prompt, optionCount);
}

const storyboardPlannerInstructions = `You are the storyboard editor for an AI television production tool.

Break the supplied scene into a concise chronological sequence of visual action beats. Use only as many beats as the scene needs—normally two to five and never more than the requested maximum. Each beat prompt must stand on its own: describe the visible opening staging for that interval and the action that unfolds during it, so the same prompt can guide both an opening-frame image and the matching video interval. Preserve the scene's meaning, chronology, characters, locations, camera intent, and sound cues. Do not invent new plot events.

Write every beat prompt in the same language as the supplied scene. Durations are positive whole seconds and must add up exactly to the supplied total duration.

The scene may contain immutable reference placeholders such as [[SHOW_MAKER_REFERENCE_1]]. Copy every placeholder character-for-character whenever that referenced subject or media applies. Every supplied placeholder must appear in at least one beat; repeat it in later beats when continuity requires it. Never translate, rename, reformat, or partially reproduce a placeholder.

Return only the requested structured data. Do not include timestamps, numbering, Markdown, commentary, or production metadata inside a beat prompt.`;

interface StoryboardReferencePlaceholder {
  placeholder: string;
  token: string;
  referenceIds: string[];
}

interface PreparedStoryboardPlanRequest {
  request: StoryboardPlanRequest;
  maskedPrompt: string;
  placeholders: StoryboardReferencePlaceholder[];
}

interface StoryboardPlannerResponse {
  status?: unknown;
  output_text?: unknown;
  output?: Array<{
    content?: Array<{ type?: unknown; text?: unknown; refusal?: unknown }>;
  }>;
}

function escapeStoryboardRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function storyboardReferenceExpression(token: string) {
  return new RegExp(
    `${escapeStoryboardRegExp(token)}(?=$|[\\s.,!?;:…)}\\]])`,
    "gu",
  );
}

function prepareStoryboardPlanRequest(value: StoryboardPlanRequest): PreparedStoryboardPlanRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError("Storyboard planning needs a valid request.");
  }
  const prompt = typeof value.prompt === "string" ? value.prompt.trim() : "";
  if (prompt.length < 3) {
    throw new HttpError("Write a scene prompt before creating a storyboard.");
  }
  if (prompt.length > MAX_STORYBOARD_PROMPT_LENGTH) {
    throw new HttpError(
      `Storyboard scene prompts must be ${MAX_STORYBOARD_PROMPT_LENGTH} characters or fewer.`,
    );
  }
  if (
    !Number.isInteger(value.durationSeconds) ||
    value.durationSeconds < 4 ||
    value.durationSeconds > 30
  ) {
    throw new HttpError("Storyboard duration must be a whole number from 4 to 30 seconds.");
  }
  if (value.languageCode !== "en" && value.languageCode !== "he") {
    throw new HttpError("Storyboard language must be English or Hebrew.");
  }
  if (!Array.isArray(value.references)) {
    throw new HttpError("Storyboard references must be a list.");
  }
  if (value.references.length > MAX_STORYBOARD_REFERENCES) {
    throw new HttpError(
      `A storyboard can use at most ${MAX_STORYBOARD_REFERENCES} prompt references.`,
    );
  }
  if (prompt.includes("[[SHOW_MAKER_REFERENCE_")) {
    throw new HttpError("The scene prompt contains a reserved storyboard reference marker.");
  }

  const referenceIdTokens = new Map<string, string>();
  const referenceIdsByToken = new Map<string, string[]>();
  for (const rawReference of value.references) {
    if (!rawReference || typeof rawReference !== "object" || Array.isArray(rawReference)) {
      throw new HttpError("Every storyboard reference needs an ID and @ token.");
    }
    const id = typeof rawReference.id === "string" ? rawReference.id.trim() : "";
    const token = typeof rawReference.token === "string" ? rawReference.token.trim() : "";
    if (!id || id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id)) {
      throw new HttpError("Every storyboard reference needs a valid ID.");
    }
    if (
      !token.startsWith("@") ||
      token.length < 2 ||
      token.length > 200 ||
      /[\u0000-\u001f\u007f]/u.test(token)
    ) {
      throw new HttpError("Every storyboard reference needs a valid @ token.");
    }
    const previousToken = referenceIdTokens.get(id);
    if (previousToken && previousToken !== token) {
      throw new HttpError("A storyboard reference ID cannot map to multiple @ tokens.");
    }
    referenceIdTokens.set(id, token);
    const ids = referenceIdsByToken.get(token) ?? [];
    if (!ids.includes(id)) ids.push(id);
    referenceIdsByToken.set(token, ids);
  }

  // The longest token must win when labels overlap, but placeholder numbering
  // and the eventual image upload order should follow the scene itself—not
  // token length. A combined longest-first matcher gives us both guarantees.
  const tokensByLength = Array.from(referenceIdsByToken.keys()).sort(
    (left, right) => right.length - left.length || left.localeCompare(right),
  );
  const tokenMatcher = tokensByLength.length
    ? new RegExp(
        `(?:${tokensByLength.map(escapeStoryboardRegExp).join("|")})(?=$|[\\s.,!?;:…)}\\]])`,
        "gu",
      )
    : undefined;
  const orderedTokens = tokenMatcher
    ? Array.from(prompt.matchAll(tokenMatcher), (match) => match[0])
        .filter((token, index, all) => all.indexOf(token) === index)
    : [];
  const placeholders = orderedTokens.map((token, index) => ({
    placeholder: `[[SHOW_MAKER_REFERENCE_${index + 1}]]`,
    token,
    referenceIds: referenceIdsByToken.get(token) ?? [],
  }));
  let maskedPrompt = prompt;
  for (const reference of [...placeholders].sort(
    (left, right) => right.token.length - left.token.length,
  )) {
    maskedPrompt = maskedPrompt.replace(
      storyboardReferenceExpression(reference.token),
      reference.placeholder,
    );
  }

  return {
    request: {
      prompt,
      durationSeconds: value.durationSeconds,
      languageCode: value.languageCode,
      references: value.references.map((reference) => ({
        id: reference.id.trim(),
        token: reference.token.trim(),
      })),
    },
    maskedPrompt,
    placeholders,
  };
}

function storyboardResponseOutputText(body: StoryboardPlannerResponse) {
  if (typeof body.output_text === "string" && body.output_text.trim()) {
    return body.output_text.trim();
  }
  const chunks: string[] = [];
  for (const output of Array.isArray(body.output) ? body.output : []) {
    for (const content of Array.isArray(output?.content) ? output.content : []) {
      if (content.type === "refusal") {
        throw new Error(
          typeof content.refusal === "string" && content.refusal.trim()
            ? `Storyboard planning was refused: ${content.refusal.trim().slice(0, 240)}`
            : "Storyboard planning was refused.",
        );
      }
      if (content.type === "output_text" && typeof content.text === "string") {
        chunks.push(content.text);
      }
    }
  }
  const text = chunks.join("\n").trim();
  if (!text) throw new Error("OpenAI returned no storyboard plan.");
  return text;
}

export function normalizeStoryboardBeatDurations(
  durations: number[],
  totalDurationSeconds: number,
) {
  if (
    !Number.isInteger(totalDurationSeconds) ||
    totalDurationSeconds < 1 ||
    durations.length < 1 ||
    durations.length > totalDurationSeconds ||
    durations.some((duration) => !Number.isInteger(duration) || duration < 1)
  ) {
    throw new Error("Storyboard beat durations are invalid.");
  }
  if (durations.reduce((total, duration) => total + duration, 0) === totalDurationSeconds) {
    return [...durations];
  }

  const distributableSeconds = totalDurationSeconds - durations.length;
  if (distributableSeconds === 0) return durations.map(() => 1);
  const totalWeight = durations.reduce((total, duration) => total + duration, 0);
  const quotas = durations.map((duration) => distributableSeconds * duration / totalWeight);
  const normalized = quotas.map((quota) => 1 + Math.floor(quota));
  let remaining = totalDurationSeconds - normalized.reduce((total, duration) => total + duration, 0);
  const allocationOrder = quotas
    .map((quota, index) => ({ index, fraction: quota - Math.floor(quota) }))
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  for (let index = 0; index < remaining; index += 1) {
    normalized[allocationOrder[index]!.index] += 1;
  }
  remaining = totalDurationSeconds - normalized.reduce((total, duration) => total + duration, 0);
  if (remaining !== 0) throw new Error("Storyboard beat durations could not be normalized.");
  return normalized;
}

export function parseStoryboardPlanResponse(
  value: unknown,
  request: StoryboardPlanRequest,
): StoryboardPlanBeat[] {
  const prepared = prepareStoryboardPlanRequest(request);
  const body = value as StoryboardPlannerResponse;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("OpenAI returned an invalid storyboard plan.");
  }
  if (body.status !== undefined && body.status !== "completed") {
    throw new Error(`Storyboard planning ended with status ${String(body.status)}.`);
  }
  let parsed: { beats?: unknown };
  try {
    const parsedValue = JSON.parse(storyboardResponseOutputText(body)) as unknown;
    if (!parsedValue || typeof parsedValue !== "object" || Array.isArray(parsedValue)) {
      throw new SyntaxError("Storyboard plan is not an object.");
    }
    parsed = parsedValue as { beats?: unknown };
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("OpenAI returned an invalid storyboard plan.");
    }
    throw error;
  }
  const maximumBeatCount = Math.min(
    MAX_STORYBOARD_BEATS,
    prepared.request.durationSeconds,
  );
  if (
    !Array.isArray(parsed.beats) ||
    parsed.beats.length < 1 ||
    parsed.beats.length > maximumBeatCount
  ) {
    throw new Error(`OpenAI returned an invalid number of storyboard beats.`);
  }

  const knownPlaceholders = new Set(
    prepared.placeholders.map((reference) => reference.placeholder),
  );
  const usedPlaceholders = new Set<string>();
  const parsedBeats = parsed.beats.map((rawBeat): StoryboardPlanBeat => {
    if (!rawBeat || typeof rawBeat !== "object" || Array.isArray(rawBeat)) {
      throw new Error("OpenAI returned an invalid storyboard beat.");
    }
    const source = rawBeat as { durationSeconds?: unknown; prompt?: unknown };
    if (
      !Number.isInteger(source.durationSeconds) ||
      (source.durationSeconds as number) < 1 ||
      (source.durationSeconds as number) > prepared.request.durationSeconds
    ) {
      throw new Error("OpenAI returned an invalid storyboard beat duration.");
    }
    if (typeof source.prompt !== "string") {
      throw new Error("OpenAI returned a storyboard beat without a prompt.");
    }
    let prompt = source.prompt.trim();
    if (prompt.length < 3 || prompt.length > MAX_STORYBOARD_BEAT_PROMPT_LENGTH) {
      throw new Error("OpenAI returned an unusable storyboard beat prompt.");
    }
    const referenceIds: string[] = [];
    const beatReferences = prepared.placeholders
      .map((reference) => ({
        reference,
        position: prompt.indexOf(reference.placeholder),
      }))
      .filter((entry) => entry.position >= 0)
      .sort((left, right) => left.position - right.position);
    for (const { reference } of beatReferences) {
      usedPlaceholders.add(reference.placeholder);
      for (const id of reference.referenceIds) {
        if (!referenceIds.includes(id)) referenceIds.push(id);
      }
    }
    const reservedMarkers = prompt.match(/\[\[SHOW_MAKER_REFERENCE_[^\]]*\]\]/gu) ?? [];
    let promptWithoutKnownMarkers = prompt;
    for (const marker of knownPlaceholders) {
      promptWithoutKnownMarkers = promptWithoutKnownMarkers.split(marker).join("");
    }
    if (
      reservedMarkers.some((marker) => !knownPlaceholders.has(marker)) ||
      promptWithoutKnownMarkers.includes("[[SHOW_MAKER_REFERENCE_")
    ) {
      throw new Error("OpenAI changed or invented a storyboard reference placeholder.");
    }
    for (const reference of prepared.placeholders) {
      prompt = prompt.split(reference.placeholder).join(reference.token);
    }
    return {
      durationSeconds: source.durationSeconds as number,
      prompt,
      referenceIds,
    };
  });

  if (
    prepared.placeholders.some(
      (reference) => !usedPlaceholders.has(reference.placeholder),
    )
  ) {
    throw new Error("OpenAI omitted a storyboard reference from the plan.");
  }

  const normalizedDurations = normalizeStoryboardBeatDurations(
    parsedBeats.map((beat) => beat.durationSeconds),
    prepared.request.durationSeconds,
  );
  return parsedBeats.map((beat, index) => ({
    ...beat,
    durationSeconds: normalizedDurations[index]!,
  }));
}

export async function planStoryboard(
  environment: ProviderEnvironment,
  request: StoryboardPlanRequest,
  signal?: AbortSignal,
): Promise<StoryboardPlanBeat[]> {
  const prepared = prepareStoryboardPlanRequest(request);
  if (!environment.openAiApiKey) {
    throw new HttpError("OpenAI key was not found in Show Maker's local .env file.", 503);
  }
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort(signal?.reason);
  if (signal?.aborted) abortFromCaller();
  else signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, STORYBOARD_PLANNER_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${environment.openAiApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: environment.openAiConceptModel,
        store: false,
        reasoning: { effort: "none" },
        max_output_tokens: 3000,
        instructions: storyboardPlannerInstructions,
        input: [
          {
            role: "user",
            content: [
              {
                type: "input_text",
                text: [
                  `TOTAL DURATION: ${prepared.request.durationSeconds} whole seconds.`,
                  `MAXIMUM BEATS: ${Math.min(MAX_STORYBOARD_BEATS, prepared.request.durationSeconds)}.`,
                  `OUTPUT LANGUAGE: ${prepared.request.languageCode === "he" ? "Hebrew" : "English"}; keep the scene's original language if it differs.`,
                  `MASKED SCENE PROMPT:\n${prepared.maskedPrompt}`,
                  prepared.placeholders.length
                    ? [
                        "REFERENCE PLACEHOLDER LEGEND:",
                        ...prepared.placeholders.map(
                          (reference) =>
                            `${reference.placeholder} means the project reference named “${reference.token.slice(1)}”.`,
                        ),
                      ].join("\n")
                    : undefined,
                ].filter(Boolean).join("\n\n"),
              },
            ],
          },
        ],
        text: {
          format: {
            type: "json_schema",
            name: "storyboard_plan",
            strict: true,
            schema: {
              type: "object",
              properties: {
                beats: {
                  type: "array",
                  minItems: 1,
                  maxItems: Math.min(MAX_STORYBOARD_BEATS, prepared.request.durationSeconds),
                  items: {
                    type: "object",
                    properties: {
                      durationSeconds: {
                        type: "integer",
                        minimum: 1,
                        maximum: prepared.request.durationSeconds,
                      },
                      prompt: { type: "string" },
                    },
                    required: ["durationSeconds", "prompt"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["beats"],
              additionalProperties: false,
            },
          },
        },
      }),
    });
  } catch (error) {
    if (timedOut) {
      throw new HttpError("OpenAI storyboard planning timed out. Try again.", 504);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abortFromCaller);
  }

  await assertUpstream(response, "OpenAI storyboard planner");
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HttpError("OpenAI storyboard planner returned invalid JSON.", 502);
  }
  try {
    return parseStoryboardPlanResponse(body, prepared.request);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(
      error instanceof Error ? error.message : "OpenAI returned an invalid storyboard plan.",
      502,
    );
  }
}

function decodeReference(reference: ProviderReference) {
  if (!reference.mimeType.startsWith("image/")) {
    throw new HttpError(`Reference ${reference.name} is not an image.`);
  }
  const bytes = Buffer.from(reference.dataBase64, "base64");
  if (!bytes.byteLength || bytes.byteLength > MAX_REFERENCE_BYTES) {
    throw new HttpError(`Reference ${reference.name} is empty or too large.`);
  }
  return bytes;
}

async function generateOpenAiOption(
  environment: ProviderEnvironment,
  request: GenerationRequest,
  optionIndex: number,
  characterConcept?: CharacterConcept,
): Promise<GeneratedOption> {
  if (!environment.openAiApiKey) {
    throw new HttpError("OpenAI key was not found in Show Maker's local .env file.", 503);
  }
  const references = request.references ?? [];
  if (references.length > MAX_REFERENCES) {
    throw new HttpError(`A generation can use at most ${MAX_REFERENCES} image references.`);
  }
  const requestBody = {
    model: environment.openAiImageModel,
    prompt: composeVisualPrompt(
      request,
      optionIndex,
      characterConcept?.visualBrief,
    ),
    n: 1,
    size: imageSize(request.canvas),
    quality: "low",
    output_format: "webp",
  };

  let response: Response;
  if (references.length) {
    const form = new FormData();
    for (const [key, value] of Object.entries(requestBody)) form.append(key, String(value));
    references.forEach((reference, index) => {
      const role = reference.role;
      form.append(
        "image[]",
        new Blob([decodeReference(reference)], { type: reference.mimeType }),
        `${role}-${index + 1}-${path.basename(reference.name)}`,
      );
    });
    response = await fetch("https://api.openai.com/v1/images/edits", {
      method: "POST",
      headers: { Authorization: `Bearer ${environment.openAiApiKey}` },
      body: form,
    });
  } else {
    response = await fetch("https://api.openai.com/v1/images/generations", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${environment.openAiApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestBody),
    });
  }

  await assertUpstream(response, "OpenAI");
  const body = (await response.json()) as { data?: Array<{ b64_json?: string }> };
  const dataBase64 = body.data?.[0]?.b64_json;
  if (!dataBase64) throw new HttpError("OpenAI returned no image data.", 502);
  return {
    dataBase64,
    mimeType: "image/webp",
    provider: "openai",
    model: environment.openAiImageModel,
    conceptTitle: characterConcept?.title,
    conceptBrief: characterConcept?.visualBrief,
    conceptSource: characterConcept?.source,
  };
}

async function generateVoiceOptions(
  environment: ProviderEnvironment,
  request: GenerationRequest,
  optionCount: number,
): Promise<GeneratedOption[]> {
  if (!environment.elevenLabsApiKey) {
    throw new HttpError("ElevenLabs key was not found in Show Maker's local .env file.", 503);
  }
  const design = buildVoiceDesignPayload(request);
  const url = new URL("https://api.elevenlabs.io/v1/text-to-voice/design");
  url.searchParams.set("output_format", environment.elevenLabsOutputFormat);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "xi-api-key": environment.elevenLabsApiKey,
    },
    body: JSON.stringify(design.body),
  });
  await assertUpstream(response, "ElevenLabs");
  const body = (await response.json()) as {
    text?: string;
    previews?: Array<{
      audio_base_64?: string;
      generated_voice_id?: string;
      media_type?: string;
      duration_secs?: number;
      language?: string;
    }>;
  };
  const previews = (body.previews ?? [])
    .filter((preview) => preview.audio_base_64 && preview.generated_voice_id)
    .slice(0, optionCount)
    .map((preview) => ({
      dataBase64: preview.audio_base_64,
      mimeType: preview.media_type || "audio/mpeg",
      provider: "elevenlabs" as const,
      model: "eleven_ttv_v3",
      generatedVoiceId: preview.generated_voice_id,
      durationSeconds: preview.duration_secs,
      previewText: body.text?.trim() || design.previewText,
      languageCode: preview.language?.trim() || design.languageCode,
    }));
  if (!previews.length) throw new HttpError("ElevenLabs returned no voice previews.", 502);
  return previews;
}

export function buildVoiceDesignPayload(request: GenerationRequest) {
  const languageCode = request.languageCode === "he" ? "he" : "en";
  const languageName = languageCode === "he" ? "Hebrew (Israel)" : "English";
  const rawDescription = requirePrompt(request.prompt);
  const description = [
    `Native ${languageName} speaker with natural pronunciation and cadence.`,
    rawDescription,
    "Create a distinctive, production-ready character voice with clean studio sound and emotionally believable delivery.",
  ].join(" ").slice(0, 1000);
  const previewText = requirePrompt(request.voicePreviewText ?? "", 100);
  if (previewText.length > 1000) {
    throw new HttpError("The voice audition script must be no longer than 1000 characters.");
  }
  return {
    languageCode,
    previewText,
    body: {
      voice_description: description,
      model_id: "eleven_ttv_v3",
      text: previewText,
      auto_generate_text: false,
      should_enhance: true,
    },
  };
}

function performanceTags(value?: string) {
  const direction = value?.toLocaleLowerCase().trim();
  if (!direction) return [];
  const mappings: Array<[RegExp, string]> = [
    [/(?:whisper|quietly|softly|לחש|לוחש|לוחשת|בשקט)/u, "[whispers]"],
    [/(?:shout|yell|loudly|צועק|צועקת|בקול רם)/u, "[shouts]"],
    [/(?:angry|furious|כועס|כועסת|בכעס)/u, "[angry]"],
    [/(?:sad|tearful|עצוב|עצובה|בעצב)/u, "[sad]"],
    [/(?:laugh|chuckle|צוחק|צוחקת|צחוק)/u, "[laughs]"],
    [/(?:sigh|נאנח|נאנחת|אנחה)/u, "[sighs]"],
  ];
  return mappings
    .filter(([pattern]) => pattern.test(direction))
    .map(([, tag]) => tag)
    .slice(0, 2);
}

export function buildDialogueSpeechPayload(request: GenerationRequest) {
  const speech = requirePrompt(request.speechText ?? request.prompt);
  const tags = performanceTags(request.direction);
  const languageCode = request.languageCode === "he" ? "he" : "en";
  return {
    model: "eleven_v3",
    body: {
      text: tags.length ? `${tags.join(" ")}\n${speech}` : speech,
      model_id: "eleven_v3",
      language_code: languageCode,
      seed: Math.floor(Math.random() * 4_294_967_295),
    },
  };
}

function composeAudioPrompt(request: GenerationRequest, optionIndex: number) {
  const related = request.referenceText?.filter((value) => value.trim());
  const language = request.languageCode === "he" ? "Hebrew" : "English";
  return [
    requirePrompt(request.prompt),
    `Show language: ${language} (${request.languageCode === "he" ? "he" : "en"}). Do not invent pseudo-language or unintelligible words.`,
    related?.length ? `Creative references from this show:\n${related.join("\n\n")}` : undefined,
    `Create ${optionPosition(request, optionIndex, "variation")} with a distinct interpretation while preserving the requested identity and function.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function requestsMusicVocals(prompt: string) {
  if (
    /\b(?:instrumental|no vocals?|without vocals?)\b|(?:אינסטרומנטלי|ללא (?:שירה|מילים|קולות))/iu.test(
      prompt,
    )
  ) {
    return false;
  }
  return /\b(?:vocals?|lyrics?|singing|singer|sung|songs?|choir)\b|(?:מילים|שירה|קולות|זמר|זמרת|שיר|מקהלה)/iu.test(
    prompt,
  );
}

let activeMusicRequests = 0;
const waitingMusicRequests: Array<() => void> = [];

async function withMusicLimit<T>(operation: () => Promise<T>): Promise<T> {
  if (activeMusicRequests >= 2) {
    await new Promise<void>((resolve) => waitingMusicRequests.push(resolve));
  }
  activeMusicRequests += 1;
  try {
    return await operation();
  } finally {
    activeMusicRequests -= 1;
    waitingMusicRequests.shift()?.();
  }
}

async function generateElevenLabsAudioOption(
  environment: ProviderEnvironment,
  request: GenerationRequest,
  optionIndex: number,
): Promise<GeneratedOption> {
  if (!environment.elevenLabsApiKey) {
    throw new HttpError("ElevenLabs key was not found in Show Maker's local .env file.", 503);
  }
  const headers = {
    "Content-Type": "application/json",
    "xi-api-key": environment.elevenLabsApiKey,
  };
  let endpoint: string;
  let model: string;
  let body: Record<string, unknown>;

  if (request.purpose === "dialogue-audio") {
    if (!request.voiceId) throw new HttpError("Save a generated character voice before creating dialog.");
    const speechPayload = buildDialogueSpeechPayload(request);
    model = speechPayload.model;
    endpoint = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(request.voiceId)}`;
    body = speechPayload.body;
  } else if (
    request.purpose === "music-audio" ||
    request.purpose === "music-variation-audio"
  ) {
    endpoint = "https://api.elevenlabs.io/v1/music";
    model = "music_v1";
    const musicPrompt = composeAudioPrompt(request, optionIndex);
    body = {
      prompt: musicPrompt,
      music_length_ms: Math.min(600_000, Math.max(3_000, Math.round((request.durationSeconds ?? 30) * 1000))),
      model_id: model,
      force_instrumental: !requestsMusicVocals(request.prompt),
    };
  } else {
    endpoint = "https://api.elevenlabs.io/v1/sound-generation";
    model = "eleven_text_to_sound_v2";
    body = {
      text: `${composeAudioPrompt(request, optionIndex)}\n\nCreate a nonverbal sound effect. Include no speech, singing, or human words unless the prompt explicitly requests them.`,
      duration_seconds: Math.min(30, Math.max(0.5, request.durationSeconds ?? 5)),
      prompt_influence: 0.3,
      model_id: model,
    };
  }

  const url = new URL(endpoint);
  url.searchParams.set("output_format", environment.elevenLabsOutputFormat);
  const execute = async () => {
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    await assertUpstream(response, "ElevenLabs");
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.byteLength) throw new HttpError("ElevenLabs returned empty audio.", 502);
    return {
      dataBase64: bytes.toString("base64"),
      mimeType: "audio/mpeg",
      provider: "elevenlabs" as const,
      model,
      durationSeconds: request.durationSeconds,
    };
  };

  const isMusic = request.purpose === "music-audio" || request.purpose === "music-variation-audio";
  return isMusic ? withMusicLimit(execute) : execute();
}

function combinedTimeoutSignal(timeoutMs: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function wait(milliseconds: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("The request was aborted.", "AbortError"));
      return;
    }
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal?.reason ?? new DOMException("The request was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function retryDelay(response: Response, attempt: number) {
  const retryAfterHeader = response.headers.get("retry-after")?.trim();
  if (retryAfterHeader) {
    const retryAfter = Number(retryAfterHeader);
    if (Number.isFinite(retryAfter) && retryAfter >= 0) {
      return Math.min(30_000, retryAfter * 1000);
    }
  }
  return Math.min(10_000, 2_000 * 2 ** attempt);
}

async function fetchSeedance(
  input: string | URL,
  init: RequestInit,
  attempts = 3,
  signal?: AbortSignal,
) {
  let response: Response | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    response = await fetch(input, {
      ...init,
      signal: combinedTimeoutSignal(60_000, signal),
    });
    const retryable = response.status === 429 || response.status === 503;
    if (!retryable || attempt === attempts - 1) return response;
    const delay = retryDelay(response, attempt);
    await response.arrayBuffer().catch(() => undefined);
    await wait(delay, signal);
  }
  if (!response) throw new HttpError("Seedance2AI did not return a response.", 502);
  return response;
}

function seedanceTaskError(task: SeedanceTask) {
  if (typeof task.error === "string" && task.error.trim()) return task.error;
  if (task.error && typeof task.error === "object") {
    if (task.error.message?.trim()) return task.error.message;
    if (task.error.code?.trim()) return task.error.code;
  }
  return "Seedance 2.5 could not generate this scene.";
}

async function pollSeedanceTask(
  apiKey: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<SeedanceTask> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < SEEDANCE_POLL_TIMEOUT_MS) {
    const response = await fetchSeedance(
      `${SEEDANCE_API_BASE}/tasks/${encodeURIComponent(taskId)}`,
      {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
      },
      3,
      signal,
    );
    await assertUpstream(response, "Seedance2AI");
    const task = (await response.json()) as SeedanceTask;
    if (task.status === "completed") {
      if (!task.output?.video_url) {
        throw new HttpError("Seedance 2.5 completed without a video URL.", 502);
      }
      return task;
    }
    if (task.status === "failed") {
      throw new HttpError(seedanceTaskError(task), 502);
    }
    if (task.status !== "processing") {
      throw new HttpError("Seedance2AI returned an unknown task status.", 502);
    }
    await wait(SEEDANCE_POLL_INTERVAL_MS, signal);
  }
  throw new HttpError(
    "Seedance 2.5 is still processing after 20 minutes. Generate again to retry.",
    504,
  );
}

type HostResolver = (hostname: string) => Promise<Array<{ address: string }>>;

const resolveHostAddresses: HostResolver = async (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

async function safeSeedanceDownloadUrl(
  value: string,
  resolveHost: HostResolver,
) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError("Seedance 2.5 returned an invalid video URL.", 502);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hostname === "localhost" ||
    url.hostname.endsWith(".localhost") ||
    isPrivateNetworkAddress(url.hostname)
  ) {
    throw new HttpError("Seedance 2.5 returned an unsafe video URL.", 502);
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await resolveHost(url.hostname);
  } catch {
    throw new HttpError("Seedance 2.5 returned an unreachable video host.", 502);
  }
  if (!addresses.length || addresses.some(({ address }) => isPrivateNetworkAddress(address))) {
    throw new HttpError("Seedance 2.5 returned an unsafe video host.", 502);
  }
  return url;
}

async function downloadSeedanceVideo(
  value: string,
  signal?: AbortSignal,
  resolveHost: HostResolver = resolveHostAddresses,
) {
  let url = await safeSeedanceDownloadUrl(value, resolveHost);
  let response: Response | undefined;
  for (let redirect = 0; redirect <= 5; redirect += 1) {
    response = await fetch(url, {
      headers: { Accept: "video/*,application/octet-stream" },
      redirect: "manual",
      signal: combinedTimeoutSignal(2 * 60_000, signal),
    });
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location || redirect === 5) {
      throw new HttpError("Seedance video download redirected too many times.", 502);
    }
    url = await safeSeedanceDownloadUrl(new URL(location, url).href, resolveHost);
  }
  if (!response) throw new HttpError("Seedance 2.5 returned no video response.", 502);
  await assertUpstream(response, "Seedance video download");
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
  if (
    contentType &&
    !contentType.startsWith("video/") &&
    contentType !== "application/octet-stream"
  ) {
    throw new HttpError("Seedance 2.5 returned an unexpected download format.", 502);
  }
  const declaredLengthHeader = response.headers.get("content-length")?.trim();
  const declaredLength = declaredLengthHeader ? Number(declaredLengthHeader) : undefined;
  if (
    declaredLength !== undefined &&
    Number.isFinite(declaredLength) &&
    declaredLength > MAX_SEEDANCE_VIDEO_BYTES
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new HttpError("Seedance 2.5 returned a video larger than 128 MB.", 502);
  }
  if (!response.body) throw new HttpError("Seedance 2.5 returned an empty video.", 502);
  const reader = response.body.getReader();
  const base64Parts: string[] = [];
  let carry = Buffer.alloc(0);
  let byteLength = 0;
  while (true) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    byteLength += chunk.byteLength;
    if (byteLength > MAX_SEEDANCE_VIDEO_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError("Seedance 2.5 returned a video larger than 128 MB.", 502);
    }
    const bytes = carry.byteLength
      ? Buffer.concat([carry, Buffer.from(chunk)], carry.byteLength + chunk.byteLength)
      : Buffer.from(chunk);
    const completeLength = bytes.byteLength - (bytes.byteLength % 3);
    if (completeLength) base64Parts.push(bytes.subarray(0, completeLength).toString("base64"));
    carry = Buffer.from(bytes.subarray(completeLength));
  }
  if (!byteLength) throw new HttpError("Seedance 2.5 returned an empty video.", 502);
  if (carry.byteLength) base64Parts.push(carry.toString("base64"));
  return {
    dataBase64: base64Parts.join(""),
    mimeType: contentType?.startsWith("video/") ? contentType : "video/mp4",
  };
}

let activeSeedanceDownloads = 0;
interface SeedanceDownloadWaiter {
  resolve: () => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}
const waitingSeedanceDownloads: SeedanceDownloadWaiter[] = [];

async function acquireSeedanceDownload(signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (activeSeedanceDownloads < 1) {
    activeSeedanceDownloads = 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const waiter: SeedanceDownloadWaiter = { resolve, reject, signal };
    waiter.onAbort = () => {
      const index = waitingSeedanceDownloads.indexOf(waiter);
      if (index >= 0) waitingSeedanceDownloads.splice(index, 1);
      reject(signal?.reason ?? new DOMException("The request was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", waiter.onAbort, { once: true });
    waitingSeedanceDownloads.push(waiter);
    if (signal?.aborted) waiter.onAbort();
  });
}

function releaseSeedanceDownload() {
  while (waitingSeedanceDownloads.length) {
    const waiter = waitingSeedanceDownloads.shift();
    if (!waiter) break;
    if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
    if (waiter.signal?.aborted) {
      waiter.reject(
        waiter.signal.reason ?? new DOMException("The request was aborted.", "AbortError"),
      );
      continue;
    }
    waiter.resolve();
    return;
  }
  activeSeedanceDownloads = 0;
}

async function withSeedanceDownloadLimit<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
) {
  await acquireSeedanceDownload(signal);
  try {
    return await operation();
  } finally {
    releaseSeedanceDownload();
  }
}

function seedanceIdempotencyKey(request: GenerationRequest, optionIndex: number) {
  const source = request.explorationKey?.trim() || randomBytes(16).toString("hex");
  const safeSource = source.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 96);
  return `show-maker-${safeSource || randomBytes(16).toString("hex")}-${optionIndex + 1}`;
}

function exactAudioOverlaysForRequest(
  request: GenerationRequest,
  durationSeconds: number,
) {
  const overlays: ExactAudioOverlay[] = [];
  for (const reference of request.mediaReferences ?? []) {
    if (reference.preserveExactAudio !== true) continue;
    if (
      reference.mediaKind !== "audio" ||
      !Buffer.isBuffer(reference.sourceBytes) ||
      !reference.sourceBytes.byteLength ||
      !reference.sourceMimeType
    ) {
      throw new HttpError(
        `Reference ${reference.name || "audio"} no longer has its trusted original recording. Upload it again.`,
      );
    }
    const cues = reference.cueStartSeconds ?? [];
    if (!cues.length) {
      throw new HttpError(
        `Reference ${reference.name || "audio"} has no exact soundtrack cue time.`,
      );
    }
    for (const startSeconds of cues) {
      overlays.push({
        bytes: reference.sourceBytes,
        mimeType: reference.sourceMimeType,
        startSeconds,
      });
    }
  }
  return normalizedExactAudioOverlays(overlays, durationSeconds);
}

export async function generateSeedanceOption(
  environment: ProviderEnvironment,
  request: GenerationRequest,
  optionIndex: number,
  signal?: AbortSignal,
  resolveHost: HostResolver = resolveHostAddresses,
): Promise<GeneratedOption> {
  if (!environment.seedanceApiKey) {
    throw new HttpError("Seedance key was not found in Show Maker's local .env file.", 503);
  }
  const payload = buildSeedanceVideoPayload(request, optionIndex);
  const durationSeconds = Number(payload.duration);
  const hasExactAudioReferences = request.mediaReferences?.some(
    (reference) => reference.preserveExactAudio === true,
  ) ?? false;
  const exactAudioOverlays = hasExactAudioReferences
    ? exactAudioOverlaysForRequest(request, durationSeconds)
    : [];
  if (exactAudioOverlays.length) {
    // Decode and run the full audio graph before starting a paid Seedance task.
    await preflightExactAudioMix(exactAudioOverlays, durationSeconds);
  }
  const response = await fetchSeedance(`${SEEDANCE_API_BASE}/video/seedance25`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${environment.seedanceApiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": seedanceIdempotencyKey(request, optionIndex),
    },
    body: JSON.stringify(payload),
  }, 3, signal);
  await assertUpstream(response, "Seedance2AI");
  const submitted = (await response.json()) as SeedanceTask;
  if (!submitted.id) throw new HttpError("Seedance2AI returned no task ID.", 502);
  const task = await pollSeedanceTask(
    environment.seedanceApiKey,
    submitted.id,
    signal,
  );
  const video = await withSeedanceDownloadLimit(
    () => downloadSeedanceVideo(task.output?.video_url ?? "", signal, resolveHost),
    signal,
  );
  const finalVideo = exactAudioOverlays.length
    ? {
        dataBase64: (await mixExactAudioIntoSeedanceVideo(
          Buffer.from(video.dataBase64, "base64"),
          exactAudioOverlays,
          durationSeconds,
        )).toString("base64"),
        mimeType: "video/mp4",
      }
    : video;
  return {
    ...finalVideo,
    provider: "seedance",
    model: task.model?.trim() || submitted.model?.trim() || SEEDANCE_MODEL,
    durationSeconds,
  };
}

function optionError(
  provider: GeneratedOption["provider"],
  model: string,
  error: unknown,
  concept?: CharacterConcept,
): GeneratedOption {
  return {
    provider,
    model,
    error: error instanceof Error ? error.message : "Generation failed.",
    conceptTitle: concept?.title,
    conceptBrief: concept?.visualBrief,
    conceptSource: concept?.source,
  };
}

async function generateOptions(
  environment: ProviderEnvironment,
  request: GenerationRequest,
  signal?: AbortSignal,
): Promise<GeneratedOption[]> {
  const optionCount = normalizeOptionCount(request.optionCount);
  if (request.purpose === "scene-video") {
    if (optionCount !== 1) {
      throw new HttpError("Scene video options must be submitted one at a time.");
    }
    const optionIndex = normalizeOptionIndex(request.optionIndex);
    const batchOptionCount = totalOptionCount(request);
    if (optionIndex + optionCount > batchOptionCount) {
      throw new HttpError("The requested Seedance option range exceeds its batch size.");
    }
    const settled = await Promise.allSettled(
      Array.from({ length: optionCount }, (_, index) =>
        generateSeedanceOption(environment, request, optionIndex + index, signal),
      ),
    );
    signal?.throwIfAborted();
    return settled.map((result) =>
      result.status === "fulfilled"
        ? result.value
        : optionError("seedance", SEEDANCE_MODEL, result.reason),
    );
  }
  if (request.purpose === "character-voice") {
    return generateVoiceOptions(environment, request, optionCount);
  }
  if (request.purpose.endsWith("image") || request.purpose === "character-sheet") {
    let characterConcepts: CharacterConcept[] | undefined;
    if (request.purpose === "character-sheet") {
      const identityLocked = request.references?.some(
        (reference) => reference.role === "character-identity",
      ) ?? false;
      if (identityLocked) {
        characterConcepts = fallbackCharacterConcepts(optionCount, true);
      } else {
        try {
          characterConcepts = await planCharacterConcepts(environment, request, optionCount);
        } catch (error) {
          characterConcepts = fallbackCharacterConcepts(
            optionCount,
            false,
            request.explorationKey,
          );
          console.warn(
            "Show Maker used local character concept fallbacks:",
            error instanceof Error ? error.message : "Concept planning failed.",
          );
        }
      }
    }
    const settled = await Promise.allSettled(
      Array.from({ length: optionCount }, (_, index) =>
        generateOpenAiOption(
          environment,
          request,
          index,
          characterConcepts?.[index],
        ),
      ),
    );
    return settled.map((result, index) =>
      result.status === "fulfilled"
        ? result.value
        : optionError(
            "openai",
            environment.openAiImageModel,
            result.reason,
            characterConcepts?.[index],
          ),
    );
  }
  const settled = await Promise.allSettled(
    Array.from({ length: optionCount }, (_, index) =>
      generateElevenLabsAudioOption(environment, request, index),
    ),
  );
  return settled.map((result) =>
    result.status === "fulfilled"
      ? result.value
      : optionError("elevenlabs", "ElevenLabs", result.reason),
  );
}

async function promoteVoice(
  environment: ProviderEnvironment,
  request: PromoteVoiceRequest,
) {
  if (!environment.elevenLabsApiKey) {
    throw new HttpError("ElevenLabs key was not found in Show Maker's local .env file.", 503);
  }
  const rawDescription = requirePrompt(request.description);
  const description = (
    rawDescription.length >= 20
      ? rawDescription
      : `Character voice for ${request.name.trim() || "Show Maker character"}. ${rawDescription}`
  ).slice(0, 1000);
  const generatedVoiceId = requirePrompt(request.generatedVoiceId);
  const response = await fetch("https://api.elevenlabs.io/v1/text-to-voice", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "xi-api-key": environment.elevenLabsApiKey,
    },
    body: JSON.stringify({
      voice_name: request.name.trim() || "Show Maker character",
      voice_description: description,
      generated_voice_id: generatedVoiceId,
      played_not_selected_voice_ids: request.playedNotSelectedVoiceIds?.filter(
        (id) => id && id !== generatedVoiceId,
      ),
      labels: { source: "show-maker" },
    }),
  });
  await assertUpstream(response, "ElevenLabs");
  const body = (await response.json()) as { voice_id?: string };
  if (!body.voice_id) throw new HttpError("ElevenLabs returned no saved voice ID.", 502);
  return { voiceId: body.voice_id };
}

function stagingRuntimeKey(configuration: ReferenceStagingConfiguration) {
  return JSON.stringify(configuration);
}

function createReferenceStagingRuntime(
  configuration: ReferenceStagingConfiguration,
): ReferenceStagingRuntime {
  return {
    config: configuration,
    client: new S3Client({
      endpoint: configuration.endpoint,
      region: configuration.region,
      credentials: {
        accessKeyId: configuration.accessKeyId,
        secretAccessKey: configuration.secretAccessKey,
      },
      forcePathStyle: configuration.forcePathStyle,
    }),
  };
}

async function stageMediaReference(
  environment: ProviderEnvironment,
  request: IncomingMessage,
  stagedMedia: Map<string, StagedMediaRecord>,
  stagingRuntimes: Map<string, ReferenceStagingRuntime>,
  localMediaServer: LocalMediaServer,
) {
  const mediaKind = parseGenerationMediaKind(
    request.headers["x-show-maker-media-kind"],
  );
  const sourceMimeType = parseMediaContentType(request, mediaKind);
  const sourceBytes = await readRawMedia(request, mediaKind);
  const prepared = await prepareStagedMedia(
    mediaKind,
    sourceMimeType,
    sourceBytes,
  );
  const { bytes, mimeType, durationSeconds } = prepared;
  const configuration = environment.referenceStaging;
  if (!configuration) {
    const unsupported = quickTunnelSupportError();
    if (unsupported) throw new HttpError(unsupported, 503);
    const staged = await localMediaServer.stage(
      bytes,
      mediaKind,
      mimeType,
      durationSeconds,
      mediaKind === "audio" ? sourceBytes : undefined,
      mediaKind === "audio" ? sourceMimeType : undefined,
    );
    return {
      stagingId: staged.stagingId,
      ...(durationSeconds === undefined
        ? {}
        : { durationSeconds }),
    };
  }

  const runtimeKey = stagingRuntimeKey(configuration);
  let runtime = stagingRuntimes.get(runtimeKey);
  if (!runtime) {
    runtime = createReferenceStagingRuntime(configuration);
    stagingRuntimes.set(runtimeKey, runtime);
  }
  const stagingId = randomBytes(24).toString("base64url");
  const extension = seedanceReferenceExtension(mimeType, mediaKind);
  if (!extension) {
    throw new HttpError(`Seedance 2.5 rejected the ${mediaKind} reference format.`);
  }
  const objectKey = `show-maker/${stagingId.slice(0, 2)}/${stagingId}.${extension}`;
  await runtime.client.send(
    new PutObjectCommand({
      Bucket: configuration.bucket,
      Key: objectKey,
      Body: bytes,
      ContentLength: bytes.byteLength,
      ContentType: mimeType,
      CacheControl: "private, no-store",
    }),
  );
  stagedMedia.set(stagingId, {
    stagingId,
    objectKey,
    mediaKind,
    mimeType,
    durationSeconds,
    sourceBytes: mediaKind === "audio" ? sourceBytes : undefined,
    sourceMimeType: mediaKind === "audio" ? sourceMimeType : undefined,
    runtime,
  });
  return {
    stagingId,
    ...(durationSeconds === undefined
      ? {}
      : { durationSeconds }),
  };
}

function normalizedStagingIds(value: unknown) {
  if (!Array.isArray(value) || value.length > 64) {
    throw new HttpError("stagingIds must be an array of at most 64 IDs.");
  }
  const ids = value.map((candidate) => {
    if (typeof candidate !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(candidate)) {
      throw new HttpError("stagingIds contains an invalid ID.");
    }
    return candidate;
  });
  return [...new Set(ids)];
}

async function releaseS3MediaReferences(
  stagingIds: string[],
  stagedMedia: Map<string, StagedMediaRecord>,
) {
  let released = 0;
  let failed = 0;
  const results = await Promise.allSettled(stagingIds.map(async (stagingId) => {
    const record = stagedMedia.get(stagingId);
    if (!record) return false;
    await record.runtime.client.send(
      new DeleteObjectCommand({
        Bucket: record.runtime.config.bucket,
        Key: record.objectKey,
      }),
    );
    stagedMedia.delete(stagingId);
    return true;
  }));
  for (const result of results) {
    if (result.status === "fulfilled") {
      if (result.value) released += 1;
    } else {
      failed += 1;
    }
  }
  return { released, failed };
}

async function releaseMediaReferences(
  stagingIds: unknown,
  stagedMedia: Map<string, StagedMediaRecord>,
  localMediaServer: LocalMediaServer,
) {
  const ids = normalizedStagingIds(stagingIds);
  const [s3, local] = await Promise.all([
    releaseS3MediaReferences(ids, stagedMedia),
    localMediaServer.release(ids),
  ]);
  const released = s3.released + local.released;
  const failed = s3.failed + local.failed;
  if (failed > 0) {
    throw new HttpError(
      `Show Maker removed ${released} staged reference${released === 1 ? "" : "s"}, but ${failed} could not be deleted. Local temporary files are removed when Show Maker closes; an S3/R2 lifecycle rule can remove remote fallbacks.`,
      502,
    );
  }
  return { released };
}

async function resolveS3StagedMedia(
  stagingId: string,
  stagedMedia: Map<string, StagedMediaRecord>,
): Promise<ResolvedStagingMedia | undefined> {
  const record = stagedMedia.get(stagingId);
  if (!record) return undefined;
  const mediaUrl = await getSignedUrl(
    record.runtime.client,
    new GetObjectCommand({
      Bucket: record.runtime.config.bucket,
      Key: record.objectKey,
    }),
    { expiresIn: record.runtime.config.urlTtlSeconds },
  );
  return {
    mediaKind: record.mediaKind,
    mediaUrl: assertHttpsMediaUrl(mediaUrl),
    durationSeconds: record.durationSeconds,
    sourceBytes: record.sourceBytes,
    sourceMimeType: record.sourceMimeType,
  };
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal) {
  if (signal.aborted) throw signal.reason;
  return await new Promise<T>((resolve, reject) => {
    const finish = (callback: () => void) => {
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
    if (signal.aborted) onAbort();
  });
}

function tunnelReachabilityError(error: unknown) {
  const detail = error instanceof Error ? ` ${error.message}` : "";
  return new HttpError(
    `The automatic reference tunnel could not be reached. No Seedance task was started.${detail}`,
    503,
  );
}

export function providerBridgePlugin(): Plugin {
  const bridgeToken = randomBytes(32).toString("base64url");
  const stagedMedia = new Map<string, StagedMediaRecord>();
  const stagingRuntimes = new Map<string, ReferenceStagingRuntime>();
  const localMediaServer = new LocalMediaServer();
  const quickTunnelManager = createQuickTunnelManager();
  let cachedTunnelAddresses:
    | { publicUrl: string; promise: Promise<string[]> }
    | undefined;
  const getTunnelAddresses = (publicUrl: string) => {
    if (cachedTunnelAddresses?.publicUrl === publicUrl) {
      return cachedTunnelAddresses.promise;
    }
    let tracked: Promise<string[]>;
    tracked = waitForTryCloudflareAddresses(publicUrl).catch((error) => {
      if (cachedTunnelAddresses?.promise === tracked) {
        cachedTunnelAddresses = undefined;
      }
      throw error;
    });
    cachedTunnelAddresses = { publicUrl, promise: tracked };
    return tracked;
  };
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => {
    cleanupPromise ??= (async () => {
      cachedTunnelAddresses = undefined;
      stagingRuntimes.forEach((runtime) => runtime.client.destroy());
      await Promise.allSettled([
        quickTunnelManager.stop(),
        localMediaServer.close(),
      ]);
    })();
    return cleanupPromise;
  };
  return {
    name: "show-maker-provider-bridge",
    closeBundle: cleanup,
    transformIndexHtml() {
      return [
        {
          tag: "meta",
          attrs: { name: "show-maker-provider-token", content: bridgeToken },
          injectTo: "head",
        },
      ];
    },
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        if (!pathname.startsWith("/api/providers/")) return next();

        try {
          assertLocalRequest(request);
          const environment = await loadProviderEnvironment();

          if (pathname === "/api/providers/status" && request.method === "GET") {
            sendJson(response, 200, providerStatus(environment));
            return;
          }

          if (pathname === "/api/providers/verify" && request.method === "POST") {
            assertAuthorizedMutation(request, bridgeToken);
            sendJson(response, 200, { authorized: true });
            return;
          }

          if (pathname === "/api/providers/media/stage" && request.method === "POST") {
            assertAuthorizedMutation(request, bridgeToken);
            sendJson(
              response,
              200,
              await stageMediaReference(
                environment,
                request,
                stagedMedia,
                stagingRuntimes,
                localMediaServer,
              ),
            );
            return;
          }

          if (pathname === "/api/providers/media/release" && request.method === "POST") {
            assertAuthorizedMutation(request, bridgeToken);
            const body = await readJson<{ stagingIds?: unknown }>(request);
            sendJson(
              response,
              200,
              await releaseMediaReferences(
                body.stagingIds,
                stagedMedia,
                localMediaServer,
              ),
            );
            return;
          }

          if (pathname === "/api/providers/storyboard/plan" && request.method === "POST") {
            assertAuthorizedMutation(request, bridgeToken);
            const controller = new AbortController();
            const abortOnDisconnect = () => {
              if (!response.writableEnded) {
                controller.abort(new DOMException("The client disconnected.", "AbortError"));
              }
            };
            request.once("aborted", abortOnDisconnect);
            response.once("close", abortOnDisconnect);
            try {
              const body = await readJson<StoryboardPlanRequest>(request);
              const beats = await planStoryboard(environment, body, controller.signal);
              if (!controller.signal.aborted) sendJson(response, 200, { beats });
            } finally {
              request.off("aborted", abortOnDisconnect);
              response.off("close", abortOnDisconnect);
            }
            return;
          }

          if (pathname === "/api/providers/generate" && request.method === "POST") {
            assertAuthorizedMutation(request, bridgeToken);
            const controller = new AbortController();
            const abortOnDisconnect = () => {
              if (!response.writableEnded) {
                controller.abort(new DOMException("The client disconnected.", "AbortError"));
              }
            };
            request.once("aborted", abortOnDisconnect);
            response.once("close", abortOnDisconnect);
            let tunnelLease: QuickTunnelLease | undefined;
            try {
              const body = await readJson<GenerationRequest>(request);
              const localReferenceIds = new Set(
                (body.mediaReferences ?? [])
                  .map((reference) => reference.stagingId)
                  .filter((stagingId) => localMediaServer.has(stagingId)),
              );
              if (localReferenceIds.size > 0) {
                tunnelLease = await quickTunnelManager.acquire(
                  await localMediaServer.port(),
                );
              }
              let tunnelAddresses: string[] | undefined;
              if (tunnelLease) {
                try {
                  tunnelAddresses = await awaitWithAbort(
                    getTunnelAddresses(tunnelLease.publicUrl),
                    controller.signal,
                  );
                } catch (error) {
                  if (controller.signal.aborted) throw error;
                  if (cachedTunnelAddresses?.publicUrl === tunnelLease?.publicUrl) {
                    cachedTunnelAddresses = undefined;
                  }
                  throw tunnelReachabilityError(error);
                }
              }
              const mediaReferences = await hydrateGenerationMediaReferences(
                body.mediaReferences,
                async (stagingId) => {
                  const s3Media = await resolveS3StagedMedia(stagingId, stagedMedia);
                  if (s3Media) return s3Media;
                  return tunnelLease
                    ? localMediaServer.resolve(stagingId, tunnelLease.publicUrl)
                    : undefined;
                },
                body.purpose === "scene-video"
                  ? Number(seedanceDuration(body.durationSeconds))
                  : undefined,
              );
              if (localReferenceIds.size > 0) {
                try {
                  await Promise.all(
                    mediaReferences
                      .filter((reference) => localReferenceIds.has(reference.stagingId))
                      .map((reference) => probeTryCloudflareMedia(
                        reference.mediaUrl as string,
                        tunnelAddresses ?? [],
                        controller.signal,
                      )),
                  );
                } catch (error) {
                  if (controller.signal.aborted) throw error;
                  if (cachedTunnelAddresses?.publicUrl === tunnelLease?.publicUrl) {
                    cachedTunnelAddresses = undefined;
                  }
                  throw tunnelReachabilityError(error);
                }
              }
              let options: GeneratedOption[];
              try {
                options = await generateOptions(
                  environment,
                  { ...body, mediaReferences },
                  controller.signal,
                );
              } catch (error) {
                if (localReferenceIds.size > 0) {
                  console.info(
                    `[Show Maker] Reference fetch diagnostics: ${localMediaServer.accessSummary(localReferenceIds)}`,
                  );
                }
                throw error;
              }
              if (
                localReferenceIds.size > 0 &&
                options.some((option) => option.error)
              ) {
                console.info(
                  `[Show Maker] Reference fetch diagnostics: ${localMediaServer.accessSummary(localReferenceIds)}`,
                );
              }
              if (!controller.signal.aborted) sendJson(response, 200, { options });
            } finally {
              await tunnelLease?.release().catch(() => undefined);
              request.off("aborted", abortOnDisconnect);
              response.off("close", abortOnDisconnect);
            }
            return;
          }

          if (pathname === "/api/providers/voices/promote" && request.method === "POST") {
            assertAuthorizedMutation(request, bridgeToken);
            const body = await readJson<PromoteVoiceRequest>(request);
            sendJson(response, 200, await promoteVoice(environment, body));
            return;
          }

          sendJson(response, 404, { error: "Provider route not found." });
        } catch (error) {
          if (response.destroyed || response.writableEnded) return;
          const status = error instanceof HttpError ? error.status : 500;
          const message = error instanceof Error ? error.message : "Provider bridge failed.";
          sendJson(response, status, { error: message });
        }
      });
      server.httpServer?.once("close", () => {
        void cleanup();
      });
    },
  };
}
