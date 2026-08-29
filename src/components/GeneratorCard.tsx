import {
  AlertTriangle,
  Check,
  Clock3,
  History,
  RefreshCw,
  Sparkles,
  Upload,
} from "lucide-react";
import { useMemo, useRef } from "react";
import type {
  GenerationOptionCount,
  GeneratorSlot,
  PromptValue,
  ReferenceOption,
} from "../domain/model";
import { useProviderStatus } from "../state/providers";
import { MediaPreview } from "./MediaPreview";
import { Badge, Button } from "./ui";
import { useGeneratorBatchView } from "./useGeneratorBatchView";

const accepts = {
  image: "image/*",
  audio: "audio/*",
  voice: "audio/*",
  video: "video/*",
} as const;

interface GeneratorCardProps {
  title: string;
  description: string;
  provider: string;
  slot: GeneratorSlot;
  optionCount: GenerationOptionCount;
  prompt: PromptValue;
  referenceOptions: ReferenceOption[];
  onGenerate: () => void;
  onSelect: (candidateId: string) => void;
  onUpload: (file: File) => void;
  disabledReason?: string;
  requiresMediaStaging?: boolean;
  generateLabel?: string;
  regenerateLabel?: string;
}

export function GeneratorCard(props: GeneratorCardProps) {
  return <GeneratorCardContent key={props.slot.id} {...props} />;
}

