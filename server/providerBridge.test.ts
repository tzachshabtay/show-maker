import { describe, expect, it } from "vitest";
import {
  composeVisualPrompt,
  fallbackCharacterConceptBriefs,
  parseCharacterConceptResponse,
} from "./providerBridge";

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
