import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OVERLOAD_COVERAGE,
  UNDERLOAD_COVERAGE,
  agentAllowanceAt,
  computeDayPace,
  computePace,
  computeProjectShares,
  dayPaceRefusal,
  dayWindow,
  loadVerdict,
  localDateKey,
  localDayBounds,
  packPlan,
  rankRunnableTasks,
  slotTimeCapacity,
  startableNow,
  waitingReasons,
  type DayPace,
  type ProjectDayShare,
  type RunnableTask,
} from "./plan.js";
import type { PlannedSlot } from "./session-windows.js";
import {
  RECURRENCE_NOTE,
  describeRecurrence,
  ensureRecurringPeriod,
  nextRecurringPeriod,
  validateRecurrencePatch,
  type RecurrenceSettings,
  type RecurrenceStore,
  type RecurrenceTx,
  type StoredPeriod,
} from "./recurrence.js";

const HOUR = 3_600_000;
const T0 = new Date("2026-09-16T10:00:00.000Z");

function task(overrides: Partial<RunnableTask> & { id: number }): RunnableTask {
  return {
    projectId: overrides.id,
    title: `task ${overrides.id}`,
    status: "queued",
    priority: 0,
    executorMode: "agent",
    autonomyLevel: 3,
    estimatedEffort: 3,
    createdAt: "2026-09-16T00:00:00.000Z",
    ...overrides,
  };
}

function slot(offsetHours: number, lengthHours = 5, hypothetical = true, spentUsd = 0): PlannedSlot {
  return {
    startsAt: new Date(T0.getTime() + offsetHours * HOUR),
    endsAt: new Date(T0.getTime() + (offsetHours + lengthHours) * HOUR),
    hypothetical,
    spentUsd,
  };
}

const flat = (costUsd: number) => () => ({ costUsd, basis: "global-mean" as const });

// --- ranking ---------------------------------------------------------------

test("ranking is priority desc then oldest first, unlike the human task list's newest-first", () => {
  const ranked = rankRunnableTasks(
    [
      task({ id: 1, priority: 5, createdAt: "2026-09-16T02:00:00.000Z" }),
      task({ id: 2, priority: 9, createdAt: "2026-09-16T03:00:00.000Z" }),
      task({ id: 3, priority: 5, createdAt: "2026-09-16T01:00:00.000Z" }),
    ],
    new Set(),
  );
  assert.deepEqual(ranked.map((t) => t.id), [2, 3, 1]);
});

test("ranking puts the project's budget priority before task priority, unset reading as 50", () => {
  const ranked = rankRunnableTasks(
    [
      task({ id: 1, priority: 9, budgetPriority: 50 }),
      task({ id: 2, priority: 1, budgetPriority: 200 }),
      task({ id: 3, priority: 5, budgetPriority: 200, createdAt: "2026-09-16T02:00:00.000Z" }),
      task({ id: 4, priority: 5, budgetPriority: 200, createdAt: "2026-09-16T01:00:00.000Z" }),
      task({ id: 5, priority: 9 }),
      task({ id: 6, priority: 9, budgetPriority: 0 }),
    ],
    new Set(),
  );
  assert.deepEqual(ranked.map((t) => t.id), [4, 3, 2, 1, 5, 6]);
});

test("ranking drops human-only tasks, missing autonomy, and autonomy above the ceiling", () => {
  const ranked = rankRunnableTasks(
    [
      task({ id: 1, executorMode: "human" }),
      task({ id: 2, autonomyLevel: null }),
      task({ id: 3, autonomyLevel: 5 }),
      task({ id: 4, executorMode: "human+agent" }),
      task({ id: 5 }),
    ],
    new Set(),
  );
  assert.deepEqual(ranked.map((t) => t.id).sort(), [4, 5]);
});

test("ranking drops tasks with an unfinished dependency", () => {
  const ranked = rankRunnableTasks([task({ id: 1 }), task({ id: 2 })], new Set([1]));
  assert.deepEqual(ranked.map((t) => t.id), [2]);
});

// --- pacing ----------------------------------------------------------------

test("pace does not throttle while the queue fits inside the remaining budget", () => {
  const pace = computePace(50, 10, 8, 15);
  assert.equal(pace.mode, "unthrottled");
  assert.equal(pace.perSlotUsd, 15);
});

test("pace spreads the budget across remaining slots once the queue could burn it early", () => {
  const pace = computePace(50, 200, 8, 15);
  assert.equal(pace.mode, "throttled");
  assert.equal(pace.perSlotUsd, 50 / 8);
});

test("the session cap is an absolute ceiling even when spreading would allow more", () => {
  const pace = computePace(500, 5000, 2, 15);
  assert.equal(pace.perSlotUsd, 15);
});

test("no slots left means nothing can be paced", () => {
  assert.deepEqual(computePace(50, 10, 0, 15), { mode: "unthrottled", perSlotUsd: 0, slotCount: 0 });
});

// --- time capacity ---------------------------------------------------------

test("time capacity scales with concurrency and is unbounded without duration history", () => {
  assert.equal(slotTimeCapacity(5 * HOUR, 1, 30 * 60_000), 10);
  assert.equal(slotTimeCapacity(5 * HOUR, 2, 30 * 60_000), 20);
  assert.equal(slotTimeCapacity(5 * HOUR, 2, null), Number.POSITIVE_INFINITY);
});

// --- packing ---------------------------------------------------------------

const packDefaults = {
  running: [],
  estimate: flat(2),
  sessionCapUsd: 15,
  concurrency: 2,
  meanDurationMs: null,
};

test("packing fills slots in rank order and stops each one at its cap", () => {
  const result = packPlan({
    ...packDefaults,
    slots: [slot(0), slot(5)],
    ranked: [task({ id: 1 }), task({ id: 2 }), task({ id: 3 }), task({ id: 4 })],
    pace: { mode: "throttled", perSlotUsd: 5, slotCount: 2 },
    remainingBudgetUsd: 50,
  });
  // $5 per slot at $2 a task: two tasks per slot, the fifth dollar unused.
  assert.deepEqual(result.slots[0].tasks.map((t) => t.taskId), [1, 2]);
  assert.deepEqual(result.slots[1].tasks.map((t) => t.taskId), [3, 4]);
  assert.equal(result.slots[0].plannedUsd, 4);
  assert.equal(result.slots[0].availableUsd, 1);
  assert.equal(result.deferred.length, 0);
});

