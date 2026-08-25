import { useEffect, useRef, useState } from "react";
import type { GeneratorSlot } from "../domain/model";
import { selectedOrLatestBatchId } from "../domain/queries";

export function useGeneratorBatchView(slot: GeneratorSlot) {
  const [viewBatchId, setViewBatchId] = useState(() => selectedOrLatestBatchId(slot));
  const previousActiveBatchId = useRef(slot.activeBatchId);

  useEffect(() => {
    // Opening a resource—or restoring its selection through undo/redo—follows
    // the selected candidate instead of the most recently generated batch.
    previousActiveBatchId.current = slot.activeBatchId;
    setViewBatchId(selectedOrLatestBatchId(slot));
  }, [slot.id, slot.selectedCandidateId]);

  useEffect(() => {
    // A newly requested batch should still become visible immediately.
    if (previousActiveBatchId.current === slot.activeBatchId) return;
    previousActiveBatchId.current = slot.activeBatchId;
    const activeBatchExists = slot.batches.some(
      (batch) => batch.id === slot.activeBatchId,
    );
    setViewBatchId(
      activeBatchExists ? slot.activeBatchId : slot.batches.at(-1)?.id,
    );
  }, [slot.activeBatchId, slot.batches.length]);

  return [viewBatchId, setViewBatchId] as const;
}