function GeneratorCardContent({
  title,
  description,
  provider,
  slot,
  optionCount,
  prompt,
  referenceOptions,
  onGenerate,
  onSelect,
  onUpload,
  disabledReason,
  requiresMediaStaging,
  generateLabel,
  regenerateLabel,
}: GeneratorCardProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const { status: providerStatus, loading: providersLoading } = useProviderStatus();
  const [viewBatchId, setViewBatchId] = useGeneratorBatchView(slot);

  const batch = slot.batches.find((candidate) => candidate.id === viewBatchId) ?? slot.batches.at(-1);
  const runningBatch = slot.batches.find(
    (candidate) => candidate.status === "running" || candidate.status === "queued",
  );
  const running = Boolean(runningBatch);
  const activeOptionCount = runningBatch?.candidates.length ?? optionCount;
  const voicePromotionRunning = slot.batches.some((item) =>
    item.candidates.some((candidate) => candidate.provider?.promotionStatus === "saving"),
  );
  const unresolved = useMemo(
    () =>
      prompt.referenceIds.filter((id) => {
        const reference = referenceOptions.find((option) => option.id === id);
        return !reference?.available;
      }).length,
    [prompt.referenceIds, referenceOptions],
  );
  const providerKey = slot.mediaKind === "image"
    ? "openai"
    : slot.mediaKind === "video"
      ? "seedance"
      : "elevenlabs";
  const connection = providerStatus?.providers[providerKey];
  const providerDisabledReason = !providersLoading && connection && !connection.available
    ? providerKey === "seedance"
      ? "Seedance key was not found in Show Maker's local .env file"
      : `${connection.label} key was not found in Show Maker's local .env file`
    : undefined;
  const stagingDisabledReason = !providersLoading &&
    requiresMediaStaging &&
    providerStatus &&
    !providerStatus.referenceStaging?.available
    ? providerStatus.referenceStaging.detail
    : undefined;
  const promptDisabledReason = !prompt.text.trim() ? "Write a prompt before generating" : undefined;
  const effectiveDisabledReason = disabledReason ??
    providerDisabledReason ??
    stagingDisabledReason ??
    promptDisabledReason;

  return (
    <section className="generator-card">
      <div className="generator-card__header">
        <div className="generator-card__title">
          <span className="generator-card__spark"><Sparkles size={17} /></span>
          <div>
            <h3>{title}</h3>
            <p>{description}</p>
          </div>
        </div>
        <Badge tone={connection?.available ? "good" : providersLoading ? "warn" : "neutral"}>
          {connection?.available ? "● " : ""}{provider}
        </Badge>
      </div>

      <div className="generator-card__toolbar">
        <div className="generator-card__actions">
          <Button
            variant="primary"
            onClick={onGenerate}
            disabled={running || unresolved > 0 || Boolean(effectiveDisabledReason)}
            title={effectiveDisabledReason ?? (unresolved ? "Resolve referenced media before generating" : undefined)}
          >
            {running ? <RefreshCw className="spin" size={15} /> : <Sparkles size={15} />}
            {running
              ? `Generating ${activeOptionCount}…`
              : batch
                ? regenerateLabel ?? "Generate again"
                : generateLabel ?? `Generate ${optionCount}`}
          </Button>
          <Button onClick={() => inputRef.current?.click()}>
            <Upload size={15} /> Upload
          </Button>
          <input
            ref={inputRef}
            className="visually-hidden"
            type="file"
            accept={accepts[slot.mediaKind]}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) onUpload(file);
              event.target.value = "";
            }}
          />
        </div>
        {effectiveDisabledReason ? (
          <span className="generator-card__warning">{effectiveDisabledReason}</span>
        ) : unresolved ? (
          <span className="generator-card__warning">{unresolved} unresolved reference{unresolved === 1 ? "" : "s"}</span>
        ) : (
          <span className="generator-card__meta">
            <Clock3 size={13} /> Inputs are snapshotted at generation time
          </span>
        )}
      </div>

      {slot.batches.length > 1 ? (
        <div className="batch-tabs" aria-label="Generation history">
          <History size={14} />
          {slot.batches.map((item, index) => (
            <button
              type="button"
              className={item.id === batch?.id ? "is-active" : ""}
              key={item.id}
              onClick={() => setViewBatchId(item.id)}
            >
              Batch {index + 1}
            </button>
          ))}
        </div>
      ) : null}

      {batch ? (
        <div className="candidate-grid">
          {batch.candidates.map((candidate) => {
            const selected = slot.selectedCandidateId === candidate.id;
            const voiceSaveError = candidate.provider?.promotionStatus === "failed"
              ? candidate.errorMessage
              : undefined;
            const selectionLabel = selected
              ? "Selected"
              : candidate.provider?.promotionStatus === "saving"
                ? "Saving…"
                : candidate.provider?.promotionStatus === "failed"
                  ? "Retry save"
                  : candidate.provider?.generatedVoiceId && !candidate.provider.voiceId
                    ? "Save & select"
                    : "Select";
            const selectionAriaLabel = selected
              ? `${candidate.label} is selected`
              : candidate.provider?.promotionStatus === "saving"
                ? `Saving ${candidate.label} to ElevenLabs`
                : candidate.provider?.promotionStatus === "failed"
                  ? `Retry saving and selecting ${candidate.label}`
                  : candidate.provider?.generatedVoiceId && !candidate.provider.voiceId
                    ? `Save and select ${candidate.label}`
                    : `Select ${candidate.label}`;
            return (
              <article
                className={`candidate ${selected ? "is-selected" : ""}`}
                key={candidate.id}
                title={candidate.provider?.conceptBrief}
              >
                <div className="candidate__preview"><MediaPreview candidate={candidate} /></div>
                {candidate.provider?.previewText ? (
                  <div className="candidate__transcript" dir="auto">
                    <span>
                      {candidate.provider.languageCode === "he" ? "עברית" : "Audition text"}
                    </span>
                    <p>{candidate.provider.previewText}</p>
                  </div>
                ) : null}
                <div className="candidate__footer">
                  <div>
                    <strong>{candidate.source === "uploaded" ? candidate.fileName : candidate.label}</strong>
                    <small title={candidate.errorMessage ?? candidate.provider?.model}>
                      {candidate.provider?.promotionStatus === "saving"
                        ? "Saving voice to ElevenLabs…"
                        : voiceSaveError
                          ? "Voice was not saved"
                          : candidate.errorMessage ?? (
                          candidate.provider?.conceptSource === "fallback"
                            ? `${candidate.provider.model} · fallback casting plan`
                            : candidate.provider?.model ?? candidate.status
                        )}
                    </small>
                  </div>
                  <Button
                    size="small"
                    variant={selected ? "primary" : "secondary"}
                    disabled={candidate.status !== "complete" || voicePromotionRunning}
                    onClick={() => onSelect(candidate.id)}
                    aria-label={selectionAriaLabel}
                  >
                    {selected ? <Check size={14} /> : null}
                    {selectionLabel}
                  </Button>
                </div>
                {voiceSaveError ? (
                  <div className="candidate__save-error" role="alert">
                    <AlertTriangle size={13} />
                    <span>{voiceSaveError}</span>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : (
        <div className="generator-card__empty">
          <span>{slot.mediaKind === "voice" ? "Voice options" : `${slot.mediaKind} options`} will appear here.</span>
          <small>
            Each generation creates {optionCount} candidate{optionCount === 1 ? "" : "s"} and keeps its history.
          </small>
        </div>
      )}
    </section>
  );
}