test("the open slot's cap is reduced by what it has already spent", () => {
  const result = packPlan({
    ...packDefaults,
    slots: [slot(-1, 5, false, 13)],
    ranked: [task({ id: 1 }), task({ id: 2 })],
    pace: { mode: "unthrottled", perSlotUsd: 15, slotCount: 1 },
    remainingBudgetUsd: 50,
  });
  // $15 cap less $13 already spent leaves room for exactly one $2 task.
  assert.equal(result.slots[0].capUsd, 2);
  assert.equal(result.slots[0].tasks.length, 1);
});

test("packing never exceeds the remaining period budget across all slots", () => {
  const result = packPlan({
    ...packDefaults,
    slots: [slot(0), slot(5), slot(10)],
    ranked: [task({ id: 1 }), task({ id: 2 }), task({ id: 3 }), task({ id: 4 })],
    pace: { mode: "unthrottled", perSlotUsd: 15, slotCount: 3 },
    remainingBudgetUsd: 5,
  });
  const total = result.slots.reduce((sum, s) => sum + s.plannedUsd, 0);
  assert.equal(total, 4); // two $2 tasks; a third would exceed $5
  assert.equal(result.deferred.length, 2);
  assert.equal(result.binding, "budget");
});

test("time capacity can bind before budget does", () => {
  const result = packPlan({
    ...packDefaults,
    slots: [slot(0)],
    ranked: [task({ id: 1 }), task({ id: 2 }), task({ id: 3 })],
    pace: { mode: "unthrottled", perSlotUsd: 15, slotCount: 1 },
    remainingBudgetUsd: 50,
    concurrency: 1,
    meanDurationMs: 2.5 * HOUR, // only two runs fit in a 5h slot at concurrency 1
  });
  assert.equal(result.slots[0].timeCapacity, 2);
  assert.equal(result.slots[0].tasks.length, 2);
  assert.equal(result.binding, "time");
});

test("a task that does not fit does not let a cheaper lower-priority one jump it", () => {
  const estimates = new Map([
    [1, 10],
    [2, 1],
  ]);
  const result = packPlan({
    ...packDefaults,
    slots: [slot(0)],
    ranked: [task({ id: 1, priority: 9 }), task({ id: 2, priority: 1 })],
    estimate: (t) => ({ costUsd: estimates.get(t.id) ?? 1, basis: "global-mean" }),
    pace: { mode: "throttled", perSlotUsd: 5, slotCount: 1 },
    remainingBudgetUsd: 50,
  });
  // Priority is the operator's override lever - a cheap task must not
  // overtake an expensive higher-priority one just because it fits.
  assert.equal(result.slots[0].tasks.length, 0);
  assert.deepEqual(result.deferred.map((t) => t.id), [1, 2]);
});

test("a refusal blames the budget only when the budget is actually the obstacle", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    estimate: () => ({ costUsd: 99, basis: "global-mean" as const }),
  });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /fits the remaining budget/);
});

test("an empty runnable queue is reported as such, not as a poor budget fit", () => {
  const result = startableNow({ ...startDefaults, ranked: [] });
  assert.match(result.reason ?? "", /nothing runnable/);
});

test("running tasks appear in the open slot but are not re-planned", () => {
  const result = packPlan({
    ...packDefaults,
    slots: [slot(0, 5, false), slot(5)],
    ranked: [task({ id: 2 })],
    running: [
      { taskId: 99, title: "running", projectId: 9, priority: 0, estimatedCostUsd: 2, estimateBasis: "global-mean", running: true },
    ],
    pace: { mode: "unthrottled", perSlotUsd: 15, slotCount: 2 },
    remainingBudgetUsd: 50,
  });
  assert.equal(result.slots[0].tasks[0].taskId, 99);
  assert.equal(result.slots[0].tasks[0].running, true);
  assert.equal(result.slots[1].tasks.some((t) => t.running), false);
});

test("running tasks still show in the first slot when no session window is open", () => {
  const result = packPlan({
    ...packDefaults,
    slots: [slot(0), slot(5)], // both hypothetical - nothing has spent yet
    ranked: [],
    running: [
      { taskId: 99, title: "running", projectId: 9, priority: 0, estimatedCostUsd: 2, estimateBasis: "global-mean", running: true },
    ],
    pace: { mode: "unthrottled", perSlotUsd: 15, slotCount: 2 },
    remainingBudgetUsd: 50,
  });
  assert.deepEqual(result.slots[0].tasks.map((t) => t.taskId), [99]);
  assert.equal(result.slots[1].tasks.length, 0);
});

test("binding is 'queue' when every runnable task was placed with room to spare", () => {
  const result = packPlan({
    ...packDefaults,
    slots: [slot(0), slot(5)],
    ranked: [task({ id: 1 })],
    pace: { mode: "unthrottled", perSlotUsd: 15, slotCount: 2 },
    remainingBudgetUsd: 50,
  });
  assert.equal(result.binding, "queue");
  assert.equal(result.deferred.length, 0);
});

// --- load verdict ----------------------------------------------------------

test("load verdict distinguishes too little work from too much", () => {
  assert.equal(loadVerdict(10, 50), "underloaded");
  assert.equal(loadVerdict(50, 50), "balanced");
  assert.equal(loadVerdict(100, 50), "overloaded");
});

test("load verdict boundaries follow the declared coverage thresholds", () => {
  assert.equal(loadVerdict(UNDERLOAD_COVERAGE * 50, 50), "balanced");
  assert.equal(loadVerdict(UNDERLOAD_COVERAGE * 50 - 0.01, 50), "underloaded");
  assert.equal(loadVerdict(OVERLOAD_COVERAGE * 50, 50), "balanced");
  assert.equal(loadVerdict(OVERLOAD_COVERAGE * 50 + 0.01, 50), "overloaded");
});

test("load verdict is unknown with no budget to compare against", () => {
  assert.equal(loadVerdict(10, 0), "unknown");
});

// --- startable now ---------------------------------------------------------

const startDefaults = {
  running: [],
  estimate: flat(2),
  sessionRemainingUsd: 15,
  sessionResetsAt: null,
  periodRemainingUsd: 50,
  periodConfigured: true,
  concurrency: 2,
};

test("startableNow returns up to the concurrency limit, in rank order", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 }), task({ id: 2 }), task({ id: 3 })],
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1, 2]);
  assert.equal(result.waitUntil, null);
});

