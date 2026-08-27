import { describe, expect, it, vi } from "vitest";
import {
  buildSeedanceVideoPayload,
  buildDialogueSpeechPayload,
  buildVoiceDesignPayload,
  composeSeedancePrompt,
  composeVisualPrompt,
  fallbackCharacterConceptBriefs,
  generateSeedanceOption,
  isPrivateNetworkAddress,
  parseCharacterConceptResponse,
  providerStatus,
  requestsMusicVocals,
  safeApiMessage,
  seedanceAspectRatio,
  seedanceResolution,
} from "./providerBridge";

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
      source: "Show Maker .env",
    });

    expect(status.credentialSource).toBe("Show Maker .env");
    expect(status.providers.seedance).toMatchObject({
      available: true,
      credentialDetected: true,
      label: "Seedance2AI",
      model: "Seedance 2.5",
    });
    expect(JSON.stringify(status)).not.toContain("local-test-key");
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
    expect(payload).not.toHaveProperty("quality_tier");
    expect(payload).not.toHaveProperty("seed");
    expect(payload).not.toHaveProperty("fixed_lens");
  });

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
