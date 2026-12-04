import assert from "node:assert/strict";
import { after, test } from "node:test";
import Fastify from "fastify";
import { sql } from "./db/client.js";
import {
  registerMyTimeRoutes,
  statusIntervals,
  waitingIntervals,
  waitStat,
  weeklyWaiting,
  weekStart,
  type JournalStatusEvent,
  type MyTimeStore,
} from "./my-time.js";

after(async () => {
  await sql.end({ timeout: 0 });
});

const now = new Date(2026, 10, 7, 12, 30, 15); // Sat 2026-11-07 12:30 local
const at = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m);

// --- waiting on a human ------------------------------------------------------

const ev = (taskId: number, when: Date, eventType: string, payload: Record<string, unknown> | null = null): JournalStatusEvent => ({
  taskId,
  at: when,
  eventType,
  payload,
});

test("statusIntervals pairs entering and leaving a status, including implied moves", () => {
  const events = [
    ev(1, at(2, 10), "status", { from: "queued", to: "review" }),
    ev(1, at(2, 14), "complete"), // review -> done after 4h
    ev(2, at(3, 8), "pipeline", { from: "verifying", to: "review" }),
    ev(2, at(3, 9), "comment"), // not a move
    ev(2, at(3, 10), "reject"), // review -> rework after 2h
    ev(3, at(4, 8), "status", { from: "review", to: "done" }), // entered before our window: skipped
    ev(4, at(4, 8), "status", { from: "verifying", to: "review" }), // still open: skipped
  ];
  const out = statusIntervals(events, "review");
  assert.deepEqual(
    out.map((i) => [i.taskId, (i.end.getTime() - i.start.getTime()) / 3600_000]),
    [
      [1, 4],
      [2, 2],
    ],
  );
});

test("statusIntervals treats a task created in a status as entering it", () => {
  const events = [ev(5, at(2, 9), "claim"), ev(5, at(2, 8), "created", { status: "queued" })];
  const out = statusIntervals(events, "queued");
  assert.equal(out.length, 1);
  assert.equal(out[0].end.getTime() - out[0].start.getTime(), 3600_000);
});

test("waitStat reports count, median and mean in hours", () => {
  assert.deepEqual(waitStat([]), { count: 0, medianHours: null, meanHours: null, totalHours: 0 });
  assert.deepEqual(waitStat([3600_000, 3 * 3600_000, 8 * 3600_000]), { count: 3, medianHours: 3, meanHours: 4, totalHours: 12 });
  assert.equal(waitStat([3600_000, 2 * 3600_000]).medianHours, 1.5);
});

test("weekStart is the Monday at local midnight", () => {
  const ws = weekStart(now);
  assert.equal(ws.getDay(), 1);
  assert.equal(ws.getDate(), 2);
  assert.equal(weekStart(at(2, 0, 0)).getDate(), 2);
  assert.equal(weekStart(new Date(2026, 10, 8, 23)).getDate(), 2, "Sunday still belongs to the week that began Monday");
});

test("waitingIntervals splits by executor and weeklyWaiting buckets by the week a wait ended", () => {
  const intervals = waitingIntervals({
    questions: [{ taskId: 10, createdAt: at(4, 10), answeredAt: at(4, 12) }], // this week, 2h
    executorModes: new Map([
      [20, "agent"],
      [21, "human"],
      [22, "human"],
    ]),
    events: [
      // agent task: defined for 5h last week
      ev(20, new Date(2026, 9, 27, 9), "created", { status: "defined" }),
      ev(20, new Date(2026, 9, 27, 14), "status", { from: "defined", to: "queued" }),
      // human task: defined is not counted for it, queued for 24h this week
      ev(21, at(3, 8), "created", { status: "defined" }),
      ev(21, at(3, 9), "status", { from: "defined", to: "queued" }),
      ev(21, at(4, 9), "claim"),
      // human task in review for 1h this week
      ev(22, at(5, 9), "status", { from: "executing", to: "review" }),
      ev(22, at(5, 10), "complete"),
    ],
  });
  assert.equal(intervals.defined.length, 1);
  assert.equal(intervals.humanQueued.length, 1);
  const weeks = weeklyWaiting(intervals, now, 2);
  assert.deepEqual(
    weeks.map((w) => w.weekStart),
    ["2026-10-26", "2026-11-02"],
  );
  assert.equal(weeks[0].defined.count, 1);
  assert.equal(weeks[0].defined.medianHours, 5);
  assert.equal(weeks[1].defined.count, 0);
  assert.equal(weeks[1].asks.medianHours, 2);
  assert.equal(weeks[1].humanQueued.medianHours, 24);
  assert.equal(weeks[1].review.medianHours, 1);
});

// --- routes --------------------------------------------------------------------

const store: MyTimeStore = {
  async waitingInputs() {
    return {
      questions: [{ taskId: 10, createdAt: new Date(Date.now() - 3 * 3600_000), answeredAt: new Date(Date.now() - 3600_000) }],
      events: [],
      executorModes: new Map(),
    };
  },
};

async function appWith(dashboardUrl: string) {
  const app = Fastify();
  await registerMyTimeRoutes(app, store, dashboardUrl);
  return app;
}

test("GET /usage/my-time returns the weekly waiting figures and the usage dashboard link", async () => {
  const app = await appWith("https://grafana.example/d/usage");
  const res = await app.inject({ method: "GET", url: "/usage/my-time?weeks=4", headers: { "x-pinboard-client": "pwa" } });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(Object.keys(body).sort(), ["usageDashboardUrl", "waiting", "weeks"]);
  assert.equal(body.weeks, 4);
  assert.equal(body.waiting.length, 4);
  assert.equal(body.waiting[3].asks.count, 1);
  assert.equal(body.usageDashboardUrl, "https://grafana.example/d/usage");
  await app.close();
});

test("GET /usage/my-time defaults to 8 weeks, caps at 52 and has no link when none is configured", async () => {
  const app = await appWith("");
  const plain = (await app.inject({ method: "GET", url: "/usage/my-time" })).json();
  assert.equal(plain.waiting.length, 8);
  assert.equal(plain.usageDashboardUrl, null);
  assert.equal((await app.inject({ method: "GET", url: "/usage/my-time?weeks=500" })).json().waiting.length, 52);
  await app.close();
});
