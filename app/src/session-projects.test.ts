import assert from "node:assert/strict";
import { test } from "node:test";
import { pathSegments, projectForCwd, type ProjectPathCandidate } from "./session-projects.js";

const candidates: ProjectPathCandidate[] = [
  { id: 1, slug: "pinboard", localPath: "my-org/pinboard", archived: false },
  { id: 2, slug: "mymod", localPath: null, archived: false },
  { id: 3, slug: "homelab-tools", localPath: "my-org/homelab", archived: false },
  { id: 4, slug: "games", localPath: null, archived: false },
  { id: 5, slug: "old-name", localPath: "my-org/homelab", archived: true },
];

test("pathSegments splits POSIX and Windows paths alike", () => {
  assert.deepEqual(pathSegments("/home/me/projects/pinboard/"), ["home", "me", "projects", "pinboard"]);
  assert.deepEqual(pathSegments("C:\\Projects\\Mods\\MyMod"), ["C:", "Projects", "Mods", "MyMod"]);
});

test("a cwd segment equal to a project slug picks that project, case-insensitively", () => {
  assert.equal(projectForCwd("/home/me/projects/my-org/pinboard/app/src", candidates), 1);
  assert.equal(projectForCwd("/home/me/PinBoard", candidates), 1);
});

test("a cwd segment equal to the repo name of a project's localPath picks that project", () => {
  assert.equal(projectForCwd("/home/me/projects/my-org/homelab/scripts", candidates), 3);
});

test("a Windows cwd is matched segment by segment", () => {
  assert.equal(projectForCwd("C:\\Projects\\Games\\Mods\\MyMod", candidates), 2);
  assert.equal(projectForCwd("c:/projects/games/mods/mymod", candidates), 2);
});

test("the deepest matching segment wins", () => {
  // "games" matches too, but MyMod is deeper.
  assert.equal(projectForCwd("C:\\Projects\\Games\\Mods\\MyMod\\Source", candidates), 2);
  assert.equal(projectForCwd("C:\\Projects\\Games\\Mods", candidates), 4);
});

test("on the same segment a slug match beats a repo-name match, and an active project an archived one", () => {
  const sameSegment: ProjectPathCandidate[] = [
    { id: 7, slug: "other", localPath: "my-org/tools", archived: false },
    { id: 8, slug: "tools", localPath: null, archived: false },
  ];
  assert.equal(projectForCwd("/w/tools", sameSegment), 8);
  // homelab is the repo name of both 3 (active) and 5 (archived).
  assert.equal(projectForCwd("/w/homelab", candidates), 3);
});

test("a cwd matching no project resolves to null", () => {
  assert.equal(projectForCwd("/home/me/scratch", candidates), null);
  assert.equal(projectForCwd("/", candidates), null);
  // A partial segment is not a match.
  assert.equal(projectForCwd("/home/me/pinboard-old", candidates), null);
});