// two tasks on one repo used to be refused here - each run now
// gets its own clone of every repo it may write to, so the only thing left
// deciding how many start at once is the concurrency limit.
test("startableNow starts two tasks on the same repo now that each run has its own clone", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1, projectId: 10 }), task({ id: 2, projectId: 10 })],
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1, 2]);
});

test("startableNow starts a task whose repo a running task already holds", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1, projectId: 1 })],
    running: [{ taskId: 99 }],
    concurrency: 3,
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1]);
});

test("an exhausted session window asks the caller to wait rather than refusing outright", () => {
  const resetsAt = new Date(T0.getTime() + 2 * HOUR);
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    sessionRemainingUsd: 0,
    sessionResetsAt: resetsAt,
  });
  assert.deepEqual(result.tasks, []);
  assert.equal(result.waitUntil, resetsAt.toISOString());
});

test("override skips the budget gates but never the concurrency limit", () => {
  // Budget exhausted on both scopes, and the task costs more than either.
  const allowed = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    sessionRemainingUsd: 0,
    periodRemainingUsd: 0,
    sessionResetsAt: new Date(),
    override: true,
  });
  assert.deepEqual(allowed.tasks.map((t) => t.taskId), [1]);

  // Same override, but every agent slot is taken - still refused.
  const refused = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    running: [{ taskId: 98 }, { taskId: 99 }],
    sessionRemainingUsd: 0,
    periodRemainingUsd: 0,
    override: true,
  });
  assert.deepEqual(refused.tasks, []);
});

test("override does not bypass the concurrency limit either", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    running: [{ taskId: 98 }, { taskId: 99 }],
    override: true,
  });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /concurrency limit/);
});

test("override lets work proceed with no budget period configured at all", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    periodConfigured: false,
    periodRemainingUsd: 0,
    override: true,
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1]);
});

test("no configured period is reported as such, not as an exhausted budget", () => {
  const result = startableNow({ ...startDefaults, ranked: [task({ id: 1 })], periodConfigured: false, periodRemainingUsd: 0 });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /no budget period/);
});

test("an exhausted period budget is refused with no wait - waiting will not help", () => {
  const result = startableNow({ ...startDefaults, ranked: [task({ id: 1 })], periodRemainingUsd: 0 });
  assert.deepEqual(result.tasks, []);
  assert.equal(result.waitUntil, null);
  assert.match(result.reason ?? "", /period budget/);
});

test("a full concurrency limit is refused with no wait", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    running: [{ taskId: 98 }, { taskId: 99 }],
  });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /concurrency limit/);
});

test("the remaining session budget caps a batch even below the concurrency limit", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 }), task({ id: 2 })],
    sessionRemainingUsd: 3, // room for one $2 task, not two
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1]);
});

test("the period budget caps a batch the same way the session budget does", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 }), task({ id: 2 })],
    periodRemainingUsd: 3,
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1]);
});

// a seat's own concurrency limit, on top of the global one.
test("startableNow stops at this seat's own limit while the global cap still has room", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 }), task({ id: 2 })],
    concurrency: 4,
    seatConcurrency: 1,
    seatRunning: 0,
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1]);
});

test("a seat already at its limit is refused by name, not by the global limit", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    concurrency: 4,
    seatConcurrency: 2,
    seatRunning: 2,
  });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /this license's concurrency limit \(2\)/);
});

test("the global limit is still named when it is the one that bit", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    running: [{ taskId: 98 }, { taskId: 99 }],
    concurrency: 2,
    seatConcurrency: 5,
    seatRunning: 0,
  });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /concurrency limit \(2\)/);
  assert.doesNotMatch(result.reason ?? "", /license/);
});

test("a caller that knows nothing about seats behaves exactly as before", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 }), task({ id: 2 }), task({ id: 3 })],
    concurrency: 2,
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1, 2]);
});

test("both caps full is reported as both, not just the global one", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    running: [{ taskId: 98 }, { taskId: 99 }],
    concurrency: 2,
    seatConcurrency: 1,
    seatRunning: 1,
  });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /concurrency limit \(2\) reached, and this license's own limit \(1\) too/);
});

// a reported session limit must reach the dispatcher as a real
// waitUntil, and must say why - "budget is spent" is a lie when nothing was.

test("a reported session limit produces a waitUntil and names itself as the cause", () => {
  const resetsAt = new Date("2026-09-17T01:40:00.000Z");
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    sessionRemainingUsd: 0,
    sessionResetsAt: resetsAt,
    sessionLimitReported: true,
  });

  assert.deepEqual(result.tasks, []);
  assert.equal(result.waitUntil, resetsAt.toISOString());
  assert.match(result.reason ?? "", /session limit/i);
  assert.doesNotMatch(result.reason ?? "", /budget is spent/i);
});

test("an ordinary spent window still reports it as a spent budget", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    sessionRemainingUsd: 0,
    sessionResetsAt: new Date("2026-09-17T01:40:00.000Z"),
  });

  assert.match(result.reason ?? "", /budget is spent/i);
});

test("a spent session window is reported even when the seat is also full", () => {
  const result = startableNow({
    ...startDefaults,
    ranked: [task({ id: 1 })],
    running: [{ taskId: 9 }],
    sessionRemainingUsd: 0,
    sessionResetsAt: new Date("2026-09-29T03:20:00Z"),
    sessionLimitReported: true,
    seatConcurrency: 1,
    seatRunning: 1,
  });
  assert.deepEqual(result.tasks, []);
  assert.equal(result.waitUntil, "2026-09-29T03:20:00.000Z");
  assert.match(result.reason ?? "", /Claude reported/);
});

// ---------------------------------------------------------------------------
// weekly recurring budget periods
// ---------------------------------------------------------------------------

const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

