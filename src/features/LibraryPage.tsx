import {
  Box,
  Clapperboard,
  MapPin,
  Music2,
  Plus,
  Search,
  Trash2,
  UserRound,
  Volume2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Button, ConfirmDialog, EmptyState, IconButton, TextInput } from "../components/ui";
import { createEntity, nowIso } from "../domain/factories";
import type {
  AudioAsset,
  Character,
  LibraryEntity,
  LibraryKind,
  Location,
  ObjectAsset,
  ResourceLibrary,
  ScopeRef,
  Scene,
  ShowProject,
} from "../domain/model";
import { libraryForKind } from "../domain/queries";
import { useWorkspace } from "../state/workspace";
import {
  AudioEditor,
  CharacterEditor,
  LocationEditor,
  ObjectEditor,
  SceneEditor,
  type EntityUpdate,
} from "./ResourceEditors";

export const kindMeta: Record<
  LibraryKind,
  { label: string; singular: string; description: string; icon: typeof UserRound }
> = {
  characters: { label: "Characters", singular: "Character", description: "People, creatures, personalities, visual identities, and voices.", icon: UserRound },
  locations: { label: "Locations", singular: "Location", description: "Canonical environments and their visual variations.", icon: MapPin },
  objects: { label: "Objects", singular: "Object", description: "Reusable props, vehicles, devices, and important artifacts.", icon: Box },
  music: { label: "Music", singular: "Music cue", description: "Themes, score cues, beds, stings, and alternate arrangements.", icon: Music2 },
  soundEffects: { label: "Sound effects", singular: "Sound effect", description: "Reusable designed sounds and performance variations.", icon: Volume2 },
  scenes: { label: "Scenes", singular: "Scene", description: "Generated video clips, dialog lines, and reusable scene units.", icon: Clapperboard },
};

