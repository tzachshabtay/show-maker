import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildSeedanceVideoPayload,
  buildDialogueSpeechPayload,
  buildVoiceDesignPayload,
  composeSeedanceMediaReferenceInstructions,
  composeSeedancePrompt,
  composeVisualPrompt,
  fallbackCharacterConceptBriefs,
  generateSeedanceOption,
  hydrateGenerationMediaReferences,
  isPrivateNetworkAddress,
  mixExactAudioIntoSeedanceVideo,
  NO_BACKGROUND_MUSIC_INSTRUCTION,
  normalizeStoryboardBeatDurations,
  parseCharacterConceptResponse,
  parseStoryboardPlanResponse,
  planStoryboard,
  prepareStagedMedia,
  providerStatus,
  requestsMusicVocals,
  safeApiMessage,
  seedanceAspectRatio,
  seedanceResolution,
  validateSeedanceImageDimensions,
  validateSeedanceMediaReferences,
  validateSeedanceReferenceSize,
  validateSeedanceTimedMediaProbe,
} from "./providerBridge";

const seedanceMediaToolsAvailable = ["ffmpeg", "ffprobe"].every((executable) =>
  spawnSync(executable, ["-version"], { stdio: "ignore" }).status === 0,
);

function pcmWav(durationSeconds: number, frequency = 440) {
  const sampleRate = 8_000;
  const channelCount = 1;
  const bytesPerSample = 2;
  const sampleCount = Math.round(sampleRate * durationSeconds);
  const dataByteLength = sampleCount * channelCount * bytesPerSample;
  const wav = Buffer.alloc(44 + dataByteLength);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataByteLength, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channelCount, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * channelCount * bytesPerSample, 28);
  wav.writeUInt16LE(channelCount * bytesPerSample, 32);
  wav.writeUInt16LE(bytesPerSample * 8, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataByteLength, 40);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.round(Math.sin(2 * Math.PI * frequency * index / sampleRate) * 8_000);
    wav.writeInt16LE(sample, 44 + index * bytesPerSample);
  }
  return wav;
}

