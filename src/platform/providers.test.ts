/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeSeedanceImage } from "./providers";

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(globalThis, "createImageBitmap");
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
