import assert from "node:assert/strict";
import { after, test } from "node:test";
import Fastify from "fastify";
import { sql } from "./db/client.js";
import { modelUsage, registerModelUsageRoutes, UNRECORDED_MODEL } from "./model-usage.js";
import type { JournalStatusEvent } from "./my-time.js";

after(async () => {
  await sql.end({ timeout: 0 });
});

const at = (day: number, h = 12) => new Date(2026, 11, day, h);
const run = (taskId: number, model: string | null, costUsd: string | null, when: Date) => ({ taskId, model, costUsd, at: when });
const move = (taskId: number, when: Date, from: string, to: string, eventType = "status"): JournalStatusEvent => ({
  taskId,
  at: when,
  eventType,
  payload: { from, to },
});

test("modelUsage sums runs and cost per model, busiest first", () => {
  const rows = modelUsage({
    runs: [
      run(1, "claude-sonnet-5-5", "0.50", at(1)),
      run(2, "claude-sonnet-5-5", "1.00", at(1)),
      run(2, "claude-sonnet-5-5", "0.25", at(2)),
      run(3, "claude-opus-5-5", "3.00", at(1)),
    ],
    events: [],
  });
  assert.deepEqual(
    rows.map((r) => [r.model, r.runs, r.totalCostUsd, r.meanCostUsd, r.tasks]),
    [
      ["claude-sonnet-5-5", 3, 1.75, 0.5833, 2],
      ["claude-opus-5-5", 1, 3, 3, 1],
    ],
  );
});

test("modelUsage pins a send-back on the model of the task's latest run before it", () => {
  const rows = modelUsage({
    runs: [
      run(1, "claude-sonnet-5-5", "0.50", at(1)),
      // the first task went back after its Sonnet run, then passed on Opus
      run(1, "claude-opus-5-5", "2.00", at(3)),
      run(2, "claude-sonnet-5-5", "0.50", at(1)),
      run(3, "claude-opus-5-5", "2.00", at(1)),
    ],
    events: [
      move(1, at(2), "review", "rework"),
      move(1, at(4), "review", "done"),
      // a reviewer's reject event counts the same as a move into rework
      { taskId: 3, at: at(2), eventType: "reject", payload: null },
      // rework -> rework is not a second send-back, and a move before any run
      // has nothing to pin on
      move(3, at(2, 13), "rework", "rework"),
      move(2, at(1, 6), "review", "rework"),
    ],
  });
  const sonnet = rows.find((r) => r.model === "claude-sonnet-5-5")!;
  const opus = rows.find((r) => r.model === "claude-opus-5-5")!;
  assert.equal(sonnet.tasks, 2);
  assert.equal(sonnet.sentBackTasks, 1);
  assert.equal(sonnet.sendBackShare, 0.5);
  assert.equal(opus.tasks, 2);
  assert.equal(opus.sentBackTasks, 1);
  assert.equal(opus.sendBackShare, 0.5);
});

test("modelUsage groups runs with no model as unrecorded and tolerates a missing cost", () => {
  const rows = modelUsage({ runs: [run(1, null, null, at(1)), run(2, null, "1.5", at(1))], events: [] });
  assert.deepEqual(rows, [
    { model: UNRECORDED_MODEL, runs: 2, totalCostUsd: 1.5, meanCostUsd: 0.75, tasks: 2, sentBackTasks: 0, sendBackShare: 0 },
  ]);
});

test("GET /usage/models loads from ?since, defaults to 28 days and refuses a bad date", async () => {
  const seen: Date[] = [];
  const app = Fastify();
  await registerModelUsageRoutes(app, async (since) => {
    seen.push(since);
    return { runs: [run(1, "claude-opus-5-5", "1", at(1))], events: [] };
  });

  const res = await app.inject({ method: "GET", url: "/usage/models?since=2026-12-01" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().models[0].model, "claude-opus-5-5");
  assert.equal(seen[0].toISOString(), "2026-12-01T00:00:00.000Z");

  const before = Date.now();
  await app.inject({ method: "GET", url: "/usage/models" });
  const days = (before - seen[1].getTime()) / 86_400_000;
  assert.ok(days > 27.9 && days < 28.1, `default window was ${days} days`);

  assert.equal((await app.inject({ method: "GET", url: "/usage/models?since=soon" })).statusCode, 400);
});
