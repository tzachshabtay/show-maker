# Show Maker

Show Maker is a local-first production workspace for building AI-assisted shows from a reusable show bible, recurring assets, episode-specific material, and ordered scene timelines.

## Current vertical slice

- First-run empty show library and new-show flow
- Show deletion with an explicit confirmation and undo support
- Editable show and episode names
- Show configuration with style prompt, image references, per-media generation counts, researched production presets, resolution, frame rate, audio, export, and provider defaults
- Common and episode-specific libraries for characters, locations, objects, music, sound effects, and scenes
- Reusable one-to-three-candidate generation UI with parallel jobs, selection, regeneration history, and uploads
- Character sheets, voices, and outfit variants
- Location, object, music, and sound-effect variants
- Direct or storyboard-first scene video generation, duration, ordered dialog lines, character assignment, director notes, and line readings
- Exact referenced-audio scene output with storyboard-aware cue timing, optional per-line start overrides, and a clearly labeled native Seedance-audio alternative
- AI storyboard planning with editable timed beats, per-beat opening-frame batches, selection, regeneration, and uploads
- Context-filtered `@` reference explorer backed by stable IDs
- Episode timelines containing local scenes and live-linked Common scenes
- Season/folder organization with grouped navigation, moving episodes, and a safe Unfiled fallback
- Preview/render readiness validation
- IndexedDB autosave for structured state and uploaded preview blobs
- Persistent undo/redo history with text-edit coalescing
- Real OpenAI `gpt-image-2` generation for character sheets, outfits, locations, objects, and their variations
- Prompt-specific casting plans that give base character-sheet options distinct faces, builds, hair, silhouettes, costumes, and palettes while preserving explicit constraints
- Real ElevenLabs voice design previews, save-on-selection voice identities, dialog speech, music, and sound effects
- Provider readiness surfaced in the landing page, Settings, and every generator card

Seedance 2.5 scene generation is connected through Seedance2AI. Each Generate action creates the show's configured number of independently directed video options, polls their tasks, downloads completed clips immediately, and stores them in the app's local media library.

Storyboard-first scenes use the existing OpenAI planning credential to turn the
scene brief into whole-second beats that exactly fill the clip duration. Exact
`@` references survive planning, each beat receives its own styled opening-frame
image batch, and the final Seedance request includes the cumulative timed
storyboard plus the selected frames in order. Image, audio, voice, and video
references mentioned by individual beats remain attached to the final scene.

Scenes default to **Exact referenced audio**. In that mode, selected dialog
readings, sound effects, and music are still sent to Seedance as synchronization
references, but Seedance's generative soundtrack is disabled. Show Maker first
decodes and preflights the selected recordings, requests silent picture, then
mixes the original local clips onto the returned video at their storyboard cue
times. A dialog line's optional **Start at** value overrides automatic timing;
leaving it blank uses the containing beat and reference order. This preserves
the selected words, speaker performance, and cue timing (with normal AAC output
encoding), although Seedance cannot guarantee exact lip shapes. Choose
**Seedance native audio** when a newly synthesized soundtrack is preferable and
voice or wording drift is acceptable. Exact mode contains only explicitly
referenced audio: attach the desired sound effects, and enable **Allow music**
before attaching a music cue. It does not retain Seedance-generated ambience.

## Run the browser preview

```bash
pnpm install
pnpm dev
```

Open <http://127.0.0.1:1420>.

### Local provider credentials

The local Vite provider bridge reads credentials server-side from Show Maker's
gitignored environment file:

```text
.env
```

For a fresh checkout, start from the committed template:

```bash
cp .env.example .env
```

It recognizes `OPENAI_API_KEY`, `ELEVENLABS_API_KEY`, and `SEEDANCE_API_KEY`,
with optional `OPENAI_IMAGE_MODEL`, `OPENAI_CONCEPT_MODEL`, and
`ELEVENLABS_OUTPUT_FORMAT` overrides. The character casting planner defaults to
`gpt-5.4-mini`. The `.env` file is ignored by Git; no key is exposed through a
`VITE_*` variable, sent to browser JavaScript, or written into project history.
Show Maker's local Seedance2AI variable name is `SEEDANCE_API_KEY`. The adapter
uses the separate Seedance 2.5 endpoint and supports 4–30 second text-to-video
and media-to-video scenes at the closest supported aspect ratio and resolution.
Selected `@` images, audio, voices, and videos—and the show's style-reference
images—are sent as ordered Seedance reference media rather than reduced to text.

### Seedance reference-media staging

Seedance2AI accepts reference media only through public HTTPS URLs. Show Maker
now handles that without a storage account, bucket, payment method, or extra
environment settings. Selected references are copied to a process-owned local
temporary directory and served by a media-only server bound to `127.0.0.1`.
When a referenced scene is generated, Show Maker opens an ephemeral Cloudflare
Quick Tunnel to that server and gives Seedance unguessable HTTPS capability
URLs with provider-recognized media suffixes such as `.webp`, `.mp3`, and
`.mp4`. Only `GET`/`HEAD` media reads and byte ranges are exposed—the app, local
provider API, credentials, filenames, and project database are never tunneled.