export function LibraryPage({
  show,
  scope,
  kind,
  entityId,
  onSelectEntity,
}: {
  show: ShowProject;
  scope: ScopeRef;
  kind: LibraryKind;
  entityId?: string;
  onSelectEntity: (entityId?: string) => void;
}) {
  const { mutate } = useWorkspace();
  const [search, setSearch] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const library =
    scope.type === "common"
      ? show.common
      : show.episodes.find((episode) => episode.id === scope.episodeId)?.library;
  const items = library ? libraryForKind(library, kind) : [];
  const selected = items.find((item) => item.id === entityId) ?? items[0];
  const meta = kindMeta[kind];
  const Icon = meta.icon;
  const filtered = useMemo(
    () => items.filter((item) => item.name.toLowerCase().includes(search.toLowerCase())),
    [items, search],
  );

  const mutateLibrary = (
    recipe: (library: ResourceLibrary) => void,
    label: string,
    coalesceKey?: string,
  ) => {
    mutate(
      (draft) => {
        const targetShow = draft.shows.find((candidate) => candidate.id === show.id);
        if (!targetShow) return;
        const targetLibrary =
          scope.type === "common"
            ? targetShow.common
            : targetShow.episodes.find((episode) => episode.id === scope.episodeId)?.library;
        if (!targetLibrary) return;
        recipe(targetLibrary as ResourceLibrary);
        targetShow.updatedAt = nowIso();
      },
      { label, coalesceKey },
    );
  };

  const addEntity = () => {
    const entity = createEntity(kind, items.length + 1);
    mutateLibrary(
      (targetLibrary) => void (targetLibrary[kind] as LibraryEntity[]).push(entity),
      `Create ${meta.singular.toLowerCase()}`,
    );
    onSelectEntity(entity.id);
  };

  const updateEntity = <T extends LibraryEntity>(
    entity: T,
  ): EntityUpdate<T> => (recipe, label, coalesceKey) => {
    mutateLibrary(
      (targetLibrary) => {
        const target = (targetLibrary[kind] as LibraryEntity[]).find((candidate) => candidate.id === entity.id) as T | undefined;
        if (target) recipe(target);
      },
      label,
      coalesceKey,
    );
  };

  const deleteSelected = () => {
    if (!selected) return;
    mutateLibrary(
      (targetLibrary) => {
        const list = targetLibrary[kind] as LibraryEntity[];
        const index = list.findIndex((entity) => entity.id === selected.id);
        if (index >= 0) list.splice(index, 1);
      },
      `Delete ${selected.name}`,
    );
    onSelectEntity(undefined);
  };

  if (!library) return null;

  return (
    <div className="library-page">
      <aside className="collection-pane">
        <div className="collection-pane__header">
          <div>
            <span className="eyebrow">{scope.type === "common" ? "Common library" : "Episode library"}</span>
            <h2>{meta.label}</h2>
          </div>
          <Button variant="primary" size="icon" aria-label={`Add ${meta.singular}`} onClick={addEntity}><Plus size={17} /></Button>
        </div>
        <div className="collection-search"><Search size={15} /><input dir="auto" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={`Search ${meta.label.toLowerCase()}…`} /></div>
        <div className="collection-list">
          {filtered.map((item, index) => (
            <button
              type="button"
              className={`collection-item ${selected?.id === item.id ? "is-active" : ""}`}
              key={item.id}
              onClick={() => onSelectEntity(item.id)}
            >
              <span className="collection-item__thumb"><Icon size={17} /><em>{String(index + 1).padStart(2, "0")}</em></span>
              <span className="collection-item__copy"><strong>{item.name || `Untitled ${meta.singular}`}</strong><small>{item.createdAt === item.updatedAt ? "Draft" : "Edited"}</small></span>
            </button>
          ))}
          {!filtered.length && items.length ? <div className="collection-no-results">No matches for “{search}”.</div> : null}
        </div>
        <div className="collection-pane__footer"><span>{items.length} {items.length === 1 ? meta.singular.toLowerCase() : meta.label.toLowerCase()}</span><Button variant="ghost" size="small" onClick={addEntity}><Plus size={14} /> Add</Button></div>
      </aside>

      <main className="editor-pane">
        <div className="editor-pane__topbar">
          <div><Icon size={16} /><span>{meta.singular} editor</span></div>
          {selected ? <IconButton label={`Delete ${selected.name}`} onClick={() => setDeleteOpen(true)}><Trash2 size={16} /></IconButton> : null}
        </div>
        {selected ? (
          <div className="editor-scroll">
            {selected.kind === "character" ? (
              <CharacterEditor entity={selected as Character} show={show} scope={scope} update={updateEntity(selected as Character)} />
            ) : selected.kind === "location" ? (
              <LocationEditor entity={selected as Location} show={show} scope={scope} update={updateEntity(selected as Location)} />
            ) : selected.kind === "object" ? (
              <ObjectEditor entity={selected as ObjectAsset} show={show} scope={scope} update={updateEntity(selected as ObjectAsset)} />
            ) : selected.kind === "music" || selected.kind === "soundEffect" ? (
              <AudioEditor entity={selected as AudioAsset} show={show} scope={scope} update={updateEntity(selected as AudioAsset)} />
            ) : (
              <SceneEditor entity={selected as Scene} show={show} scope={scope} update={updateEntity(selected as Scene)} />
            )}
          </div>
        ) : (
          <EmptyState
            icon={<Icon size={28} />}
            title={`No ${meta.label.toLowerCase()} yet`}
            description={`${meta.description} Add the first ${meta.singular.toLowerCase()} to begin.`}
            action={<Button variant="primary" onClick={addEntity}><Plus size={16} /> Create {meta.singular.toLowerCase()}</Button>}
          />
        )}
      </main>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete “${selected?.name}”?`}
        description={
          <>
            This removes the {meta.singular.toLowerCase()}, its variations, and generation selections.
            Existing <code>@</code> references will become unresolved until you undo or replace them.
          </>
        }
        onConfirm={deleteSelected}
      />
    </div>
  );
}
