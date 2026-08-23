import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Clapperboard,
  Clock3,
  Film,
  Folder,
  FolderInput,
  FolderPlus,
  Link2,
  ListVideo,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Badge, Button, ConfirmDialog, EmptyState, Field, Modal, TextInput } from "../components/ui";
import { groupEpisodes } from "../domain/episodes";
import { createEntity, createEpisode, createEpisodeFolder, createId, nowIso } from "../domain/factories";
import { selectedCandidate } from "../domain/references";
import type { Episode, EpisodeFolder, Scene, ShowProject, TimelineItem } from "../domain/model";
import { useWorkspace } from "../state/workspace";

export function EpisodeListPage({
  show,
  onOpenEpisode,
}: {
  show: ShowProject;
  onOpenEpisode: (episodeId: string) => void;
}) {
  const { mutate } = useWorkspace();
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [newEpisodeFolderId, setNewEpisodeFolderId] = useState("");
  const [folderEditorOpen, setFolderEditorOpen] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [editingFolder, setEditingFolder] = useState<EpisodeFolder>();
  const [removeFolder, setRemoveFolder] = useState<EpisodeFolder>();
  const grouped = useMemo(() => groupEpisodes(show), [show]);
  const folders = grouped.folders.map(({ folder }) => folder);

  const openCreate = (folderId = "") => {
    setNewEpisodeFolderId(folderId);
    setCreateOpen(true);
  };

  const submit = () => {
    const validFolderId = folders.some((folder) => folder.id === newEpisodeFolderId)
      ? newEpisodeFolderId
      : undefined;
    const episode = createEpisode(name, show.episodes.length + 1, validFolderId);
    mutate(
      (draft) => {
        const target = draft.shows.find((candidate) => candidate.id === show.id);
        if (!target) return;
        target.episodes.push(episode);
        target.updatedAt = nowIso();
      },
      { label: `Create ${episode.name}` },
    );
    setName("");
    setNewEpisodeFolderId("");
    setCreateOpen(false);
    onOpenEpisode(episode.id);
  };

  const openFolderEditor = (folder?: EpisodeFolder) => {
    setEditingFolder(folder);
    setFolderName(folder?.name ?? `Season ${folders.length + 1}`);
    setFolderEditorOpen(true);
  };

  const saveFolder = () => {
    const cleanName = folderName.trim();
    if (!cleanName) return;
    if (editingFolder) {
      mutate(
        (draft) => {
          const targetShow = draft.shows.find((candidate) => candidate.id === show.id);
          const folder = targetShow?.episodeFolders?.find((candidate) => candidate.id === editingFolder.id);
          if (!targetShow || !folder) return;
          folder.name = cleanName;
          folder.updatedAt = nowIso();
          targetShow.updatedAt = nowIso();
        },
        { label: `Rename folder to ${cleanName}` },
      );
    } else {
      const folder = createEpisodeFolder(cleanName, folders.length);
      mutate(
        (draft) => {
          const targetShow = draft.shows.find((candidate) => candidate.id === show.id);
          if (!targetShow) return;
          (targetShow.episodeFolders ??= []).push(folder);
          targetShow.updatedAt = nowIso();
        },
        { label: `Create folder ${folder.name}` },
      );
    }
    setFolderEditorOpen(false);
    setEditingFolder(undefined);
    setFolderName("");
  };

  const deleteFolder = (folder: EpisodeFolder) => {
    mutate(
      (draft) => {
        const targetShow = draft.shows.find((candidate) => candidate.id === show.id);
        if (!targetShow) return;
        targetShow.episodeFolders = (targetShow.episodeFolders ?? []).filter(
          (candidate) => candidate.id !== folder.id,
        );
        for (const episode of targetShow.episodes) {
          if (episode.folderId === folder.id) delete episode.folderId;
        }
        targetShow.updatedAt = nowIso();
      },
      { label: `Delete folder ${folder.name}` },
    );
  };

  const moveEpisode = (episodeId: string, folderId: string) => {
    mutate(
      (draft) => {
        const targetShow = draft.shows.find((candidate) => candidate.id === show.id);
        const episode = targetShow?.episodes.find((candidate) => candidate.id === episodeId);
        if (!targetShow || !episode) return;
        if (folderId && targetShow.episodeFolders?.some((folder) => folder.id === folderId)) {
          episode.folderId = folderId;
        } else {
          delete episode.folderId;
        }
        episode.updatedAt = nowIso();
        targetShow.updatedAt = nowIso();
      },
      { label: "Move episode" },
    );
  };

  const renderEpisode = (episode: Episode) => {
    const index = show.episodes.findIndex((candidate) => candidate.id === episode.id);
    const duration = episode.timeline.reduce((total, item) => {
      const scene = item.source === "common"
        ? show.common.scenes.find((candidate) => candidate.id === item.sceneId)
        : episode.library.scenes.find((candidate) => candidate.id === item.sceneId);
      return total + (scene?.durationSeconds ?? 0);
    }, 0);
    const assignedFolderId = folders.some((folder) => folder.id === episode.folderId)
      ? episode.folderId
      : "";

    return (
      <article className="episode-card" key={episode.id}>
        <button className="episode-card__open" onClick={() => onOpenEpisode(episode.id)}>
          <div className="episode-card__number">E{String(index + 1).padStart(2, "0")}</div>
          <div className="episode-card__art"><span /><Clapperboard size={25} /></div>
          <div className="episode-card__copy">
            <h3>{episode.name}</h3>
            <div><span><ListVideo size={13} /> {episode.timeline.length} scenes</span><span><Clock3 size={13} /> {duration}s</span></div>
          </div>
          <ArrowRight size={18} />
        </button>
        <label className="episode-card__folder">
          <FolderInput size={13} />
          <span>Move to</span>
          <select
            aria-label={`Folder for ${episode.name}`}
            value={assignedFolderId}
            onChange={(event) => moveEpisode(episode.id, event.target.value)}
          >
            <option value="">Unfiled</option>
            {folders.map((folder) => <option value={folder.id} key={folder.id}>{folder.name}</option>)}
          </select>
        </label>
      </article>
    );
  };

  const renderGroup = (title: string, episodes: Episode[], folder?: EpisodeFolder) => (
    <section className="episode-group" key={folder?.id ?? "unfiled"}>
      <div className="episode-group__header">
        <div className="episode-group__title">
          <span><Folder size={16} /></span>
          <div><h2>{title}</h2><p>{episodes.length} episode{episodes.length === 1 ? "" : "s"}</p></div>
        </div>
        <div className="episode-group__actions">
          <Button size="small" variant="ghost" onClick={() => openCreate(folder?.id)}><Plus size={14} /> Add episode</Button>
          {folder ? <>
            <Button size="icon" variant="ghost" aria-label={`Rename ${folder.name}`} title={`Rename ${folder.name}`} onClick={() => openFolderEditor(folder)}><Pencil size={14} /></Button>
            <Button size="icon" variant="ghost" aria-label={`Delete ${folder.name}`} title={`Delete ${folder.name}`} onClick={() => setRemoveFolder(folder)}><Trash2 size={14} /></Button>
          </> : null}
        </div>
      </div>
      {episodes.length ? (
        <div className="episode-grid">{episodes.map(renderEpisode)}</div>
      ) : (
        <div className="episode-group__empty">No episodes here yet.</div>
      )}
    </section>
  );

  return (
    <div className="page-stack episodes-index">
      <header className="page-header">
        <div><span className="eyebrow">Production slate</span><h1>Episodes</h1><p>Organize episodes into seasons or folders, then build their assets and timelines.</p></div>
        <div className="page-header__actions">
          <Button onClick={() => openFolderEditor()}><FolderPlus size={16} /> New folder</Button>
          <Button variant="primary" onClick={() => openCreate()}><Plus size={16} /> New episode</Button>
        </div>
      </header>
      {show.episodes.length || folders.length ? (
        <div className="episode-groups">
          {grouped.folders.map(({ folder, episodes }) => renderGroup(folder.name, episodes, folder))}
          {grouped.unfiled.length || !folders.length ? renderGroup("Unfiled", grouped.unfiled) : null}
        </div>
      ) : (
        <EmptyState
          icon={<Film size={30} />}
          title="No episodes on the slate"
          description="Create an episode to add one-off cast and locations, arrange scenes, preview, and render."
          action={<div className="empty-state__button-row"><Button onClick={() => openFolderEditor()}><FolderPlus size={16} /> Create a season</Button><Button variant="primary" onClick={() => openCreate()}><Plus size={16} /> Create first episode</Button></div>}
        />
      )}
      <Modal
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) setNewEpisodeFolderId("");
        }}
        title="Create an episode"
        description="Episode assets stay local to this episode while Common remains available by reference."
        width="small"
        footer={<><Button onClick={() => setCreateOpen(false)}>Cancel</Button><Button variant="primary" disabled={!name.trim()} onClick={submit}>Create episode <ArrowRight size={15} /></Button></>}
      >
        <div className="modal-field-stack">
          <Field label="Episode name"><TextInput autoFocus value={name} placeholder={`Episode ${show.episodes.length + 1}`} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => event.key === "Enter" && name.trim() && submit()} /></Field>
          <Field label="Folder or season">
            <select value={newEpisodeFolderId} onChange={(event) => setNewEpisodeFolderId(event.target.value)}>
              <option value="">Unfiled</option>
              {folders.map((folder) => <option value={folder.id} key={folder.id}>{folder.name}</option>)}
            </select>
          </Field>
        </div>
      </Modal>
      <Modal
        open={folderEditorOpen}
        onOpenChange={(open) => {
          setFolderEditorOpen(open);
          if (!open) setEditingFolder(undefined);
        }}
        title={editingFolder ? "Rename folder" : "Create a folder"}
        description="Folders are useful for seasons, specials, or any production grouping."
        width="small"
        footer={<><Button onClick={() => setFolderEditorOpen(false)}>Cancel</Button><Button variant="primary" disabled={!folderName.trim()} onClick={saveFolder}>{editingFolder ? "Save name" : "Create folder"}</Button></>}
      >
        <Field label="Folder name"><TextInput autoFocus value={folderName} placeholder="Season 1" onChange={(event) => setFolderName(event.target.value)} onKeyDown={(event) => event.key === "Enter" && folderName.trim() && saveFolder()} /></Field>
      </Modal>
      <ConfirmDialog
        open={Boolean(removeFolder)}
        onOpenChange={(open) => !open && setRemoveFolder(undefined)}
        title={`Delete ${removeFolder?.name ?? "folder"}?`}
        confirmLabel="Delete folder"
        description={<>The folder will be removed. Its {show.episodes.filter((episode) => episode.folderId === removeFolder?.id).length} episode(s) will be kept and moved to <strong>Unfiled</strong>.</>}
        onConfirm={() => removeFolder && deleteFolder(removeFolder)}
      />
    </div>
  );
}

