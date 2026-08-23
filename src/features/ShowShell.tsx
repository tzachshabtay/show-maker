import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clapperboard,
  CloudOff,
  Command,
  Tv,
  Folder,
  FolderCog,
  Layers3,
  LoaderCircle,
  Redo2,
  Settings,
  Undo2,
  WandSparkles,
} from "lucide-react";
import type { NavigationTarget, LibraryKind, ShowProject } from "../domain/model";
import { groupEpisodes } from "../domain/episodes";
import { generationCount } from "../domain/queries";
import { nowIso } from "../domain/factories";
import { useWorkspace } from "../state/workspace";
import { Badge, Button, IconButton, TextInput } from "../components/ui";
import { ConfigPage } from "./ConfigPage";
import { EpisodeListPage, EpisodeTimelinePage } from "./EpisodesPage";
import { kindMeta, LibraryPage } from "./LibraryPage";

const commonKinds = Object.keys(kindMeta) as LibraryKind[];

function statusCopy(status: ReturnType<typeof useWorkspace>["saveStatus"]) {
  if (status === "saving") return <><LoaderCircle className="spin" size={13} /> Saving…</>;
  if (status === "error") return <><CircleAlert size={13} /> Save error</>;
  return <><Check size={13} /> Saved locally</>;
}

export function ShowShell({
  show,
  navigation,
  onNavigate,
  onBack,
  onOpenSettings,
}: {
  show: ShowProject;
  navigation: NavigationTarget;
  onNavigate: (target: NavigationTarget) => void;
  onBack: () => void;
  onOpenSettings: () => void;
}) {
  const { mutate, undo, redo, canUndo, canRedo, undoLabel, redoLabel, saveStatus } = useWorkspace();
  const jobs = generationCount(show);
  const groupedEpisodes = groupEpisodes(show);
  const selectedEpisode = navigation.screen === "episodes" && navigation.episodeId
    ? show.episodes.find((episode) => episode.id === navigation.episodeId)
    : undefined;

  const renameShow = (name: string) => {
    mutate(
      (draft) => {
        const target = draft.shows.find((candidate) => candidate.id === show.id);
        if (!target) return;
        target.name = name;
        target.updatedAt = nowIso();
      },
      { label: "Rename show", coalesceKey: `show:${show.id}:name` },
    );
  };

  const renderContent = () => {
    if (navigation.screen === "config") return <ConfigPage show={show} />;
    if (navigation.screen === "common") {
      return (
        <LibraryPage
          show={show}
          scope={{ type: "common" }}
          kind={navigation.kind}
          entityId={navigation.entityId}
          onSelectEntity={(entityId) => onNavigate({ ...navigation, entityId })}
        />
      );
    }
    if (navigation.screen === "episodes") {
      if (!selectedEpisode) {
        return (
          <EpisodeListPage
            show={show}
            onOpenEpisode={(episodeId) =>
              onNavigate({ screen: "episodes", showId: show.id, episodeId, section: "timeline" })
            }
          />
        );
      }
      const section = navigation.section ?? "timeline";
      return (
        <div className="episode-workspace">
          <nav className="episode-tabs" aria-label="Episode sections">
            <button
              className={section === "timeline" ? "is-active" : ""}
              onClick={() => onNavigate({ screen: "episodes", showId: show.id, episodeId: selectedEpisode.id, section: "timeline" })}
            >
              <Layers3 size={15} /> Timeline
            </button>
            {commonKinds.map((kind) => {
              const Icon = kindMeta[kind].icon;
              return (
                <button
                  key={kind}
                  className={section === kind ? "is-active" : ""}
                  onClick={() => onNavigate({ screen: "episodes", showId: show.id, episodeId: selectedEpisode.id, section: kind })}
                >
                  <Icon size={15} /> {kindMeta[kind].label}
                  <em>{selectedEpisode.library[kind].length}</em>
                </button>
              );
            })}
          </nav>
          <div className="episode-content">
            {section === "timeline" ? (
              <EpisodeTimelinePage
                show={show}
                episode={selectedEpisode}
                onOpenScene={(sceneId) => {
                  const isLocal = selectedEpisode.library.scenes.some((scene) => scene.id === sceneId);
                  onNavigate(
                    isLocal
                      ? { screen: "episodes", showId: show.id, episodeId: selectedEpisode.id, section: "scenes", entityId: sceneId }
                      : { screen: "common", showId: show.id, kind: "scenes", entityId: sceneId },
                  );
                }}
              />
            ) : (
              <LibraryPage
                show={show}
                scope={{ type: "episode", episodeId: selectedEpisode.id }}
                kind={section}
                entityId={navigation.entityId}
                onSelectEntity={(entityId) =>
                  onNavigate({ screen: "episodes", showId: show.id, episodeId: selectedEpisode.id, section, entityId })
                }
              />
            )}
          </div>
        </div>
      );
    }
    return null;
  };

  return (
    <div className="app-shell">
      <header className="app-topbar">
        <div className="app-topbar__left">
          <IconButton label="Back to shows" onClick={onBack}><ArrowLeft size={18} /></IconButton>
          <span className="app-topbar__divider" />
          <span className="mini-brand"><Clapperboard size={17} /></span>
          <TextInput className="show-name-input" value={show.name} onChange={(event) => renameShow(event.target.value)} aria-label="Show name" />
        </div>
        <div className="app-topbar__center">
          <span className={`save-state save-state--${saveStatus}`}>{statusCopy(saveStatus)}</span>
          <span className="app-topbar__divider" />
          <IconButton label={undoLabel ? `Undo ${undoLabel}` : "Undo"} disabled={!canUndo} onClick={undo}><Undo2 size={16} /></IconButton>
          <IconButton label={redoLabel ? `Redo ${redoLabel}` : "Redo"} disabled={!canRedo} onClick={redo}><Redo2 size={16} /></IconButton>
        </div>
        <div className="app-topbar__right">
          <Button variant="ghost" className={jobs ? "jobs-button is-active" : "jobs-button"}><WandSparkles size={15} /> {jobs ? `${jobs} generating` : "No active jobs"}</Button>
          <IconButton label="Settings" onClick={onOpenSettings}><Settings size={17} /></IconButton>
        </div>
      </header>

      <aside className="app-sidebar">
        <div className="sidebar-section">
          <button
            className={navigation.screen === "config" ? "sidebar-link is-active" : "sidebar-link"}
            onClick={() => onNavigate({ screen: "config", showId: show.id })}
          ><FolderCog size={17} /><span>Config</span></button>
        </div>
        <div className="sidebar-section">
          <div className="sidebar-heading"><span>Common</span><ChevronDown size={13} /></div>
          {commonKinds.map((kind) => {
            const meta = kindMeta[kind];
            const Icon = meta.icon;
            const active = navigation.screen === "common" && navigation.kind === kind;
            return (
              <button
                key={kind}
                className={active ? "sidebar-link sidebar-link--nested is-active" : "sidebar-link sidebar-link--nested"}
                onClick={() => onNavigate({ screen: "common", showId: show.id, kind })}
              >
                <Icon size={16} /><span>{meta.label}</span><em>{show.common[kind].length}</em>
              </button>
            );
          })}
        </div>
        <div className="sidebar-section sidebar-section--episodes">
          <button
            className={navigation.screen === "episodes" && !navigation.episodeId ? "sidebar-link is-active" : "sidebar-link"}
            onClick={() => onNavigate({ screen: "episodes", showId: show.id })}
          ><Tv size={17} /><span>Episodes</span><em>{show.episodes.length}</em></button>
          <div className="episode-sidebar-groups">
            {[
              ...groupedEpisodes.folders.map(({ folder, episodes }) => ({ id: folder.id, name: folder.name, episodes })),
              ...(groupedEpisodes.unfiled.length ? [{ id: "unfiled", name: "Unfiled", episodes: groupedEpisodes.unfiled }] : []),
            ].map((group) => (
              <div className="episode-sidebar-group" key={group.id}>
                <div className="episode-sidebar-group__label"><Folder size={11} /><span>{group.name}</span><em>{group.episodes.length}</em></div>
                <div className="episode-sidebar-list">
                  {group.episodes.map((episode) => {
                    const index = show.episodes.findIndex((candidate) => candidate.id === episode.id);
                    return (
                      <button
                        key={episode.id}
                        className={selectedEpisode?.id === episode.id ? "is-active" : ""}
                        onClick={() => onNavigate({ screen: "episodes", showId: show.id, episodeId: episode.id, section: "timeline" })}
                      >
                        <span>E{String(index + 1).padStart(2, "0")}</span><strong>{episode.name}</strong><ChevronRight size={13} />
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
        <div className="sidebar-footer">
          <div><CloudOff size={15} /><span><strong>Local workspace</strong><small>Cloud sync is off</small></span></div>
          <div className="shortcut-hint"><Command size={12} /> Z · Undo</div>
        </div>
      </aside>

      <section className={`app-content ${navigation.screen === "common" || (navigation.screen === "episodes" && navigation.episodeId && navigation.section !== "timeline") ? "app-content--flush" : ""}`}>
        {renderContent()}
      </section>
    </div>
  );
}