// In-memory RecurrenceStore. lockLicense takes a per-license mutex held until
// the transaction ends, which is what the license row lock does in Postgres.
function memoryRecurrence(settings: Record<number, RecurrenceSettings>, periods: StoredPeriod[] = []) {
  const locks = new Map<number, Promise<void>>();
  let nextId = periods.length + 1;
  const store: RecurrenceStore = {
    async transaction(fn) {
      const releases: (() => void)[] = [];
      const tx: RecurrenceTx = {
        async lockLicense(licenseId) {
          while (locks.has(licenseId)) await locks.get(licenseId);
          let release!: () => void;
          locks.set(licenseId, new Promise<void>((r) => (release = r)));
          releases.push(() => {
            locks.delete(licenseId);
            release();
          });
          return settings[licenseId] ?? null;
        },
        async coveringPeriod(licenseId, now) {
          return periods.find((p) => p.licenseId === licenseId && p.startsAt < now && p.endsAt >= now) ?? null;
        },
        async latestPeriod(licenseId) {
          const mine = periods.filter((p) => p.licenseId === licenseId).sort((a, b) => b.endsAt.getTime() - a.endsAt.getTime());
          // Yield so concurrent transactions actually interleave.
          await new Promise((r) => setImmediate(r));
          return mine[0] ?? null;
        },
        async insertPeriod(row) {
          const p = { id: nextId++, licenseId: row.licenseId, startsAt: row.startsAt, endsAt: row.endsAt, budgetUsd: row.budgetUsd, note: row.note };
          periods.push(p);
          return p;
        },
      };
      try {
        return await fn(tx);
      } finally {
        releases.forEach((r) => r());
      }
    },
  };
  return { store, periods: periods as (StoredPeriod & { budgetUsd?: number; note?: string })[] };
}

const ANCHOR = new Date("2026-10-06T08:00:00.000Z");
const on = (budgetUsd = 50): RecurrenceSettings => ({ enabled: true, budgetUsd });
const period = (id: number, licenseId: number, endsAt: Date, weeks = 1): StoredPeriod => ({
  id,
  licenseId,
  startsAt: new Date(endsAt.getTime() - weeks * WEEK),
  endsAt,
});

test("nextRecurringPeriod is the week right after the anchor, and nothing while the anchor is in the future", () => {
  const next = nextRecurringPeriod(ANCHOR, new Date(ANCHOR.getTime() + HOUR));
  assert.deepEqual(next, { startsAt: ANCHOR, endsAt: new Date(ANCHOR.getTime() + WEEK) });
  assert.equal(nextRecurringPeriod(ANCHOR, ANCHOR), null);
  assert.equal(nextRecurringPeriod(ANCHOR, new Date(ANCHOR.getTime() - HOUR)), null);
  // Exactly on a week boundary, the week ending at now covers it (endsAt >= now).
  assert.deepEqual(nextRecurringPeriod(ANCHOR, new Date(ANCHOR.getTime() + WEEK)), {
    startsAt: ANCHOR,
    endsAt: new Date(ANCHOR.getTime() + WEEK),
  });
});

test("nextRecurringPeriod fast-forwards over missed weeks to the one covering now", () => {
  const now = new Date(ANCHOR.getTime() + 3 * WEEK + 2 * DAY);
  assert.deepEqual(nextRecurringPeriod(ANCHOR, now), {
    startsAt: new Date(ANCHOR.getTime() + 3 * WEEK),
    endsAt: new Date(ANCHOR.getTime() + 4 * WEEK),
  });
});

test("rollover creates exactly one period covering now, with the pattern's amount and note", async () => {
  const { store, periods } = memoryRecurrence({ 1: on(40) }, [period(1, 1, ANCHOR)]);
  const now = new Date(ANCHOR.getTime() + DAY);
  const created = await ensureRecurringPeriod(store, 1, now);
  assert.ok(created);
  assert.equal(periods.length, 2);
  assert.deepEqual([periods[1].startsAt, periods[1].endsAt], [ANCHOR, new Date(ANCHOR.getTime() + WEEK)]);
  assert.equal(periods[1].budgetUsd, 40);
  assert.equal(periods[1].note, RECURRENCE_NOTE);
  // Called again: something covers now, nothing more is created.
  assert.equal(await ensureRecurringPeriod(store, 1, now), null);
  assert.equal(periods.length, 2);
});

test("rollover after several missed weeks inserts only the week covering now", async () => {
  const { store, periods } = memoryRecurrence({ 1: on() }, [period(1, 1, ANCHOR)]);
  const now = new Date(ANCHOR.getTime() + 4 * WEEK + HOUR);
  await ensureRecurringPeriod(store, 1, now);
  assert.equal(periods.length, 2);
  assert.deepEqual(periods[1].startsAt, new Date(ANCHOR.getTime() + 4 * WEEK));
  assert.deepEqual(periods[1].endsAt, new Date(ANCHOR.getTime() + 5 * WEEK));
});

test("disabled recurrence, no amount, or no anchor creates nothing", async () => {
  const now = new Date(ANCHOR.getTime() + DAY);
  const off = memoryRecurrence({ 1: { enabled: false, budgetUsd: 50 } }, [period(1, 1, ANCHOR)]);
  assert.equal(await ensureRecurringPeriod(off.store, 1, now), null);
  assert.equal(off.periods.length, 1);
  const noAmount = memoryRecurrence({ 1: { enabled: true, budgetUsd: null } }, [period(1, 1, ANCHOR)]);
  assert.equal(await ensureRecurringPeriod(noAmount.store, 1, now), null);
  const noAnchor = memoryRecurrence({ 1: on() });
  assert.equal(await ensureRecurringPeriod(noAnchor.store, 1, now), null);
  assert.equal(noAnchor.periods.length, 0);
  const unknown = memoryRecurrence({}, [period(1, 1, ANCHOR)]);
  assert.equal(await ensureRecurringPeriod(unknown.store, 1, now), null);
});

test("a one-off end date re-anchors the weeks after it", async () => {
  // The operator stretched the current period to end on a Thursday afternoon.
  const oneOff = new Date("2026-10-15T15:30:00.000Z");
  const { store, periods } = memoryRecurrence({ 1: on() }, [{ id: 1, licenseId: 1, startsAt: new Date(ANCHOR.getTime() - WEEK), endsAt: oneOff }]);
  await ensureRecurringPeriod(store, 1, new Date(oneOff.getTime() + HOUR));
  assert.deepEqual([periods[1].startsAt, periods[1].endsAt], [oneOff, new Date(oneOff.getTime() + WEEK)]);
  await ensureRecurringPeriod(store, 1, new Date(oneOff.getTime() + WEEK + HOUR));
  assert.deepEqual(periods[2].endsAt, new Date(oneOff.getTime() + 2 * WEEK));
});

test("one seat's recurrence never creates a period for another seat", async () => {
  const { store, periods } = memoryRecurrence({ 1: { enabled: false, budgetUsd: null }, 2: on() }, [period(1, 1, ANCHOR), period(2, 2, ANCHOR)]);
  const now = new Date(ANCHOR.getTime() + DAY);
  assert.equal(await ensureRecurringPeriod(store, 1, now), null);
  await ensureRecurringPeriod(store, 2, now);
  assert.equal(periods.length, 3);
  assert.equal(periods.filter((p) => p.licenseId === 1).length, 1);
  assert.equal(periods[2].licenseId, 2);
});

