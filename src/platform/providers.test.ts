/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeSeedanceImage, requestStoryboardPlan } from "./providers";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, "createImageBitmap");
  document.querySelector('meta[name="show-maker-provider-token"]')?.remove();
});

describe("Seedance image reference normalization", () => {
  it.each(["image/png", "image/jpeg"])("keeps %s references unchanged", async (type) => {
    const source = new Blob(["image"], { type });
    await expect(normalizeSeedanceImage(source)).resolves.toBe(source);
  });

  it("converts WebP references to PNG before staging", async () => {
    const close = vi.fn();
    Object.defineProperty(globalThis, "createImageBitmap", {
      configurable: true,
      value: vi.fn(async () => ({ width: 640, height: 360, close })),
    });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      { drawImage } as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(new Blob(["normalized"], { type: "image/png" }));
    });

    const normalized = await normalizeSeedanceImage(
      new Blob(["webp"], { type: "image/webp" }),
    );

    expect(normalized.type).toBe("image/png");
    expect(drawImage).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("storyboard planning client", () => {
  it("posts through the authorized provider bridge and unwraps the planned beats", async () => {
    const token = document.createElement("meta");
    token.name = "show-maker-provider-token";
    token.content = "local-bridge-token";
    document.head.append(token);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          beats: [{
            durationSeconds: 6,
            prompt: "@Dog runs toward the house.",
            referenceIds: ["slot:dog"],
          }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const request = {
      prompt: "@Dog runs toward the house.",
      durationSeconds: 6,
      languageCode: "en" as const,
      references: [{ id: "slot:dog", token: "@Dog" }],
    };

    await expect(requestStoryboardPlan(request)).resolves.toEqual([
      {
        durationSeconds: 6,
        prompt: "@Dog runs toward the house.",
        referenceIds: ["slot:dog"],
      },
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/providers/storyboard/plan");
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("X-Show-Maker-Provider-Token")).toBe(
      "local-bridge-token",
    );
    expect(JSON.parse(String(init?.body))).toEqual(request);
  });

  it("surfaces a stable provider-bridge error", async () => {
    const token = document.createElement("meta");
    token.name = "show-maker-provider-token";
    token.content = "local-bridge-token";
    document.head.append(token);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ error: "OpenAI storyboard planning timed out. Try again." }),
        { status: 504, headers: { "Content-Type": "application/json" } },
      ),
    ));

    await expect(requestStoryboardPlan({
      prompt: "The dog crosses the yard.",
      durationSeconds: 6,
      languageCode: "en",
      references: [],
    })).rejects.toThrow("OpenAI storyboard planning timed out. Try again.");
  });
});
