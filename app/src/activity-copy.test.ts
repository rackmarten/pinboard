import assert from "node:assert/strict";
import { test } from "node:test";
import { activityToUsageEvents, copyActivity, type ActivityMinuteRow, type CopyDeps } from "./activity-copy.js";

const minute = new Date("2026-11-23T09:15:00.000Z");
const row = (kind: string, name: string, value: number, actorKey = "human:operator"): ActivityMinuteRow => ({
  actorKey,
  minute,
  kind,
  route: "/tasks/:id",
  name,
  value,
});

test("an active row is one active event, a click row one click event per click", () => {
  const base = { ts: "2026-11-23T09:15:00.000Z", route: "/tasks/:id", actorType: "human", actorName: "operator", surface: "pwa" };
  assert.deepEqual(activityToUsageEvents([row("active", "review", 42), row("click", "approve", 2)]), [
    { ...base, kind: "active", module: "review", value: 42 },
    { ...base, kind: "click", feature: "approve" },
    { ...base, kind: "click", feature: "approve" },
  ]);
});

test("rows the ingest would refuse are left out", () => {
  assert.deepEqual(activityToUsageEvents([row("active", "review", 0), row("hover", "x", 1), row("click", "approve", 1, "operator")]), []);
  assert.equal(activityToUsageEvents([row("active", "review", 90)])[0].value, 60);
});

function deps(rows: ActivityMinuteRow[] | null, status = 202) {
  const posted: { url: string; events: unknown[] }[] = [];
  let marked = false;
  const d: CopyDeps = {
    readRows: async () => rows,
    markCopied: async () => {
      marked = true;
    },
    fetch: (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { app: string; events: unknown[] };
      assert.equal(body.app, "pinboard");
      posted.push({ url, events: body.events });
      return new Response(JSON.stringify({ accepted: body.events.length, dropped: 0 }), { status });
    }) as typeof fetch,
    log: () => {},
  };
  return { d, posted, isMarked: () => marked };
}

test("copies in batches of 1000 and marks the table copied", async () => {
  const { d, posted, isMarked } = deps([row("click", "approve", 1500)]);
  assert.equal(await copyActivity("http://ingest:8080/", d), 1500);
  assert.deepEqual(
    posted.map((p) => [p.url, p.events.length]),
    [
      ["http://ingest:8080/v1/events", 1000],
      ["http://ingest:8080/v1/events", 500],
    ],
  );
  assert.ok(isMarked());
});

test("a refused batch fails the copy and leaves the table unmarked", async () => {
  const { d, isMarked } = deps([row("active", "review", 30)], 503);
  await assert.rejects(copyActivity("http://ingest:8080", d), /503/);
  assert.equal(isMarked(), false);
});

test("nothing is sent when the table is gone", async () => {
  const gone = deps(null);
  assert.equal(await copyActivity("http://ingest:8080", gone.d), 0);
  assert.equal(gone.posted.length, 0);
});

test("rows with no endpoint stop the copy, unless told to drop them", async () => {
  const rows = [row("active", "review", 30)];
  await assert.rejects(copyActivity("", deps(rows).d), /ACTIVITY_COPY_SKIP/);
  const skip = deps(rows);
  assert.equal(await copyActivity("", { ...skip.d, dropUncopied: true }), 0);
  assert.equal(skip.posted.length, 0);
  assert.equal(skip.isMarked(), false);
  assert.equal(await copyActivity("", deps([]).d), 0, "an empty table needs no endpoint");
});