function h264Video(durationSeconds = 1.5) {
  const result = spawnSync(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=black:s=320x320:r=24:d=${durationSeconds}`,
      "-an",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "frag_keyframe+empty_moov",
      "-f",
      "mp4",
      "pipe:1",
    ],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(`Could not create short H.264 test video: ${result.stderr.toString()}`);
  }
  return Buffer.from(result.stdout);
}

function h264VideoWithAudioBed(
  durationSeconds = 4,
  frequency = 220,
) {
  const result = spawnSync(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=black:s=320x320:r=24:d=${durationSeconds}`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${frequency}:sample_rate=48000:duration=${durationSeconds}`,
      "-shortest",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-movflags",
      "frag_keyframe+empty_moov",
      "-f",
      "mp4",
      "pipe:1",
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(`Could not create H.264 test video with audio: ${result.stderr.toString()}`);
  }
  return Buffer.from(result.stdout);
}

function withTemporaryMedia<T>(bytes: Buffer, extension: string, inspect: (filename: string) => T) {
  const directory = mkdtempSync(path.join(tmpdir(), "show-maker-media-test-"));
  const filename = path.join(directory, `media.${extension}`);
  try {
    writeFileSync(filename, bytes);
    return inspect(filename);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function probeMedia(bytes: Buffer) {
  return withTemporaryMedia(bytes, "mp4", (filename) => {
    const result = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_type,codec_name,sample_rate,channels",
        "-of",
        "json",
        filename,
      ],
      { encoding: "utf8", maxBuffer: 1024 * 1024 },
    );
    if (result.status !== 0) {
      throw new Error(`Could not probe mixed media: ${result.stderr}`);
    }
    return JSON.parse(result.stdout) as {
      format?: { duration?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        sample_rate?: string;
        channels?: number;
      }>;
    };
  });
}

function copiedVideoStreamHash(bytes: Buffer) {
  return withTemporaryMedia(bytes, "mp4", (filename) => {
    const result = spawnSync(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-i",
        filename,
        "-map",
        "0:v:0",
        "-c:v",
        "copy",
        "-f",
        "data",
        "pipe:1",
      ],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    if (result.status !== 0) {
      throw new Error(`Could not hash copied video stream: ${result.stderr.toString()}`);
    }
    return createHash("sha256").update(result.stdout).digest("hex");
  });
}

function decodedAudioPcm(bytes: Buffer) {
  return withTemporaryMedia(bytes, "mp4", (filename) => {
    const result = spawnSync(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-i",
        filename,
        "-map",
        "0:a:0",
        "-ac",
        "1",
        "-ar",
        "48000",
        "-f",
        "s16le",
        "pipe:1",
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    if (result.status !== 0) {
      throw new Error(`Could not decode mixed audio: ${result.stderr.toString()}`);
    }
    return Buffer.from(result.stdout);
  });
}

function toneMagnitude(
  pcm: Buffer,
  frequency: number,
  startSeconds: number,
  durationSeconds: number,
) {
  const sampleRate = 48_000;
  const firstSample = Math.round(startSeconds * sampleRate);
  const sampleCount = Math.round(durationSeconds * sampleRate);
  let sine = 0;
  let cosine = 0;
  for (let index = 0; index < sampleCount; index += 1) {
    const sampleIndex = firstSample + index;
    const byteOffset = sampleIndex * 2;
    if (byteOffset + 1 >= pcm.byteLength) break;
    const sample = pcm.readInt16LE(byteOffset);
    const phase = 2 * Math.PI * frequency * index / sampleRate;
    sine += sample * Math.sin(phase);
    cosine += sample * Math.cos(phase);
  }
  return 2 * Math.hypot(sine, cosine) / sampleCount;
}

const hebrewAudition =
  "ברוכים הבאים לסיפון. לפני שנצא לדרך, נבדוק שכל המערכות פועלות ושכל אנשי הצוות מוכנים למשימה. גם ברגעים הקשים נשמור על קור רוח, נעבוד יחד, ונמצא את הדרך הביתה בשלום.";

const characterRequest = {
  purpose: "character-sheet" as const,
  prompt: "A guarded orbital signal engineer with a precise, practical presence.",
  stylePrompt: "Hand-painted retro-futurist prestige animation.",
};

describe("visual concept exploration", () => {
  it("provides concrete, deterministic fallback identities for an underspecified character", () => {
    const briefs = fallbackCharacterConceptBriefs(3);

    expect(briefs).toHaveLength(3);
    expect(fallbackCharacterConceptBriefs(3)).toEqual(briefs);
    expect(new Set(briefs).size).toBe(3);

    for (const brief of briefs) {
      expect(brief.length).toBeGreaterThan(100);
      expect(brief).toMatch(/silhouette|body (?:shape|build|proportions)/i);
      expect(brief).toMatch(/face|facial/i);
      expect(brief).toMatch(/hair|head treatment/i);
      expect(brief).toMatch(/costume|wardrobe|uniform/i);
      expect(brief).toMatch(/colou?r|palette|material/i);
      expect(brief).toMatch(/explicit|specified|user constraint/i);
    }
  });

  it("injects a different concrete identity brief into every image prompt", () => {
    const briefs = fallbackCharacterConceptBriefs(3);
    const prompts = briefs.map((brief, index) =>
      composeVisualPrompt(characterRequest, index, brief),
    );

    expect(new Set(prompts).size).toBe(3);
    prompts.forEach((prompt, index) => {
      expect(prompt).toContain(briefs[index]);
      expect(prompt).toContain(characterRequest.prompt);
      expect(prompt).toContain(characterRequest.stylePrompt);
    });
  });

  it("describes the configured image batch size without claiming three options", () => {
    const prompt = composeVisualPrompt(
      { ...characterRequest, optionCount: 2, totalOptionCount: 2 },
      1,
      "A distinct second casting concept.",
    );

    expect(prompt).toContain("option 2 of 2");
    expect(prompt).not.toContain("of 3");
  });

  it("keeps each option isolated to its assigned concept", () => {
    const concepts = [
      "CONCEPT_ALPHA: an older, compact captain with a triangular face and cropped silver hair.",
      "CONCEPT_BETA: a young, very tall captain with an oval face and a cloud of black curls.",
      "CONCEPT_GAMMA: a broad, middle-aged captain with a square face and a shaved head.",
    ];

    concepts.forEach((assignedConcept, optionIndex) => {
      const prompt = composeVisualPrompt(characterRequest, optionIndex, assignedConcept);
      expect(prompt).toContain(assignedConcept);
      concepts.forEach((otherConcept, otherIndex) => {
        if (otherIndex !== optionIndex) expect(prompt).not.toContain(otherConcept);
      });
    });
  });

  it("does not identity-lock a person incidentally shown in a content reference", () => {
    const prompt = composeVisualPrompt(
      {
        ...characterRequest,
        references: [
          {
            name: "bridge-prop.png",
            mimeType: "image/png",
            dataBase64: "unused-in-prompt-test",
            role: "content" as const,
          },
        ],
      },
      0,
      "A new captain with a distinct face, body silhouette, hair treatment, and uniform.",
    );

    expect(prompt).toContain("No character-identity reference is present");
    expect(prompt).toContain("Do not copy the face, body, hair, age, or identity");
    expect(prompt).not.toContain("An identity reference is present: preserve that person's identity");
  });

  it("keeps explicit character facts authoritative in every concept", () => {
    const constrainedRequest = {
      ...characterRequest,
      prompt:
        "A 70-year-old Japanese woman spaceship captain with a shaved head and a red flight suit.",
    };
    const briefs = fallbackCharacterConceptBriefs(3);

    briefs.forEach((brief, index) => {
      const prompt = composeVisualPrompt(constrainedRequest, index, brief);
      expect(prompt).toContain(constrainedRequest.prompt);
      expect(prompt).toContain("Honor all explicit facts and supplied identity references");
      expect(prompt).toMatch(/explicit|specified|user constraint/i);
    });
  });

  it("directs storyboard image batches to depict varied opening frames", () => {
    const prompt = composeVisualPrompt(
      {
        purpose: "storyboard-image",
        prompt: "The captain crosses the bridge and reaches the viewport.",
        optionCount: 3,
        totalOptionCount: 3,
      },
      1,
    );

    expect(prompt).toContain("storyboard opening frame");
    expect(prompt).toContain("precise instant at the beginning");
    expect(prompt).toContain("before its described action unfolds");
    expect(prompt).toContain("genuinely different");
    expect(prompt).toContain("camera placement");
    expect(prompt).toContain("option 2 of 3");
  });

  it("binds every named storyboard character to its exact uploaded image", () => {
    const prompt = composeVisualPrompt(
      {
        purpose: "storyboard-image",
        prompt:
          "@Captain sits in the center, with @Rachel and @Uri beside him; @Nathan remains in the background.",
        references: [
          {
            name: "Captain sheet",
            promptToken: "@Captain",
            mimeType: "image/png",
            dataBase64: "unused-in-prompt-test",
            role: "character-identity",
          },
          {
            name: "Rachel sheet",
            promptToken: "@Rachel",
            mimeType: "image/png",
            dataBase64: "unused-in-prompt-test",
            role: "character-identity",
          },
          {
            name: "Uri sheet",
            promptToken: "@Uri",
            mimeType: "image/png",
            dataBase64: "unused-in-prompt-test",
            role: "character-identity",
          },
          {
            name: "Nathan sheet",
            promptToken: "@Nathan",
            mimeType: "image/png",
            dataBase64: "unused-in-prompt-test",
            role: "character-identity",
          },
        ],
        optionCount: 3,
        totalOptionCount: 3,
      },
      0,
    );

    expect(prompt).toContain("Input image 1 — “@Captain” [character-identity]");
    expect(prompt).toContain("Input image 2 — “@Rachel” [character-identity]");
    expect(prompt).toContain("Input image 3 — “@Uri” [character-identity]");
    expect(prompt).toContain("Input image 4 — “@Nathan” [character-identity]");
    expect(prompt).toContain("exact image[] upload order");
    expect(prompt).toContain("Never swap, merge, average, duplicate, or substitute identities");
    expect(prompt).toContain("never promote a background character");
  });

  it("carries previous-beat timing direction on the first continuity image", () => {
    const prompt = composeVisualPrompt(
      {
        purpose: "storyboard-image",
        prompt: "The captain begins answering while everyone remains seated.",
        referenceText: [
          "Immediately preceding storyboard beat (Beat 1), whose described action has completed before the requested frame: everyone takes their assigned seat.",
        ],
        references: [{
          name: "Beat 1 frame",
          description:
            "This is the selected OPENING frame of the immediately preceding storyboard beat, not the requested frame. Infer the boundary state after that beat and render the first instant of the CURRENT beat.",
          mimeType: "image/png",
          dataBase64: "unused-in-prompt-test",
          role: "continuity",
        }],
      },
      0,
    );

    expect(prompt).toContain("Input image 1 — “Beat 1 frame” [continuity]");
    expect(prompt).toContain("Additional direction: This is the selected OPENING frame");
    expect(prompt).toContain("whose described action has completed before the requested frame");
    expect(prompt).toContain("first instant of the CURRENT beat");
  });

  it("accepts a prompt-specific plan with an empty locked-facts summary", () => {
    const identityAxisCodes = [
      {
        apparentAgeBand: "older-adult",
        genderPresentation: "masculine",
        skinToneRange: "tan",
        facialGeometry: "angular",
        bodySilhouette: "compact",
        hairSilhouette: "close-cropped",
      },
      {
        apparentAgeBand: "young-adult",
        genderPresentation: "feminine",
        skinToneRange: "brown",
        facialGeometry: "oval",
        bodySilhouette: "lithe",
        hairSilhouette: "long-curly",
      },
      {
        apparentAgeBand: "middle-aged",
        genderPresentation: "androgynous",
        skinToneRange: "light",
        facialGeometry: "square",
        bodySilhouette: "broad",
        hairSilhouette: "shaved",
      },
    ];
    const concepts = [
      ["Compact veteran", "older veteran", "angular face, cropped hair", "compact sturdy build", "worn utility uniform", "charcoal matte canvas", "heavy brows"],
      ["Lithe prodigy", "young technical prodigy", "oval face, long curls", "tall lithe build", "sleek asymmetric uniform", "ivory ceramic and blue", "bright observant eyes"],
      ["Ceremonial tactician", "mature formal tactician", "geometric face, shaved head", "broad statuesque build", "layered command mantle", "aubergine cloth and brass", "offset rank hardware"],
    ].map(([title, castingIdentity, faceAndHair, bodyAndSilhouette, wardrobe, paletteAndMaterials, distinctiveDetails], index) => ({
      title,
      identityAxisCodes: identityAxisCodes[index],
      castingIdentity,
      faceAndHair,
      bodyAndSilhouette,
      wardrobe,
      paletteAndMaterials,
      distinctiveDetails,
    }));

    const parsed = parseCharacterConceptResponse(
      {
        status: "completed",
        output_text: JSON.stringify({
          lockedFacts: "",
          identityDiversityPossible: true,
          concepts,
        }),
      },
      "captain of a spaceship",
      3,
    );

    expect(parsed.map((concept) => concept.title)).toEqual([
      "Compact veteran",
      "Lithe prodigy",
      "Ceremonial tactician",
    ]);
    parsed.forEach((concept) => {
      expect(concept.source).toBe("planned");
      expect(concept.visualBrief).toContain("captain of a spaceship");
    });

    expect(() =>
      parseCharacterConceptResponse(
        {
          status: "completed",
          output_text: JSON.stringify({
            lockedFacts: "spaceship captain",
            identityDiversityPossible: true,
            concepts: concepts.map((concept, index) => ({
              ...concepts[0],
              title: `Palette-only option ${index + 1}`,
              paletteAndMaterials: concept.paletteAndMaterials,
            })),
          }),
        },
        "captain of a spaceship",
        3,
      ),
    ).toThrow("person-level variance");
  });
});

describe("storyboard planning", () => {
  const storyboardRequest = {
    prompt: "A dog @dog runs to the house, barks, and then runs into the jungle.",
    durationSeconds: 10,
    languageCode: "en" as const,
    references: [{ id: "slot:dog-sheet", token: "@dog" }],
  };

  it("parses chronological beats and keeps exact durations that already sum correctly", () => {
    const beats = parseStoryboardPlanResponse(
      {
        status: "completed",
        output_text: JSON.stringify({
          beats: [
            { durationSeconds: 4, prompt: "[[SHOW_MAKER_REFERENCE_1]] runs toward the house." },
            { durationSeconds: 3, prompt: "[[SHOW_MAKER_REFERENCE_1]] stops and barks." },
            { durationSeconds: 3, prompt: "[[SHOW_MAKER_REFERENCE_1]] runs into the jungle." },
          ],
        }),
      },
      storyboardRequest,
    );

    expect(beats.map((beat) => beat.durationSeconds)).toEqual([4, 3, 3]);
    expect(beats.map((beat) => beat.referenceIds)).toEqual([
      ["slot:dog-sheet"],
      ["slot:dog-sheet"],
      ["slot:dog-sheet"],
    ]);
    expect(beats.every((beat) => beat.prompt.includes("@dog"))).toBe(true);
    expect(beats.some((beat) => beat.prompt.includes("SHOW_MAKER_REFERENCE"))).toBe(false);
  });

  it("round-trips a spaced Hebrew @ token and normalizes imprecise model timing", () => {
    const request = {
      prompt: "@הכלב הראשי רץ במסדרון ואז עוצר ליד הדלת.",
      durationSeconds: 10,
      languageCode: "he" as const,
      references: [{ id: "slot:hebrew-dog", token: "@הכלב הראשי" }],
    };
    const beats = parseStoryboardPlanResponse(
      {
        output: [{
          content: [{
            type: "output_text",
            text: JSON.stringify({
              beats: [
                { durationSeconds: 2, prompt: "[[SHOW_MAKER_REFERENCE_1]] רץ במסדרון." },
                { durationSeconds: 2, prompt: "[[SHOW_MAKER_REFERENCE_1]] מתקרב לדלת." },
                { durationSeconds: 2, prompt: "[[SHOW_MAKER_REFERENCE_1]] עוצר ליד הדלת." },
              ],
            }),
          }],
        }],
      },
      request,
    );

    expect(beats.map((beat) => beat.durationSeconds)).toEqual([4, 3, 3]);
    expect(beats.reduce((total, beat) => total + beat.durationSeconds, 0)).toBe(10);
    expect(beats.map((beat) => beat.prompt)).toEqual([
      "@הכלב הראשי רץ במסדרון.",
      "@הכלב הראשי מתקרב לדלת.",
      "@הכלב הראשי עוצר ליד הדלת.",
    ]);
  });

  it("keeps every stable ID when two project references share one visible @ token", () => {
    const duplicateLabelRequest = {
      prompt: "@Bridge appears through the window.",
      durationSeconds: 4,
      languageCode: "en" as const,
      references: [
        { id: "slot:bridge-location", token: "@Bridge" },
        { id: "text:bridge-description", token: "@Bridge" },
      ],
    };

    expect(parseStoryboardPlanResponse(
      {
        status: "completed",
        output_text: JSON.stringify({
          beats: [{
            durationSeconds: 4,
            prompt: "[[SHOW_MAKER_REFERENCE_1]] appears through the window.",
          }],
        }),
      },
      duplicateLabelRequest,
    )).toEqual([{
      durationSeconds: 4,
      prompt: "@Bridge appears through the window.",
      referenceIds: ["slot:bridge-location", "text:bridge-description"],
    }]);
  });

  it("keeps beat references in prompt order instead of sorting them by token length", () => {
    const request = {
      prompt:
        "@Captain sits in the center, @Uri is beside him, and @Nathan the science officer remains behind them.",
      durationSeconds: 6,
      languageCode: "en" as const,
      references: [
        { id: "slot:captain", token: "@Captain" },
        { id: "slot:uri", token: "@Uri" },
        { id: "slot:nathan", token: "@Nathan the science officer" },
      ],
    };

    expect(parseStoryboardPlanResponse(
      {
        status: "completed",
        output_text: JSON.stringify({
          beats: [{
            durationSeconds: 6,
            prompt:
              "[[SHOW_MAKER_REFERENCE_1]] sits in the center, [[SHOW_MAKER_REFERENCE_2]] is beside him, and [[SHOW_MAKER_REFERENCE_3]] remains behind them.",
          }],
        }),
      },
      request,
    )).toEqual([{
      durationSeconds: 6,
      prompt:
        "@Captain sits in the center, @Uri is beside him, and @Nathan the science officer remains behind them.",
      referenceIds: ["slot:captain", "slot:uri", "slot:nathan"],
    }]);
  });

  it("rejects missing, changed, and invented reference placeholders", () => {
    expect(() => parseStoryboardPlanResponse(
      {
        status: "completed",
        output_text: JSON.stringify({
          beats: [{ durationSeconds: 10, prompt: "The dog runs away." }],
        }),
      },
      storyboardRequest,
    )).toThrow("omitted a storyboard reference");

    expect(() => parseStoryboardPlanResponse(
      {
        status: "completed",
        output_text: JSON.stringify({
          beats: [{
            durationSeconds: 10,
            prompt: "[[SHOW_MAKER_REFERENCE_1]] follows [[SHOW_MAKER_REFERENCE_99]].",
          }],
        }),
      },
      storyboardRequest,
    )).toThrow("changed or invented");
  });

  it("rejects malformed output, unsuccessful status, and refusals with stable messages", () => {
    expect(() => parseStoryboardPlanResponse(
      { status: "completed", output_text: "not json" },
      storyboardRequest,
    )).toThrow("invalid storyboard plan");
    expect(() => parseStoryboardPlanResponse(
      { status: "incomplete", output_text: "{}" },
      storyboardRequest,
    )).toThrow("status incomplete");
    expect(() => parseStoryboardPlanResponse(
      { output: [{ content: [{ type: "refusal", refusal: "Cannot plan this scene." }] }] },
      storyboardRequest,
    )).toThrow("Storyboard planning was refused");
  });

  it("apportions corrected durations while reserving at least one second per beat", () => {
    expect(normalizeStoryboardBeatDurations([8, 8, 8], 10)).toEqual([4, 3, 3]);
    expect(normalizeStoryboardBeatDurations([4, 3, 3], 10)).toEqual([4, 3, 3]);
    expect(() => normalizeStoryboardBeatDurations([1, 1, 1, 1, 1], 4)).toThrow(
      "durations are invalid",
    );
  });

  it("uses the configured Responses model without exposing internal reference IDs", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: "completed",
          output_text: JSON.stringify({
            beats: [{
              durationSeconds: 10,
              prompt: "[[SHOW_MAKER_REFERENCE_1]] runs from the house into the jungle.",
            }],
          }),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const beats = await planStoryboard(
        {
          openAiApiKey: "local-openai-key",
          openAiImageModel: "gpt-image-2",
          openAiConceptModel: "gpt-5.4-mini",
          elevenLabsOutputFormat: "mp3_44100_128",
          source: "Show Maker .env",
        },
        storyboardRequest,
      );

      expect(beats).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/responses");
      const init = fetchMock.mock.calls[0]?.[1];
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as {
        model: string;
        store: boolean;
        input: Array<{ content: Array<{ text: string }> }>;
        text: { format: { strict: boolean; name: string } };
      };
      expect(headers.get("Authorization")).toBe("Bearer local-openai-key");
      expect(body).toMatchObject({ model: "gpt-5.4-mini", store: false });
      expect(body.text.format).toMatchObject({ strict: true, name: "storyboard_plan" });
      expect(body.input[0]?.content[0]?.text).toContain("[[SHOW_MAKER_REFERENCE_1]]");
      expect(body.input[0]?.content[0]?.text).not.toContain("slot:dog-sheet");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Hebrew voice generation", () => {
  it("uses Eleven Voice Design v3 with a known Hebrew audition script", () => {
    const result = buildVoiceDesignPayload({
      purpose: "character-voice",
      prompt: "קפטן ותיק עם קול רגוע וסמכותי",
      languageCode: "he",
      voicePreviewText: hebrewAudition,
    });

    expect(result.languageCode).toBe("he");
    expect(result.body).toMatchObject({
      model_id: "eleven_ttv_v3",
      text: hebrewAudition,
      auto_generate_text: false,
    });
    expect(result.body.voice_description).toContain("Native Hebrew (Israel)");
  });

  it("rejects an invalid audition script before calling a provider", () => {
    expect(() =>
      buildVoiceDesignPayload({
        purpose: "character-voice",
        prompt: "קול קפטן",
        languageCode: "he",
        voicePreviewText: "קצר מדי",
      }),
    ).toThrow("at least 100 characters");
  });

  it("keeps Hebrew dialogue on Eleven v3 even without director notes", () => {
    const result = buildDialogueSpeechPayload({
      purpose: "dialogue-audio",
      prompt: "שלום לכולם",
      speechText: "שלום לכולם",
      direction: "",
      languageCode: "he",
    });

    expect(result.model).toBe("eleven_v3");
    expect(result.body).toMatchObject({
      text: "שלום לכולם",
      model_id: "eleven_v3",
      language_code: "he",
    });
  });

  it("maps known performance notes without speaking arbitrary direction text", () => {
    const result = buildDialogueSpeechPayload({
      purpose: "dialogue-audio",
      prompt: "אנחנו יוצאים לדרך",
      speechText: "אנחנו יוצאים לדרך",
      direction: "לוחש, ואז מסביר את ההיסטוריה של המשימה באריכות",
      languageCode: "he",
    });

    expect(result.body.text).toBe("[whispers]\nאנחנו יוצאים לדרך");
    expect(result.body.text).not.toContain("ההיסטוריה");
  });
});

describe("provider errors", () => {
  it("preserves nested ElevenLabs error messages", () => {
    expect(
      safeApiMessage(
        JSON.stringify({
          detail: {
            status: "voice_limit_reached",
            message:
              "You have reached your maximum amount of custom voices (10 / 10).",
          },
        }),
        "ElevenLabs could not complete the request.",
      ),
    ).toBe("You have reached your maximum amount of custom voices (10 / 10).");
  });

  it("falls back when an upstream response has no safe message", () => {
    expect(safeApiMessage("<html>Service unavailable</html>", "Provider unavailable."))
      .toBe("Provider unavailable.");
  });
});

describe("local provider credentials", () => {
  it("reports the Seedance2AI adapter as ready when its local key exists", () => {
    const status = providerStatus({
      seedanceApiKey: "local-test-key",
      openAiImageModel: "gpt-image-2",
      openAiConceptModel: "gpt-5.4-mini",
      elevenLabsOutputFormat: "mp3_44100_128",
      referenceStaging: {
        endpoint: "https://s3.example.test",
        region: "auto",
        bucket: "show-maker-private",
        accessKeyId: "private-access-key",
        secretAccessKey: "private-secret-key",
        forcePathStyle: false,
        urlTtlSeconds: 21_600,
      },
      source: "Show Maker .env",
    });

    expect(status.credentialSource).toBe("Show Maker .env");
    expect(status.providers.seedance).toMatchObject({
      available: true,
      credentialDetected: true,
      label: "Seedance2AI",
      model: "Seedance 2.5",
    });
    expect(status.referenceStaging).toEqual({
      available: true,
      readiness: "ready",
      label: "Private S3/R2",
      detail: "Private S3/R2 staging is configured; staged references are deleted after each generation batch.",
    });
    expect(JSON.stringify(status)).not.toContain("local-test-key");
    expect(JSON.stringify(status)).not.toContain("private-access-key");
    expect(JSON.stringify(status)).not.toContain("private-secret-key");
  });

  it("offers zero-config reference staging without S3 credentials", () => {
    const status = providerStatus(
      {
        openAiImageModel: "gpt-image-2",
        openAiConceptModel: "gpt-5.4-mini",
        elevenLabsOutputFormat: "mp3_44100_128",
        source: "Show Maker .env",
      },
      { platform: "darwin", architecture: "arm64" },
    );

    expect(status.referenceStaging).toMatchObject({
      available: true,
      readiness: "on-demand",
      label: "Automatic secure tunnel",
    });
    expect(status.referenceStaging.detail).toContain("No setup required");
  });

  it("reports unsupported automatic tunnel platforms without disabling S3", () => {
    const environment = {
      openAiImageModel: "gpt-image-2",
      openAiConceptModel: "gpt-5.4-mini",
      elevenLabsOutputFormat: "mp3_44100_128",
      source: "Show Maker .env",
    };
    const status = providerStatus(
      environment,
      { platform: "win32", architecture: "arm64" },
    );

    expect(status.referenceStaging).toMatchObject({
      available: false,
      readiness: "unavailable",
      label: "Automatic secure tunnel",
    });
  });
});

describe("Seedance 2.5 scene generation", () => {
  const sceneRequest = {
    purpose: "scene-video" as const,
    prompt: "The captain crosses the bridge while the crew prepares for launch.",
    stylePrompt: "Hand-painted retro-futurist prestige animation.",
    referenceText: ["The bridge uses curved brass consoles and cool blue practical lights."],
    optionCount: 3,
    canvas: { width: 1920, height: 1080 },
    durationSeconds: 8,
    languageCode: "he" as const,
    explorationKey: "batch-scene-1",
  };

  it("maps show canvas settings to supported Seedance values", () => {
    expect(seedanceAspectRatio({ width: 1920, height: 1080 })).toBe("16:9");
    expect(seedanceAspectRatio({ width: 1080, height: 1920 })).toBe("9:16");
    expect(seedanceAspectRatio({ width: 1080, height: 1080 })).toBe("1:1");
    expect(seedanceResolution({ width: 1280, height: 720 })).toBe("720p");
    expect(seedanceResolution({ width: 1920, height: 1080 })).toBe("1080p");
    expect(seedanceResolution({ width: 2560, height: 1440 })).toBe("1080p-plus");
    expect(seedanceResolution({ width: 3840, height: 2160 })).toBe("1080p-plus");
  });

  it("builds the separate 2.5 contract without 2.0-only fields", () => {
    const payload = buildSeedanceVideoPayload(sceneRequest, 1);

    expect(payload).toMatchObject({
      mode: "text-to-video",
      channel: "standard",
      aspect_ratio: "16:9",
      duration: "8",
      resolution: "1080p",
      generate_audio: true,
    });
    expect(payload.prompt).toContain(sceneRequest.prompt);
    expect(payload.prompt).toContain(sceneRequest.stylePrompt);
    expect(payload.prompt).toContain("Hebrew (Israel)");
    expect(payload.prompt).toContain(NO_BACKGROUND_MUSIC_INSTRUCTION);
    expect(payload).not.toHaveProperty("quality_tier");
    expect(payload).not.toHaveProperty("seed");
    expect(payload).not.toHaveProperty("fixed_lens");
  });

  it("forbids background music by default and omits the restriction after opt-in", () => {
    const defaultPrompt = composeSeedancePrompt(sceneRequest, 0);
    const disabledPrompt = composeSeedancePrompt(
      { ...sceneRequest, allowMusic: false },
      0,
    );
    const allowedPrompt = composeSeedancePrompt(
      { ...sceneRequest, allowMusic: true },
      0,
    );

    expect(defaultPrompt).toContain(NO_BACKGROUND_MUSIC_INSTRUCTION);
    expect(disabledPrompt).toContain(NO_BACKGROUND_MUSIC_INSTRUCTION);
    expect(allowedPrompt).not.toContain(NO_BACKGROUND_MUSIC_INSTRUCTION);
    expect(allowedPrompt).toContain(sceneRequest.prompt);
  });

  it("serializes native dialogue as a timed sole-speaker Hebrew script with native scene sound", () => {
    const rachelReferenceName = "Rachel verbatim dialogue — הם יורים עלינו";
    const captainReferenceName = "Captain verbatim dialogue — כולם לעמדות";
    const request = {
      ...sceneRequest,
      audioMode: "native" as const,
      prompt: `${sceneRequest.prompt} Laser fire, console alarms, and engine room tone.`,
      nativeDialogue: [
        {
          speaker: "Rachel",
          text: "הם יורים עלינו",
          direction: "בהולה אבל ברורה",
          referenceName: rachelReferenceName,
          startSeconds: 0,
          endSeconds: 3,
        },
        {
          speaker: "Captain",
          text: "כולם לעמדות",
          referenceName: captainReferenceName,
          startSeconds: 3,
          endSeconds: 6,
        },
      ],
      mediaReferences: [
        {
          stagingId: "rachel_verbatim_dialogue",
          name: rachelReferenceName,
          mediaKind: "audio" as const,
          role: "verbatim-dialogue",
          mediaUrl: "https://private.example.test/rachel-line.wav?signed=yes",
          durationSeconds: 2.08,
        },
        {
          stagingId: "captain_verbatim_dialogue",
          name: captainReferenceName,
          mediaKind: "audio" as const,
          role: "verbatim-dialogue",
          mediaUrl: "https://private.example.test/captain-line.wav?signed=yes",
          durationSeconds: 2.05,
        },
      ],
    };

    const payload = buildSeedanceVideoPayload(request, 0);

    expect(payload.generate_audio).toBe(true);
    expect(payload.media_urls).toEqual([
      "https://private.example.test/rachel-line.wav?signed=yes",
      "https://private.example.test/captain-line.wav?signed=yes",
    ]);
    expect(payload.prompt).toContain("ONLY Rachel speaks in Hebrew (Israel)");
    expect(payload.prompt).toContain("{הם יורים עלינו}");
    expect(payload.prompt).toContain("0.000-3.000s");
    expect(payload.prompt).toContain("3.000-6.000s");
    expect(payload.prompt).toContain("Every other character is silent");
    expect(payload.prompt).toContain(
      `Use the supplied dialogue recording named “${rachelReferenceName}” itself, unchanged`,
    );
    expect(payload.prompt).toContain(
      `Use the supplied dialogue recording named “${captainReferenceName}” itself, unchanged`,
    );
    expect(payload.prompt).toContain("Preserve its exact waveform, voice, words, timing, pitch, cadence, and delivery");
    expect(payload.prompt).toContain("never resynthesize, paraphrase, translate, time-stretch, or replace it");
    expect(payload.prompt).not.toMatch(/timbre only|ignore (?:its|their) (?:recorded )?words/iu);
    expect(payload.prompt).toContain("כל הדיאלוג חייב להיאמר בעברית");
    expect(payload.prompt).toContain("Native soundtrack:");
    expect(payload.prompt).toContain("Laser fire, console alarms");
    expect(payload.prompt).toContain(NO_BACKGROUND_MUSIC_INSTRUCTION);
  });

  it("rejects native dialogue windows outside the scene before starting a task", () => {
    expect(() => composeSeedancePrompt({
      ...sceneRequest,
      audioMode: "native",
      nativeDialogue: [{
        speaker: "Rachel",
        text: "שלום",
        startSeconds: 7,
        endSeconds: 9,
      }],
    }, 0)).toThrow(/valid time range inside the scene/iu);
  });

  it("rejects overlapping native speakers after millisecond normalization", () => {
    expect(() => composeSeedancePrompt({
      ...sceneRequest,
      audioMode: "native",
      nativeDialogue: [
        {
          speaker: "Rachel",
          text: "שלום",
          startSeconds: 1,
          endSeconds: 3,
        },
        {
          speaker: "Uri",
          text: "כן",
          startSeconds: 2.9994,
          endSeconds: 4,
        },
      ],
    }, 0)).toThrow(/cannot overlap/iu);

    expect(() => composeSeedancePrompt({
      ...sceneRequest,
      audioMode: "native",
      nativeDialogue: [{
        speaker: "Rachel",
        text: "שלום",
        startSeconds: 1.0001,
        endSeconds: 1.0004,
      }],
    }, 0)).toThrow(/millisecond rounding/iu);
  });

  it("keeps native effects enabled while reserving exact selected dialogue for post-mix", () => {
    const exactDialogue = {
      stagingId: "staged_exact_dialogue_123456",
      name: "Rachel exact line reading",
      mediaKind: "audio" as const,
      role: "dialogue",
      mediaUrl: "https://private.example.test/rachel-line.wav?signed=yes",
      durationSeconds: 2.05,
      preserveExactAudio: true,
      cueStartSeconds: [1.25, 5.5],
    };

    const exactPayload = buildSeedanceVideoPayload(
      { ...sceneRequest, mediaReferences: [exactDialogue] },
      0,
    );
    const ordinaryPayload = buildSeedanceVideoPayload(
      {
        ...sceneRequest,
        mediaReferences: [{
          ...exactDialogue,
          preserveExactAudio: false,
          cueStartSeconds: undefined,
        }],
      },
      0,
    );

    expect(exactPayload.generate_audio).toBe(true);
    expect(ordinaryPayload.generate_audio).toBe(true);
    expect(exactPayload.prompt).toContain("Exact dialogue with native effects");
    expect(exactPayload.prompt).toMatch(/NON-VOCAL sound bed/iu);
    expect(exactPayload.prompt).toMatch(/room tone[^.]+environmental ambience[^.]+action foley/iu);
    expect(exactPayload.prompt).toMatch(/every requested diegetic <sound effect>/iu);
    expect(exactPayload.prompt).toMatch(/Do not synthesize[^.]+human voice[^.]+pseudo-language/iu);
    expect(exactPayload.prompt).toMatch(/original recordings[^.]+generated effects bed afterward/iu);
    expect(exactPayload.prompt).toContain("1.250s");
    expect(exactPayload.prompt).toContain("5.500s");
    expect(exactPayload.prompt).toMatch(/first mouth movement exactly at the listed cue time/iu);
    expect(exactPayload.prompt).toMatch(/phoneme rhythm[^.]+frame by frame/iu);
    expect(exactPayload.prompt).toMatch(/every non-speaker remains closed and still/iu);
    expect(ordinaryPayload.prompt).not.toContain("Exact dialogue with native effects");

    const exactEffectsPayload = buildSeedanceVideoPayload(
      { ...sceneRequest, audioMode: "exact" },
      0,
    );
    expect(exactEffectsPayload.generate_audio).toBe(true);
    expect(exactEffectsPayload.prompt).toMatch(/synchronized room tone[^.]+environmental ambience[^.]+action foley/iu);
    expect(exactEffectsPayload.prompt).toMatch(/no synthesized speech[^.]+human vocalization[^.]+pseudo-language/iu);

    expect(() => buildSeedanceVideoPayload(
      {
        ...sceneRequest,
        allowMusic: false,
        mediaReferences: [{
          ...exactDialogue,
          role: "music",
          preserveExactAudio: false,
          cueStartSeconds: undefined,
        }],
      },
      0,
    )).toThrow(/Allow music is off/iu);
    expect(() => buildSeedanceVideoPayload(
      {
        ...sceneRequest,
        mediaReferences: [{
          ...exactDialogue,
          role: "music",
          preserveExactAudio: false,
          cueStartSeconds: undefined,
        }],
      },
      0,
    )).toThrow(/Allow music is off/iu);
  });

  it("switches to media-to-video and keeps every staged reference in prompt order", () => {
    const mediaReferences = [
      {
        stagingId: "staged_image_123456",
        name: "Hero spaceship",
        mediaKind: "image" as const,
        role: "location continuity",
        description: "Keep the hull silhouette and blue engine layout exact.",
        mediaUrl: "https://private.example.test/ship.png?signature=image",
      },
      {
        stagingId: "staged_audio_123456",
        name: "Engine signature",
        mediaKind: "audio" as const,
        role: "sound effect",
        mediaUrl: "https://private.example.test/engine.mp3?signature=audio",
        durationSeconds: 4,
      },
      {
        stagingId: "staged_video_123456",
        name: "Travel motion",
        mediaKind: "video" as const,
        role: "motion reference",
        description: "Follow this acceleration rhythm without copying its camera crop.",
        mediaUrl: "https://private.example.test/travel.mp4?signature=video",
        durationSeconds: 6,
      },
    ];
    const payload = buildSeedanceVideoPayload(
      { ...sceneRequest, mediaReferences },
      0,
    );

    expect(payload.mode).toBe("media-to-video");
    expect(payload.media_urls).toEqual(mediaReferences.map(({ mediaUrl }) => mediaUrl));
    expect(payload.prompt.indexOf("Image 1 (media_urls item 1")).toBeLessThan(
      payload.prompt.indexOf("Audio 1 (media_urls item 2"),
    );
    expect(payload.prompt.indexOf("Audio 1 (media_urls item 2")).toBeLessThan(
      payload.prompt.indexOf("Video 1 (media_urls item 3"),
    );
    expect(payload.prompt.indexOf("Seedance media references")).toBeLessThan(
      payload.prompt.indexOf("Create one continuous"),
    );
    expect(payload.prompt).toContain("preserve the architecture");
    expect(payload.prompt).toContain("generative sound-effect guidance");
    expect(payload.prompt).toContain("synchronize the visible cause and reaction");
    expect(payload.prompt).toContain("preserve the relevant subject design");
    expect(payload.prompt).toContain(mediaReferences[0].description);
  });

  it("compacts verbose media directions without dropping any reference manifest line", () => {
    const mediaReferences = Array.from({ length: 10 }, (_, index) => {
      const marker = `Reference detail marker ${index + 1}.`;
      return {
        stagingId: `staged_continuity_${index + 1}`,
        name: `Continuity reference ${index + 1}`,
        mediaKind: "image" as const,
        role: "location reference",
        mediaUrl: `https://private.example.test/continuity-${index + 1}.png?signed=yes`,
        description: `${marker} `.padEnd(1000, String(index % 10)),
      };
    });

    const prompt = composeSeedancePrompt(
      { ...sceneRequest, mediaReferences },
      0,
    );

    expect(prompt.length).toBeLessThanOrEqual(10_000);
    mediaReferences.forEach((reference, index) => {
      expect(prompt).toContain(
        `Image ${index + 1} (media_urls item ${index + 1}, “${reference.name}”): Treat it as a location reference`,
      );
      expect(prompt).toContain(`Reference detail marker ${index + 1}.`);
    });
  });

  it("keeps a reference-heavy native storyboard within Seedance's prompt limit", () => {
    const imageReferences = Array.from({ length: 16 }, (_, index) => ({
      stagingId: `staged_cast_or_beat_${index + 1}`,
      name: `Cast, location, or storyboard reference ${index + 1}`,
      mediaKind: "image" as const,
      role: index < 7 ? "storyboard opening frame" : "character identity",
      mediaUrl: `https://private.example.test/reference-${index + 1}.webp?signed=yes`,
    }));
    const nativeDialogue = Array.from({ length: 4 }, (_, index) => {
      const speaker = `Speaker ${index + 1}`;
      const text = `This is the exact authoritative spoken line for speaker ${index + 1}.`;
      return {
        speaker,
        text,
        direction: "Urgent, clear, and natural",
        referenceName: `${speaker} verbatim dialogue — ${text}`,
        startSeconds: index * 3,
        endSeconds: index * 3 + 3,
      };
    });
    const dialogueReferences = nativeDialogue.map((cue, index) => ({
      stagingId: `staged_verbatim_dialogue_${index + 1}`,
      name: cue.referenceName,
      mediaKind: "audio" as const,
      role: "verbatim-dialogue",
      mediaUrl: `https://private.example.test/dialogue-${index + 1}.mp3?signed=yes`,
      durationSeconds: 2.05,
    }));
    const sceneStart = "START OF SEVEN-BEAT STORYBOARD.";
    const sceneEnd = "END OF SEVEN-BEAT STORYBOARD.";
    const longScenePrompt = `${sceneStart}${"א".repeat(3_500 - sceneStart.length - sceneEnd.length)}${sceneEnd}`;
    const prompt = composeSeedancePrompt({
      ...sceneRequest,
      audioMode: "native",
      durationSeconds: 15,
      prompt: longScenePrompt,
      nativeDialogue,
      mediaReferences: [...imageReferences, ...dialogueReferences],
    }, 0);

    expect(prompt.length).toBeLessThanOrEqual(10_000);
    expect(prompt).toContain("Media manifest (exact media_urls order)");
    expect(prompt).toContain(sceneStart);
    expect(prompt).toContain(sceneEnd);
    expect(prompt).toContain("Image 1 = media_urls[0]");
    expect(prompt).toContain("Audio 1 = media_urls[16]");
    expect(prompt).toContain("[storyboard]");
    expect(prompt).toContain("[character]");
    expect(prompt).toContain("[verbatim-dialogue]");
    expect(prompt).toContain("Render every audible event in the scene/storyboard");
    expect(prompt).toContain(NO_BACKGROUND_MUSIC_INSTRUCTION);
    nativeDialogue.forEach((cue) => expect(prompt).toContain(`{${cue.text}}`));
    [...imageReferences, ...dialogueReferences].forEach((reference, index) => {
      expect(prompt).toContain(reference.name);
      expect(prompt).toContain(`media_urls[${index}]`);
    });
    nativeDialogue.forEach((cue, index) => {
      expect(prompt).toContain(
        `Audio: media_urls[${imageReferences.length + index}] “${cue.referenceName}”`,
      );
    });
  });

  it("rejects only an irreducibly oversized creative core without truncating it", () => {
    expect(() => composeSeedancePrompt({
      ...sceneRequest,
      prompt: `START${"א".repeat(10_000)}END`,
    }, 0)).toThrow(/cannot fit.*10,000-character limit.*no Seedance task was started/iu);
  });

  it("identifies storyboard images as timed opening frames", () => {
    const instructions = composeSeedanceMediaReferenceInstructions([
      {
        stagingId: "storyboard_frame_123456",
        name: "Bridge scene beat 2 frame",
        mediaKind: "image",
        role: "storyboard",
        description:
          "Opening frame for the corresponding numbered storyboard beat; follow the matching timeline entry for its timed action.",
        mediaUrl: "https://private.example.test/beat-2.png?signed=yes",
      },
    ]);

    expect(instructions).toContain("opening frame for the corresponding numbered storyboard beat");
    expect(instructions).toContain("animate the timed action");
    expect(instructions).toContain("matching timeline entry");
  });

  it("uses Seedance's real-person pipeline when the show opts into it", () => {
    const payload = buildSeedanceVideoPayload(
      { ...sceneRequest, seedanceChannel: "real" },
      0,
    );

    expect(payload.channel).toBe("real");
  });

  it("keeps text-to-video free of an empty media_urls field", () => {
    const payload = buildSeedanceVideoPayload(
      { ...sceneRequest, mediaReferences: [] },
      0,
    );

    expect(payload.mode).toBe("text-to-video");
    expect(payload).not.toHaveProperty("media_urls");
    expect(composeSeedanceMediaReferenceInstructions([])).toBeUndefined();
  });

  it("hydrates staging IDs from trusted server records and discards injected URLs", async () => {
    const hydrated = await hydrateGenerationMediaReferences(
      [
        {
          stagingId: "staged_image_123456",
          name: "Ship",
          mediaKind: "image",
          role: "location reference",
          mediaUrl: "https://attacker.invalid/injected.png",
          durationSeconds: 30,
        },
      ],
      async (stagingId) => stagingId === "staged_image_123456"
        ? {
            mediaKind: "image",
            mediaUrl: "https://trusted.example.test/private.png?signed=yes",
          }
        : undefined,
    );

    expect(hydrated).toEqual([
      {
        stagingId: "staged_image_123456",
        name: "Ship",
        mediaKind: "image",
        role: "location reference",
        description: undefined,
        mediaUrl: "https://trusted.example.test/private.png?signed=yes",
        durationSeconds: undefined,
      },
    ]);
  });

  it("compacts oversized media descriptions while preserving the exact limit", async () => {
    const resolveImage = async () => ({
      mediaKind: "image" as const,
      mediaUrl: "https://trusted.example.test/private.png?signed=yes",
    });
    const exactDescription = "E".repeat(1000);
    const [exact] = await hydrateGenerationMediaReferences(
      [{
        stagingId: "exact_description_123456",
        name: "Exact description",
        mediaKind: "image",
        role: "content",
        description: exactDescription,
      }],
      resolveImage,
    );

    expect(exact?.description).toBe(exactDescription);

    const oversizedDescription = [
      "PRESERVE_THIS_PRIORITY_DIRECTION.",
      "continuity-detail ".repeat(90),
    ].join("   \n");
    const [compacted] = await hydrateGenerationMediaReferences(
      [{
        stagingId: "oversized_description_123456",
        name: "Oversized description",
        mediaKind: "image",
        role: "content",
        description: oversizedDescription,
      }],
      resolveImage,
    );

    const compactedDescription = compacted?.description;
    expect(compactedDescription).toBeDefined();
    if (!compactedDescription) throw new Error("Expected a compacted description");
    expect(compactedDescription).toMatch(/^PRESERVE_THIS_PRIORITY_DIRECTION\./);
    expect(compactedDescription.length).toBeLessThanOrEqual(1000);
    expect(compactedDescription).not.toBe(oversizedDescription);
    expect(compactedDescription).not.toMatch(/\s{2,}/u);
  });

  it("hydrates exact-audio reuse cues only for trusted staged audio within the scene", async () => {
    const attackerBytes = Buffer.from("attacker-controlled-audio");
    const trustedBytes = pcmWav(0.75, 660);
    const [exactAudio] = await hydrateGenerationMediaReferences(
      [{
        stagingId: "exact_audio_reference_123456",
        name: "Exact Rachel line",
        mediaKind: "audio",
        role: "dialogue",
        preserveExactAudio: true,
        cueStartSeconds: [1.25, 5.5],
        mediaUrl: "https://attacker.invalid/injected.wav",
        durationSeconds: 29,
        sourceBytes: attackerBytes,
        sourceMimeType: "audio/mpeg",
      }],
      async () => ({
        mediaKind: "audio",
        mediaUrl: "https://trusted.example.test/rachel.wav?signed=yes",
        durationSeconds: 2.05,
        sourceBytes: trustedBytes,
        sourceMimeType: "audio/wav",
      }),
      8,
    );

    expect(exactAudio).toMatchObject({
      mediaKind: "audio",
      mediaUrl: "https://trusted.example.test/rachel.wav?signed=yes",
      durationSeconds: 2.05,
      preserveExactAudio: true,
      cueStartSeconds: [1.25, 5.5],
      sourceMimeType: "audio/wav",
    });
    expect(exactAudio?.sourceBytes).toBe(trustedBytes);
    expect(exactAudio?.sourceBytes).not.toBe(attackerBytes);
    expect(exactAudio?.sourceBytes?.equals(attackerBytes)).toBe(false);

    await expect(hydrateGenerationMediaReferences(
      [{
        stagingId: "exact_image_reference_123456",
        name: "Not audio",
        mediaKind: "image",
        role: "content",
        preserveExactAudio: true,
        cueStartSeconds: [1],
      }],
      async () => ({
        mediaKind: "image",
        mediaUrl: "https://trusted.example.test/frame.png?signed=yes",
      }),
      8,
    )).rejects.toThrow(/exact audio|audio reference/iu);

    for (const cueStartSeconds of [[-0.01], [7.9996], [8]]) {
      await expect(hydrateGenerationMediaReferences(
        [{
          stagingId: "invalid_exact_audio_cue_123456",
          name: "Invalid exact cue",
          mediaKind: "audio",
          role: "dialogue",
          preserveExactAudio: true,
          cueStartSeconds,
        }],
        async () => ({
          mediaKind: "audio",
          mediaUrl: "https://trusted.example.test/line.wav?signed=yes",
          durationSeconds: 2.05,
        }),
        8,
      )).rejects.toThrow(/cue|start/iu);
    }
  });

  it("rejects missing, mismatched, and non-HTTPS staged media", async () => {
    await expect(
      hydrateGenerationMediaReferences(
        [{
          stagingId: "missing_reference_123",
          name: "Missing",
          mediaKind: "image",
          role: "content",
        }],
        async () => undefined,
      ),
    ).rejects.toThrow("missing or has expired");
    await expect(
      hydrateGenerationMediaReferences(
        [{
          stagingId: "wrong_kind_123456",
          name: "Wrong kind",
          mediaKind: "video",
          role: "content",
        }],
        async () => ({
          mediaKind: "audio",
          mediaUrl: "https://trusted.example.test/audio.mp3?signed=yes",
          durationSeconds: 4,
        }),
      ),
    ).rejects.toThrow("wrong media type");
    await expect(
      hydrateGenerationMediaReferences(
        [{
          stagingId: "http_reference_1234",
          name: "HTTP",
          mediaKind: "image",
          role: "content",
        }],
        async () => ({
          mediaKind: "image",
          mediaUrl: "http://private.example.test/image.png",
        }),
      ),
    ).rejects.toThrow("HTTPS");
  });

  it("enforces Seedance media counts and the combined timed-reference budget", () => {
    const images = Array.from({ length: 31 }, (_, index) => ({
      stagingId: `staged_image_${index}`,
      name: `Image ${index}`,
      mediaKind: "image" as const,
      role: "content",
      mediaUrl: `https://private.example.test/image-${index}.png?signed=yes`,
    }));
    expect(() => validateSeedanceMediaReferences(images)).toThrow("at most 30 image");

    for (const mediaKind of ["video", "audio"] as const) {
      const references = Array.from({ length: 11 }, (_, index) => ({
        stagingId: `staged_${mediaKind}_${index}`,
        name: `${mediaKind} ${index}`,
        mediaKind,
        role: "content",
        mediaUrl: `https://private.example.test/${mediaKind}-${index}?signed=yes`,
        durationSeconds: 2,
      }));
      expect(() => validateSeedanceMediaReferences(references)).toThrow(
        `at most 10 ${mediaKind}`,
      );
    }

    expect(() => validateSeedanceMediaReferences([
      {
        stagingId: "staged_audio_budget",
        name: "Long score",
        mediaKind: "audio",
        role: "music",
        mediaUrl: "https://private.example.test/score.mp3?signed=yes",
        durationSeconds: 16,
      },
      {
        stagingId: "staged_video_budget",
        name: "Long motion",
        mediaKind: "video",
        role: "motion",
        mediaUrl: "https://private.example.test/motion.mp4?signed=yes",
        durationSeconds: 15,
      },
    ])).toThrow("at most 30 seconds long in total");
  });

  it("validates staged image, video, and audio metadata before upload", () => {
    expect(validateSeedanceImageDimensions(300, 6000)).toEqual({ width: 300, height: 6000 });
    expect(() => validateSeedanceImageDimensions(299, 1000)).toThrow("300 and 6000");
    expect(() => validateSeedanceImageDimensions(1000, 6001)).toThrow("300 and 6000");

    expect(validateSeedanceTimedMediaProbe("video", 1024, {
      format: { duration: "8.5" },
      streams: [{
        codec_type: "video",
        codec_name: "h264",
        avg_frame_rate: "30000/1000",
      }],
    })).toBe(8.5);
    expect(validateSeedanceTimedMediaProbe("audio", 1024, {
      streams: [{ codec_type: "audio", duration: "2" }],
    })).toBe(2);
    expect(() => validateSeedanceTimedMediaProbe("video", 1024, {
      format: { duration: "8" },
      streams: [{ codec_type: "video", codec_name: "vp9", avg_frame_rate: "30/1" }],
    })).toThrow("H.264 or H.265");
    expect(() => validateSeedanceTimedMediaProbe("video", 1024, {
      format: { duration: "8" },
      streams: [{ codec_type: "video", codec_name: "hevc", avg_frame_rate: "23/1" }],
    })).toThrow("24 to 60 fps");
    expect(() => validateSeedanceTimedMediaProbe("audio", 1024, {
      format: { duration: "31" },
      streams: [{ codec_type: "audio" }],
    })).toThrow("2 and 30 seconds");
    expect(() => validateSeedanceReferenceSize("audio", 15 * 1024 * 1024 + 1)).toThrow(
      "15 MB",
    );
  });

  it.skipIf(!seedanceMediaToolsAvailable)(
    "pads a sub-two-second WAV reference with silence before staging",
    async () => {
      const source = pcmWav(0.75);

      const prepared = await prepareStagedMedia("audio", "audio/wav", source);

      expect(prepared.mimeType).toBe("audio/wav");
      expect(prepared.bytes).not.toBe(source);
      expect(prepared.bytes.equals(source)).toBe(false);
      expect(prepared.bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(prepared.durationSeconds).toBeGreaterThanOrEqual(2);
      expect(prepared.durationSeconds).toBeLessThanOrEqual(2.1);
    },
  );

  it.skipIf(!seedanceMediaToolsAvailable)(
    "leaves an already-valid WAV reference byte-for-byte unchanged",
    async () => {
      const source = pcmWav(2.25);

      const prepared = await prepareStagedMedia("audio", "audio/wav", source);

      expect(prepared.bytes).toBe(source);
      expect(prepared.bytes.equals(source)).toBe(true);
      expect(prepared.mimeType).toBe("audio/wav");
      expect(prepared.durationSeconds).toBeCloseTo(2.25, 2);
    },
  );

  it.skipIf(!seedanceMediaToolsAvailable)(
    "continues rejecting sub-two-second video references instead of padding them",
    async () => {
      await expect(
        prepareStagedMedia("video", "video/mp4", h264Video()),
      ).rejects.toThrow("between 2 and 30 seconds long");
    },
  );

  it.skipIf(!seedanceMediaToolsAvailable)(
    "mixes selected dialogue at each cue while copying the Seedance H.264 stream",
    async () => {
      const sourceVideo = h264Video(4);
      const mixed = await mixExactAudioIntoSeedanceVideo(
        sourceVideo,
        [
          {
            bytes: pcmWav(0.65, 440),
            mimeType: "audio/wav",
            startSeconds: 0.5,
          },
          {
            bytes: pcmWav(0.75, 880),
            mimeType: "audio/wav",
            startSeconds: 2.25,
          },
        ],
        4,
      );

      const probe = probeMedia(mixed);
      const durationSeconds = Number(probe.format?.duration);
      expect(durationSeconds).toBeGreaterThanOrEqual(3.9);
      expect(durationSeconds).toBeLessThanOrEqual(4.1);
      expect(probe.streams).toHaveLength(2);
      expect(probe.streams).toContainEqual(
        expect.objectContaining({ codec_type: "video", codec_name: "h264" }),
      );
      expect(probe.streams).toContainEqual(
        expect.objectContaining({
          codec_type: "audio",
          codec_name: "aac",
          sample_rate: "48000",
          channels: 2,
        }),
      );
      expect(copiedVideoStreamHash(mixed)).toBe(copiedVideoStreamHash(sourceVideo));
    },
  );

  it.skipIf(!seedanceMediaToolsAvailable)(
    "preserves the generated effects bed while overlaying exact dialogue",
    async () => {
      const sourceVideo = h264VideoWithAudioBed(4, 220);
      const mixed = await mixExactAudioIntoSeedanceVideo(
        sourceVideo,
        [{
          bytes: pcmWav(0.8, 880),
          mimeType: "audio/wav",
          startSeconds: 1,
        }],
        4,
      );

      const pcm = decodedAudioPcm(mixed);
      const bedBeforeDialogue = toneMagnitude(pcm, 220, 0.2, 0.4);
      const bedUnderDialogue = toneMagnitude(pcm, 220, 1.2, 0.4);
      const dialogueDuringCue = toneMagnitude(pcm, 880, 1.2, 0.4);
      const dialogueAfterCue = toneMagnitude(pcm, 880, 2.2, 0.4);

      expect(bedBeforeDialogue).toBeGreaterThan(1_000);
      expect(bedUnderDialogue).toBeGreaterThan(1_000);
      expect(dialogueDuringCue).toBeGreaterThan(1_000);
      expect(dialogueAfterCue).toBeLessThan(dialogueDuringCue * 0.05);
      expect(copiedVideoStreamHash(mixed)).toBe(copiedVideoStreamHash(sourceVideo));
    },
  );

  it.skipIf(!seedanceMediaToolsAvailable)(
    "rejects a mixed result whose audio hides a truncated video stream",
    async () => {
      await expect(mixExactAudioIntoSeedanceVideo(
        h264Video(1),
        [{
          bytes: pcmWav(0.65, 440),
          mimeType: "audio/wav",
          startSeconds: 0.5,
        }],
        4,
      )).rejects.toThrow(/final media verification/iu);
    },
  );

  it("gives the three clips distinct direction while preserving the scene", () => {
    const prompts = [0, 1, 2].map((index) => composeSeedancePrompt(sceneRequest, index));

    expect(new Set(prompts).size).toBe(3);
    prompts.forEach((prompt) => {
      expect(prompt).toContain(sceneRequest.prompt);
      expect(prompt).toContain(sceneRequest.referenceText[0]);
    });
  });

  it("keeps Seedance's one-job request separate from its configured batch size", () => {
    const prompt = composeSeedancePrompt(
      { ...sceneRequest, optionCount: 1, totalOptionCount: 2 },
      1,
    );

    expect(prompt).toContain("Generation option 2 of 2");
    expect(prompt).not.toContain("of 1");
    expect(prompt).not.toContain("of 3");
  });

  it("rejects scene durations outside the provider contract", () => {
    expect(() =>
      buildSeedanceVideoPayload({ ...sceneRequest, durationSeconds: 31 }, 0),
    ).toThrow("4 to 30 seconds");
    expect(() =>
      buildSeedanceVideoPayload({ ...sceneRequest, durationSeconds: 3 }, 0),
    ).toThrow("4 to 30 seconds");
  });

  it("rejects unresolved UI reference tokens before spending credits", () => {
    expect(() =>
      buildSeedanceVideoPayload({ ...sceneRequest, stylePrompt: "Match @Style board" }, 0),
    ).toThrow("unresolved @ references");
  });

  it.skipIf(!seedanceMediaToolsAvailable)(
    "rejects an unreadable exact recording before starting a paid Seedance task",
    async () => {
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetchMock);
      try {
        await expect(generateSeedanceOption(
          {
            seedanceApiKey: "local-test-key",
            openAiImageModel: "gpt-image-2",
            openAiConceptModel: "gpt-5.4-mini",
            elevenLabsOutputFormat: "mp3_44100_128",
            source: "Show Maker .env",
          },
          {
            ...sceneRequest,
            mediaReferences: [{
              stagingId: "unreadable_exact_audio_123456",
              name: "Unreadable exact line",
              mediaKind: "audio",
              role: "dialogue",
              mediaUrl: "https://private.example.test/unreadable.wav?signed=yes",
              durationSeconds: 2.05,
              preserveExactAudio: true,
              cueStartSeconds: [1],
              sourceBytes: Buffer.from("not a readable wave file"),
              sourceMimeType: "audio/wav",
            }],
          },
          0,
        )).rejects.toThrow(/could not be decoded|selected exact audio/iu);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("blocks local and IPv4-mapped download addresses", () => {
    expect(isPrivateNetworkAddress("127.0.0.1")).toBe(true);
    expect(isPrivateNetworkAddress("::1")).toBe(true);
    expect(isPrivateNetworkAddress("::ffff:7f00:1")).toBe(true);
    expect(isPrivateNetworkAddress("8.8.8.8")).toBe(false);
    expect(isPrivateNetworkAddress("2606:4700:4700::1111")).toBe(false);
  });

  it("submits, polls, and immediately downloads the finished clip", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "sd2_test", status: "processing", model: "seedance25" }),
          { status: 202, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "sd2_test",
            status: "completed",
            model: "seedance25",
            output: { video_url: "https://cdn.example.test/scene.mp4" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0, 1, 2, 3]), {
          status: 200,
          headers: { "Content-Type": "video/mp4", "Content-Length": "4" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const result = await generateSeedanceOption(
        {
          seedanceApiKey: "local-test-key",
          openAiImageModel: "gpt-image-2",
          openAiConceptModel: "gpt-5.4-mini",
          elevenLabsOutputFormat: "mp3_44100_128",
          source: "Show Maker .env",
        },
        sceneRequest,
        0,
        undefined,
        async () => [{ address: "93.184.216.34" }],
      );

      expect(result).toMatchObject({
        provider: "seedance",
        model: "seedance25",
        mimeType: "video/mp4",
        dataBase64: "AAECAw==",
        durationSeconds: 8,
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        "https://www.seedance2ai.io/api/v1/video/seedance25",
      );
      const submitHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
      expect(submitHeaders.get("Authorization")).toBe("Bearer local-test-key");
      expect(submitHeaders.get("Idempotency-Key")).toBe("show-maker-batch-scene-1-1");
      expect(fetchMock.mock.calls[1]?.[0]).toBe(
        "https://www.seedance2ai.io/api/v1/tasks/sd2_test",
      );
      expect(fetchMock.mock.calls[2]?.[0]).toEqual(
        new URL("https://cdn.example.test/scene.mp4"),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("music vocal intent", () => {
  it("recognizes English and Hebrew opening songs while honoring instrumental requests", () => {
    expect(requestsMusicVocals("A Hebrew opening song with a warm choir")).toBe(true);
    expect(requestsMusicVocals("שיר פתיחה עם מקהלה")).toBe(true);
    expect(requestsMusicVocals("שיר פתיחה אינסטרומנטלי ללא מילים")).toBe(false);
    expect(requestsMusicVocals("Tense orchestral underscore")).toBe(false);
  });
});
