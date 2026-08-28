import { ImagePlus, Info, Languages, SlidersHorizontal, Sparkles, Trash2, Upload } from "lucide-react";
import { useRef } from "react";
import { PromptEditor } from "../components/PromptEditor";
import { StyleReferencePreview } from "../components/MediaPreview";
import { Badge, Button, Field } from "../components/ui";
import { createId, createShowLanguage, nowIso } from "../domain/factories";
import { normalizeGenerationOptionCount } from "../domain/generationDefaults";
import { getReferenceOptions } from "../domain/references";
import type { ShowConfig, ShowProject } from "../domain/model";
import { saveMediaBlob } from "../platform/web/database";
import { useWorkspace } from "../state/workspace";

interface ProductionPreset {
  id: string;
  name: string;
  detail: string;
  canvas: ShowConfig["canvas"];
  audio: ShowConfig["audio"];
  export: ShowConfig["export"];
}

const PRODUCTION_PRESETS: ProductionPreset[] = [
  {
    id: "youtube-1080p",
    name: "YouTube · 1080p",
    detail: "16:9 delivery, 24 fps, H.264 + AAC",
    canvas: { width: 1920, height: 1080, aspectRatio: "16:9", frameRate: 24 },
    audio: { sampleRate: 48000, channels: "stereo" },
    export: { container: "mp4", videoCodec: "h264", audioCodec: "aac" },
  },
  {
    id: "youtube-4k",
    name: "YouTube · 4K",
    detail: "16:9 UHD delivery, 24 fps, H.264 + AAC",
    canvas: { width: 3840, height: 2160, aspectRatio: "16:9", frameRate: 24 },
    audio: { sampleRate: 48000, channels: "stereo" },
    export: { container: "mp4", videoCodec: "h264", audioCodec: "aac" },
  },
  {
    id: "vertical-social",
    name: "Shorts / Reels / TikTok",
    detail: "9:16 vertical, 1080 × 1920, 30 fps",
    canvas: { width: 1080, height: 1920, aspectRatio: "9:16", frameRate: 30 },
    audio: { sampleRate: 48000, channels: "stereo" },
    export: { container: "mp4", videoCodec: "h264", audioCodec: "aac" },
  },
  {
    id: "square-social",
    name: "Square social",
    detail: "1:1 feed delivery, 1080 × 1080, 30 fps",
    canvas: { width: 1080, height: 1080, aspectRatio: "1:1", frameRate: 30 },
    audio: { sampleRate: 48000, channels: "stereo" },
    export: { container: "mp4", videoCodec: "h264", audioCodec: "aac" },
  },
  {
    id: "spotify-video-podcast",
    name: "Spotify · Video podcast",
    detail: "16:9 Full HD, 30 fps, H.264 + AAC",
    canvas: { width: 1920, height: 1080, aspectRatio: "16:9", frameRate: 30 },
    audio: { sampleRate: 48000, channels: "stereo" },
    export: { container: "mp4", videoCodec: "h264", audioCodec: "aac" },
  },
  {
    id: "draft-hd",
    name: "Fast preview · 720p",
    detail: "Lightweight 16:9 review copy, 24 fps",
    canvas: { width: 1280, height: 720, aspectRatio: "16:9", frameRate: 24 },
    audio: { sampleRate: 48000, channels: "stereo" },
    export: { container: "mp4", videoCodec: "h264", audioCodec: "aac" },
  },
];

const GENERATION_OPTION_COUNTS = [1, 2, 3] as const;

function activePreset(config: ShowConfig) {
  return PRODUCTION_PRESETS.find(
    (preset) =>
      preset.canvas.width === config.canvas.width &&
      preset.canvas.height === config.canvas.height &&
      preset.canvas.aspectRatio === config.canvas.aspectRatio &&
      preset.canvas.frameRate === config.canvas.frameRate &&
      preset.audio.sampleRate === config.audio.sampleRate &&
      preset.audio.channels === config.audio.channels &&
      preset.export.container === config.export.container &&
      preset.export.videoCodec === config.export.videoCodec &&
      preset.export.audioCodec === config.export.audioCodec,
  );
}

