// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GenerationBatch, GeneratorSlot } from "../domain/model";
import { useGeneratorBatchView } from "./useGeneratorBatchView";

function batch(id: string, candidateId: string): GenerationBatch {
  return {
    id,
    requestedAt: "2026-08-25T00:00:00.000Z",
    status: "complete",
    candidates: [{
      id: candidateId,
      mediaKind: "image",
      source: "generated",
      status: "complete",
      label: candidateId,
      createdAt: "2026-08-25T00:00:00.000Z",
      previewSeed: candidateId,
    }],
  };
}

function slot(
  id: string,
  batches: GenerationBatch[],
  selectedCandidateId?: string,
): GeneratorSlot {
  return {
    id,
    purpose: "character-sheet",
    mediaKind: "image",
    batches,
    selectedCandidateId,
    activeBatchId: batches.at(-1)?.id,
  };
}

function Harness({ generator }: { generator: GeneratorSlot }) {
  const [viewBatchId] = useGeneratorBatchView(generator);
  return <output>{viewBatchId ?? "none"}</output>;
}

describe("useGeneratorBatchView", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function render(generator: GeneratorSlot) {
    await act(async () => root.render(<Harness generator={generator} />));
    return container.textContent;
  }

  it("follows each resource's selected batch when switching equal-sized slots", async () => {
    const first = slot(
      "slot-a",
      [batch("a-batch-1", "a-1"), batch("a-batch-2", "a-2")],
      "a-1",
    );
    const second = slot(
      "slot-b",
      [batch("b-batch-1", "b-1"), batch("b-batch-2", "b-2")],
      "b-1",
    );

    expect(await render(first)).toBe("a-batch-1");
    expect(await render(second)).toBe("b-batch-1");
  });

  it("shows a newly active batch even while an older selection remains", async () => {
    const original = slot(
      "slot-a",
      [batch("batch-1", "candidate-1"), batch("batch-2", "candidate-2")],
      "candidate-1",
    );
    expect(await render(original)).toBe("batch-1");

    const generating = {
      ...original,
      activeBatchId: "batch-3",
      batches: [...original.batches, batch("batch-3", "candidate-3")],
    };
    expect(await render(generating)).toBe("batch-3");
  });

  it("follows a selection restored by undo or redo", async () => {
    const original = slot(
      "slot-a",
      [batch("batch-1", "candidate-1"), batch("batch-2", "candidate-2")],
      "candidate-2",
    );
    expect(await render(original)).toBe("batch-2");

    expect(await render({ ...original, selectedCandidateId: "candidate-1" }))
      .toBe("batch-1");
  });
});
