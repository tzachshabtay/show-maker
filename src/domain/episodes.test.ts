import { describe, expect, it } from "vitest";
import { createEpisode, createEpisodeFolder, createShow } from "./factories";
import { groupEpisodes } from "./episodes";

describe("episode folders", () => {
  it("groups folders by position while preserving episode order", () => {
    const show = createShow("Signal House");
    const seasonTwo = createEpisodeFolder("Season 2", 2);
    const seasonOne = createEpisodeFolder("Season 1", 1);
    show.episodeFolders = [seasonTwo, seasonOne];
    show.episodes = [
      createEpisode("Second", 2, seasonOne.id),
      createEpisode("First", 1, seasonOne.id),
      createEpisode("Later", 3, seasonTwo.id),
    ];

    const grouped = groupEpisodes(show);
    expect(grouped.folders.map(({ folder }) => folder.name)).toEqual(["Season 1", "Season 2"]);
    expect(grouped.folders[0]?.episodes.map((episode) => episode.name)).toEqual(["Second", "First"]);
  });

  it("keeps legacy, unassigned, and orphaned episodes visible as Unfiled", () => {
    const show = createShow("Signal House");
    const legacy = createEpisode("Legacy", 1);
    const orphaned = createEpisode("Orphaned", 2, "missing-folder");
    show.episodeFolders = undefined;
    show.episodes = [legacy, orphaned];

    expect(groupEpisodes(show).unfiled.map((episode) => episode.name)).toEqual([
      "Legacy",
      "Orphaned",
    ]);
  });
});