export function ConfigPage({ show }: { show: ShowProject }) {
  const { mutate } = useWorkspace();
  const referenceInput = useRef<HTMLInputElement>(null);
  const referenceOptions = getReferenceOptions(show, { type: "common" }, "video");
  const selectedPreset = activePreset(show.config);
  const language = show.config.language ?? createShowLanguage();

  const updateConfig = (
    updater: (config: ShowProject["config"]) => void,
    label: string,
    coalesceKey?: string,
  ) => {
    mutate(
      (draft) => {
        const target = draft.shows.find((candidate) => candidate.id === show.id);
        if (!target) return;
        updater(target.config as ShowProject["config"]);
        target.config.revision += 1;
        target.updatedAt = nowIso();
      },
      { label, coalesceKey },
    );
  };

  const uploadReferences = async (files: FileList) => {
    for (const file of Array.from(files)) {
      const blobId = createId("blob");
      await saveMediaBlob(blobId, file);
      updateConfig(
        (config) => {
          config.styleReferences.push({
            id: createId("style-ref"),
            name: file.name,
            createdAt: nowIso(),
            blobId,
            mimeType: file.type,
            byteLength: file.size,
            previewSeed: blobId,
          });
        },
        `Add style reference ${file.name}`,
      );
    }
  };

  return (
    <div className="page-stack config-page">
      <header className="page-header">
        <div>
          <span className="eyebrow">Show foundation</span>
          <h1>Configuration</h1>
          <p>These defaults are snapshotted into every new generation.</p>
        </div>
        <Badge tone="accent">Revision {show.config.revision}</Badge>
      </header>

      <section className="panel panel--padded">
        <div className="panel-heading">
          <span className="panel-heading__icon"><ImagePlus size={18} /></span>
          <div>
            <h2>Creative style</h2>
            <p>The visual language shared by characters, locations, objects, and scenes.</p>
          </div>
        </div>

        <PromptEditor
          label="Style prompt"
          value={show.config.stylePrompt}
          options={referenceOptions}
          rows={7}
          placeholder="Describe the production’s art direction, visual era, palette, texture, lighting, lens language, and overall mood…"
          onChange={(value) =>
            updateConfig(
              (config) => void (config.stylePrompt = value),
              "Edit style prompt",
              `show:${show.id}:style-prompt`,
            )
          }
        />

        <div className="style-reference-header">
          <div>
            <span className="field__label">Reference images</span>
            <span className="field__hint">Used alongside the style prompt for every visual generation.</span>
          </div>
          <Button onClick={() => referenceInput.current?.click()}><Upload size={15} /> Add images</Button>
          <input
            ref={referenceInput}
            type="file"
            accept="image/*"
            multiple
            className="visually-hidden"
            onChange={(event) => {
              if (event.target.files) void uploadReferences(event.target.files);
              event.target.value = "";
            }}
          />
        </div>

        {show.config.styleReferences.length ? (
          <div className="style-reference-grid">
            {show.config.styleReferences.map((reference) => (
              <figure className="style-reference" key={reference.id}>
                <div className="style-reference__image"><StyleReferencePreview reference={reference} /></div>
                <figcaption>
                  <span title={reference.name}>{reference.name}</span>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Remove ${reference.name}`}
                    onClick={() =>
                      updateConfig(
                        (config) => {
                          config.styleReferences = config.styleReferences.filter((item) => item.id !== reference.id);
                        },
                        `Remove style reference ${reference.name}`,
                      )
                    }
                  >
                    <Trash2 size={14} />
                  </Button>
                </figcaption>
              </figure>
            ))}
            <button className="style-reference style-reference--add" onClick={() => referenceInput.current?.click()}>
              <ImagePlus size={22} /><span>Add reference</span>
            </button>
          </div>
        ) : (
          <button className="upload-dropzone" onClick={() => referenceInput.current?.click()}>
            <span><ImagePlus size={23} /></span>
            <strong>Add visual references</strong>
            <small>PNG, JPEG, or WebP. You can add several.</small>
          </button>
        )}
      </section>

      <section className="panel panel--padded">
        <div className="panel-heading">
          <span className="panel-heading__icon"><Sparkles size={18} /></span>
          <div>
            <h2>Generation defaults</h2>
            <p>Choose how many alternatives each Generate action creates for this show.</p>
          </div>
        </div>
        <div className="settings-grid">
          {([
            ["images", "Image options", "Character sheets, outfits, locations, objects, and their variations."],
            ["sounds", "Sound options", "Voices, dialog, music, sound effects, and audio variations."],
            ["videos", "Video options", "Scene clips generated through the configured video provider."],
          ] as const).map(([key, label, hint]) => (
            <Field key={key} label={label} hint={hint}>
              <select
                aria-label={label}
                value={show.config.generationDefaults[key]}
                onChange={(event) =>
                  updateConfig(
                    (config) => {
                      config.generationDefaults[key] = normalizeGenerationOptionCount(
                        Number(event.target.value),
                      );
                    },
                    `Change ${key} generation default`,
                  )
                }
              >
                {GENERATION_OPTION_COUNTS.map((count) => (
                  <option key={count} value={count}>
                    {count} {count === 1 ? "option" : "options"}
                  </option>
                ))}
              </select>
            </Field>
          ))}
        </div>
        <div className="info-strip">
          <Info size={15} />
          Higher counts create more provider jobs and can use more credits. Existing generation batches keep the number of options they were created with.
        </div>
      </section>

      <section className="panel panel--padded">
        <div className="panel-heading">
          <span className="panel-heading__icon"><Languages size={18} /></span>
          <div>
            <h2>Language &amp; voice</h2>
            <p>Sets the spoken language and the known script used to audition new character voices.</p>
          </div>
        </div>
        <div className="language-config-grid">
          <Field
            label="Show language"
            hint="Used for voice design, dialog pronunciation, and any explicitly requested vocals."
          >
            <select
              aria-label="Show language"
              value={language.code}
              onChange={(event) => {
                const code = event.target.value as ShowProject["config"]["language"]["code"];
                updateConfig(
                  (config) => void (config.language = createShowLanguage(code)),
                  `Change show language to ${code === "he" ? "Hebrew" : "English"}`,
                );
              }}
            >
              <option value="en">English</option>
              <option value="he">עברית · Hebrew</option>
            </select>
          </Field>
          <Field
            label="Voice audition script"
            hint="Every voice option reads this same text, so you can compare delivery instead of guessing the language."
          >
            <textarea
              className="text-area voice-preview-text"
              dir="auto"
              rows={5}
              value={language.voicePreviewText}
              onChange={(event) => {
                const voicePreviewText = event.target.value;
                updateConfig(
                  (config) => void (config.language.voicePreviewText = voicePreviewText),
                  "Edit voice audition script",
                  `show:${show.id}:voice-preview-text`,
                );
              }}
            />
            <span
              className={`voice-preview-count ${language.voicePreviewText.trim().length < 100 || language.voicePreviewText.trim().length > 1000 ? "is-invalid" : ""}`}
            >
              {language.voicePreviewText.trim().length} / 100–1000 characters
            </span>
          </Field>
        </div>
        <div className="info-strip">
          <Info size={15} />
          This setting does not translate prompts or dialog. Write the episode in the selected language; Show Maker sends that language explicitly to supported speech models.
        </div>
      </section>

      <section className="panel panel--padded">
        <div className="panel-heading">
          <span className="panel-heading__icon"><SlidersHorizontal size={18} /></span>
          <div>
            <h2>Production defaults</h2>
            <p>Output shape and technical defaults for generation and rendering.</p>
          </div>
        </div>
        <div className="preset-picker">
          <Field
            label="Production preset"
            hint="Choose a starting point, then adjust any setting below."
          >
            <select
              aria-label="Production preset"
              value={selectedPreset?.id ?? "custom"}
              onChange={(event) => {
                const preset = PRODUCTION_PRESETS.find(
                  (candidate) => candidate.id === event.target.value,
                );
                if (!preset) return;
                updateConfig((config) => {
                  config.canvas = { ...preset.canvas };
                  config.audio = { ...preset.audio };
                  config.export = { ...preset.export };
                }, `Apply ${preset.name} preset`);
              }}
            >
              <option value="custom">Custom settings</option>
              {PRODUCTION_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>{preset.name}</option>
              ))}
            </select>
          </Field>
          <div className="preset-picker__summary">
            <strong>{selectedPreset?.name ?? "Custom production setup"}</strong>
            <span>
              {selectedPreset?.detail ??
                `${show.config.canvas.width} × ${show.config.canvas.height} · ${show.config.canvas.frameRate} fps · ${show.config.export.videoCodec.toUpperCase()}`}
            </span>
          </div>
        </div>
        <div className="settings-grid">
          <Field label="Aspect ratio">
            <select
              value={show.config.canvas.aspectRatio}
              onChange={(event) => {
                const ratio = event.target.value as ShowProject["config"]["canvas"]["aspectRatio"];
                const dimensions = ({
                  "16:9": [1920, 1080],
                  "9:16": [1080, 1920],
                  "1:1": [1080, 1080],
                  "4:3": [1440, 1080],
                } as const)[ratio];
                updateConfig((config) => {
                  config.canvas.aspectRatio = ratio;
                  config.canvas.width = dimensions?.[0] ?? 1920;
                  config.canvas.height = dimensions?.[1] ?? 1080;
                }, "Change aspect ratio");
              }}
            >
              <option value="16:9">16:9 · Landscape</option>
              <option value="9:16">9:16 · Portrait</option>
              <option value="1:1">1:1 · Square</option>
              <option value="4:3">4:3 · Classic</option>
            </select>
          </Field>
          <Field label="Resolution">
            <select
              value={`${show.config.canvas.width}x${show.config.canvas.height}`}
              onChange={(event) => {
                const [width = 1920, height = 1080] = event.target.value.split("x").map(Number);
                updateConfig((config) => {
                  config.canvas.width = width;
                  config.canvas.height = height;
                }, "Change resolution");
              }}
            >
              <option value="1280x720">1280 × 720 · HD</option>
              <option value="1920x1080">1920 × 1080 · Full HD</option>
              <option value="2560x1440">2560 × 1440 · QHD</option>
              <option value="3840x2160">3840 × 2160 · 4K</option>
              <option value="1080x1920">1080 × 1920 · Portrait</option>
              <option value="1080x1080">1080 × 1080 · Square</option>
              <option value="1440x1080">1440 × 1080 · 4:3</option>
            </select>
          </Field>
          <Field label="Frame rate">
            <select
              value={show.config.canvas.frameRate}
              onChange={(event) =>
                updateConfig(
                  (config) => void (config.canvas.frameRate = Number(event.target.value) as 24 | 25 | 30 | 60),
                  "Change frame rate",
                )
              }
            >
              <option value="24">24 fps · Cinematic</option>
              <option value="25">25 fps · PAL</option>
              <option value="30">30 fps · Standard</option>
              <option value="60">60 fps · High motion</option>
            </select>
          </Field>
          <Field label="Audio">
            <select
              value={`${show.config.audio.sampleRate}-${show.config.audio.channels}`}
              onChange={(event) => {
                const [sampleRate, channels] = event.target.value.split("-");
                updateConfig((config) => {
                  config.audio.sampleRate = Number(sampleRate) as 44100 | 48000;
                  config.audio.channels = channels as "mono" | "stereo";
                }, "Change audio defaults");
              }}
            >
              <option value="48000-stereo">48 kHz · Stereo</option>
              <option value="48000-mono">48 kHz · Mono</option>
              <option value="44100-stereo">44.1 kHz · Stereo</option>
            </select>
          </Field>
          <Field label="Video codec">
            <select
              value={show.config.export.videoCodec}
              onChange={(event) =>
                updateConfig(
                  (config) => void (config.export.videoCodec = event.target.value as "h264" | "h265" | "vp9"),
                  "Change video codec",
                )
              }
            >
              <option value="h264">H.264 · Compatible</option>
              <option value="h265">H.265 · Efficient</option>
              <option value="vp9">VP9 · Web</option>
            </select>
          </Field>
          <Field label="Container">
            <select
              value={show.config.export.container}
              onChange={(event) =>
                updateConfig(
                  (config) => void (config.export.container = event.target.value as "mp4" | "mov" | "webm"),
                  "Change export container",
                )
              }
            >
              <option value="mp4">MP4</option>
              <option value="mov">MOV</option>
              <option value="webm">WebM</option>
            </select>
          </Field>
          <Field label="Audio codec">
            <select
              value={show.config.export.audioCodec}
              onChange={(event) =>
                updateConfig(
                  (config) => void (config.export.audioCodec = event.target.value as "aac" | "opus"),
                  "Change audio codec",
                )
              }
            >
              <option value="aac">AAC · Compatible</option>
              <option value="opus">Opus · Web</option>
            </select>
          </Field>
        </div>
        <div className="info-strip">
          <Info size={15} />
          Presets are delivery starting points based on current platform guidance. Keep the source frame rate when possible, and customize any field for your production master.
        </div>
      </section>

      <section className="panel panel--padded">
        <div className="panel-heading">
          <span className="panel-heading__icon"><SlidersHorizontal size={18} /></span>
          <div>
            <h2>Generation providers</h2>
            <p>Show-level defaults. Credentials remain in global app settings.</p>
          </div>
        </div>
        <div className="provider-grid">
          {Object.entries(show.config.providers).map(([type, provider]) => (
            <div className="provider-tile" key={type}>
              <span>{type}</span><strong>{provider}</strong><Badge tone="good">Default</Badge>
            </div>
          ))}
        </div>
        <div className="settings-grid provider-reference-settings">
          <Field
            label="Seedance reference channel"
            hint="Choose Real people whenever any attached image or video contains a real human face."
          >
            <select
              aria-label="Seedance reference channel"
              value={show.config.seedance?.referenceChannel ?? "standard"}
              onChange={(event) =>
                updateConfig(
                  (config) => {
                    config.seedance.referenceChannel = event.target.value as "standard" | "real";
                  },
                  "Change Seedance reference channel",
                )
              }
            >
              <option value="standard">Standard · animation / fictional visuals</option>
              <option value="real">Real people · realistic human references</option>
            </select>
          </Field>
        </div>
        <div className="info-strip">
          <Info size={15} />
          Seedance requires the Real people channel for reference images or videos containing real people. This setting applies to every scene in the show and may affect generation cost.
        </div>
      </section>
    </div>
  );
}
