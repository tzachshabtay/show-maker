import Dexie, { type EntityTable } from "dexie";
import type { WorkspaceHistory } from "../../domain/model";

interface WorkspaceRow {
  key: "main";
  value: WorkspaceHistory;
  updatedAt: string;
}

interface MediaBlobRow {
  id: string;
  blob: Blob;
  createdAt: string;
}

class ShowMakerDatabase extends Dexie {
  workspaces!: EntityTable<WorkspaceRow, "key">;
  mediaBlobs!: EntityTable<MediaBlobRow, "id">;

  constructor() {
    super(import.meta.env.DEV ? "show-maker-preview-v1" : "show-maker");
    this.version(1).stores({
      workspaces: "&key, updatedAt",
      mediaBlobs: "&id, createdAt",
    });
  }
}

const database = new ShowMakerDatabase();

export async function loadWorkspace(): Promise<WorkspaceHistory | undefined> {
  return (await database.workspaces.get("main"))?.value;
}

export async function saveWorkspace(value: WorkspaceHistory): Promise<void> {
  await database.workspaces.put({
    key: "main",
    value,
    updatedAt: new Date().toISOString(),
  });
}

export async function saveMediaBlob(id: string, blob: Blob): Promise<void> {
  await database.mediaBlobs.put({ id, blob, createdAt: new Date().toISOString() });
}

export async function loadMediaBlob(id: string): Promise<Blob | undefined> {
  return (await database.mediaBlobs.get(id))?.blob;
}
