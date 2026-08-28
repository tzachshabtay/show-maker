import { describe, expect, it } from "vitest";
import { createShow } from "../domain/factories";
import type { ShowConfig } from "../domain/model";
import { seedanceChannelForShow } from "./useGenerationActions";

describe("Seedance request configuration", () => {
  it("passes through the real-person channel and safely defaults legacy shows", () => {
    const show = createShow("Reference channels");
    expect(seedanceChannelForShow(show)).toBe("standard");

    show.config.seedance.referenceChannel = "real";
    expect(seedanceChannelForShow(show)).toBe("real");

    delete (show.config as Partial<ShowConfig>).seedance;
    expect(seedanceChannelForShow(show)).toBe("standard");
  });
});