test("concurrent plan reads create one period", async () => {
  const { store, periods } = memoryRecurrence({ 1: on() }, [period(1, 1, ANCHOR)]);
  const now = new Date(ANCHOR.getTime() + DAY);
  const results = await Promise.all([1, 2, 3, 4].map(() => ensureRecurringPeriod(store, 1, now)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(periods.length, 2);
});

test("describeRecurrence's nextEndsAt is a week past the latest period, only when enabled", () => {
  assert.deepEqual(describeRecurrence(on(30), ANCHOR), {
    enabled: true,
    budgetUsd: 30,
    nextEndsAt: new Date(ANCHOR.getTime() + WEEK).toISOString(),
  });
  assert.equal(describeRecurrence({ enabled: false, budgetUsd: 30 }, ANCHOR).nextEndsAt, null);
  assert.equal(describeRecurrence(on(), null).nextEndsAt, null);
});

test("validateRecurrencePatch: blank is null, enabling needs an amount, clearing while on is refused", () => {
  const off = { recurrenceEnabled: false, recurrenceBudgetUsd: null };
  assert.deepEqual(validateRecurrencePatch({ recurrenceEnabled: true, recurrenceBudgetUsd: 50 }, off), { recurrenceEnabled: true, recurrenceBudgetUsd: 50 });
  assert.deepEqual(validateRecurrencePatch({ recurrenceBudgetUsd: "" }, off), { recurrenceBudgetUsd: null });
  assert.throws(() => validateRecurrencePatch({ recurrenceEnabled: true }, off), /positive number/);
  assert.throws(() => validateRecurrencePatch({ recurrenceEnabled: true, recurrenceBudgetUsd: 0 }, off), /positive number/);
  assert.throws(() => validateRecurrencePatch({ recurrenceEnabled: "yes" }, off), /boolean/);
  const enabled = { recurrenceEnabled: true, recurrenceBudgetUsd: 50 };
  assert.deepEqual(validateRecurrencePatch({ recurrenceEnabled: true }, enabled), { recurrenceEnabled: true });
  assert.throws(() => validateRecurrencePatch({ recurrenceBudgetUsd: null }, enabled), /while weekly recurrence is on/);
  assert.deepEqual(validateRecurrencePatch({ recurrenceEnabled: false, recurrenceBudgetUsd: null }, enabled), {
    recurrenceEnabled: false,
    recurrenceBudgetUsd: null,
  });
});

test("a budget-approved task runs past an exhausted period and a spent session window", () => {
  for (const gate of [{ periodRemainingUsd: 0 }, { sessionRemainingUsd: 0 }, { periodConfigured: false }]) {
    const result = startableNow({
      ...startDefaults,
      ...gate,
      ranked: [task({ id: 1, priority: 9 }), task({ id: 2, priority: 5, budgetApproved: true })],
      estimate: () => ({ costUsd: 3, basis: "global-mean" as const }),
    });
    assert.deepEqual(result.tasks.map((t) => t.taskId), [2], JSON.stringify(gate));
    assert.equal(result.reason, null);
  }
});

test("without a budget-approved task an exhausted period still refuses", () => {
  const result = startableNow({ ...startDefaults, periodRemainingUsd: 0, ranked: [task({ id: 1 })] });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /period budget is exhausted/);
});

test("a budget-approved task does not pass a 5h limit Claude itself reported", () => {
  const result = startableNow({
    ...startDefaults,
    sessionRemainingUsd: 0,
    sessionLimitReported: true,
    ranked: [task({ id: 2, budgetApproved: true })],
  });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /Claude reported/);
});

test("a budget-approved task is not refused for costing more than what is left", () => {
  const result = startableNow({
    ...startDefaults,
    periodRemainingUsd: 2,
    ranked: [task({ id: 1 }), task({ id: 2, budgetApproved: true })],
    estimate: () => ({ costUsd: 5, basis: "global-mean" as const }),
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [2]);
});

test("a reported 5h limit stops a budget-approved task even after the period gate let it through", () => {
  const result = startableNow({
    ...startDefaults,
    periodRemainingUsd: 0,
    sessionRemainingUsd: 0,
    sessionLimitReported: true,
    ranked: [task({ id: 2, budgetApproved: true })],
  });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /Claude reported/);
});

test("concurrency still limits budget-approved tasks", () => {
  const result = startableNow({
    ...startDefaults,
    periodRemainingUsd: 0,
    concurrency: 1,
    running: [{ taskId: 9 }],
    ranked: [task({ id: 2, budgetApproved: true })],
  });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /concurrency limit/);
});

// --- the day budget and agent pace -----------------------------------------

const TZ = "Europe/Bratislava";
// Local midnight starting Wednesday 2026-12-09 (CET, UTC+1).
const DAY0 = new Date("2026-12-08T23:00:00.000Z");
const at = (hours: number) => new Date(DAY0.getTime() + hours * HOUR);

function pace(overrides: Partial<Parameters<typeof computeDayPace>[0]> = {}): DayPace {
  return computeDayPace({
    now: at(0),
    window: { startsAt: at(0), endsAt: at(24) },
    // A week left from today's midnight, $700 of it unspent: $100 a day.
    periodEndsAt: at(24 * 7),
    periodBudgetUsd: 800,
    spentBeforeDayUsd: 100,
    agentSpentUsd: 0,
    interactiveSpentUsd: 0,
    interactiveSharePercent: 40,
    burstPercent: 10,
    reserveReleaseHours: 12,
    ...overrides,
  });
}

test("the local day runs midnight to midnight in the configured zone", () => {
  const day = localDayBounds(new Date("2026-12-09T22:30:00.000Z"), TZ);
  assert.equal(day.startsAt.toISOString(), DAY0.toISOString());
  assert.equal(day.endsAt.toISOString(), at(24).toISOString());
  // Half past midnight local is already the next day.
  assert.equal(localDayBounds(new Date("2026-12-09T23:30:00.000Z"), TZ).startsAt.toISOString(), at(24).toISOString());
});

test("in a zone that springs forward at midnight, the day starts at the change", () => {
  // Chile: 2026-09-06 00:00 -04 becomes 01:00 -03.
  const day = localDayBounds(new Date("2026-09-06T12:00:00.000Z"), "America/Santiago");
  assert.equal(day.startsAt.toISOString(), "2026-09-06T04:00:00.000Z");
  assert.equal(day.endsAt.toISOString(), "2026-09-07T03:00:00.000Z");
});

