import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { produce, type Draft } from "immer";
import { removeLegacyCharacterNoteHeadings } from "../domain/characterNotes";
import { normalizeGenerationDefaults } from "../domain/generationDefaults";
import type { AppDocument, ShowProject, WorkspaceHistory } from "../domain/model";
import { createEmptyDocument, createShowLanguage } from "../domain/factories";
import { forEachGeneratorSlot } from "../domain/queries";
import { loadWorkspace, saveWorkspace } from "../platform/web/database";

const MAX_HISTORY = 100;
const COALESCE_WINDOW_MS = 850;

interface MutationOptions {
  label: string;
  coalesceKey?: string;
  undoable?: boolean;
}

export type SaveStatus = "loading" | "saved" | "saving" | "error";

interface WorkspaceContextValue {
  document: AppDocument;
  hydrated: boolean;
  saveStatus: SaveStatus;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
  mutate: (
    recipe: (draft: Draft<AppDocument>) => void,
    options: MutationOptions,
  ) => void;
  systemMutate: (recipe: (draft: Draft<AppDocument>) => void) => void;
  undo: () => void;
  redo: () => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

const emptyHistory = (): WorkspaceHistory => ({
  past: [],
  present: createEmptyDocument(),
  future: [],
});

export function recoverInterruptedDocument(document: AppDocument): AppDocument {
  return produce(document, (draft) => {
    for (const show of draft.shows) {
      forEachGeneratorSlot(show as ShowProject, (slot) => {
        for (const batch of slot.batches) {
          let interrupted = batch.status === "queued" || batch.status === "running";
          for (const candidate of batch.candidates) {
            if (candidate.status === "queued" || candidate.status === "generating") {
              candidate.status = "failed";
              candidate.errorMessage =
                "Generation was interrupted by an app restart. Generate again to retry.";
              interrupted = true;
            }
            if (candidate.provider?.promotionStatus === "saving") {
              candidate.provider.promotionStatus = "failed";
              candidate.errorMessage =
                "Saving this voice was interrupted by an app restart. Try Save & select again.";
            }
          }
          if (!interrupted) continue;
          const completed = batch.candidates.filter(
            (candidate) => candidate.status === "complete",
          ).length;
          const failed = batch.candidates.filter(
            (candidate) => candidate.status === "failed",
          ).length;
          const pending = batch.candidates.length - completed - failed;
          batch.status = pending
            ? "running"
            : completed === batch.candidates.length
              ? "complete"
              : completed
                ? "partial"
                : "failed";
        }
      });
    }
  });
}

function recoverInterruptedHistory(history: WorkspaceHistory): WorkspaceHistory {
  return {
    past: history.past.map((entry) => ({
      ...entry,
      document: recoverInterruptedDocument(entry.document),
    })),
    present: recoverInterruptedDocument(history.present),
    future: history.future.map((entry) => ({
      ...entry,
      document: recoverInterruptedDocument(entry.document),
    })),
  };
}

export function migrateWorkspaceHistory(history: WorkspaceHistory): WorkspaceHistory {
  const migrateDocument = (document: AppDocument) =>
    produce(document, (draft) => {
      draft.schemaVersion = 5;
      for (const show of draft.shows) {
        const language = show.config.language;
        const code = language?.code === "he" ? "he" : "en";
        if (!language || typeof language.voicePreviewText !== "string") {
          show.config.language = createShowLanguage(code);
        }
        show.config.generationDefaults = normalizeGenerationDefaults(
          show.config.generationDefaults,
        );
        show.config.seedance = {
          referenceChannel:
            show.config.seedance?.referenceChannel === "real" ? "real" : "standard",
        };
        for (const library of [
          show.common,
          ...show.episodes.map((episode) => episode.library),
        ]) {
          for (const character of library.characters) {
            character.notes.text = removeLegacyCharacterNoteHeadings(
              character.notes.text,
            );
          }
          for (const scene of library.scenes) {
            delete (scene as typeof scene & { audioMode?: unknown }).audioMode;
            scene.allowMusic = scene.allowMusic === true;
            scene.generationMode = scene.generationMode === "storyboard"
              ? "storyboard"
              : "direct";
            if (!Array.isArray(scene.storyboard)) scene.storyboard = [];
          }
        }
        forEachGeneratorSlot(show as ShowProject, (slot) => {
          for (const batch of slot.batches) {
            for (const candidate of batch.candidates) {
              if (candidate.snapshot) {
                delete (candidate.snapshot as typeof candidate.snapshot & {
                  audioMode?: unknown;
                }).audioMode;
              }
            }
          }
        });
      }
    });

  return recoverInterruptedHistory({
    past: history.past.map((entry) => ({
      ...entry,
      document: migrateDocument(entry.document),
    })),
    present: migrateDocument(history.present),
    future: history.future.map((entry) => ({
      ...entry,
      document: migrateDocument(entry.document),
    })),
  });
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [history, setHistory] = useState<WorkspaceHistory>(emptyHistory);
  const [hydrated, setHydrated] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("loading");
  const saveSequence = useRef(0);

  useEffect(() => {
    let cancelled = false;
    loadWorkspace()
      .then((stored) => {
        if (cancelled) return;
        const storedVersion = Number(stored?.present?.schemaVersion);
        if (
          stored &&
          (storedVersion === 1 || storedVersion === 2 || storedVersion === 3 || storedVersion === 4 || storedVersion === 5)
        ) {
          setHistory(migrateWorkspaceHistory(stored));
        }
        setHydrated(true);
        setSaveStatus("saved");
      })
      .catch(() => {
        if (cancelled) return;
        setHydrated(true);
        setSaveStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    const sequence = ++saveSequence.current;
    setSaveStatus("saving");
    const timeout = window.setTimeout(() => {
      saveWorkspace(history)
        .then(() => {
          if (saveSequence.current === sequence) setSaveStatus("saved");
        })
        .catch(() => {
          if (saveSequence.current === sequence) setSaveStatus("error");
        });
    }, 180);
    return () => window.clearTimeout(timeout);
  }, [history, hydrated]);

  const mutate = useCallback(
    (
      recipe: (draft: Draft<AppDocument>) => void,
      options: MutationOptions,
    ) => {
      setHistory((current) => {
        const nextDocument = produce(current.present, recipe);
        if (nextDocument === current.present) return current;

        if (options.undoable === false) {
          return { ...current, present: nextDocument, future: [] };
        }

        const timestamp = Date.now();
        const latest = current.past.at(-1);
        const canCoalesce =
          Boolean(options.coalesceKey) &&
          latest !== undefined &&
          latest.coalesceKey === options.coalesceKey &&
          timestamp - latest.timestamp <= COALESCE_WINDOW_MS;

        if (canCoalesce) {
          const past = current.past.slice();
          const previous = past[past.length - 1];
          if (previous) past[past.length - 1] = { ...previous, timestamp };
          return { past, present: nextDocument, future: [] };
        }

        const nextPast = [
          ...current.past,
          {
            document: current.present,
            label: options.label,
            timestamp,
            coalesceKey: options.coalesceKey,
          },
        ].slice(-MAX_HISTORY);

        return { past: nextPast, present: nextDocument, future: [] };
      });
    },
    [],
  );

  const systemMutate = useCallback(
    (recipe: (draft: Draft<AppDocument>) => void) => {
      setHistory((current) => {
        const apply = (document: AppDocument) => produce(document, recipe);
        const present = apply(current.present);
        const past = current.past.map((entry) => {
          const document = apply(entry.document);
          return document === entry.document ? entry : { ...entry, document };
        });
        const future = current.future.map((entry) => {
          const document = apply(entry.document);
          return document === entry.document ? entry : { ...entry, document };
        });
        const changed =
          present !== current.present ||
          past.some((entry, index) => entry !== current.past[index]) ||
          future.some((entry, index) => entry !== current.future[index]);
        return changed ? { past, present, future } : current;
      });
    },
    [],
  );

  const undo = useCallback(() => {
    setHistory((current) => {
      const entry = current.past.at(-1);
      if (!entry) return current;
      return {
        past: current.past.slice(0, -1),
        present: entry.document,
        future: [
          {
            document: current.present,
            label: entry.label,
            timestamp: Date.now(),
            coalesceKey: entry.coalesceKey,
          },
          ...current.future,
        ].slice(0, MAX_HISTORY),
      };
    });
  }, []);

  const redo = useCallback(() => {
    setHistory((current) => {
      const entry = current.future[0];
      if (!entry) return current;
      return {
        past: [
          ...current.past,
          {
            document: current.present,
            label: entry.label,
            timestamp: Date.now(),
            coalesceKey: entry.coalesceKey,
          },
        ].slice(-MAX_HISTORY),
        present: entry.document,
        future: current.future.slice(1),
      };
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.key.toLowerCase() !== "z" && event.key.toLowerCase() !== "y") return;
      event.preventDefault();
      if (event.key.toLowerCase() === "y" || event.shiftKey) redo();
      else undo();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [redo, undo]);

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      document: history.present,
      hydrated,
      saveStatus,
      canUndo: history.past.length > 0,
      canRedo: history.future.length > 0,
      undoLabel: history.past.at(-1)?.label,
      redoLabel: history.future[0]?.label,
      mutate,
      systemMutate,
      undo,
      redo,
    }),
    [history, hydrated, saveStatus, mutate, systemMutate, undo, redo],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const context = useContext(WorkspaceContext);
  if (!context) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return context;
}
