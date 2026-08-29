import type {
  GenerationReferenceRole,
  GeneratorPurpose,
  SeedanceReferenceChannel,
  ShowLanguageCode,
} from "../domain/model";
import type { GenerationMediaReferenceRole } from "../domain/references";

export interface ProviderConnectionStatus {
  available: boolean;
  credentialDetected?: boolean;
  label: string;
  detail: string;
  model: string;
}

export interface ProviderStatus {
  bridge: "ready" | "unavailable";
  credentialSource: string;
  referenceStaging: {
    available: boolean;
    readiness: "ready" | "on-demand" | "unavailable";
    label: string;
    detail: string;
  };
  providers: {
    openai: ProviderConnectionStatus;
    elevenlabs: ProviderConnectionStatus;
    seedance: ProviderConnectionStatus;
  };
}

export interface GenerationReferencePayload {
  name: string;
  /** Exact inline @ token when the image was attached from a prompt. */
  promptToken?: string;
  /** Relationship-specific direction for how this input should be used. */
  description?: string;
  mimeType: string;
  dataBase64: string;
  role: GenerationReferenceRole;
}

export interface ProviderMediaReference {
  stagingId: string;
  name: string;
  mediaKind: "image" | "audio" | "video";
  role: GenerationMediaReferenceRole;
  description?: string;
}

export interface ProviderNativeDialogueCue {
  speaker: string;
  text: string;
  direction?: string;
  /** Exact staged line recording that should drive this cue when available. */
  referenceName?: string;
  startSeconds: number;
  endSeconds: number;
}

export interface ProviderGenerationRequest {
  purpose: GeneratorPurpose;
  prompt: string;
  stylePrompt?: string;
  referenceText?: string[];
  references?: GenerationReferencePayload[];
  mediaReferences?: ProviderMediaReference[];
  seedanceChannel?: SeedanceReferenceChannel;
  optionCount: number;
  totalOptionCount: number;
  optionIndex?: number;
  canvas: { width: number; height: number };
  durationSeconds?: number;
  allowMusic?: boolean;
  nativeDialogue?: ProviderNativeDialogueCue[];
  voiceId?: string;
  speechText?: string;
  direction?: string;
  languageCode: ShowLanguageCode;
  voicePreviewText: string;
  explorationKey: string;
}

export interface ProviderGenerationOption {
  dataBase64?: string;
  mimeType?: string;
  provider: string;
  model: string;
  generatedVoiceId?: string;
  durationSeconds?: number;
  conceptTitle?: string;
  conceptBrief?: string;
  conceptSource?: "planned" | "fallback";
  previewText?: string;
  languageCode?: string;
  error?: string;
}

export interface ProviderSeedancePromptBudgetSection {
  /** Human-readable prompt component, such as scene brief or media manifest. */
  label: string;
  characters: number;
}

export interface ProviderSeedancePromptBudget {
  used: number;
  max: number;
  /** Required prompt text before optional media-reference descriptions. */
  baseCharacters?: number;
  /** Optional reference-description text admitted within the remaining budget. */
  referenceDescriptionCharacters?: number;
  /** Optional while older local provider bridges return only promptLength. */
  sections?: ProviderSeedancePromptBudgetSection[];
}

export interface ProviderSeedanceRequestPreview {
  paidTaskStarted: false;
  authorization: "redacted";
  mediaManifest: Array<{
    mediaUrlIndex: number;
    name: string;
    mediaKind: "image" | "audio" | "video";
    role: string;
    durationSeconds?: number;
  }>;
  requests: Array<{
    option: number;
    endpoint: string;
    method: "POST";
    headers: Record<string, string>;
    promptLength: number;
    /** Diagnostic metadata only; it is not part of the outbound Seedance body. */
    promptBudget?: ProviderSeedancePromptBudget;
    body: {
      mode: "text-to-video" | "media-to-video";
      channel: "standard" | "real";
      prompt: string;
      media_urls?: string[];
      aspect_ratio: string;
      duration: string;
      resolution: string;
      generate_audio: boolean;
    };
  }>;
}

export interface ProviderStoryboardReference {
  id: string;
  token: string;
}

export interface ProviderStoryboardPlanRequest {
  prompt: string;
  durationSeconds: number;
  languageCode: ShowLanguageCode;
  references: ProviderStoryboardReference[];
}

export interface ProviderStoryboardBeat {
  durationSeconds: number;
  prompt: string;
  referenceIds: string[];
}

const unavailableStatus: ProviderStatus = {
  bridge: "unavailable",
  credentialSource: "Local provider bridge unavailable",
  referenceStaging: {
    available: false,
    readiness: "unavailable",
    label: "Reference staging",
    detail: "Local provider bridge unavailable",
  },
  providers: {
    openai: {
      available: false,
      label: "OpenAI",
      detail: "Images and visual development",
      model: "Unavailable",
    },
    elevenlabs: {
      available: false,
      label: "ElevenLabs",
      detail: "Voice design, dialog, music, and sound",
      model: "Unavailable",
    },
    seedance: {
      available: false,
      label: "Seedance",
      detail: "Scene video generation",
      model: "Not configured",
    },
  },
};

