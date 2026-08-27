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
- Scene video, duration, ordered dialog lines, character assignment, director notes, and line readings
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
uses Seedance 2.5 and supports 4–30 second text-to-video scenes at the closest
supported aspect ratio and resolution. Seedance2AI requires public HTTPS URLs
for media references; local reference-media staging is not yet configured, so
scene `@` references currently contribute their saved project descriptions and
continuity notes rather than uploading the underlying local files.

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
- A scene is initially one selected video clip with ordered dialog assets; detailed cue timing and audio mixing will be added with the render pipeline.
- Preview concatenates selected proxies; Render uses selected full-quality media.
