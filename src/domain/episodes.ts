import type { Episode, EpisodeFolder, ShowProject } from "./model";

export interface EpisodeFolderGroup {
  folder: EpisodeFolder;
  episodes: Episode[];
}

export interface GroupedEpisodes {
  folders: EpisodeFolderGroup[];
  unfiled: Episode[];
}

/**
 * Groups episodes without mutating persisted order. Unknown folder IDs deliberately
 * fall back to Unfiled so older or partially recovered schema-v1 documents stay usable.
 */
export function groupEpisodes(show: ShowProject): GroupedEpisodes {
  const folders = [...(show.episodeFolders ?? [])].sort(
    (left, right) => left.position - right.position || left.createdAt.localeCompare(right.createdAt),
  );
  const byId = new Map(
    folders.map((folder) => [folder.id, { folder, episodes: [] as Episode[] }]),
  );
  const unfiled: Episode[] = [];

  for (const episode of show.episodes) {
    const group = episode.folderId ? byId.get(episode.folderId) : undefined;
    if (group) group.episodes.push(episode);
    else unfiled.push(episode);
  }

  return { folders: folders.map((folder) => byId.get(folder.id)!), unfiled };
}