test("a day with a DST change is 23 hours long", () => {
  const day = localDayBounds(new Date("2026-03-29T12:00:00.000Z"), TZ);
  assert.equal(day.startsAt.toISOString(), "2026-03-28T23:00:00.000Z");
  assert.equal(day.endsAt.toISOString(), "2026-03-29T22:00:00.000Z");
});

test("start of day: remaining / days left, the agents' share, and only the burst allowed yet", () => {
  const p = pace();
  assert.equal(p.dayBudgetUsd, 100);
  assert.equal(p.agentShareUsd, 60);
  assert.equal(p.interactiveReserveUsd, 40);
  assert.equal(p.agentAllowanceNowUsd, 10);
  assert.equal(dayPaceRefusal(p, 2, at(0)), null);
});

test("mid-day: half the agents' share has been released, plus the burst", () => {
  const p = pace({ now: at(12) });
  assert.equal(p.agentAllowanceNowUsd, 40);
  // Late in the day the burst no longer lifts it past the share itself.
  assert.equal(agentAllowanceAt(p, at(23)), 60);
});

test("allowance reached: refused until the allowance covers the cheapest task", () => {
  const p = pace({ now: at(12), agentSpentUsd: 40 });
  const refusal = dayPaceRefusal(p, 2, at(12));
  assert.match(refusal?.reason ?? "", /agent pace/);
  // 40 + 2 = 42 is reached at (42 - 10) / 60 of the day: 12h48m.
  assert.equal(refusal?.waitUntil, at(12.8).toISOString());
});

test("a task bigger than what is left of the agents' share waits until tomorrow", () => {
  const p = pace({ now: at(20), agentSpentUsd: 55 });
  const refusal = dayPaceRefusal(p, 8, at(20));
  assert.match(refusal?.reason ?? "", /share - waiting until tomorrow/);
  assert.equal(refusal?.waitUntil, at(24).toISOString());
});