async function responseJson<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => ({}))) as { error?: unknown } & T;
  if (!response.ok) {
    throw new Error(
      typeof body.error === "string" ? body.error : `Provider request failed (${response.status}).`,
    );
  }
  return body;
}

function providerMutationToken() {
  const token = document
    .querySelector<HTMLMetaElement>('meta[name="show-maker-provider-token"]')
    ?.content;
  if (!token) throw new Error("The local provider bridge is not available in this build.");
  return token;
}

function providerMutationHeaders() {
  return {
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-Show-Maker-Provider-Token": providerMutationToken(),
  };
}

export async function normalizeSeedanceImage(blob: Blob) {
  const mimeType = blob.type.split(";", 1)[0]?.trim().toLowerCase();
  if (mimeType === "image/png" || mimeType === "image/jpeg") return blob;
  if (typeof createImageBitmap !== "function") {
    throw new Error("This browser cannot prepare the image reference for Seedance.");
  }
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("The image reference could not be prepared for Seedance.");
    context.drawImage(bitmap, 0, 0);
    const normalized = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (result) => result
          ? resolve(result)
          : reject(new Error("The image reference could not be converted for Seedance.")),
        "image/png",
      );
    });
    return normalized;
  } finally {
    bitmap.close();
  }
}

export async function stageProviderMedia(
  blob: Blob,
  mediaKind: ProviderMediaReference["mediaKind"],
): Promise<{ stagingId: string; durationSeconds?: number }> {
  const stagedBlob = mediaKind === "image"
    ? await normalizeSeedanceImage(blob)
    : blob;
  const response = await fetchWithTimeout("/api/providers/media/stage", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": stagedBlob.type || "application/octet-stream",
      "X-Show-Maker-Provider-Token": providerMutationToken(),
      "X-Show-Maker-Media-Kind": mediaKind,
    },
    body: stagedBlob,
  }, 10 * 60_000);
  return responseJson<{ stagingId: string; durationSeconds?: number }>(response);
}

export async function releaseProviderMedia(stagingIds: string[]): Promise<void> {
  if (!stagingIds.length) return;
  const response = await fetchWithTimeout("/api/providers/media/release", {
    method: "POST",
    headers: providerMutationHeaders(),
    body: JSON.stringify({ stagingIds }),
  });
  await responseJson<{ released: number }>(response);
}

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs = 180_000,
) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("The provider timed out. Generate again to retry.");
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

export async function fetchProviderStatus(signal?: AbortSignal): Promise<ProviderStatus> {
  try {
    const response = await fetch("/api/providers/status", {
      signal,
      headers: { Accept: "application/json" },
    });
    const status = await responseJson<ProviderStatus>(response);
    const verification = await fetch("/api/providers/verify", {
      method: "POST",
      signal,
      headers: providerMutationHeaders(),
      body: "{}",
    });
    await responseJson<{ authorized: true }>(verification);
    return status;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return unavailableStatus;
  }
}

export async function requestProviderGeneration(
  request: ProviderGenerationRequest,
): Promise<ProviderGenerationOption[]> {
  const response = await fetchWithTimeout("/api/providers/generate", {
    method: "POST",
    headers: providerMutationHeaders(),
    body: JSON.stringify(request),
  }, request.purpose === "scene-video" ? 35 * 60_000 : 180_000);
  return (await responseJson<{ options: ProviderGenerationOption[] }>(response)).options;
}

export async function requestSeedancePreview(
  request: ProviderGenerationRequest,
): Promise<ProviderSeedanceRequestPreview> {
  const response = await fetchWithTimeout("/api/providers/seedance/preview", {
    method: "POST",
    headers: providerMutationHeaders(),
    body: JSON.stringify(request),
  }, 10 * 60_000);
  return (await responseJson<{ preview: ProviderSeedanceRequestPreview }>(response)).preview;
}

export async function requestStoryboardPlan(
  request: ProviderStoryboardPlanRequest,
): Promise<ProviderStoryboardBeat[]> {
  const response = await fetchWithTimeout("/api/providers/storyboard/plan", {
    method: "POST",
    headers: providerMutationHeaders(),
    body: JSON.stringify(request),
  }, 90_000);
  return (await responseJson<{ beats: ProviderStoryboardBeat[] }>(response)).beats;
}

export async function promoteDesignedVoice(request: {
  name: string;
  description: string;
  generatedVoiceId: string;
  playedNotSelectedVoiceIds?: string[];
}): Promise<string> {
  const response = await fetchWithTimeout("/api/providers/voices/promote", {
    method: "POST",
    headers: providerMutationHeaders(),
    body: JSON.stringify(request),
  });
  return (await responseJson<{ voiceId: string }>(response)).voiceId;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Could not read reference media."));
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const separator = result.indexOf(",");
      if (separator < 0) reject(new Error("Could not encode reference media."));
      else resolve(result.slice(separator + 1));
    };
    reader.readAsDataURL(blob);
  });
}

export function base64ToBlob(dataBase64: string, mimeType: string): Blob {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType });
}
