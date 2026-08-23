import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Plugin } from "vite";

const AI_ASSETS_ENV = path.resolve(
  process.cwd(),
  "../AI Assets Library/demos/space-invaders/.env",
);
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const MAX_REFERENCE_BYTES = 12 * 1024 * 1024;
const MAX_REFERENCES = 16;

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
  | "scene-video"
  | "dialogue-audio";

interface ProviderReference {
  name: string;
  mimeType: string;
  dataBase64: string;
  role: "style" | "identity";
}

interface GenerationRequest {
  purpose: GeneratorPurpose;
  prompt: string;
  stylePrompt?: string;
  referenceText?: string[];
  references?: ProviderReference[];
  optionCount?: number;
  canvas?: { width: number; height: number };
  durationSeconds?: number;
  voiceId?: string;
  speechText?: string;
  direction?: string;
}

interface PromoteVoiceRequest {
  name: string;
  description: string;
  generatedVoiceId: string;
  playedNotSelectedVoiceIds?: string[];
}

interface SharedEnvironment {
  openAiApiKey?: string;
  elevenLabsApiKey?: string;
  openAiImageModel: string;
  elevenLabsOutputFormat: string;
  source: string;
}

interface GeneratedOption {
  dataBase64?: string;
  mimeType?: string;
  provider: "openai" | "elevenlabs";
  model: string;
  generatedVoiceId?: string;
  durationSeconds?: number;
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

async function loadSharedEnvironment(): Promise<SharedEnvironment> {
  const configuredPath = process.env.SHOW_MAKER_SHARED_ENV_PATH;
  const envPath = configuredPath ? path.resolve(configuredPath) : AI_ASSETS_ENV;
  let fileValues: Record<string, string> = {};
  let source = configuredPath ? "Configured shared environment" : "AI Assets Library";

  try {
    fileValues = parseEnv(await readFile(envPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    source = "Process environment";
  }

  return {
    openAiApiKey: process.env.OPENAI_API_KEY ?? fileValues.OPENAI_API_KEY,
    elevenLabsApiKey: process.env.ELEVENLABS_API_KEY ?? fileValues.ELEVENLABS_API_KEY,
    openAiImageModel:
      process.env.OPENAI_IMAGE_MODEL ?? fileValues.OPENAI_IMAGE_MODEL ?? "gpt-image-2",
    elevenLabsOutputFormat:
      process.env.ELEVENLABS_OUTPUT_FORMAT ??
      fileValues.ELEVENLABS_OUTPUT_FORMAT ??
      "mp3_44100_128",
    source,
  };
}

function providerStatus(environment: SharedEnvironment) {
  return {
    bridge: "ready" as const,
    credentialSource: environment.source,
    providers: {
      openai: {
        available: Boolean(environment.openAiApiKey),
        label: "OpenAI",
        detail: "Images and visual development",
        model: environment.openAiImageModel,
      },
      elevenlabs: {
        available: Boolean(environment.elevenLabsApiKey),
        label: "ElevenLabs",
        detail: "Voice design, dialog, music, and sound",
        model: "Eleven v3 / Music / SFX",
      },
      seedance: {
        available: false,
        label: "Seedance",
        detail: "Scene video generation",
        model: "Not configured",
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

function safeApiMessage(body: string, fallback: string) {
  try {
    const parsed = JSON.parse(body) as { detail?: unknown; error?: { message?: unknown } };
    const candidate = parsed.error?.message ?? parsed.detail;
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
};

const visualExplorationBriefs = [
  "Grounded anchor direction: make the most faithful, restrained interpretation of the brief with a clean, production-practical silhouette.",
  "Contrasting direction: explore a clearly different design language within the brief. Change at least three major unspecified design choices—not merely pose, crop, expression, or camera angle.",
  "Bold direction: pursue the most surprising credible interpretation allowed by the brief. Use a distinctly different silhouette, visual rhythm, materials, and accent palette while preserving every explicit constraint.",
] as const;

const purposeVariationFocus: Partial<Record<GeneratorPurpose, string>> = {
  "character-sheet":
    "The three outputs must feel like genuinely different casting/concept candidates. Vary facial geometry, body silhouette, hair treatment, costume construction, material language, and color accents wherever the user did not specify them.",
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
};

export function composeVisualPrompt(request: GenerationRequest, optionIndex: number) {
  const style = request.stylePrompt?.trim();
  const references = request.referenceText?.filter((value) => value.trim());
  return [
    visualDirections[request.purpose] ?? "Create a polished television production reference image.",
    `Subject and creative brief:\n${requirePrompt(request.prompt)}`,
    style ? `Shared show style:\n${style}` : undefined,
    references?.length ? `Referenced project notes:\n${references.join("\n\n")}` : undefined,
    `Concept exploration assignment for option ${optionIndex + 1} of 3:\n${visualExplorationBriefs[optionIndex] ?? visualExplorationBriefs[0]}`,
    purposeVariationFocus[request.purpose],
    "Treat the shared show style as the visual rendering language, not as a reason to repeat the same subject design. Honor all explicit facts and supplied identity references, but maximize variance across unspecified attributes.",
    "Do not add captions, labels, borders, contact-sheet UI, or watermarks unless the brief explicitly requests text.",
  ]
    .filter(Boolean)
    .join("\n\n");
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
  environment: SharedEnvironment,
  request: GenerationRequest,
  optionIndex: number,
): Promise<GeneratedOption> {
  if (!environment.openAiApiKey) {
    throw new HttpError("OpenAI key was not found in the AI Assets Library environment.", 503);
  }
  const references = request.references ?? [];
  if (references.length > MAX_REFERENCES) {
    throw new HttpError(`A generation can use at most ${MAX_REFERENCES} image references.`);
  }
  const requestBody = {
    model: environment.openAiImageModel,
    prompt: composeVisualPrompt(request, optionIndex),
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
      const role = reference.role === "style" ? "style" : "identity";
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
  };
}

async function generateVoiceOptions(
  environment: SharedEnvironment,
  request: GenerationRequest,
  optionCount: number,
): Promise<GeneratedOption[]> {
  if (!environment.elevenLabsApiKey) {
    throw new HttpError("ElevenLabs key was not found in the AI Assets Library environment.", 503);
  }
  const description = requirePrompt(request.prompt, 20).slice(0, 1000);
  const url = new URL("https://api.elevenlabs.io/v1/text-to-voice/design");
  url.searchParams.set("output_format", environment.elevenLabsOutputFormat);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "xi-api-key": environment.elevenLabsApiKey,
    },
    body: JSON.stringify({
      voice_description: description,
      model_id: "eleven_multilingual_ttv_v2",
      auto_generate_text: true,
      should_enhance: true,
    }),
  });
  await assertUpstream(response, "ElevenLabs");
  const body = (await response.json()) as {
    previews?: Array<{
      audio_base_64?: string;
      generated_voice_id?: string;
      media_type?: string;
      duration_secs?: number;
    }>;
  };
  const previews = (body.previews ?? [])
    .filter((preview) => preview.audio_base_64 && preview.generated_voice_id)
    .slice(0, optionCount)
    .map((preview) => ({
      dataBase64: preview.audio_base_64,
      mimeType: preview.media_type || "audio/mpeg",
      provider: "elevenlabs" as const,
      model: "eleven_multilingual_ttv_v2",
      generatedVoiceId: preview.generated_voice_id,
      durationSeconds: preview.duration_secs,
    }));
  if (!previews.length) throw new HttpError("ElevenLabs returned no voice previews.", 502);
  return previews;
}

function sanitizedDirection(value?: string) {
  return value
    ?.replace(/[\r\n]+/g, " ")
    .replace(/[\[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function composeAudioPrompt(request: GenerationRequest, optionIndex: number) {
  const related = request.referenceText?.filter((value) => value.trim());
  return [
    requirePrompt(request.prompt),
    related?.length ? `Creative references from this show:\n${related.join("\n\n")}` : undefined,
    `Create variation ${optionIndex + 1} of 3 with a distinct interpretation while preserving the requested identity and function.`,
  ]
    .filter(Boolean)
    .join("\n\n");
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
  environment: SharedEnvironment,
  request: GenerationRequest,
  optionIndex: number,
): Promise<GeneratedOption> {
  if (!environment.elevenLabsApiKey) {
    throw new HttpError("ElevenLabs key was not found in the AI Assets Library environment.", 503);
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
    const speech = requirePrompt(request.speechText ?? request.prompt);
    const direction = sanitizedDirection(request.direction);
    model = direction ? "eleven_v3" : "eleven_multilingual_v2";
    endpoint = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(request.voiceId)}`;
    body = {
      text: direction ? `[${direction}]\n${speech}` : speech,
      model_id: model,
      seed: Math.floor(Math.random() * 4_294_967_295),
    };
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
      force_instrumental: /\b(instrumental|no vocals?|without vocals?)\b/i.test(musicPrompt),
    };
  } else {
    endpoint = "https://api.elevenlabs.io/v1/sound-generation";
    model = "eleven_text_to_sound_v2";
    body = {
      text: composeAudioPrompt(request, optionIndex),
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

function optionError(provider: GeneratedOption["provider"], model: string, error: unknown): GeneratedOption {
  return {
    provider,
    model,
    error: error instanceof Error ? error.message : "Generation failed.",
  };
}

async function generateOptions(
  environment: SharedEnvironment,
  request: GenerationRequest,
): Promise<GeneratedOption[]> {
  const optionCount = normalizeOptionCount(request.optionCount);
  if (request.purpose === "scene-video") {
    throw new HttpError("Seedance is not configured yet. Upload remains available for scene clips.", 503);
  }
  if (request.purpose === "character-voice") {
    return generateVoiceOptions(environment, request, optionCount);
  }
  if (request.purpose.endsWith("image") || request.purpose === "character-sheet") {
    const settled = await Promise.allSettled(
      Array.from({ length: optionCount }, (_, index) =>
        generateOpenAiOption(environment, request, index),
      ),
    );
    return settled.map((result) =>
      result.status === "fulfilled"
        ? result.value
        : optionError("openai", environment.openAiImageModel, result.reason),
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
  environment: SharedEnvironment,
  request: PromoteVoiceRequest,
) {
  if (!environment.elevenLabsApiKey) {
    throw new HttpError("ElevenLabs key was not found in the AI Assets Library environment.", 503);
  }
  const description = requirePrompt(request.description, 20).slice(0, 1000);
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

export function providerBridgePlugin(): Plugin {
  const bridgeToken = randomBytes(32).toString("base64url");
  return {
    name: "show-maker-provider-bridge",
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
          const environment = await loadSharedEnvironment();

          if (pathname === "/api/providers/status" && request.method === "GET") {
            sendJson(response, 200, providerStatus(environment));
            return;
          }

          if (pathname === "/api/providers/verify" && request.method === "POST") {
            assertAuthorizedMutation(request, bridgeToken);
            sendJson(response, 200, { authorized: true });
            return;
          }

          if (pathname === "/api/providers/generate" && request.method === "POST") {
            assertAuthorizedMutation(request, bridgeToken);
            const body = await readJson<GenerationRequest>(request);
            sendJson(response, 200, { options: await generateOptions(environment, body) });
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
          const status = error instanceof HttpError ? error.status : 500;
          const message = error instanceof Error ? error.message : "Provider bridge failed.";
          sendJson(response, status, { error: message });
        }
      });
    },
  };
}