The first referenced generation downloads the reviewed, pinned official
`cloudflared` v2026.8.2 binary from GitHub into the operating system's Show
Maker cache. Each supported platform's expected size and SHA-256 digest are
pinned in source and verified before the binary can run. Parallel
video options share one tunnel. Show Maker waits for Cloudflare's registered
edge and authoritative DNS record, then verifies every capability URL with the
same one-byte range request Seedance requires before any paid task is submitted.
The tunnel process remains warm for 30 minutes so a later generation does not
repeat Cloudflare's DNS startup delay; released capability URLs stop resolving
to media immediately. Staged copies are deleted after the generation batch;
closing Show Maker also removes the process's temporary directory and stops the tunnel.
Keep Show Maker and the computer awake while a referenced generation runs.
Quick Tunnels are Cloudflare's free, no-account development/testing service,
not an SLA-backed production storage service; installing/using `cloudflared`
is subject to Cloudflare's terms. See the
[official Quick Tunnel documentation](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/).

Private S3-compatible staging remains an optional advanced reliability mode.
Set every `MEDIA_STAGING_S3_*` value in `.env.example` to use Cloudflare R2,
AWS S3, or another compatible service instead of the tunnel. Show Maker uses
six-hour presigned read URLs and deletes objects after the batch. Configure a
one-day lifecycle deletion rule for the `show-maker/` prefix as crash recovery.
Generation stops before spending Seedance credits if tunnel/S3 staging cannot
be reached, a local blob cannot be loaded, or a reference violates the Seedance
2.5 media contract.

Seedance 2.5 reference limits are validated locally: at most 30 images, 10
videos, and 10 audio clips; images must be at most 30 MB and 300–6000 px per
side; videos must be H.264/H.265 at 24–60 fps, at most 200 MB, and 2–30 seconds;
audio must be at most 15 MB and 2–30 seconds; shorter audio references are
temporarily padded with trailing silence to 2.05 seconds before staging, while
the saved source asset remains unchanged. Combined reference audio/video
duration must not exceed 30 seconds. Set **Seedance reference channel** to
**Real people** in show configuration whenever an attached image or video
contains a real person; the provider requires that channel for realistic human
faces. Audio padding, validation, exact-audio preflight, and final soundtrack
mixing use the local `ffmpeg` and `ffprobe` executables. Exact mode decodes the
full mix before a paid Seedance task is submitted and fails safely if either
required executable or a selected recording is unusable. See the provider's
[public API contract](https://www.seedance2ai.io/llms-api.txt).

OpenAI images use low-quality draft generation during this development pass. A base character-sheet generation makes one small billable concept-planning request followed by the configured number of billable image requests; other image generators use the same image-option default. ElevenLabs Voice Design is requested once and Show Maker retains up to the configured number of auditionable previews, so lowering the sound count does not necessarily reduce that provider call's work. A preview is only saved into the ElevenLabs voice library after the user clicks **Save & select**. Image, sound, and video defaults are independently configurable from one to three options per show; video options are separate paid jobs.

### Production presets

The production-default dropdown includes YouTube 1080p and 4K, vertical social, square social, Spotify video podcast, and fast-preview starting points. Every underlying value stays editable; changing one makes the setup Custom.

- YouTube delivery uses MP4, H.264, AAC, 48 kHz stereo, and a 16:9 canvas. YouTube recommends keeping the source frame rate, so the TV-oriented presets start at 24 fps. See [YouTube recommended upload encoding settings](https://support.google.com/youtube/answer/1722171?hl=en).
- Vertical social uses a cross-platform 1080 × 1920, 9:16, 30 fps synthesis based on [Instagram Reels requirements](https://www.facebook.com/help/1038071743007909) and [TikTok creative guidance](https://ads.tiktok.com/business/en/creative-codes).
- The video-podcast preset follows [Spotify's official video specifications](https://support.spotify.com/us/creators/article/video-specs/).

## Run tests and build

```bash
pnpm test
pnpm build
```

## Run the desktop shell

The Tauri 2 shell is scaffolded in `src-tauri`. Install the stable Rust toolchain first, then run:

```bash
pnpm tauri dev
```

The current machine already has Xcode, FFmpeg, ffprobe, and SQLite. Rust/Cargo is the only missing native-build prerequisite.

## Architecture direction

Feature code depends on domain-level concepts rather than Tauri plugins. The browser preview currently uses IndexedDB through `src/platform/web`. Native adapters will replace this with:

- SQLite for normalized project data and command history
- User-selected project folders for content-addressed media
- Keychain or Stronghold for provider credentials
- Durable native generation jobs
- Bundled FFmpeg/ffprobe sidecars for proxies, previews, and renders

Generated and uploaded media should remain immutable. Regeneration adds a batch; it never destroys previous candidates. Undo reverses project state and selection, but cannot reverse a provider charge that has already been submitted.

## MVP assumptions

- Common scenes remain linked when inserted into episodes.
- Episode content can reference Common content and its own episode, not other episodes.
- Character voice options represent reusable voice identities; dialog options are individual readings.
- A scene resolves to one selected video clip with ordered dialog assets. Exact referenced-audio mixing is applied per generated scene; episode-wide leveling and transitions remain future render-pipeline work.
- Preview concatenates selected proxies; Render uses selected full-quality media.