test("a task bigger than the agents' whole share says so rather than promising tomorrow", () => {
  const refusal = dayPaceRefusal(pace({ now: at(20) }), 70, at(20));
  assert.match(refusal?.reason ?? "", /bigger than the agents' whole share/);
});

test("total reached: agents and interactive together at the day budget wait for midnight", () => {
  const p = pace({ now: at(10), agentSpentUsd: 5, interactiveSpentUsd: 95 });
  const refusal = dayPaceRefusal(p, 1, at(10));
  assert.match(refusal?.reason ?? "", /today's budget is spent/);
  assert.equal(refusal?.waitUntil, at(24).toISOString());
});

test("interactive spend past its reserve leaves agents only what the day has left", () => {
  const p = pace({ now: at(20), agentSpentUsd: 10, interactiveSpentUsd: 88 });
  const refusal = dayPaceRefusal(p, 3, at(20));
  assert.match(refusal?.reason ?? "", /\$2\.00 left/);
  assert.equal(refusal?.waitUntil, at(24).toISOString());
});

test("last partial day: the period ends mid-day and the day gets all that remains", () => {
  const period = { startsAt: at(-24 * 6), endsAt: at(14) };
  const window = dayWindow({ startsAt: at(0), endsAt: at(24) }, period);
  assert.equal(window.endsAt.toISOString(), at(14).toISOString());
  const p = pace({ now: at(7), window, periodEndsAt: period.endsAt, periodBudgetUsd: 700, spentBeforeDayUsd: 650, reserveReleaseHours: 0 });
  assert.equal(p.dayBudgetUsd, 50);
  // Half of the 14h window gone: half the $30 share, plus a $5 burst.
  assert.equal(p.agentAllowanceNowUsd, 20);
});

// The period's last day: it ends at the day's end, 12h before which the
// operator's unspent reserve is released to agents. Day budget $100, normal
// agent share $60, burst $10.
const lastDay = { periodEndsAt: at(24), periodBudgetUsd: 100, spentBeforeDayUsd: 0 };

test("reserve release: before the window nothing changes", () => {
  const p = pace({ ...lastDay, now: at(11) });
  assert.equal(p.reserveReleasedUsd, 0);
  assert.equal(p.agentShareUsd, 60);
  assert.equal(p.releaseStartsAt?.toISOString(), at(12).toISOString());
  assert.equal(p.agentAllowanceNowUsd, pace({ ...lastDay, now: at(11), reserveReleaseHours: 0 }).agentAllowanceNowUsd);
});

test("reserve release: inside the window the allowance grows toward day budget minus interactive spent", () => {
  const start = pace({ ...lastDay, now: at(12), interactiveSpentUsd: 10 });
  // Share = max(60, 100 - 10) = 90, $30 of it the released reserve.
  assert.equal(start.reserveReleasedUsd, 30);
  assert.equal(start.agentShareUsd, 90);
  assert.equal(start.interactiveReserveUsd, 40);
  // Normal pace at noon (30 + 10 burst), nothing of the release yet.
  assert.equal(start.agentAllowanceNowUsd, 40);
  const mid = pace({ ...lastDay, now: at(18), interactiveSpentUsd: 10 });
  // 45 normal + 10 burst + half of the 30.
  assert.equal(mid.agentAllowanceNowUsd, 70);
  assert.equal(agentAllowanceAt(mid, at(24)), 90);
});

test("reserve release: the day total still counts interactive spend", () => {
  const p = pace({ ...lastDay, now: at(20), agentSpentUsd: 60, interactiveSpentUsd: 40 });
  assert.equal(p.reserveReleasedUsd, 0);
  assert.match(dayPaceRefusal(p, 1, at(20))?.reason ?? "", /today's budget is spent/);
  // Interactive spend beyond its reserve eats into the release too.
  const over = pace({ ...lastDay, now: at(20), agentSpentUsd: 40, interactiveSpentUsd: 50 });
  assert.equal(over.agentShareUsd, 60);
  assert.match(dayPaceRefusal(over, 20, at(20))?.reason ?? "", /\$10\.00 left/);
});

test("reserve release: more interactive spend shrinks the release", () => {
  assert.equal(pace({ ...lastDay, now: at(18), interactiveSpentUsd: 20 }).reserveReleasedUsd, 20);
  assert.equal(pace({ ...lastDay, now: at(18), interactiveSpentUsd: 60 }).reserveReleasedUsd, 0);
});

test("reserve release: 0 hours turns it off", () => {
  const p = pace({ ...lastDay, now: at(18), reserveReleaseHours: 0 });
  assert.equal(p.reserveReleasedUsd, 0);
  assert.equal(p.releaseStartsAt, null);
  assert.equal(p.agentShareUsd, 60);
});

test("reserve release: a period end after the day's end limits the window to the day", () => {
  // The period ends 6h into tomorrow; the window opens at 18:00 today and runs to midnight.
  const p = pace({ ...lastDay, periodEndsAt: at(30), now: at(21), periodBudgetUsd: 124 });
  assert.equal(p.releaseStartsAt?.toISOString(), at(18).toISOString());
  // Day budget 124 * 24/30 = 99.2, share 59.52, release 39.68.
  assert.ok(Math.abs(p.reserveReleasedUsd - p.dayBudgetUsd * 0.4) < 1e-9);
  // Released evenly over 18:00 to 24:00, so half way at 21:00.
  const normal = p.dayBudgetUsd * 0.6 * (21 / 24) + p.burstUsd;
  assert.ok(Math.abs(p.agentAllowanceNowUsd - (normal + p.reserveReleasedUsd / 2)) < 1e-9);
  // Not yet open when the period ends more than the window after the day.
  const early = pace({ ...lastDay, periodEndsAt: at(48), now: at(21), periodBudgetUsd: 200 });
  assert.equal(early.reserveReleasedUsd, 0);
});

test("reserve release: the refusal's wait follows the combined ramp", () => {
  const p = pace({ ...lastDay, now: at(18), interactiveSpentUsd: 10, agentSpentUsd: 70 });
  const refusal = dayPaceRefusal(p, 2, at(18));
  assert.match(refusal?.reason ?? "", /agent pace/);
  // 72 is reached 2 / (60/24 + 30/12) = 0.4h after 18:00.
  assert.equal(refusal?.waitUntil, at(18.4).toISOString());
});

test("reserve release: a wait just before the window opens ends where it opens", () => {
  // Last day, window opens at 12:00; a $70 task is over the $60 base share.
  const big = dayPaceRefusal(pace({ ...lastDay, now: at(10) }), 70, at(10));
  assert.equal(big?.waitUntil, at(12).toISOString());
  // Pace wait that would land after the window opens is capped there too.
  const paced = dayPaceRefusal(pace({ ...lastDay, now: at(10), agentSpentUsd: 40 }), 15, at(10));
  assert.equal(paced?.waitUntil, at(12).toISOString());
  // Once it is open the share already includes the release, so no cap.
  assert.notEqual(dayPaceRefusal(pace({ ...lastDay, now: at(13) }), 95, at(13))?.waitUntil, at(24).toISOString());
});

test("rolled-over budget: unspent days carry forward into the next", () => {
  // Six days left, and yesterday spent nothing of its $100.
  const p = pace({ periodEndsAt: at(24 * 6), periodBudgetUsd: 700, spentBeforeDayUsd: 0 });
  assert.ok(Math.abs(p.dayBudgetUsd - 700 / 6) < 1e-9);
});

test("a period that starts mid-day counts only from its start, for its fraction of the day", () => {
  // A weekly period rolled over at 16:00 local today.
  const period = { startsAt: at(16), endsAt: at(16 + 24 * 7) };
  const window = dayWindow({ startsAt: at(0), endsAt: at(24) }, period);
  assert.equal(window.startsAt.toISOString(), at(16).toISOString());
  const p = pace({ now: at(20), window, periodEndsAt: period.endsAt, periodBudgetUsd: 840, spentBeforeDayUsd: 0 });
  // 8h of a 168h period.
  assert.ok(Math.abs(p.dayBudgetUsd - 40) < 1e-9);
  assert.ok(Math.abs(p.agentAllowanceNowUsd - (24 * 0.5 + 4)) < 1e-9);
});

const dayDefaults = { ...startDefaults, sessionRemainingUsd: 100, periodRemainingUsd: 500 };

test("startableNow refuses at the agent allowance and says when it frees up", () => {
  const result = startableNow({ ...dayDefaults, ranked: [task({ id: 1 })], today: pace({ now: at(12), agentSpentUsd: 40 }), now: at(12) });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /agent pace/);
  assert.equal(result.waitUntil, at(12.8).toISOString());
});

test("startableNow refuses once today's total is spent, until midnight", () => {
  const result = startableNow({ ...dayDefaults, ranked: [task({ id: 1 })], today: pace({ now: at(10), interactiveSpentUsd: 100 }), now: at(10) });
  assert.deepEqual(result.tasks, []);
  assert.match(result.reason ?? "", /today's budget is spent/);
  assert.equal(result.waitUntil, at(24).toISOString());
});

test("the allowance left caps a batch the way the session budget does", () => {
  const result = startableNow({
    ...dayDefaults,
    concurrency: 3,
    ranked: [task({ id: 1 }), task({ id: 2 }), task({ id: 3 })],
    estimate: flat(4),
    today: pace({ now: at(0), agentSpentUsd: 1 }),
    now: at(0),
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1, 2]);
});

test("a budget-approved task skips the day pacing and day total gates", () => {
  for (const today of [pace({ now: at(12), agentSpentUsd: 40 }), pace({ now: at(10), interactiveSpentUsd: 100 })]) {
    const result = startableNow({
      ...dayDefaults,
      ranked: [task({ id: 1, priority: 9 }), task({ id: 2, budgetApproved: true })],
      today,
      now: today.startsAt,
    });
    assert.deepEqual(result.tasks.map((t) => t.taskId), [2]);
    assert.equal(result.reason, null);
  }
});

test("override skips the day gates too", () => {
  const result = startableNow({ ...dayDefaults, ranked: [task({ id: 1 })], today: pace({ interactiveSpentUsd: 100 }), override: true });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1]);
});

test("waiting reasons name each queued task's own obstacle", () => {
  const ranked = [task({ id: 1, priority: 9 }), task({ id: 2, priority: 5 }), task({ id: 3, priority: 1 })];
  const gateInput = { ...dayDefaults, concurrency: 1, estimate: (t: RunnableTask) => ({ costUsd: t.id === 3 ? 50 : 2, basis: "global-mean" as const }) };
  const startable = startableNow({ ...gateInput, ranked: ranked.slice(0, 2) });
  const waiting = waitingReasons({
    queued: ranked,
    blocked: new Set([2]),
    startable,
    estimate: gateInput.estimate,
    gate: (t) => startableNow({ ...gateInput, periodRemainingUsd: 10, ranked: [t] }),
  });
  assert.deepEqual(
    waiting.map((w) => [w.taskId, w.reason]),
    [
      [2, "waiting on an unfinished dependency"],
      [3, "no runnable task fits the remaining budget"],
    ],
  );
});

test("a queued task the gate would take alone is shown as behind higher-ranked work", () => {
  const ranked = [task({ id: 1, priority: 9 }), task({ id: 2 })];
  const gateInput = { ...dayDefaults, concurrency: 1 };
  const waiting = waitingReasons({
    queued: ranked,
    blocked: new Set(),
    startable: startableNow({ ...gateInput, ranked }),
    estimate: flat(2),
    gate: (t) => startableNow({ ...gateInput, ranked: [t] }),
  });
  assert.deepEqual(waiting.map((w) => [w.taskId, w.reason]), [[2, "behind higher-ranked work"]]);
});

test("the forecast places a budget-approved task even with no budget left in the slot", () => {
  const result = packPlan({
    slots: [slot(0)],
    ranked: [task({ id: 1 }), task({ id: 2, budgetApproved: true })],
    running: [],
    estimate: flat(5),
    pace: { mode: "unthrottled", perSlotUsd: 15, slotCount: 1 },
    sessionCapUsd: 15,
    remainingBudgetUsd: 0,
    concurrency: 2,
    meanDurationMs: null,
  });
  assert.deepEqual(result.slots[0].tasks.map((t) => t.taskId), [2]);
});

// --- project daily share ---------------------------------------------------

function shares(...list: ProjectDayShare[]): Map<number, ProjectDayShare> {
  return new Map(list.map((s) => [s.projectId, s]));
}

test("computeProjectShares takes each share of the day budget, skipping projects without one", () => {
  const result = computeProjectShares(
    { dayBudgetUsd: 80 },
    [
      { id: 1, name: "One", dailySharePercent: 25 },
      { id: 2, name: "Two", dailySharePercent: null },
      { id: 3, name: "Three", dailySharePercent: 12.5 },
    ],
    new Map([
      [1, 7],
      [2, 50],
      [null, 3],
    ]),
  );
  assert.deepEqual([...result.values()], [
    { projectId: 1, name: "One", spentUsd: 7, shareUsd: 20 },
    { projectId: 3, name: "Three", spentUsd: 0, shareUsd: 10 },
  ]);
});

test("a project whose daily share is spent waits until midnight, named in the reason", () => {
  const result = startableNow({
    ...dayDefaults,
    ranked: [task({ id: 1, projectId: 7 })],
    today: pace({ now: at(10) }),
    projectShares: shares({ projectId: 7, name: "MyGame", spentUsd: 10, shareUsd: 10 }),
    now: at(10),
  });
  assert.deepEqual(result.tasks, []);
  assert.equal(result.reason, "MyGame daily share spent, runs tomorrow");
  assert.equal(result.waitUntil, at(24).toISOString());
});

test("a spent share holds back only its own project, the rest of the queue runs", () => {
  const result = startableNow({
    ...dayDefaults,
    concurrency: 3,
    ranked: [task({ id: 1, projectId: 7, priority: 9 }), task({ id: 2, projectId: 8 }), task({ id: 3, projectId: 9 })],
    today: pace({ now: at(10) }),
    projectShares: shares(
      { projectId: 7, name: "Spent", spentUsd: 12, shareUsd: 10 },
      { projectId: 8, name: "Room", spentUsd: 5, shareUsd: 10 },
    ),
    now: at(10),
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [2, 3]);
});

test("every candidate held back by a share names each project once", () => {
  const result = startableNow({
    ...dayDefaults,
    ranked: [task({ id: 1, projectId: 7 }), task({ id: 2, projectId: 8 }), task({ id: 3, projectId: 7 })],
    today: pace({ now: at(10) }),
    projectShares: shares({ projectId: 7, name: "A", spentUsd: 10, shareUsd: 10 }, { projectId: 8, name: "B", spentUsd: 3, shareUsd: 1 }),
    now: at(10),
  });
  assert.equal(result.reason, "A, B daily share spent, runs tomorrow");
});

test("a budget-approved task skips its project's spent share, and override skips it too", () => {
  const input = {
    ...dayDefaults,
    today: pace({ now: at(10) }),
    projectShares: shares({ projectId: 7, name: "MyGame", spentUsd: 10, shareUsd: 10 }),
    now: at(10),
  };
  const approved = startableNow({ ...input, ranked: [task({ id: 1, projectId: 7, priority: 9 }), task({ id: 2, projectId: 7, budgetApproved: true })] });
  assert.deepEqual(approved.tasks.map((t) => t.taskId), [2]);
  const overridden = startableNow({ ...input, ranked: [task({ id: 1, projectId: 7 })], override: true });
  assert.deepEqual(overridden.tasks.map((t) => t.taskId), [1]);
});

test("without today's budget (no period) no share applies", () => {
  const result = startableNow({
    ...dayDefaults,
    ranked: [task({ id: 1, projectId: 7 })],
    projectShares: shares({ projectId: 7, name: "MyGame", spentUsd: 10, shareUsd: 10 }),
  });
  assert.deepEqual(result.tasks.map((t) => t.taskId), [1]);
});

test("the share gate's waiting reason reaches the Plan screen per task", () => {
  const gateInput = {
    ...dayDefaults,
    today: pace({ now: at(10) }),
    projectShares: shares({ projectId: 7, name: "MyGame", spentUsd: 10, shareUsd: 10 }),
    now: at(10),
  };
  const ranked = [task({ id: 1, projectId: 7, priority: 9 }), task({ id: 2, projectId: 8 })];
  const startable = startableNow({ ...gateInput, ranked });
  assert.deepEqual(startable.tasks.map((t) => t.taskId), [2]);
  const waiting = waitingReasons({ queued: ranked, blocked: new Set(), startable, estimate: flat(2), gate: (t) => startableNow({ ...gateInput, ranked: [t] }) });
  assert.deepEqual(waiting.map((w) => [w.taskId, w.reason, w.waitUntil]), [[1, "MyGame daily share spent, runs tomorrow", at(24).toISOString()]]);
});

test("localDateKey is the calendar date in the zone, not in UTC", () => {
  assert.equal(localDateKey(new Date("2026-12-09T23:30:00.000Z"), TZ), "2026-12-10");
  assert.equal(localDateKey(new Date("2026-12-09T22:30:00.000Z"), TZ), "2026-12-09");
});
