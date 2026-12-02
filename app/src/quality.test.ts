import assert from "node:assert/strict";
import { after, test } from "node:test";
import Fastify from "fastify";
import { sql } from "./db/client.js";
import { isoWeek, registerQualityRoutes, weeklyQuality, type QualityEvent, type QualityInputs } from "./quality.js";

after(async () => {
  await sql.end({ timeout: 0 });
});

const now = new Date(2026, 11, 2, 12, 0); // Wed 2026-12-02, ISO week 2026-W49
const at = (month: number, day: number, h = 12) => new Date(2026, month, day, h);
const move = (taskId: number, projectId: number, when: Date, from: string, to: string, eventType = "status"): QualityEvent => ({
  taskId,
  projectId,
  at: when,
  eventType,
  payload: { from, to },
});
const empty: QualityInputs = { events: [], handoffs: [] };

test("isoWeek labels a Monday with the ISO year and week of its Thursday", () => {
  assert.equal(isoWeek(new Date(2026, 10, 30)), "2026-W49");
  assert.equal(isoWeek(new Date(2026, 0, 5)), "2026-W02");
  // Mon 2025-12-29's Thursday is 2026-01-01: week 1 of 2026
  assert.equal(isoWeek(new Date(2025, 11, 29)), "2026-W01");
  // Mon 2026-12-28's Thursday is 2026-12-31: 2026 has 53 ISO weeks
  assert.equal(isoWeek(new Date(2026, 11, 28)), "2026-W53");
});

test("weeklyQuality returns an all-projects row for every week, oldest first, even with nothing in it", () => {
  const rows = weeklyQuality(empty, now, 8);
  assert.equal(rows.length, 8);
  assert.deepEqual(
    rows.map((r) => r.week),
    ["2026-W42", "2026-W43", "2026-W44", "2026-W45", "2026-W46", "2026-W47", "2026-W48", "2026-W49"],
  );
  assert.equal(rows[7].weekStart, "2026-11-30");
  assert.ok(rows.every((r) => r.projectId === null && r.sentBack === 0 && r.handoffs === 0));
});

test("weeklyQuality leaves both ratios null in a week with no denominator", () => {
  const rows = weeklyQuality(
    { events: [move(1, 7, at(11, 1), "review", "rework")], handoffs: [{ taskId: 1, projectId: 7, at: at(11, 1) }] },
    now,
    1,
  );
  const project = rows.find((r) => r.projectId === 7)!;
  assert.equal(project.sentBack, 1);
  assert.equal(project.reachedReviewOrDone, 0);
  assert.equal(project.sendBackRate, null);
  assert.equal(project.handoffs, 1);
  assert.equal(project.done, 0);
  assert.equal(project.runsPerDone, null);
});

test("weeklyQuality buckets by Monday 00:00 local", () => {
  const rows = weeklyQuality(
    {
      events: [move(1, 7, at(10, 29, 23), "in_progress", "review"), move(2, 7, at(10, 30, 0), "in_progress", "review")],
      handoffs: [],
    },
    now,
    2,
  );
  const totals = rows.filter((r) => r.projectId === null);
  assert.deepEqual(
    totals.map((r) => [r.week, r.reachedReviewOrDone]),
    [
      ["2026-W48", 1],
      ["2026-W49", 1],
    ],
  );
});

test("weeklyQuality counts a move into rework from any status, but not rework to rework", () => {
  const events: QualityEvent[] = [
    move(1, 7, at(11, 1), "review", "rework"),
    move(2, 7, at(11, 1), "in_progress", "rework"),
    move(3, 7, at(11, 1), "awaiting_ci", "rework", "pipeline"),
    { taskId: 4, projectId: 7, at: at(11, 1), eventType: "reject", payload: null },
    move(5, 7, at(11, 1), "rework", "rework"),
    // created straight into rework is not a send-back
    { taskId: 6, projectId: 7, at: at(11, 1), eventType: "created", payload: { status: "rework" } },
    move(1, 7, at(11, 1), "in_progress", "review"),
    move(2, 7, at(11, 1), "in_progress", "review"),
    move(3, 7, at(11, 1), "in_progress", "review"),
    move(4, 7, at(11, 1), "in_progress", "review"),
  ];
  const [, project] = weeklyQuality({ events, handoffs: [] }, now, 1);
  assert.equal(project.sentBack, 4);
  assert.equal(project.reachedReviewOrDone, 4);
  assert.equal(project.sendBackRate, 1);
});

test("weeklyQuality counts tasks reaching review or done once each, and runs per finished task", () => {
  const events: QualityEvent[] = [
    // the first task: review, sent back, review again, done (the pipeline writes both events)
    move(1, 7, at(11, 1), "in_progress", "review"),
    move(1, 7, at(11, 1, 13), "review", "rework"),
    move(1, 7, at(11, 1, 14), "in_progress", "review"),
    move(1, 7, at(11, 1, 15), "review", "done", "pipeline"),
    { taskId: 1, projectId: 7, at: at(11, 1, 15), eventType: "complete", payload: { via: "pipeline" } },
    // the second: approved by hand, an old status name in history
    move(2, 7, at(11, 1), "in_progress", "awaiting_review"),
    { taskId: 2, projectId: 7, at: at(11, 2), eventType: "complete", payload: null },
    // the third, in another project, only reached review
    move(3, 9, at(11, 2), "in_progress", "review"),
  ];
  const handoffs = [1, 1, 2, 3].map((taskId) => ({ taskId, projectId: taskId === 3 ? 9 : 7, at: at(11, 1) }));
  const [total, p7, p9] = weeklyQuality({ events, handoffs }, now, 1);

  assert.deepEqual(p7, {
    week: "2026-W49",
    weekStart: "2026-11-30",
    projectId: 7,
    sentBack: 1,
    reachedReviewOrDone: 2,
    sendBackRate: 0.5,
    handoffs: 3,
    done: 2,
    runsPerDone: 1.5,
  });
  assert.equal(p9.projectId, 9);
  assert.equal(p9.runsPerDone, null);
  assert.equal(total.projectId, null);
  assert.equal(total.reachedReviewOrDone, 3);
  assert.equal(total.sendBackRate, 0.333);
  assert.equal(total.handoffs, 4);
  assert.equal(total.done, 2);
  assert.equal(total.runsPerDone, 2);
});

test("weeklyQuality ignores rows before the first week", () => {
  const rows = weeklyQuality(
    { events: [move(1, 7, at(10, 29), "review", "rework")], handoffs: [{ taskId: 1, projectId: 7, at: at(10, 29) }] },
    now,
    1,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sentBack, 0);
  assert.equal(rows[0].handoffs, 0);
});

test("GET /usage/quality loads from the oldest week's Monday and defaults to 8 weeks", async () => {
  const seen: Date[] = [];
  const app = Fastify();
  await registerQualityRoutes(app, async (since) => {
    seen.push(since);
    return empty;
  });

  const res = await app.inject({ method: "GET", url: "/usage/quality" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().length, 8);
  assert.equal(seen[0].getDay(), 1);
  assert.equal(seen[0].getHours(), 0);

  assert.equal((await app.inject({ method: "GET", url: "/usage/quality?weeks=3" })).json().length, 3);
  assert.equal((await app.inject({ method: "GET", url: "/usage/quality?weeks=500" })).json().length, 52);
  assert.equal((await app.inject({ method: "GET", url: "/usage/quality?weeks=x" })).json().length, 8);
});
