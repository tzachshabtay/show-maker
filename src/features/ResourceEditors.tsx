import {
  ChevronRight,
  Clock3,
  MapPin,
  MessageSquareText,
  Package,
  Plus,
  Shirt,
  Sparkles,
  Trash2,
  TriangleAlert,
  UserRound,
  Volume2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { GeneratorCard } from "../components/GeneratorCard";
import { PromptEditor } from "../components/PromptEditor";
import { Badge, Button, ConfirmDialog, EmptyState, Field, TextInput } from "../components/ui";
import {
  createDialogueLine,
  createStoryboardBeat,
  createVariant,
  nowIso,
} from "../domain/factories";
import { generationOptionCount } from "../domain/generationDefaults";
import {
  getCharacterChoices,
  getReferenceOptions,
  promptReferenceOccurrences,
  selectedCandidate,
} from "../domain/references";
import {
  composeStoryboardPrompt,
  composeNativeSoundDesignPrompt,
  initialStoryboardFrameBeatIds,
  storyboardBeatContinuityReady,
  storyboardDuration,
  storyboardTimecode,
} from "../domain/storyboard";
import type {
  AudioAsset,
  Character,
  DialogueLine,
  GeneratorSlot,
  LibraryEntity,
  Location,
  MediaKind,
  ObjectAsset,
  PromptValue,
  ScopeRef,
  Scene,
  SceneAudioMode,
  ShowProject,
  Variant,
} from "../domain/model";
import { requestStoryboardPlan } from "../platform/providers";
import { loadMediaBlob } from "../platform/web/database";
import { mediaDurationSeconds } from "../platform/web/mediaMetadata";
import {
  nativeDialogueCues,
  useGenerationActions,
} from "./useGenerationActions";

const EMPTY_PROMPT: PromptValue = { text: "", referenceIds: [] };

export type EntityUpdate<T extends LibraryEntity> = (
  recipe: (entity: T) => void,
  label: string,
  coalesceKey?: string,
) => void;

function EditableName<T extends LibraryEntity>({
  entity,
  update,
}: {
  entity: T;
  update: EntityUpdate<T>;
}) {
  return (
    <div className="entity-title-row">
      <TextInput
        className="entity-name-input"
        value={entity.name}
        aria-label="Name"
        onChange={(event) =>
          update(
            (draft) => {
              draft.name = event.target.value;
              draft.updatedAt = nowIso();
            },
            `Rename ${entity.name}`,
            `entity:${entity.id}:name`,
          )
        }
      />
      <Badge tone="neutral">Autosaved</Badge>
    </div>
  );
}

function generatorProvider(show: ShowProject, kind: MediaKind) {
  if (kind === "image") return show.config.providers.image;
  if (kind === "video") return show.config.providers.video;
  return show.config.providers.voice;
}

function VariantCollection({
  title,
  description,
  noun,
  parentKind,
  variants,
  show,
  scope,
  baseSlot,
  updateVariants,
}: {
  title: string;
  description: string;
  noun: string;
  parentKind: "character" | "location" | "object" | "music" | "soundEffect";
  variants: Variant[];
  show: ShowProject;
  scope: ScopeRef;
  baseSlot: GeneratorSlot;
  updateVariants: (
    recipe: (variants: Variant[]) => void,
    label: string,
    coalesceKey?: string,
  ) => void;
}) {
  const [selectedId, setSelectedId] = useState(variants[0]?.id);
  const [deleteId, setDeleteId] = useState<string>();
  const { generate, select, upload } = useGenerationActions(show.id);

  useEffect(() => {
    if (selectedId && variants.some((variant) => variant.id === selectedId)) return;
    setSelectedId(variants[0]?.id);
  }, [selectedId, variants]);

  const selected = variants.find((variant) => variant.id === selectedId);
  const referenceOptions = getReferenceOptions(
    show,
    scope,
    selected?.generator.mediaKind ?? (parentKind === "music" || parentKind === "soundEffect" ? "audio" : "image"),
  );
  const optionCount = generationOptionCount(
    show.config,
    selected?.generator.mediaKind ?? baseSlot.mediaKind,
  );
  const baseReady = Boolean(selectedCandidate(baseSlot));
  const article = noun.toLowerCase().startsWith("o") ? "an" : "a";

  const add = () => {
    const variant = createVariant(parentKind, variants.length + 1);
    updateVariants((items) => void items.push(variant), `Add ${noun.toLowerCase()}`);
    setSelectedId(variant.id);
  };

  return (
    <section className="nested-section">
      <div className="nested-section__heading">
        <div>
          <h2>{title}</h2>
          <p>{description}</p>
        </div>
        <Button onClick={add}><Plus size={15} /> Add {noun.toLowerCase()}</Button>
      </div>

      {variants.length && selected ? (
        <div className="nested-layout">
          <div className="nested-list">
            {variants.map((variant, index) => (
              <button
                type="button"
                className={variant.id === selected.id ? "is-active" : ""}
                key={variant.id}
                onClick={() => setSelectedId(variant.id)}
              >
                <span>{parentKind === "character" ? <Shirt size={15} /> : <Sparkles size={15} />}</span>
                <div><strong>{variant.name}</strong><small>{variant.generator.batches.length} batches</small></div>
                <ChevronRight size={14} />
              </button>
            ))}
          </div>
          <div className="nested-editor">
            <div className="nested-editor__name">
              <Field label={`${noun} name`}>
                <TextInput
                  value={selected.name}
                  onChange={(event) =>
                    updateVariants(
                      (items) => {
                        const target = items.find((variant) => variant.id === selected.id);
                        if (target) {
                          target.name = event.target.value;
                          target.updatedAt = nowIso();
                        }
                      },
                      `Rename ${noun.toLowerCase()}`,
                      `variant:${selected.id}:name`,
                    )
                  }
                />
              </Field>
              <Button variant="ghost" size="icon" aria-label={`Delete ${selected.name}`} onClick={() => setDeleteId(selected.id)}>
                <Trash2 size={15} />
              </Button>
            </div>
            {(parentKind === "music" || parentKind === "soundEffect") ? (
              <Field label="Duration (seconds)" className="duration-field">
                <TextInput
                  type="number"
                  min={parentKind === "music" ? 3 : 0.5}
                  max={parentKind === "music" ? 600 : 30}
                  step={parentKind === "music" ? 1 : 0.5}
                  value={selected.durationSeconds ?? 10}
                  onChange={(event) =>
                    updateVariants(
                      (items) => {
                        const target = items.find((variant) => variant.id === selected.id);
                        if (target) {
                          const minimum = parentKind === "music" ? 3 : 0.5;
                          const maximum = parentKind === "music" ? 600 : 30;
                          target.durationSeconds = Math.min(maximum, Math.max(minimum, Number(event.target.value)));
                        }
                      },
                      `Change ${noun.toLowerCase()} duration`,
                      `variant:${selected.id}:duration`,
                    )
                  }
                />
              </Field>
            ) : null}
            <PromptEditor
              label={`${noun} description`}
              value={selected.prompt}
              options={referenceOptions}
              rows={4}
              placeholder={parentKind === "character" ? "Describe the clothing, materials, fit, accessories, and condition…" : `Describe how this ${noun.toLowerCase()} differs from the primary version…`}
              onChange={(value) =>
                updateVariants(
                  (items) => {
                    const target = items.find((variant) => variant.id === selected.id);
                    if (target) {
                      target.prompt = value;
                      target.updatedAt = nowIso();
                    }
                  },
                  `Edit ${noun.toLowerCase()} prompt`,
                  `variant:${selected.id}:prompt`,
                )
              }
            />
            <GeneratorCard
              title={`${noun} options`}
              description={`Generate ${optionCount} candidate${optionCount === 1 ? "" : "s"} using the selected primary ${baseSlot.mediaKind}.`}
              provider={generatorProvider(show, selected.generator.mediaKind)}
              slot={selected.generator}
              optionCount={optionCount}
              prompt={selected.prompt}
              referenceOptions={referenceOptions}
              disabledReason={baseReady ? undefined : `Select a primary ${baseSlot.mediaKind} first`}
              onGenerate={() => generate(selected.generator.id, selected.prompt)}
              onSelect={(candidateId) => select(selected.generator.id, candidateId)}
              onUpload={(file) => void upload(selected.generator.id, file)}
            />
          </div>
        </div>
      ) : (
        <EmptyState
          compact
          icon={parentKind === "character" ? <Shirt size={24} /> : <Sparkles size={24} />}
          title={`No ${title.toLowerCase()} yet`}
          description={`Add ${article} ${noun.toLowerCase()} to develop another reusable option.`}
          action={<Button onClick={add}><Plus size={15} /> Add {noun.toLowerCase()}</Button>}
        />
      )}

      <ConfirmDialog
        open={Boolean(deleteId)}
        onOpenChange={(open) => !open && setDeleteId(undefined)}
        title={`Delete ${noun.toLowerCase()}?`}
        description={<>The {noun.toLowerCase()} and its generation history will be removed from this project view.</>}
        onConfirm={() => {
          updateVariants((items) => {
            const index = items.findIndex((variant) => variant.id === deleteId);
            if (index >= 0) items.splice(index, 1);
          }, `Delete ${noun.toLowerCase()}`);
          setDeleteId(undefined);
        }}
      />
    </section>
  );
}

export function CharacterEditor({
  entity,
  show,
  scope,
  update,
}: {
  entity: Character;
  show: ShowProject;
  scope: ScopeRef;
  update: EntityUpdate<Character>;
}) {
  const { generate, select, upload } = useGenerationActions(show.id);
  const allReferences = getReferenceOptions(show, scope, "video");
  const voicePreviewLength = show.config.language?.voicePreviewText.trim().length ?? 0;
  const imageOptionCount = generationOptionCount(show.config, "image");
  const soundOptionCount = generationOptionCount(show.config, "voice");

  return (
    <div className="entity-editor">
      <EditableName entity={entity} update={update} />
      <div className="entity-editor__intro">
        <span className="entity-avatar"><UserRound size={23} /></span>
        <div><strong>Character profile</strong><p>One living source of truth for appearance, personality, history, and voice direction.</p></div>
      </div>
      <PromptEditor
        label="Character notes"
        value={entity.notes}
        options={allReferences}
        rows={10}
        placeholder="Appearance, personality, backstory, voice description, relationships, mannerisms…"
        onChange={(value) =>
          update(
            (draft) => {
              draft.notes = value;
              draft.updatedAt = nowIso();
            },
            "Edit character notes",
            `character:${entity.id}:notes`,
          )
        }
      />
      <div className="generator-pair">
        <GeneratorCard
          title="Character sheet"
          description={`${imageOptionCount} visual identity ${imageOptionCount === 1 ? "option" : "options"} grounded in the show style.`}
          provider={show.config.providers.image}
          slot={entity.characterSheet}
          optionCount={imageOptionCount}
          prompt={entity.notes}
          referenceOptions={allReferences}
          onGenerate={() => generate(entity.characterSheet.id, entity.notes)}
          onSelect={(candidateId) => select(entity.characterSheet.id, candidateId)}
          onUpload={(file) => void upload(entity.characterSheet.id, file)}
        />
        <GeneratorCard
          title="Character voice"
          description={`${soundOptionCount} reusable ${show.config.language?.code === "he" ? "Hebrew" : "English"} voice ${soundOptionCount === 1 ? "identity" : "identities"} reading the same audition script.`}
          provider={show.config.providers.voice}
          slot={entity.voice}
          optionCount={soundOptionCount}
          prompt={entity.notes}
          referenceOptions={allReferences}
          onGenerate={() => generate(entity.voice.id, entity.notes)}
          onSelect={(candidateId) => select(entity.voice.id, candidateId)}
          onUpload={(file) => void upload(entity.voice.id, file)}
          disabledReason={
            voicePreviewLength < 100 || voicePreviewLength > 1000
              ? "Set a 100–1000 character voice audition script in Config"
              : undefined
          }
        />
      </div>
      <VariantCollection
        title="Outfits"
        description="Reusable looks generated from the selected character sheet."
        noun="Outfit"
        parentKind="character"
        variants={entity.outfits}
        show={show}
        scope={scope}
        baseSlot={entity.characterSheet}
        updateVariants={(recipe, label, coalesceKey) =>
          update((draft) => recipe(draft.outfits), label, coalesceKey)
        }
      />
    </div>
  );
}

function PlaceOrObjectEditor<T extends Location | ObjectAsset>({
  entity,
  show,
  scope,
  update,
}: {
  entity: T;
  show: ShowProject;
  scope: ScopeRef;
  update: EntityUpdate<T>;
}) {
  const { generate, select, upload } = useGenerationActions(show.id);
  const referenceOptions = getReferenceOptions(show, scope, "image");
  const isLocation = entity.kind === "location";
  const imageOptionCount = generationOptionCount(show.config, "image");

  return (
    <div className="entity-editor">
      <EditableName entity={entity} update={update} />
      <div className="entity-editor__intro">
        <span className="entity-avatar">{isLocation ? <MapPin size={22} /> : <Package size={22} />}</span>
        <div><strong>{isLocation ? "Location" : "Object"} profile</strong><p>Define the canonical version before creating angles, conditions, or states.</p></div>
      </div>
      <PromptEditor
        label={`${isLocation ? "Location" : "Object"} description`}
        value={entity.prompt}
        options={referenceOptions}
        rows={7}
        placeholder={isLocation ? "Describe architecture, geography, palette, materials, lighting, era, mood, and identifying details…" : "Describe shape, scale, materials, condition, era, markings, and identifying details…"}
        onChange={(value) =>
          update(
            (draft) => {
              draft.prompt = value;
              draft.updatedAt = nowIso();
            },
            `Edit ${entity.kind} prompt`,
            `${entity.kind}:${entity.id}:prompt`,
          )
        }
      />
      <GeneratorCard
        title={`Primary ${isLocation ? "location" : "object"}`}
        description="Choose the canonical image used to ground future variations and scenes."
        provider={show.config.providers.image}
        slot={entity.generator}
        optionCount={imageOptionCount}
        prompt={entity.prompt}
        referenceOptions={referenceOptions}
        onGenerate={() => generate(entity.generator.id, entity.prompt)}
        onSelect={(candidateId) => select(entity.generator.id, candidateId)}
        onUpload={(file) => void upload(entity.generator.id, file)}
      />
      <VariantCollection
        title="Variations"
        description={isLocation ? "Alternate angles, lighting, weather, eras, or day and night states." : "Alternate angles, states, damage, scale references, or functional modes."}
        noun="Variation"
        parentKind={isLocation ? "location" : "object"}
        variants={entity.variations}
        show={show}
        scope={scope}
        baseSlot={entity.generator}
        updateVariants={(recipe, label, coalesceKey) =>
          update((draft) => recipe(draft.variations), label, coalesceKey)
        }
      />
    </div>
  );
}

export function LocationEditor(props: {
  entity: Location;
  show: ShowProject;
  scope: ScopeRef;
  update: EntityUpdate<Location>;
}) {
  return <PlaceOrObjectEditor {...props} />;
}

export function ObjectEditor(props: {
  entity: ObjectAsset;
  show: ShowProject;
  scope: ScopeRef;
  update: EntityUpdate<ObjectAsset>;
}) {
  return <PlaceOrObjectEditor {...props} />;
}

export function AudioEditor({
  entity,
  show,
  scope,
  update,
}: {
  entity: AudioAsset;
  show: ShowProject;
  scope: ScopeRef;
  update: EntityUpdate<AudioAsset>;
}) {
  const { generate, select, upload } = useGenerationActions(show.id);
  const referenceOptions = getReferenceOptions(show, scope, "audio");
  const isMusic = entity.kind === "music";
  const soundOptionCount = generationOptionCount(show.config, "audio");

  return (
    <div className="entity-editor">
      <EditableName entity={entity} update={update} />
      <div className="entity-editor__intro">
        <span className="entity-avatar"><Volume2 size={22} /></span>
        <div><strong>{isMusic ? "Music cue" : "Sound effect"}</strong><p>Describe timing, texture, energy, mix perspective, and emotional purpose.</p></div>
      </div>
      <div className="prompt-with-duration">
        <PromptEditor
          label={isMusic ? "Music description" : "Sound effect description"}
          value={entity.prompt}
          options={referenceOptions}
          rows={6}
          placeholder={isMusic ? "Genre, tempo, instruments, arc, emotion, production era, and ending behavior…" : "Source, intensity, perspective, environment, attack, decay, and texture…"}
          onChange={(value) =>
            update(
              (draft) => {
                draft.prompt = value;
                draft.updatedAt = nowIso();
              },
              `Edit ${isMusic ? "music" : "sound effect"} prompt`,
              `audio:${entity.id}:prompt`,
            )
          }
        />
        <Field label="Duration" hint="Seconds" className="duration-field">
          <div className="duration-input"><Clock3 size={15} /><TextInput
            type="number"
            min={isMusic ? 3 : 0.5}
            max={isMusic ? 600 : 30}
            step={isMusic ? 1 : 0.5}
            value={entity.durationSeconds}
            onChange={(event) =>
              update(
                (draft) => {
                  const minimum = isMusic ? 3 : 0.5;
                  const maximum = isMusic ? 600 : 30;
                  draft.durationSeconds = Math.min(maximum, Math.max(minimum, Number(event.target.value)));
                },
                "Change duration",
                `audio:${entity.id}:duration`,
              )
            }
          /></div>
        </Field>
      </div>
      <GeneratorCard
        title={isMusic ? "Music options" : "Sound options"}
        description={`Generate ${soundOptionCount} ${entity.durationSeconds}-second candidate${soundOptionCount === 1 ? "" : "s"}.`}
        provider={show.config.providers.voice}
        slot={entity.generator}
        optionCount={soundOptionCount}
        prompt={entity.prompt}
        referenceOptions={referenceOptions}
        onGenerate={() => generate(entity.generator.id, entity.prompt)}
        onSelect={(candidateId) => select(entity.generator.id, candidateId)}
        onUpload={(file) => void upload(entity.generator.id, file)}
      />
      <VariantCollection
        title="Variations"
        description={isMusic ? "Alternate arrangements, moods, instrumentation, or endings." : "Alternate intensity, distance, environment, or performance."}
        noun="Variation"
        parentKind={isMusic ? "music" : "soundEffect"}
        variants={entity.variations}
        show={show}
        scope={scope}
        baseSlot={entity.generator}
        updateVariants={(recipe, label, coalesceKey) =>
          update((draft) => recipe(draft.variations), label, coalesceKey)
        }
      />
    </div>
  );
}

function DialogueCard({
  line,
  index,
  sceneDurationSeconds,
  audioMode,
  show,
  scope,
  onUpdate,
  onDelete,
}: {
  line: DialogueLine;
  index: number;
  sceneDurationSeconds: number;
  audioMode: SceneAudioMode;
  show: ShowProject;
  scope: ScopeRef;
  onUpdate: (recipe: (line: DialogueLine) => void, label: string, coalesceKey?: string) => void;
  onDelete: () => void;
}) {
  const { generate, select, upload } = useGenerationActions(show.id);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const characters = getCharacterChoices(show, scope);
  const referenceOptions = getReferenceOptions(show, scope, "audio");
  const soundOptionCount = generationOptionCount(show.config, "audio");
  const character = characters.find((candidate) => candidate.id === line.characterId);
  const characterVoice = character ? selectedCandidate(character.voice) : undefined;
  const characterVoiceReady = Boolean(characterVoice?.provider?.voiceId);
  const generationPrompt: PromptValue = useMemo(
    () => {
      const referenceAttachments = [
        ...(line.spokenText.referenceAttachments ?? []),
        ...(line.directorNotes.referenceAttachments ?? []),
      ].map((attachment) => ({ ...attachment }));
      return {
        text: `${line.spokenText.text}\n\nDirector notes: ${line.directorNotes.text}`,
        referenceIds: Array.from(new Set([
          ...line.spokenText.referenceIds,
          ...line.directorNotes.referenceIds,
        ])),
        ...(referenceAttachments.length ? { referenceAttachments } : {}),
      };
    },
    [line.directorNotes, line.spokenText],
  );

  return (
    <article className="dialogue-card">
      <div className="dialogue-card__header">
        <span className="dialogue-card__number">{String(index + 1).padStart(2, "0")}</span>
        <div><strong>Dialog line</strong><small>{character?.name ?? "No character selected"}</small></div>
        <Button variant="ghost" size="icon" aria-label="Delete dialog line" onClick={() => setConfirmOpen(true)}><Trash2 size={15} /></Button>
      </div>
      <div className="dialogue-card__fields">
        <div className="dialogue-card__setup">
          <Field label="Character">
            <select
              value={line.characterId ?? ""}
              onChange={(event) =>
                onUpdate((draft) => void (draft.characterId = event.target.value || undefined), "Choose dialog character")
              }
            >
              <option value="">Select a character…</option>
              {characters.map((option) => <option value={option.id} key={option.id}>{option.name}</option>)}
            </select>
          </Field>
          <Field
            label="Start at"
            hint={audioMode === "native"
              ? "Seconds · guides the native speaker timeline"
              : "Seconds · blank = auto from storyboard beat/order"}
          >
            <TextInput
              type="number"
              min={0}
              max={Math.max(0, sceneDurationSeconds - 0.01)}
              step={0.1}
              placeholder="Auto"
              value={line.cueStartSeconds ?? ""}
              onChange={(event) => {
                const value = event.target.value;
                onUpdate(
                  (draft) => {
                    if (!value.trim()) {
                      delete draft.cueStartSeconds;
                      return;
                    }
                    const parsed = Number(value);
                    if (!Number.isFinite(parsed)) return;
                    draft.cueStartSeconds = Math.min(
                      Math.max(0, sceneDurationSeconds - 0.01),
                      Math.max(0, Math.round(parsed * 100) / 100),
                    );
                  },
                  "Change dialog cue start",
                  `dialogue:${line.id}:cue-start`,
                );
              }}
            />
          </Field>
        </div>
        <PromptEditor
          label="Text to say"
          value={line.spokenText}
          options={referenceOptions}
          rows={3}
          placeholder="Write the exact line…"
          onChange={(value) =>
            onUpdate((draft) => void (draft.spokenText = value), "Edit dialog text", `dialogue:${line.id}:text`)
          }
        />
        <PromptEditor
          label="Director notes"
          value={line.directorNotes}
          options={referenceOptions}
          rows={3}
          placeholder="Performance, pace, emotional subtext, breaths, pronunciation…"
          onChange={(value) =>
            onUpdate((draft) => void (draft.directorNotes = value), "Edit director notes", `dialogue:${line.id}:notes`)
          }
        />
      </div>
      <GeneratorCard
        title="Line readings"
        description={`Generate ${soundOptionCount} performance${soundOptionCount === 1 ? "" : "s"} using the selected character voice.`}
        provider={show.config.providers.voice}
        slot={line.generator}
        optionCount={soundOptionCount}
        prompt={generationPrompt}
        referenceOptions={referenceOptions}
        disabledReason={!character
          ? "Choose a character first"
          : !characterVoice
            ? "Select a voice for this character first"
            : !characterVoiceReady
              ? "Save a generated ElevenLabs voice for this character first"
              : undefined}
        onGenerate={() => generate(line.generator.id, generationPrompt)}
        onSelect={(candidateId) => select(line.generator.id, candidateId)}
        onUpload={(file) => void upload(line.generator.id, file)}
      />
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Delete this dialog line?"
        description="The line and its reading options will be removed from the scene."
        onConfirm={onDelete}
      />
    </article>
  );
}

export function SceneEditor({
  entity,
  show,
  scope,
  update,
}: {
  entity: Scene;
  show: ShowProject;
  scope: ScopeRef;
  update: EntityUpdate<Scene>;
}) {
  const { generate, select, upload } = useGenerationActions(show.id);
  const referenceOptions = useMemo(
    () => getReferenceOptions(show, scope, "video"),
    [scope, show],
  );
  const imageOptionCount = generationOptionCount(show.config, "image");
  const videoOptionCount = generationOptionCount(show.config, "video");
  const soundOptionCount = generationOptionCount(show.config, "audio");
  const [planningStoryboard, setPlanningStoryboard] = useState(false);
  const [storyboardError, setStoryboardError] = useState<string>();
  const [pendingInitialBeatIds, setPendingInitialBeatIds] = useState<string[]>([]);
  const startedInitialBeatIds = useRef(new Set<string>());
  const sceneGenerationMode = entity.generationMode === "storyboard" ? "storyboard" : "direct";
  const sceneAudioMode = entity.audioMode === "native" ? "native" : "exact";
  const storyboardPrompt = useMemo(
    () => composeStoryboardPrompt(entity.prompt, entity.storyboard),
    [entity.prompt, entity.storyboard],
  );
  const nativeSoundDesign = entity.nativeSoundDesign ?? EMPTY_PROMPT;
  const storyboardTotal = storyboardDuration(entity.storyboard);
  const storyboardFramesSelected = entity.storyboard.filter(
    (beat) => Boolean(selectedCandidate(beat.generator)?.blobId),
  ).length;
  const storyboardFramesRunning = entity.storyboard.some((beat) =>
    beat.generator.batches.some(
      (batch) => batch.status === "queued" || batch.status === "running",
    )
  );
  const storyboardPlanUnresolvedReferences = entity.prompt.referenceIds.filter(
    (referenceId) => !referenceOptions.find(
      (option) => option.id === referenceId && option.available,
    ),
  ).length;
  const storyboardHasEmptyPrompt = entity.storyboard.some(
    (beat) => !beat.prompt.text.trim(),
  );
  const storyboardReady = entity.storyboard.length > 0 &&
    storyboardTotal === entity.durationSeconds &&
    !storyboardHasEmptyPrompt &&
    storyboardFramesSelected === entity.storyboard.length;
  const baseGenerationPrompt = sceneGenerationMode === "storyboard"
    ? storyboardPrompt
    : entity.prompt;
  const generationPrompt = useMemo(
    () => sceneAudioMode === "native"
      ? composeNativeSoundDesignPrompt(baseGenerationPrompt, nativeSoundDesign)
      : baseGenerationPrompt,
    [baseGenerationPrompt, nativeSoundDesign, sceneAudioMode],
  );
  const nativeSoundReferenceOptions = referenceOptions.filter((option) =>
    option.mediaKind === "audio" &&
    (
      option.path.includes("Sound effects") ||
      (entity.allowMusic === true && option.path.includes("Music"))
    )
  );
  const nativeDialogueSeedPlan = useMemo(
    () => nativeDialogueCues(
      show,
      entity.generator,
      generationPrompt,
      referenceOptions,
    ),
    [entity.generator, generationPrompt, referenceOptions, show],
  );
  const [legacyTakeDurations, setLegacyTakeDurations] = useState<Record<string, number>>({});
  const [legacyTakeDurationFailures, setLegacyTakeDurationFailures] = useState<Record<string, true>>({});
  useEffect(() => {
    let cancelled = false;
    const missing = nativeDialogueSeedPlan.filter(
      (cue) => cue.selectedTakeDurationSeconds === undefined,
    );
    if (!missing.length) return;
    void Promise.all(missing.map(async (cue) => {
      const durationKey = cue.sourceBlobId ?? cue.sourceSlotId;
      try {
        const blob = cue.sourceBlobId ? await loadMediaBlob(cue.sourceBlobId) : undefined;
        const duration = blob ? await mediaDurationSeconds(blob) : undefined;
        return { durationKey, duration, failed: duration === undefined };
      } catch {
        return { durationKey, duration: undefined, failed: true };
      }
    })).then((measurements) => {
      if (cancelled) return;
      setLegacyTakeDurations((current) => {
        const next = { ...current };
        for (const measurement of measurements) {
          delete next[measurement.durationKey];
          if (measurement.duration !== undefined) {
            next[measurement.durationKey] = measurement.duration;
          }
        }
        return next;
      });
      setLegacyTakeDurationFailures((current) => {
        const next = { ...current };
        for (const measurement of measurements) {
          delete next[measurement.durationKey];
          if (measurement.failed) next[measurement.durationKey] = true;
        }
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [nativeDialogueSeedPlan]);
  const legacyDurationOverrides = useMemo(() => {
    const overrides: Record<string, number> = {};
    for (const cue of nativeDialogueSeedPlan) {
      const duration = legacyTakeDurations[cue.sourceBlobId ?? cue.sourceSlotId];
      if (duration !== undefined) overrides[cue.sourceSlotId] = duration;
    }
    return overrides;
  }, [legacyTakeDurations, nativeDialogueSeedPlan]);
  const nativeDialoguePlan = useMemo(
    () => nativeDialogueCues(
      show,
      entity.generator,
      generationPrompt,
      referenceOptions,
      legacyDurationOverrides,
    ),
    [entity.generator, generationPrompt, legacyDurationOverrides, referenceOptions, show],
  );
  const measuredNativeCueCount = nativeDialoguePlan.filter(
    (cue) => cue.selectedTakeDurationSeconds !== undefined,
  ).length;
  const knownDialogueSeconds = nativeDialoguePlan.reduce(
    (total, cue) => total + (cue.selectedTakeDurationSeconds ?? 0),
    0,
  );
  const overfullNativeCues = nativeDialoguePlan.filter((cue) =>
    cue.selectedTakeDurationSeconds !== undefined &&
    cue.selectedTakeDurationSeconds > cue.endSeconds - cue.startSeconds + 0.05
  );
  const nativeTimelineIsTight = measuredNativeCueCount === nativeDialoguePlan.length &&
    knownDialogueSeconds > entity.durationSeconds * 0.85;
  const nativeTimingUnavailable = nativeDialogueSeedPlan.some((cue) =>
    cue.selectedTakeDurationSeconds === undefined &&
    legacyTakeDurationFailures[cue.sourceBlobId ?? cue.sourceSlotId] === true
  );
  const nativeTimingPending = nativeDialogueSeedPlan.some((cue) =>
    cue.selectedTakeDurationSeconds === undefined &&
    legacyTakeDurations[cue.sourceBlobId ?? cue.sourceSlotId] === undefined &&
    legacyTakeDurationFailures[cue.sourceBlobId ?? cue.sourceSlotId] !== true
  );
  const nativeGenerationDisabledReason = sceneAudioMode === "native"
    ? nativeTimingPending
      ? "Wait for Show Maker to measure the selected dialogue takes"
      : nativeTimingUnavailable
        ? "A selected dialogue take could not be measured; re-upload or regenerate it"
        : overfullNativeCues.length
          ? "Native dialogue does not fit its assigned time windows; lengthen the scene or beats"
          : undefined
    : undefined;
  const nativeFitRecommendation = useMemo(() => {
    if (
      sceneAudioMode !== "native" ||
      !nativeDialoguePlan.length ||
      measuredNativeCueCount !== nativeDialoguePlan.length
    ) return undefined;
    if (sceneGenerationMode !== "storyboard" || !entity.storyboard.length) {
      const durationSeconds = Math.ceil(
        knownDialogueSeconds + nativeDialoguePlan.length * 0.5,
      );
      return durationSeconds > entity.durationSeconds && durationSeconds <= 30
        ? { durationSeconds, beatDurations: undefined }
        : undefined;
    }
    let elapsed = 0;
    const beatDurations = entity.storyboard.map((beat) => {
      const start = elapsed;
      const end = start + beat.durationSeconds;
      elapsed = end;
      const cues = nativeDialoguePlan.filter(
        (cue) => cue.startSeconds >= start && cue.startSeconds < end,
      );
      if (!cues.length) return beat.durationSeconds;
      const speechSeconds = cues.reduce(
        (total, cue) => total + (cue.selectedTakeDurationSeconds ?? 0),
        0,
      );
      return Math.max(
        beat.durationSeconds,
        Math.ceil(speechSeconds + cues.length * 0.5),
      );
    });
    const durationSeconds = beatDurations.reduce((total, duration) => total + duration, 0);
    return durationSeconds > entity.durationSeconds && durationSeconds <= 30
      ? { durationSeconds, beatDurations }
      : undefined;
  }, [
    entity.durationSeconds,
    entity.storyboard,
    knownDialogueSeconds,
    measuredNativeCueCount,
    nativeDialoguePlan,
    sceneAudioMode,
    sceneGenerationMode,
  ]);
  const attachedReferenceIds = new Set([
    ...show.config.stylePrompt.referenceIds,
    ...generationPrompt.referenceIds,
  ]);
  const requiresMediaStaging = show.config.styleReferences.length > 0 ||
    (sceneGenerationMode === "storyboard" && storyboardFramesSelected > 0) ||
    referenceOptions.some(
      (option) => attachedReferenceIds.has(option.id) && option.mediaKind !== "text",
    );

  useEffect(() => {
    if (!pendingInitialBeatIds.length) return;
    const pendingBeats = pendingInitialBeatIds
      .map((beatId) => entity.storyboard.find((beat) => beat.id === beatId))
      .filter((beat): beat is NonNullable<typeof beat> => Boolean(beat));
    if (pendingBeats.length !== pendingInitialBeatIds.length) return;

    const unstarted = pendingBeats.filter(
      (beat) => !startedInitialBeatIds.current.has(beat.id),
    );
    unstarted.forEach((beat) => startedInitialBeatIds.current.add(beat.id));
    setPendingInitialBeatIds([]);
    void Promise.all(
      unstarted.map((beat) =>
        generate(beat.generator.id, beat.prompt, referenceOptions),
      ),
    );
  }, [entity.storyboard, generate, pendingInitialBeatIds, referenceOptions]);

  const planStoryboard = async () => {
    if (planningStoryboard || !entity.prompt.text.trim()) return;
    setPlanningStoryboard(true);
    setStoryboardError(undefined);
    try {
      const references = promptReferenceOccurrences(entity.prompt, referenceOptions)
        .map((occurrence) => ({
          id: occurrence.attachment.id,
          token: occurrence.token,
        }))
        .filter((reference, index, all) =>
          all.findIndex((candidate) =>
            candidate.id === reference.id && candidate.token === reference.token,
          ) === index,
        );
      const planned = await requestStoryboardPlan({
        prompt: entity.prompt.text,
        durationSeconds: entity.durationSeconds,
        languageCode: show.config.language?.code ?? "en",
        references,
      });
      const beats = planned.map((beat, index) =>
        createStoryboardBeat(index + 1, beat.durationSeconds, {
          text: beat.prompt,
          referenceIds: [...beat.referenceIds],
          referenceAttachments: references
            .filter((reference) =>
              beat.referenceIds.includes(reference.id) && beat.prompt.includes(reference.token),
            )
            .map((reference) => ({
              id: reference.id,
              label: reference.token.slice(1),
            })),
        }),
      );
      update(
        (draft) => {
          draft.generationMode = "storyboard";
          draft.storyboard = beats;
          draft.updatedAt = nowIso();
        },
        entity.storyboard.length ? "Regenerate storyboard" : "Generate storyboard",
      );
      // Later beats need the user's selected frame from the immediately
      // preceding beat, so only the first opening frame can start automatically.
      setPendingInitialBeatIds(initialStoryboardFrameBeatIds(beats));
    } catch (error) {
      setStoryboardError(
        error instanceof Error ? error.message : "The storyboard could not be generated.",
      );
    } finally {
      setPlanningStoryboard(false);
    }
  };

  const storyboardDisabledReason = entity.storyboard.length === 0
    ? "Generate a storyboard first"
    : storyboardHasEmptyPrompt
      ? "Every storyboard beat needs a prompt"
      : storyboardTotal !== entity.durationSeconds
        ? `Storyboard duration must total ${entity.durationSeconds} seconds`
        : storyboardFramesSelected !== entity.storyboard.length
          ? "Select an opening frame for every storyboard beat"
          : undefined;

  return (
    <div className="entity-editor">
      <EditableName entity={entity} update={update} />
      <div className="entity-editor__intro">
        <span className="entity-avatar"><Sparkles size={22} /></span>
        <div><strong>Scene clip</strong><p>Describe one generated video unit. Episodes arrange selected scene clips in order.</p></div>
      </div>
      <div className="prompt-with-duration">
        <PromptEditor
          label="Scene description"
          value={entity.prompt}
          options={referenceOptions}
          rows={8}
          hint="Type @ to attach selected images, audio, or video as Seedance 2.5 reference media. References are validated locally, relayed through temporary staging (the on-demand Cloudflare tunnel by default), and removed after the batch."
          placeholder="Describe characters, location, blocking, action, camera, lighting, pace, and sound context. Use @ to ground the scene…"
          onChange={(value) =>
            update(
              (draft) => {
                draft.prompt = value;
                draft.updatedAt = nowIso();
              },
              "Edit scene prompt",
              `scene:${entity.id}:prompt`,
            )
          }
        />
        <div className="scene-generation-controls">
          <Field label="Duration" hint="Seconds" className="duration-field">
            <div className="duration-input"><Clock3 size={15} /><TextInput
              type="number"
              min={4}
              max={30}
              value={entity.durationSeconds}
              onChange={(event) =>
                update(
                  (draft) => {
                    const durationSeconds = Math.min(
                      30,
                      Math.max(4, Math.round(Number(event.target.value))),
                    );
                    draft.durationSeconds = durationSeconds;
                    for (const line of draft.dialogueLines) {
                      if (
                        line.cueStartSeconds !== undefined &&
                        line.cueStartSeconds >= durationSeconds
                      ) {
                        line.cueStartSeconds = Math.max(0, durationSeconds - 0.01);
                      }
                    }
                  },
                  "Change scene duration",
                  `scene:${entity.id}:duration`,
                )
              }
            /></div>
          </Field>
          <label className="scene-music-toggle">
            <input
              type="checkbox"
              checked={entity.allowMusic === true}
              onChange={(event) => {
                const allowMusic = event.target.checked;
                update(
                  (draft) => {
                    draft.allowMusic = allowMusic;
                    draft.updatedAt = nowIso();
                  },
                  allowMusic ? "Allow scene music" : "Disallow scene music",
                );
              }}
            />
            <span>
              <strong>Allow music</strong>
              <small>{sceneAudioMode === "exact"
                ? "Permit selected music references in the exact mix; exact mode never invents a score."
                : "Permit Seedance to synthesize background music or score in this clip."}</small>
            </span>
          </label>
          <Field label="Audio output">
            <div
              className="scene-audio-mode-picker"
              role="radiogroup"
              aria-label="Scene audio output mode"
            >
              {([
                [
                  "exact",
                  "Exact referenced audio",
                  "Seedance audio is disabled; selected dialogue, sound effects, and music are mixed exactly.",
                ],
                [
                  "native",
                  "Studio-style native audio",
                  "Seedance jointly creates quoted dialogue, lip-sync, ambience, and effects; one take per speaker anchors voice timbre.",
                ],
              ] as const).map(([mode, label, description]) => {
                return (
                  <button
                    type="button"
                    role="radio"
                    aria-label={`${label}. ${description}`}
                    aria-checked={sceneAudioMode === mode}
                    className={sceneAudioMode === mode ? "is-active" : ""}
                    key={mode}
                    onClick={() =>
                      update(
                        (draft) => {
                          draft.audioMode = mode;
                          draft.updatedAt = nowIso();
                        },
                        mode === "exact"
                          ? "Use exact referenced audio"
                          : "Use Seedance native audio",
                      )
                    }
                  >
                    <span className="scene-audio-mode-picker__marker" aria-hidden="true" />
                    <span>
                      <strong>{label}</strong>
                      <small>{description}</small>
                    </span>
                  </button>
                );
              })}
            </div>
          </Field>
        </div>
      </div>

      {sceneAudioMode === "native" ? (
        <section className="native-audio-director">
          <div className="native-audio-director__heading">
            <div>
              <h2>Seedance native soundtrack</h2>
              <p>
                Dialogue is sent as a timed, quoted {show.config.language?.code === "he" ? "Hebrew" : "English"} script so Seedance creates speech and lip movement together.
                One selected ElevenLabs take per speaker is sent only as a voice/timbre anchor; exact wording and timing come from the script.
              </p>
            </div>
            <Badge tone="neutral">Studio-style prompt</Badge>
          </div>
          <PromptEditor
            label="Native sound design"
            value={nativeSoundDesign}
            options={nativeSoundReferenceOptions}
            rows={3}
            hint="Describe mandatory ambience, foley, and effects. Type @ to attach a selected sound effect; attached music is available only when Allow music is on."
            placeholder="Laser fire outside the ship, urgent console beeps, low engine hum, clothing movement, room tone…"
            onChange={(value) =>
              update(
                (draft) => {
                  draft.nativeSoundDesign = value;
                  draft.updatedAt = nowIso();
                },
                "Edit native sound design",
                `scene:${entity.id}:native-sound-design`,
              )
            }
          />
          <p className="native-audio-director__provider-note">
            Current provider: seedance2ai.io API bridge. It is separate from the Seedance Studio service,
            so Show Maker converts reference pills into provider-safe natural-language mappings.
          </p>
          {overfullNativeCues.length || nativeTimelineIsTight ? (
            <div className="native-audio-warning" role="status">
              <TriangleAlert size={17} />
              <div>
                <strong>Dialogue timing is overfull</strong>
                <p>
                  {knownDialogueSeconds.toFixed(2)}s of selected speech is assigned inside this {entity.durationSeconds}s scene,
                  before pauses, reactions, ambience, or effects. Seedance may compress, overlap, omit, or rewrite speech.
                </p>
                {overfullNativeCues.length ? (
                  <ul>
                    {overfullNativeCues.slice(0, 3).map((cue, index) => (
                      <li key={`${cue.speaker}-${cue.startSeconds}-${index}`}>
                        {cue.speaker}: {cue.selectedTakeDurationSeconds?.toFixed(2)}s take in a {(cue.endSeconds - cue.startSeconds).toFixed(2)}s window
                      </li>
                    ))}
                  </ul>
                ) : null}
                <small>Shorten the lines or lengthen their storyboard beats before generating.</small>
                {nativeFitRecommendation ? (
                  <Button
                    size="small"
                    variant="ghost"
                    onClick={() =>
                      update(
                        (draft) => {
                          draft.durationSeconds = nativeFitRecommendation.durationSeconds;
                          nativeFitRecommendation.beatDurations?.forEach((duration, index) => {
                            const beat = draft.storyboard[index];
                            if (beat) beat.durationSeconds = duration;
                          });
                          draft.updatedAt = nowIso();
                        },
                        "Fit scene timing to native dialogue",
                      )
                    }
                  >
                    Fit {sceneGenerationMode === "storyboard" ? "storyboard" : "scene"} to dialogue · {nativeFitRecommendation.durationSeconds}s
                  </Button>
                ) : null}
              </div>
            </div>
          ) : nativeTimingUnavailable ? (
            <div className="native-audio-warning" role="status">
              <TriangleAlert size={17} />
              <div>
                <strong>Dialogue timing is unavailable</strong>
                <p>A selected line take could not be measured from its original local audio.</p>
                <small>Re-upload or regenerate that take before starting a native scene generation.</small>
              </div>
            </div>
          ) : nativeDialoguePlan.length && measuredNativeCueCount === nativeDialoguePlan.length ? (
            <div className="native-audio-fit" role="status">
              {nativeDialoguePlan.length} timed {nativeDialoguePlan.length === 1 ? "line" : "lines"} · {knownDialogueSeconds.toFixed(2)}s of measured speech in {entity.durationSeconds}s
            </div>
          ) : nativeDialoguePlan.length ? (
            <div className="native-audio-fit" role="status">
              {nativeDialoguePlan.length} timed {nativeDialoguePlan.length === 1 ? "line" : "lines"} · measuring selected takes for a timing check…
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="scene-workflow-section">
        <div className="scene-workflow-section__heading">
          <div>
            <h2>Generation workflow</h2>
            <p>Generate the clip directly, or design its timed opening frames first.</p>
          </div>
        </div>
        <div className="scene-workflow-picker" role="radiogroup" aria-label="Scene generation workflow">
          {([
            ["direct", "Direct", "Send the scene prompt straight to video generation."],
            ["storyboard", "Storyboard first", "Plan timed beats and approve an opening frame for each one."],
          ] as const).map(([mode, label, description]) => (
            <button
              type="button"
              role="radio"
              aria-checked={sceneGenerationMode === mode}
              className={sceneGenerationMode === mode ? "is-active" : ""}
              key={mode}
              onClick={() =>
                update(
                  (draft) => {
                    draft.generationMode = mode;
                    draft.updatedAt = nowIso();
                  },
                  mode === "direct" ? "Use direct scene generation" : "Use storyboard scene generation",
                )
              }
            >
              <span className="scene-workflow-picker__marker" aria-hidden="true" />
              <span>
                <strong>{label}</strong>
                <small>{description}</small>
              </span>
            </button>
          ))}
        </div>
      </section>

      {sceneGenerationMode === "direct" ? (
        <GeneratorCard
          title="Scene video"
          description={`Generate ${videoOptionCount} ${entity.durationSeconds}-second video ${videoOptionCount === 1 ? "option" : "options"}.${Math.min(show.config.canvas.width, show.config.canvas.height) >= 1400 ? " Seedance uses its 2K tier for this QHD/4K show canvas." : ""}`}
          provider={show.config.providers.video}
          slot={entity.generator}
          optionCount={videoOptionCount}
          prompt={generationPrompt}
          referenceOptions={referenceOptions}
          requiresMediaStaging={requiresMediaStaging}
          disabledReason={nativeGenerationDisabledReason}
          onGenerate={() => generate(entity.generator.id, generationPrompt, referenceOptions)}
          onSelect={(candidateId) => select(entity.generator.id, candidateId)}
          onUpload={(file) => void upload(entity.generator.id, file)}
        />
      ) : (
        <section className="storyboard-panel">
          <div className="storyboard-panel__header">
            <div>
              <h2>Storyboard</h2>
              <p>AI divides the scene into timed beats, then generates opening-frame options for each beat.</p>
            </div>
            <Button
              variant="primary"
              disabled={
                planningStoryboard ||
                storyboardFramesRunning ||
                storyboardPlanUnresolvedReferences > 0 ||
                !entity.prompt.text.trim()
              }
              title={
                !entity.prompt.text.trim()
                  ? "Write a scene description first"
                  : storyboardPlanUnresolvedReferences > 0
                    ? "Resolve every attached reference before generating the storyboard"
                  : storyboardFramesRunning
                    ? "Wait for the current opening-frame batches to finish"
                    : undefined
              }
              onClick={() => void planStoryboard()}
            >
              <Sparkles
                className={planningStoryboard || storyboardFramesRunning ? "spin" : undefined}
                size={15}
              />
              {planningStoryboard
                ? "Planning storyboard…"
                : storyboardFramesRunning
                  ? "Generating opening frames…"
                : entity.storyboard.length
                  ? "Regenerate storyboard"
                  : "Generate storyboard"}
            </Button>
          </div>

          {storyboardError ? (
            <div className="storyboard-panel__error" role="alert">
              <strong>Storyboard generation failed</strong>
              <span>{storyboardError}</span>
            </div>
          ) : null}

          {entity.storyboard.length ? (
            <>
              <div
                className={`storyboard-duration-summary ${storyboardTotal === entity.durationSeconds ? "is-valid" : "is-invalid"}`}
                role="status"
              >
                <Clock3 size={14} />
                <span>
                  Storyboard total: <strong>{storyboardTotal}s</strong> / {entity.durationSeconds}s scene
                </span>
                {storyboardTotal === entity.durationSeconds
                  ? <small>Duration matches</small>
                  : <small>Adjust beat durations to match the scene</small>}
              </div>

              <div className="storyboard-list">
                {entity.storyboard.map((beat, index) => {
                  const start = entity.storyboard
                    .slice(0, index)
                    .reduce((total, item) => total + item.durationSeconds, 0);
                  const end = start + beat.durationSeconds;
                  const selectedFrame = selectedCandidate(beat.generator);
                  const previousBeat = entity.storyboard[index - 1];
                  const continuityReady = storyboardBeatContinuityReady(
                    entity.storyboard,
                    index,
                  );
                  return (
                    <article className="storyboard-beat" key={beat.id}>
                      <div className="storyboard-beat__header">
                        <span className="storyboard-beat__number">
                          {String(index + 1).padStart(2, "0")}
                        </span>
                        <div>
                          <strong>{beat.name}</strong>
                          <small>{storyboardTimecode(start)}–{storyboardTimecode(end)}</small>
                        </div>
                        <Badge tone={selectedFrame?.blobId ? "good" : "neutral"}>
                          {selectedFrame?.blobId ? "Frame selected" : "Select a frame"}
                        </Badge>
                      </div>
                      <div className="storyboard-beat__fields">
                        <Field label="Duration" hint="Seconds" className="duration-field">
                          <div className="duration-input"><Clock3 size={15} /><TextInput
                            type="number"
                            min={1}
                            max={30}
                            step={1}
                            value={beat.durationSeconds}
                            onChange={(event) =>
                              update(
                                (draft) => {
                                  const target = draft.storyboard.find((candidate) => candidate.id === beat.id);
                                  if (!target) return;
                                  target.durationSeconds = Math.min(
                                    30,
                                    Math.max(1, Math.round(Number(event.target.value))),
                                  );
                                  target.updatedAt = nowIso();
                                  draft.updatedAt = target.updatedAt;
                                },
                                "Change storyboard beat duration",
                                `storyboard:${beat.id}:duration`,
                              )
                            }
                          /></div>
                        </Field>
                        <PromptEditor
                          label="Beat prompt"
                          value={beat.prompt}
                          options={referenceOptions}
                          rows={4}
                          hint="Type @ to attach any image, audio, or video reference relevant to this beat."
                          placeholder="Describe the action and composition at the beginning of this beat…"
                          onChange={(value) =>
                            update(
                              (draft) => {
                                const target = draft.storyboard.find((candidate) => candidate.id === beat.id);
                                if (!target) return;
                                target.prompt = value;
                                target.updatedAt = nowIso();
                                draft.updatedAt = target.updatedAt;
                              },
                              "Edit storyboard beat prompt",
                              `storyboard:${beat.id}:prompt`,
                            )
                          }
                        />
                      </div>
                      <GeneratorCard
                        title="Opening frame"
                        description={`Generate ${imageOptionCount} image ${imageOptionCount === 1 ? "option" : "options"} for the beginning of this beat.${previousBeat ? ` Uses ${previousBeat.name}'s selected opening frame and prompt as the continuity anchor.` : ""}`}
                        provider={show.config.providers.image}
                        slot={beat.generator}
                        optionCount={imageOptionCount}
                        prompt={beat.prompt}
                        referenceOptions={referenceOptions}
                        disabledReason={continuityReady
                          ? undefined
                          : `Select an opening frame for ${previousBeat?.name ?? "the previous beat"} before generating this beat`}
                        onGenerate={() => generate(beat.generator.id, beat.prompt, referenceOptions)}
                        onSelect={(candidateId) => select(beat.generator.id, candidateId)}
                        onUpload={(file) => void upload(beat.generator.id, file)}
                      />
                    </article>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="storyboard-panel__empty">
              <Sparkles size={23} />
              <strong>No storyboard yet</strong>
              <span>Generate one from the scene description and duration. Opening-frame options will start automatically.</span>
            </div>
          )}

          <GeneratorCard
            title="Scene video from storyboard"
            description={`Generate ${videoOptionCount} ${entity.durationSeconds}-second video ${videoOptionCount === 1 ? "option" : "options"} using the timed storyboard and ${storyboardFramesSelected} selected opening ${storyboardFramesSelected === 1 ? "frame" : "frames"}.`}
            provider={show.config.providers.video}
            slot={entity.generator}
            optionCount={videoOptionCount}
            prompt={generationPrompt}
            referenceOptions={referenceOptions}
            requiresMediaStaging={requiresMediaStaging}
            disabledReason={storyboardReady
              ? nativeGenerationDisabledReason
              : storyboardDisabledReason}
            generateLabel="Generate from storyboard"
            regenerateLabel="Generate from storyboard"
            onGenerate={() => generate(entity.generator.id, generationPrompt, referenceOptions)}
            onSelect={(candidateId) => select(entity.generator.id, candidateId)}
            onUpload={(file) => void upload(entity.generator.id, file)}
          />
        </section>
      )}

      <section className="dialogue-section">
        <div className="nested-section__heading">
          <div><h2>Dialog lines</h2><p>Ordered performances available to this scene and its render pipeline.</p></div>
          <Button
            onClick={() =>
              update(
                (draft) => void draft.dialogueLines.push(createDialogueLine(draft.dialogueLines.length + 1)),
                "Add dialog line",
              )
            }
          ><Plus size={15} /> Add line</Button>
        </div>
        {entity.dialogueLines.length ? (
          <div className="dialogue-list">
            {entity.dialogueLines.map((line, index) => (
              <DialogueCard
                key={line.id}
                line={line}
                index={index}
                sceneDurationSeconds={entity.durationSeconds}
                audioMode={sceneAudioMode}
                show={show}
                scope={scope}
                onUpdate={(recipe, label, coalesceKey) =>
                  update(
                    (draft) => {
                      const target = draft.dialogueLines.find((candidate) => candidate.id === line.id);
                      if (target) {
                        recipe(target);
                        target.updatedAt = nowIso();
                      }
                    },
                    label,
                    coalesceKey,
                  )
                }
                onDelete={() =>
                  update(
                    (draft) => {
                      draft.dialogueLines = draft.dialogueLines.filter((candidate) => candidate.id !== line.id);
                    },
                    "Delete dialog line",
                  )
                }
              />
            ))}
          </div>
        ) : (
          <EmptyState
            compact
            icon={<MessageSquareText size={24} />}
            title="No dialog yet"
            description={`Add ordered lines, assign characters, and choose from ${soundOptionCount} generated performance${soundOptionCount === 1 ? "" : "s"}.`}
            action={<Button onClick={() => update((draft) => void draft.dialogueLines.push(createDialogueLine(1)), "Add dialog line")}><Plus size={15} /> Add first line</Button>}
          />
        )}
      </section>
    </div>
  );
}