function resolveTimelineScene(show: ShowProject, episode: Episode, item: TimelineItem): Scene | undefined {
  return item.source === "common"
    ? show.common.scenes.find((scene) => scene.id === item.sceneId)
    : episode.library.scenes.find((scene) => scene.id === item.sceneId);
}

export function EpisodeTimelinePage({
  show,
  episode,
  onOpenScene,
}: {
  show: ShowProject;
  episode: Episode;
  onOpenScene: (sceneId: string) => void;
}) {
  const { mutate } = useWorkspace();
  const [linkOpen, setLinkOpen] = useState(false);
  const [removeItem, setRemoveItem] = useState<TimelineItem>();
  const [buildState, setBuildState] = useState<"idle" | "previewing" | "rendering" | "ready" | "blocked">("idle");
  const [message, setMessage] = useState<string>();
  const entries = episode.timeline.map((item) => ({ item, scene: resolveTimelineScene(show, episode, item) }));
  const totalDuration = entries.reduce((sum, entry) => sum + (entry.scene?.durationSeconds ?? 0), 0);
  const missing = entries.filter((entry) => !entry.scene || !selectedCandidate(entry.scene.generator));

  const updateEpisode = (recipe: (target: Episode) => void, label: string, coalesceKey?: string) => {
    mutate(
      (draft) => {
        const targetShow = draft.shows.find((candidate) => candidate.id === show.id);
        const target = targetShow?.episodes.find((candidate) => candidate.id === episode.id);
        if (!target || !targetShow) return;
        recipe(target as Episode);
        target.updatedAt = nowIso();
        targetShow.updatedAt = nowIso();
      },
      { label, coalesceKey },
    );
  };

  const addEpisodeScene = () => {
    const scene = createEntity("scenes", episode.library.scenes.length + 1) as Scene;
    updateEpisode((target) => {
      target.library.scenes.push(scene);
      target.timeline.push({ id: createId("timeline"), source: "episode", sceneId: scene.id, createdAt: nowIso() });
    }, "Add episode scene");
    onOpenScene(scene.id);
  };

  const linkCommonScene = (scene: Scene) => {
    updateEpisode((target) => {
      target.timeline.push({ id: createId("timeline"), source: "common", sceneId: scene.id, createdAt: nowIso() });
    }, `Link common scene ${scene.name}`);
    setLinkOpen(false);
  };

  const move = (index: number, direction: -1 | 1) => {
    updateEpisode((target) => {
      const nextIndex = index + direction;
      if (nextIndex < 0 || nextIndex >= target.timeline.length) return;
      const [item] = target.timeline.splice(index, 1);
      if (item) target.timeline.splice(nextIndex, 0, item);
    }, "Reorder episode scenes");
  };

  const build = (kind: "preview" | "render") => {
    if (!entries.length) {
      setBuildState("blocked");
      setMessage("Add at least one scene to the timeline first.");
      return;
    }
    if (missing.length) {
      setBuildState("blocked");
      setMessage(`${missing.length} scene${missing.length === 1 ? " is" : "s are"} missing selected video media.`);
      return;
    }
    setBuildState(kind === "preview" ? "previewing" : "rendering");
    setMessage(kind === "preview" ? "Assembling selected proxies…" : "Rendering selected full-quality scenes…");
    window.setTimeout(() => {
      setBuildState("ready");
      setMessage(kind === "preview" ? "Preview is ready." : "Episode render is ready in Exports.");
    }, 1500);
  };

  return (
    <div className="page-stack timeline-page">
      <header className="page-header timeline-header">
        <div>
          <span className="eyebrow">Episode timeline</span>
          <TextInput
            className="episode-name-input"
            value={episode.name}
            aria-label="Episode name"
            onChange={(event) => updateEpisode((target) => void (target.name = event.target.value), "Rename episode", `episode:${episode.id}:name`)}
          />
          <p>Arrange local scenes and linked Common scenes in playback order.</p>
        </div>
        <div className="timeline-header__actions">
          <Button onClick={() => build("preview")} disabled={buildState === "previewing" || buildState === "rendering"}><Play size={15} /> Preview</Button>
          <Button variant="primary" onClick={() => build("render")} disabled={buildState === "previewing" || buildState === "rendering"}><Film size={15} /> Render episode</Button>
        </div>
      </header>

      <div className="timeline-summary">
        <span><ListVideo size={15} /><strong>{entries.length}</strong> scene{entries.length === 1 ? "" : "s"}</span>
        <span><Clock3 size={15} /><strong>{totalDuration}s</strong> estimated duration</span>
        <span className={missing.length ? "is-warn" : "is-ready"}>{missing.length ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}<strong>{missing.length ? `${missing.length} not ready` : "Ready to build"}</strong></span>
        <div className="timeline-summary__actions"><Button onClick={() => setLinkOpen(true)} disabled={!show.common.scenes.length}><Link2 size={15} /> Insert common scene</Button><Button onClick={addEpisodeScene}><Plus size={15} /> New episode scene</Button></div>
      </div>

      {message ? (
        <div className={`build-notice build-notice--${buildState}`}>
          {buildState === "blocked" ? <AlertTriangle size={16} /> : buildState === "ready" ? <CheckCircle2 size={16} /> : <Film size={16} />}
          <span>{message}</span>
          <button onClick={() => { setMessage(undefined); setBuildState("idle"); }}>Dismiss</button>
        </div>
      ) : null}

      {entries.length ? (
        <div className="timeline-track">
          <div className="timeline-track__rail"><span>START</span><i /><span>END</span></div>
          {entries.map(({ item, scene }, index) => {
            const ready = Boolean(scene && selectedCandidate(scene.generator));
            return (
              <article className={`timeline-entry ${ready ? "is-ready" : ""}`} key={item.id}>
                <div className="timeline-entry__index">{String(index + 1).padStart(2, "0")}</div>
                <button className="timeline-entry__preview" onClick={() => scene && onOpenScene(scene.id)}>
                  <span><Clapperboard size={22} /></span>
                  {ready ? <Badge tone="good">Selected</Badge> : <Badge tone="warn">Needs media</Badge>}
                </button>
                <button className="timeline-entry__copy" onClick={() => scene && onOpenScene(scene.id)}>
                  <div><Badge tone={item.source === "common" ? "accent" : "neutral"}>{item.source === "common" ? "Linked common" : "Episode"}</Badge><span><Clock3 size={12} /> {scene?.durationSeconds ?? 0}s</span></div>
                  <h3>{scene?.name ?? "Missing scene"}</h3>
                  <p>{scene?.prompt.text || "No scene description yet."}</p>
                </button>
                <div className="timeline-entry__actions">
                  <Button variant="ghost" size="icon" aria-label="Move scene up" disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={15} /></Button>
                  <Button variant="ghost" size="icon" aria-label="Move scene down" disabled={index === entries.length - 1} onClick={() => move(index, 1)}><ArrowDown size={15} /></Button>
                  <Button variant="ghost" size="icon" aria-label="Remove from timeline" onClick={() => setRemoveItem(item)}><Trash2 size={15} /></Button>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <EmptyState
          icon={<ListVideo size={28} />}
          title="The timeline is empty"
          description="Create an episode-specific scene or insert a reusable Common scene such as an opening sequence."
          action={<div className="empty-state__button-row"><Button onClick={() => setLinkOpen(true)} disabled={!show.common.scenes.length}><Link2 size={15} /> Insert common</Button><Button variant="primary" onClick={addEpisodeScene}><Plus size={15} /> Create scene</Button></div>}
        />
      )}

      <Modal
        open={linkOpen}
        onOpenChange={setLinkOpen}
        title="Insert a Common scene"
        description="The timeline item stays linked, so future Common-scene changes flow through."
        width="medium"
      >
        {show.common.scenes.length ? <div className="link-scene-list">
          {show.common.scenes.map((scene) => (
            <button key={scene.id} onClick={() => linkCommonScene(scene)}>
              <span><Clapperboard size={18} /></span><div><strong>{scene.name}</strong><small>{scene.durationSeconds}s · {selectedCandidate(scene.generator) ? "media selected" : "needs media"}</small></div><Plus size={16} />
            </button>
          ))}
        </div> : <EmptyState compact title="No Common scenes" description="Create a Common scene before linking it into an episode." />}
      </Modal>

      <ConfirmDialog
        open={Boolean(removeItem)}
        onOpenChange={(open) => !open && setRemoveItem(undefined)}
        title="Remove this scene from the timeline?"
        description="The underlying scene remains in its library; only this timeline placement is removed."
        confirmLabel="Remove"
        onConfirm={() => {
          updateEpisode((target) => { target.timeline = target.timeline.filter((item) => item.id !== removeItem?.id); }, "Remove timeline scene");
          setRemoveItem(undefined);
        }}
      />
    </div>
  );
}
