import {
  ArrowRight,
  Clapperboard,
  Film,
  FolderOpen,
  Plus,
  Settings,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { createShow } from "../domain/factories";
import { useWorkspace } from "../state/workspace";
import { useProviderStatus } from "../state/providers";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  IconButton,
  Modal,
  TextInput,
} from "../components/ui";

function projectStats(show: ReturnType<typeof createShow>) {
  const commonCount =
    show.common.characters.length +
    show.common.locations.length +
    show.common.objects.length +
    show.common.music.length +
    show.common.soundEffects.length +
    show.common.scenes.length;
  return { commonCount, episodes: show.episodes.length };
}

function formatDate(value: string) {
  const date = new Date(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return `Today, ${new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date)}`;
  }
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(date);
}

export function LandingPage({
  onOpenShow,
  onOpenSettings,
}: {
  onOpenShow: (showId: string) => void;
  onOpenSettings: () => void;
}) {
  const { document, mutate } = useWorkspace();
  const { status, loading: providersLoading } = useProviderStatus();
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteShowId, setDeleteShowId] = useState<string>();
  const [name, setName] = useState("");
  const shows = useMemo(
    () => [...document.shows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [document.shows],
  );
  const showToDelete = document.shows.find((show) => show.id === deleteShowId);

  const submit = () => {
    const project = createShow(name);
    mutate((draft) => void draft.shows.push(project), { label: `Create ${project.name}` });
    setCreateOpen(false);
    setName("");
    onOpenShow(project.id);
  };

  return (
    <main className="landing-page">
      <header className="landing-header">
        <div className="brand">
          <span className="brand__mark"><Clapperboard size={21} /></span>
          <span>Show Maker</span>
          <em>studio</em>
        </div>
        <div className="landing-header__actions">
          <span className="local-pill"><ShieldCheck size={14} /> Local-first</span>
          <span className="provider-pill">
            <Sparkles size={13} />
            {providersLoading
              ? "Checking providers…"
              : `${[status?.providers.openai, status?.providers.elevenlabs, status?.providers.seedance].filter((provider) => provider?.available).length} AI providers ready`}
          </span>
          <Button variant="ghost" onClick={onOpenSettings}><Settings size={16} /> Settings</Button>
        </div>
      </header>

      <section className="landing-hero">
        <div className="landing-hero__copy">
          <span className="eyebrow"><Sparkles size={14} /> AI production workspace</span>
          <h1>Build a world.<br /><span>Make the show.</span></h1>
          <p>
            Keep your cast, locations, voices, shots, and episodes organized in one
            production studio—right on your machine.
          </p>
          <Button variant="primary" className="button--hero" onClick={() => setCreateOpen(true)}>
            <Plus size={18} /> Create new show
          </Button>
        </div>
        <div className="landing-hero__art" aria-hidden="true">
          <div className="art-frame art-frame--back"><span /></div>
          <div className="art-frame art-frame--middle"><span /></div>
          <div className="art-frame art-frame--front">
            <div className="art-frame__scene">
              <i /><i /><i />
              <span className="art-frame__sun" />
            </div>
            <div className="art-frame__caption">
              <Clapperboard size={16} /> Every story starts somewhere
            </div>
          </div>
        </div>
      </section>

      <section className="shows-section">
        <div className="section-heading">
          <div>
            <span className="eyebrow">Your productions</span>
            <h2>Shows</h2>
          </div>
          {shows.length ? (
            <Button variant="primary" onClick={() => setCreateOpen(true)}><Plus size={16} /> New show</Button>
          ) : null}
        </div>

        {shows.length ? (
          <div className="show-grid">
            {shows.map((show, index) => {
              const stats = projectStats(show);
              return (
                <article className="show-card" key={show.id}>
                  <button
                    type="button"
                    className="show-card__open"
                    onClick={() => onOpenShow(show.id)}
                    aria-label={`Open ${show.name}`}
                  >
                    <div className={`show-card__art show-card__art--${index % 4}`}>
                      <span className="show-card__grain" />
                      <span className="show-card__play"><Film size={20} /></span>
                      <span className="show-card__local"><FolderOpen size={12} /> On this Mac</span>
                    </div>
                    <div className="show-card__body">
                      <div className="show-card__title">
                        <div>
                          <h3>{show.name}</h3>
                          <p>Edited {formatDate(show.updatedAt)}</p>
                        </div>
                        <ArrowRight size={18} />
                      </div>
                      <div className="show-card__stats">
                        <span><strong>{stats.episodes}</strong> episode{stats.episodes === 1 ? "" : "s"}</span>
                        <span><strong>{stats.commonCount}</strong> common assets</span>
                      </div>
                    </div>
                  </button>
                  <IconButton
                    className="show-card__delete"
                    label={`Delete ${show.name}`}
                    onClick={() => setDeleteShowId(show.id)}
                  >
                    <X size={15} />
                  </IconButton>
                </article>
              );
            })}
          </div>
        ) : (
          <EmptyState
            icon={<Clapperboard size={30} />}
            title="Your studio is ready"
            description="Create your first show to set its visual style, recurring cast, locations, and episodes."
            action={<Button variant="primary" onClick={() => setCreateOpen(true)}><Plus size={16} /> Create new show</Button>}
          />
        )}
      </section>

      <footer className="landing-footer">
        <span>Media stays in your project workspace.</span>
        <span>Autosave and undo are always on.</span>
      </footer>

      <Modal
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="Create a new show"
        description="Start with a name. Every other detail can evolve later."
        width="small"
        footer={
          <>
            <Button onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button variant="primary" disabled={!name.trim()} onClick={submit}>
              Create show <ArrowRight size={15} />
            </Button>
          </>
        }
      >
        <Field label="Show name" hint="You can rename the show at any time.">
          <TextInput
            autoFocus
            value={name}
            placeholder="e.g. The Last Signal"
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && name.trim()) submit();
            }}
          />
        </Field>
      </Modal>

      <ConfirmDialog
        open={Boolean(showToDelete)}
        onOpenChange={(open) => {
          if (!open) setDeleteShowId(undefined);
        }}
        title={showToDelete ? `Delete “${showToDelete.name}”?` : "Delete this show?"}
        description={
          showToDelete
            ? <>Are you sure you want to delete <strong>{showToDelete.name}</strong> and all of its episodes and assets?</>
            : "Are you sure you want to delete this show?"
        }
        confirmLabel="Delete show"
        onConfirm={() => {
          if (!showToDelete) return;
          mutate(
            (draft) => {
              draft.shows = draft.shows.filter((show) => show.id !== showToDelete.id);
            },
            { label: `Delete ${showToDelete.name}` },
          );
        }}
      />
    </main>
  );
}
