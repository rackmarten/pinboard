// the work plan. Answers three questions the %-based governor
// could not:
//
//   1. What can actually run right now, given the $ left in the open 5h
//      window and the concurrency/conflict rules?
//   2. What does the rest of the period look like if we keep going?
//   3. Is there enough queued work to spend the budget at all?
//
// (3) is the one that turned out to matter most in practice: on 2026-09-16
// the queue held 5 tasks worth roughly $6 against roughly $50 remaining, so
// the honest answer to "how should I pace this" was "file more tasks", not
// "throttle".
//
// The pure computation is split out from the DB reads below it so every
// boundary rule (pacing, packing, the load verdict) is unit-testable without
// a database - same split session-windows.ts and cost-model.ts already use.

import { and, desc, eq, gt, gte, lt, sql as dsql } from "drizzle-orm";
import { config } from "./config.js";
import { db, sql } from "./db/client.js";
import { agents, budgetPeriods, projects, sessionLimitReports, tasks, usageEvents } from "./db/schema.js";
import {
  RUN_BUDGET_FLOOR_USD,
  buildCostModel,
  estimateTaskCost,
  runBudgetForTask,
  type CostModel,
  type EstimateBasis,
} from "./cost-model.js";
import { getDefaultLicenseId, getLicense, getLicenseSettings } from "./licenses.js";
import { getPlannerSettings, type PlannerSettings } from "./settings.js";
import { ROOT_LABEL } from "./root-grants.js";
import { blockedTaskIds } from "./dependencies.js";
import { daySpendByProject } from "./session-projects.js";
import type { UsageSource } from "./usage.js";
import { describeRecurrence, dbRecurrenceStore, ensureRecurringPeriod } from "./recurrence.js";
import {
  SESSION_WINDOW_MS,
  deriveSessionWindows,
  planSlots,
  sessionWindowState,
  type CostEvent,
  type PlannedSlot,
  type SessionWindowState,
} from "./session-windows.js";

// Mirrors foreman's runner.ts MAX_AUTONOMY_LEVEL. Duplicated rather than
// shared because foreman is the one that enforces it at spawn time and
// pinboard is the one that has to predict what foreman will accept - if that
// ceiling ever moves, both sides have to move together anyway.
export const MAX_AUTONOMY_LEVEL = 3;

// How far out to read cost events when deriving session windows. Only the
// most recent window can possibly still be open, so anything older than two
// windows is irrelevant to the gate - but the period's own spend is summed
// separately over the whole period, so this bound doesn't affect it.
const SESSION_LOOKBACK_MS = SESSION_WINDOW_MS * 2;

// ---------------------------------------------------------------------------
// Pure core
// ---------------------------------------------------------------------------

export interface RunnableTask {
  id: number;
  projectId: number;
  title: string;
  status: string;
  priority: number;
  executorMode: string;
  // Optional so callers built before a past task still type-check; a story
  // groups increments and is never run itself, even if queued.
  taskType?: string;
  autonomyLevel: number | null;
  estimatedEffort: number | null;
  createdAt: string;
  // Labelled `budget-approved`: the operator approved running it past the
  // budget (see startableNow).
  budgetApproved?: boolean;
  // Its project's budget priority, the first sort key; omitted reads as the
  // column default.
  budgetPriority?: number;
}

export const DEFAULT_BUDGET_PRIORITY = 50;

// The operator's per-task "run it even though the budget is spent", set from
// a coordinator session with `work task label <id> add budget-approved`.
export const BUDGET_APPROVED_LABEL = "budget-approved";

// The same ordering and eligibility foreman's rankRunnableTasks applies, so
// the plan predicts what the dispatcher will actually do rather than a
// parallel opinion of it. The project's budget priority goes first, so a
// project the operator ranks higher gets the day's budget before task
// priority is even looked at. `/tasks?status=queued` comes back priority
// desc, createdAt desc (tuned for the human task list, newest first); a queue
// wants oldest-first among equal priorities, hence the re-sort.
export function rankRunnableTasks<T extends RunnableTask>(queued: readonly T[], blockedIds: ReadonlySet<number>): T[] {
  return [...queued]
    .filter(
      (t) =>
        (t.executorMode === "agent" || t.executorMode === "human+agent") &&
        t.taskType !== "story" &&
        t.autonomyLevel !== null &&
        t.autonomyLevel <= MAX_AUTONOMY_LEVEL &&
        !blockedIds.has(t.id),
    )
    .sort(
      (a, b) =>
        (b.budgetPriority ?? DEFAULT_BUDGET_PRIORITY) - (a.budgetPriority ?? DEFAULT_BUDGET_PRIORITY) ||
        b.priority - a.priority ||
        a.createdAt.localeCompare(b.createdAt),
    );
}

// A past task removed the repo-set conflict rule that used to live here. It
// existed because two agents on one repo shared a git checkout (foreman put
// every run in a worktree inside the workspace clone); a run now gets its own
// clone of every repo it may write to, under /app/tasks/task-<id>, so two
// tasks on one repo no longer touch the same files at all. The one step that
// still must not overlap, deploying a service, is serialised by foreman's own
// per-repo deploy lock (see foreman's app/src/workdir.ts).

export type PacingMode = "unthrottled" | "throttled";

export interface Pace {
  mode: PacingMode;
  // The $ ceiling the planner will allow any single 5h slot to consume.
  perSlotUsd: number;
  slotCount: number;
}

// Adaptive pacing, per the operator's choice: don't slow anything down while
// the queue's total estimated cost still fits inside the remaining budget -
// there is nothing to protect the budget from. Only once the queue could
// burn the budget before the period ends does it spread spend evenly across
// the slots that remain.
//
// Either way the session cap is an absolute ceiling: a slot can never be
// allowed more than one 5h window's worth of spend.
export function computePace(remainingBudgetUsd: number, queueCostUsd: number, slotCount: number, sessionCapUsd: number): Pace {
  if (slotCount <= 0) return { mode: "unthrottled", perSlotUsd: 0, slotCount: 0 };
  if (queueCostUsd <= remainingBudgetUsd) {
    return { mode: "unthrottled", perSlotUsd: sessionCapUsd, slotCount };
  }
  return {
    mode: "throttled",
    perSlotUsd: Math.min(sessionCapUsd, remainingBudgetUsd / slotCount),
    slotCount,
  };
}

// How many task-runs fit in a slot on wall-clock alone: a 5h window running
// `concurrency` at a time, at the historical mean task duration. Unbounded
// (Infinity) when nothing has recorded a duration yet, so the budget stays
// the only constraint rather than time silently capping the plan at zero.
export function slotTimeCapacity(slotMs: number, concurrency: number, meanDurationMs: number | null): number {
  if (meanDurationMs === null || meanDurationMs <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.floor((slotMs * concurrency) / meanDurationMs));
}

export type BindingConstraint = "budget" | "time" | "queue" | "none";

export interface PlannedTask {
  taskId: number;
  title: string;
  projectId: number;
  priority: number;
  estimatedCostUsd: number;
  estimateBasis: EstimateBasis;
  // True for a task already executing - it is shown in the open slot for
  // context but was never "placed" by the packer.
  running: boolean;
}

export interface PlanSlotResult {
  startsAt: string;
  endsAt: string;
  hypothetical: boolean;
  // The $ this slot may still take: the session cap (less anything already
  // spent in it) further limited by the pace and by what's left of the
  // period budget once earlier slots have taken their share.
  capUsd: number;
  spentUsd: number;
  plannedUsd: number;
  availableUsd: number;
  timeCapacity: number | null;
  tasks: PlannedTask[];
}

export interface PlanLoad {
  queueCostUsd: number;
  remainingBudgetUsd: number;
  // Share of the remaining budget the queue can actually absorb. 1 means the
  // queue is worth exactly the budget; below 1 there is money with no work
  // to spend it on.
  coverage: number;
  verdict: "underloaded" | "balanced" | "overloaded" | "unknown";
  // Budget that no queued task can be placed against before the period ends.
  unspendableUsd: number;
  idleSlots: number;
  runnableTaskCount: number;
  // Runnable tasks that did not fit before the period ends.
  deferredTaskCount: number;
  // Queued, agent-eligible tasks held back only by an unfinished depends_on.
  // Reported separately because "0 runnable" with a visibly non-empty queue
  // otherwise reads as a bug - the queue being entirely blocked behind one
  // running task is a normal and common state here, and it calls for a very
  // different response (unblock it) than an actually empty queue (file more).
  blockedTaskCount: number;
}

// Below this much coverage there is meaningfully more money than work; above
// the upper bound the queue can't be finished in the period. Between them the
// queue and the budget are a reasonable match and neither needs attention.
export const UNDERLOAD_COVERAGE = 0.75;
export const OVERLOAD_COVERAGE = 1.25;

export function loadVerdict(queueCostUsd: number, remainingBudgetUsd: number): PlanLoad["verdict"] {
  if (remainingBudgetUsd <= 0) return "unknown";
  const coverage = queueCostUsd / remainingBudgetUsd;
  if (coverage < UNDERLOAD_COVERAGE) return "underloaded";
  if (coverage > OVERLOAD_COVERAGE) return "overloaded";
  return "balanced";
}

export interface PackInput {
  slots: readonly PlannedSlot[];
  ranked: readonly RunnableTask[];
  running: readonly PlannedTask[];
  estimate: (task: RunnableTask) => { costUsd: number; basis: EstimateBasis };
  pace: Pace;
  sessionCapUsd: number;
  remainingBudgetUsd: number;
  concurrency: number;
  meanDurationMs: number | null;
}

export interface PackResult {
  slots: PlanSlotResult[];
  deferred: RunnableTask[];
  binding: BindingConstraint;
}

// Greedy, in rank order, earliest slot first. Deliberately simple: the plan
// is a forecast that is recomputed on every read, not a schedule anything
// commits to, so there is no value in packing optimally - and a greedy pass
// in rank order is the one that actually matches what the dispatcher will do
// when it keeps asking "what's next".
//
export function packPlan(input: PackInput): PackResult {
  const { slots, ranked, running, estimate, pace, sessionCapUsd, remainingBudgetUsd, concurrency, meanDurationMs } = input;

  const placed = new Set<number>();
  const result: PlanSlotResult[] = [];
  let budgetLeft = remainingBudgetUsd;
  let hitBudget = false;
  let hitTime = false;

  for (const slot of slots) {
    const slotMs = slot.endsAt.getTime() - slot.startsAt.getTime();
    const capacity = slotTimeCapacity(slotMs, concurrency, meanDurationMs);
    // The open slot has already spent some of its own window cap.
    const sessionRoom = Math.max(0, sessionCapUsd - slot.spentUsd);
    const capUsd = Math.max(0, Math.min(sessionRoom, pace.perSlotUsd, budgetLeft));

    // Running work belongs in the first slot whether or not a session window
    // is actually open. A window only opens once cost *lands*, and a run's
    // cost lands when it finishes - so a task can legitimately be executing
    // with no open window, and showing nothing as running in that state reads
    // as "nothing is happening" when something very much is.
    const slotTasks: PlannedTask[] = result.length === 0 ? [...running] : [];
    let plannedUsd = 0;
    let runsPlaced = slotTasks.length;
    let slotFull = false;

    for (const task of ranked) {
      if (placed.has(task.id)) continue;
      if (slotFull && !task.budgetApproved) continue;
      if (runsPlaced >= capacity) {
        hitTime = true;
        break;
      }
      const { costUsd, basis } = estimate(task);
      // A budget-approved task runs past the budget (startableNow), so the
      // forecast places it whatever the slot has left.
      if (plannedUsd + costUsd > capUsd && !task.budgetApproved) {
        // Don't skip ahead to a cheaper task: rank order is the operator's
        // stated override lever (bump a priority to pull work forward), and
        // letting a cheap low-priority task jump a queue-head that merely
        // doesn't fit this slot would quietly defeat that. Only a
        // budget-approved task, which no budget holds back, still goes in.
        if (capUsd < remainingBudgetUsd) hitBudget = true;
        slotFull = true;
        continue;
      }
      plannedUsd += costUsd;
      runsPlaced += 1;
      placed.add(task.id);
      slotTasks.push({
        taskId: task.id,
        title: task.title,
        projectId: task.projectId,
        priority: task.priority,
        estimatedCostUsd: costUsd,
        estimateBasis: basis,
        running: false,
      });
    }

    budgetLeft = Math.max(0, budgetLeft - plannedUsd);
    result.push({
      startsAt: slot.startsAt.toISOString(),
      endsAt: slot.endsAt.toISOString(),
      hypothetical: slot.hypothetical,
      capUsd,
      spentUsd: slot.spentUsd,
      plannedUsd,
      availableUsd: Math.max(0, capUsd - plannedUsd),
      timeCapacity: Number.isFinite(capacity) ? capacity : null,
      tasks: slotTasks,
    });
  }

  const deferred = ranked.filter((t) => !placed.has(t.id));

  // What actually stopped the plan from holding more work. "queue" - and it
  // is the common case here - means nothing stopped it: every runnable task
  // was placed and there was room to spare.
  let binding: BindingConstraint = "none";
  if (deferred.length === 0) binding = "queue";
  else if (budgetLeft <= 0 || hitBudget) binding = "budget";
  else if (hitTime) binding = "time";

  return { slots: result, deferred, binding };
}

// --- the day budget ----------------------------------------------------------
//
// The period budget is spread over its days, rolling: each local day gets
// what was left of the period when it began, in proportion to its share of
// the time the period still has left. A full day mid-period gets remaining /
// days left; a short day (the period starting or ending mid-day) gets its
// fraction, and the period's last day gets all of what remains. Unspent
// budget carries forward because tomorrow divides whatever is left.
//
// Derived rather than stored: the inputs are the period and the spend before
// the day began, neither of which moves during the day, so the figure is
// fixed for the day without a table to keep in step (an edit to the period
// itself does change it, which is the point of editing it).
//
// Of each day, interactiveSharePercent is kept for the operator's own
// sessions; agents get the rest, released evenly over the day plus a burst
// so the first task of the morning doesn't wait for the clock.
//
// The reserve is only the operator's until the period's last reserveReleaseHours.
// From then on whatever of the day budget the operator hasn't spent is also
// the agents' (share = max(normal share, day budget - interactive spent)); the
// extra is released evenly from the start of that window to the end of the
// day's window (the period's end, or midnight if that comes first), on top of
// the normal allowance. The day total still caps agents plus interactive, so
// the operator's own spend always keeps counting.

const DAY_MS = 86_400_000;

// The UTC instant of local midnight starting the given calendar date in
// `timeZone`. Two passes of the zone's offset: the first uses the offset of
// the evening before, the second corrects it when the offset changed during
// the night. In a zone whose clocks spring forward at midnight there is no
// local midnight; the second pass then lands on the day before, and the
// first pass's instant (the moment of the change) is when the day begins.
function zonedMidnight(year: number, month: number, day: number, timeZone: string): Date {
  const wall = Date.UTC(year, month - 1, day);
  const first = wall - zoneOffsetMs(new Date(wall), timeZone);
  const second = wall - zoneOffsetMs(new Date(first), timeZone);
  return new Date(zonedParts(new Date(second), timeZone).day === day ? second : first);
}

function zoneOffsetMs(at: Date, timeZone: string): number {
  const p = zonedParts(at, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at.getTime() / 1000) * 1000;
}

function zonedParts(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((x) => x.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

// The local calendar day containing `now`: [midnight, next midnight).
export function localDayBounds(now: Date, timeZone: string): { startsAt: Date; endsAt: Date } {
  const { year, month, day } = zonedParts(now, timeZone);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return {
    startsAt: zonedMidnight(year, month, day, timeZone),
    endsAt: zonedMidnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timeZone),
  };
}

// The local calendar date containing `now`, as YYYY-MM-DD.
export function localDateKey(now: Date, timeZone: string): string {
  const { year, month, day } = zonedParts(now, timeZone);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// Today's budgeting window: the local day clipped to the period. Spend before
// `startsAt` (within the period) is what decides today's budget.
export function dayWindow(day: { startsAt: Date; endsAt: Date }, period: { startsAt: Date; endsAt: Date }): { startsAt: Date; endsAt: Date } {
  return {
    startsAt: new Date(Math.max(day.startsAt.getTime(), period.startsAt.getTime())),
    endsAt: new Date(Math.min(day.endsAt.getTime(), period.endsAt.getTime())),
  };
}

export interface DayPace {
  // Today's window (see dayWindow).
  startsAt: Date;
  endsAt: Date;
  dayBudgetUsd: number;
  // The agents' whole share today, including any released reserve.
  agentShareUsd: number;
  burstUsd: number;
  // The part of agentShareUsd that is the operator's unspent reserve, released
  // from releaseStartsAt on; 0 outside the release window.
  reserveReleasedUsd: number;
  // When the period's last reserveReleaseHours begin; null when it is off.
  releaseStartsAt: Date | null;
  agentAllowanceNowUsd: number;
  agentSpentUsd: number;
  interactiveReserveUsd: number;
  interactiveSpentUsd: number;
  // What is left of the whole period right now (0 once it is spent), how far
  // past the budget the spend is, and when the period ends. Today's budget is
  // fixed at the start of the day, so it can still be above 0 on the day the
  // period runs out.
  periodRemainingUsd: number;
  periodOverUsd: number;
  periodEndsAt: Date;
}

export function computeDayPace(input: {
  now: Date;
  window: { startsAt: Date; endsAt: Date };
  periodEndsAt: Date;
  periodBudgetUsd: number;
  // Period spend before window.startsAt.
  spentBeforeDayUsd: number;
  // Today's spend, since window.startsAt.
  agentSpentUsd: number;
  interactiveSpentUsd: number;
  interactiveSharePercent: number;
  burstPercent: number;
  reserveReleaseHours: number;
}): DayPace {
  const { now, window, periodEndsAt, periodBudgetUsd, spentBeforeDayUsd, agentSpentUsd, interactiveSpentUsd } = input;
  const start = window.startsAt.getTime();
  const dayMs = Math.max(0, window.endsAt.getTime() - start);
  const periodLeftMs = periodEndsAt.getTime() - start;
  const periodSpentUsd = spentBeforeDayUsd + agentSpentUsd + interactiveSpentUsd;
  const remainingAtStart = Math.max(0, periodBudgetUsd - spentBeforeDayUsd);
  const dayBudgetUsd = periodLeftMs > 0 ? remainingAtStart * Math.min(1, dayMs / periodLeftMs) : 0;
  const baseShareUsd = dayBudgetUsd * (1 - input.interactiveSharePercent / 100);
  const releaseStartsAt = input.reserveReleaseHours > 0 ? new Date(periodEndsAt.getTime() - input.reserveReleaseHours * 3_600_000) : null;
  const releasing = releaseStartsAt !== null && now.getTime() >= releaseStartsAt.getTime() && now.getTime() < window.endsAt.getTime();
  const reserveReleasedUsd = releasing ? Math.max(0, dayBudgetUsd - interactiveSpentUsd - baseShareUsd) : 0;
  const agentShareUsd = baseShareUsd + reserveReleasedUsd;
  const burstUsd = dayBudgetUsd * (input.burstPercent / 100);
  const pace: DayPace = {
    startsAt: window.startsAt,
    endsAt: window.endsAt,
    dayBudgetUsd,
    agentShareUsd,
    burstUsd,
    reserveReleasedUsd,
    releaseStartsAt,
    agentAllowanceNowUsd: 0,
    agentSpentUsd,
    interactiveReserveUsd: dayBudgetUsd - baseShareUsd,
    interactiveSpentUsd,
    periodRemainingUsd: Math.max(0, periodBudgetUsd - periodSpentUsd),
    periodOverUsd: Math.max(0, periodSpentUsd - periodBudgetUsd),
    periodEndsAt,
  };
  pace.agentAllowanceNowUsd = agentAllowanceAt(pace, now);
  return pace;
}

type AllowanceInput = Pick<DayPace, "startsAt" | "endsAt" | "agentShareUsd" | "burstUsd" | "reserveReleasedUsd" | "releaseStartsAt">;

// How far through its release window the day is: 0 before it, 1 at the end.
function releaseFraction(pace: Pick<DayPace, "endsAt" | "releaseStartsAt">, at: Date): number {
  if (!pace.releaseStartsAt) return 0;
  const releaseMs = pace.endsAt.getTime() - pace.releaseStartsAt.getTime();
  if (releaseMs <= 0) return 1;
  return Math.min(1, Math.max(0, (at.getTime() - pace.releaseStartsAt.getTime()) / releaseMs));
}

// What agents may have spent by `at`: their normal share released evenly over
// the day, plus the burst, plus the released reserve spread evenly over the
// release window, never more than the share itself.
export function agentAllowanceAt(pace: AllowanceInput, at: Date): number {
  const dayMs = pace.endsAt.getTime() - pace.startsAt.getTime();
  const elapsed = dayMs > 0 ? Math.min(1, Math.max(0, (at.getTime() - pace.startsAt.getTime()) / dayMs)) : 1;
  const baseShareUsd = pace.agentShareUsd - pace.reserveReleasedUsd;
  return Math.min(pace.agentShareUsd, baseShareUsd * elapsed + pace.burstUsd + pace.reserveReleasedUsd * releaseFraction(pace, at));
}

// Whether today's budget lets an agent run costing `costUsd` start now, and
// if not, why and until when. Null means go ahead. `costUsd` is the cheapest
// candidate's estimate, so the wait is for the first moment anything fits.
export function dayPaceRefusal(pace: DayPace, costUsd: number, now: Date): { reason: string; waitUntil: string } | null {
  const totalSpent = pace.agentSpentUsd + pace.interactiveSpentUsd;
  const tomorrow = pace.endsAt.toISOString();
  if (totalSpent >= pace.dayBudgetUsd) {
    return {
      reason: `today's budget is spent ($${totalSpent.toFixed(2)} of $${pace.dayBudgetUsd.toFixed(2)}, agents and interactive) - waiting until tomorrow`,
      waitUntil: tomorrow,
    };
  }
  // A release window that opens later today lifts the share then, so a wait
  // that rests on the share ends there to be asked again, not at midnight.
  const releaseOpensAt =
    pace.releaseStartsAt && pace.releaseStartsAt.getTime() > now.getTime() && pace.releaseStartsAt.getTime() < pace.endsAt.getTime()
      ? pace.releaseStartsAt.toISOString()
      : null;
  const shareWait = (at: string): string => (releaseOpensAt && releaseOpensAt < at ? releaseOpensAt : at);
  const allowanceLeft = pace.agentAllowanceNowUsd - pace.agentSpentUsd;
  if (pace.agentSpentUsd < pace.agentAllowanceNowUsd && costUsd <= Math.min(allowanceLeft, pace.dayBudgetUsd - totalSpent)) return null;
  if (costUsd > pace.dayBudgetUsd - totalSpent) {
    return {
      reason: `today's budget has $${(pace.dayBudgetUsd - totalSpent).toFixed(2)} left, less than the next task's ~$${costUsd.toFixed(2)} - waiting until tomorrow`,
      waitUntil: tomorrow,
    };
  }
  if (costUsd > pace.agentShareUsd) {
    // Only a day with more budget fits it: one that inherits today's
    // underspend, or the period's last day, which gets all that is left.
    return {
      reason: `the next task (~$${costUsd.toFixed(2)}) is bigger than the agents' whole share today ($${pace.agentShareUsd.toFixed(2)}) - waiting for a day with more budget`,
      waitUntil: shareWait(tomorrow),
    };
  }
  const target = pace.agentSpentUsd + costUsd;
  if (target > pace.agentShareUsd) {
    return {
      reason: `agents have used $${pace.agentSpentUsd.toFixed(2)} of today's $${pace.agentShareUsd.toFixed(2)} share - waiting until tomorrow`,
      waitUntil: shareWait(tomorrow),
    };
  }
  // Solve agentAllowanceAt(t) = target for t. Both ramps are linear from `now`
  // on (a release only exists once its window has begun), so step from the
  // uncapped allowance now by the combined slope.
  const dayMs = pace.endsAt.getTime() - pace.startsAt.getTime();
  const baseShareUsd = pace.agentShareUsd - pace.reserveReleasedUsd;
  const releaseMs = pace.releaseStartsAt ? pace.endsAt.getTime() - pace.releaseStartsAt.getTime() : 0;
  const slopePerMs = (dayMs > 0 ? baseShareUsd / dayMs : 0) + (pace.reserveReleasedUsd > 0 && releaseMs > 0 ? pace.reserveReleasedUsd / releaseMs : 0);
  const elapsedNow = dayMs > 0 ? Math.min(1, Math.max(0, (now.getTime() - pace.startsAt.getTime()) / dayMs)) : 1;
  const uncappedNow = baseShareUsd * elapsedNow + pace.burstUsd + pace.reserveReleasedUsd * releaseFraction(pace, now);
  const waitMs = slopePerMs > 0 ? (target - uncappedNow) / slopePerMs : dayMs;
  const at = new Date(Math.max(now.getTime(), Math.ceil(now.getTime() + waitMs)));
  return {
    reason: `agent pace: $${pace.agentSpentUsd.toFixed(2)} of $${pace.agentAllowanceNowUsd.toFixed(2)} allowed so far today - waiting until the next ~$${costUsd.toFixed(2)} task fits`,
    waitUntil: shareWait(at.toISOString()),
  };
}

// A project's cap on today's budget: dailySharePercent of the day budget,
// against its agent runs plus the interactive sessions attributed to it.
export interface ProjectDayShare {
  projectId: number;
  name: string;
  spentUsd: number;
  shareUsd: number;
}

// The share of every project that has one, from today's budget and the
// day's spend per project (daySpendByProject).
export function computeProjectShares(
  today: Pick<DayPace, "dayBudgetUsd">,
  projectRows: readonly { id: number; name: string; dailySharePercent: number | null }[],
  spentByProject: ReadonlyMap<number | null, number>,
): Map<number, ProjectDayShare> {
  const shares = new Map<number, ProjectDayShare>();
  for (const p of projectRows) {
    if (p.dailySharePercent === null) continue;
    shares.set(p.id, {
      projectId: p.id,
      name: p.name,
      spentUsd: spentByProject.get(p.id) ?? 0,
      shareUsd: (today.dayBudgetUsd * p.dailySharePercent) / 100,
    });
  }
  return shares;
}

export function projectShareSpent(share: ProjectDayShare | undefined): boolean {
  return share !== undefined && share.spentUsd >= share.shareUsd;
}

export function projectShareReason(names: readonly string[]): string {
  return `${names.join(", ")} daily share spent, runs tomorrow`;
}

// What agents may still start against today: the allowance not yet used,
// and never more than is left of the whole day budget.
function todayHeadroomUsd(today: DayPace | null): number {
  if (!today) return Number.POSITIVE_INFINITY;
  const total = today.agentSpentUsd + today.interactiveSpentUsd;
  return Math.max(0, Math.min(today.agentAllowanceNowUsd - today.agentSpentUsd, today.dayBudgetUsd - total));
}

export interface StartableResult {
  tasks: PlannedTask[];
  // Set when the right move is to wait rather than to start anything: the
  // session cap is spent but its window hasn't expired yet. Callers (foreman)
  // should sleep until this rather than re-polling into the same refusal.
  waitUntil: string | null;
  reason: string | null;
}

// What may start at this exact moment. This is the real gate - the rest of
// the plan is a forecast, but this is the answer foreman acts on.
//
// Applies, in order: the period budget, the open session window's remaining
// $, each project's daily share, today's budget and agent pace, and the
// concurrency limits (global and this seat's own).
export function startableNow(input: {
  ranked: readonly RunnableTask[];
  running: readonly { taskId: number }[];
  estimate: (task: RunnableTask) => { costUsd: number; basis: EstimateBasis };
  sessionRemainingUsd: number;
  sessionResetsAt: Date | null;
  // true when the window is closed because Claude itself said so
  // (a reported session limit), rather than because the configured $ cap was
  // spent. Only affects the refusal string, but that string is the main
  // diagnostic surface for "why is the dispatcher asleep?" - and "budget is
  // spent" is actively misleading when nothing was spent at all.
  sessionLimitReported?: boolean;
  periodRemainingUsd: number;
  periodConfigured: boolean;
  concurrency: number;
  // the asking license's own limit and how much of it that license
  // is already using. Both caps apply: the global one stops the system running
  // too many paid agents at once whoever owns them, the seat one stops one
  // seat taking the whole allowance. Defaults keep a caller that doesn't know
  // about seats behaving exactly as it did (seat limit = global limit, none of
  // it used).
  seatConcurrency?: number;
  seatRunning?: number;
  // the operator's explicit "run it anyway". Skips the *budget*
  // gates (period, session window, project share, today's budget and pace) only. Concurrency is never
  // bypassable: it stops the system running more paid agents at once than
  // the operator allowed, whereas overspending is a decision the operator is
  // entitled to make. A task with budgetApproved gets the same treatment on
  // its own, except past a 5h limit Claude itself reported: that one is
  // real, and a run would only fail against it.
  override?: boolean;
  // Today's budget and agent pace (computeDayPace); omitted or null, no day
  // gate applies (no period, or a caller that predates it).
  today?: DayPace | null;
  // Projects with a daily share, by id (computeProjectShares). Applies only
  // alongside `today`, whose end is when a spent share frees up.
  projectShares?: ReadonlyMap<number, ProjectDayShare>;
  now?: Date;
}): StartableResult {
  const {
    ranked,
    running,
    estimate,
    sessionRemainingUsd,
    sessionResetsAt,
    sessionLimitReported = false,
    periodRemainingUsd,
    periodConfigured,
    concurrency,
    seatConcurrency = concurrency,
    seatRunning = 0,
    override = false,
    today = null,
    projectShares,
    now = new Date(),
  } = input;

  // When a budget gate refuses, budget-approved tasks still go ahead; the
  // refusal stands only when none is queued.
  const approved = ranked.filter((t) => t.budgetApproved);
  let candidates = ranked;
  const budgetRefusal = (refusal: StartableResult): StartableResult | null => {
    if (approved.length === 0) return refusal;
    candidates = approved;
    return null;
  };

  if (!periodConfigured && !override) {
    const refused = budgetRefusal({ tasks: [], waitUntil: null, reason: "no budget period covers right now - set one to plan or run anything" });
    if (refused) return refused;
  }
  if (periodRemainingUsd <= 0 && !override) {
    const refused = budgetRefusal({ tasks: [], waitUntil: null, reason: "period budget is exhausted - raise it or wait for the next period" });
    if (refused) return refused;
  }
  // Before the concurrency check: a spent window is the fact that matters
  // even when the seat is also full. Checked after, a seat whose only slot is
  // held by the run that hit the limit read "concurrency limit reached" and
  // the plan never showed the wait.
  if (sessionRemainingUsd <= 0 && !override) {
    const refusal: StartableResult = {
      tasks: [],
      waitUntil: sessionResetsAt ? sessionResetsAt.toISOString() : null,
      reason: sessionLimitReported
        ? "Claude reported the 5h session limit - waiting for the window it named to reset"
        : "session window budget is spent - waiting for the window to expire",
    };
    if (sessionLimitReported) return refusal;
    const refused = budgetRefusal(refusal);
    if (refused) return refused;
  }
  // A project whose share of today is spent drops out until tomorrow; the
  // rest of the queue carries on. Budget-approved tasks are exempt.
  if (today && projectShares && !override && candidates.length > 0) {
    const held = candidates.filter((t) => !t.budgetApproved && projectShareSpent(projectShares.get(t.projectId)));
    if (held.length > 0) {
      candidates = candidates.filter((t) => !held.includes(t));
      if (candidates.length === 0) {
        const names = [...new Set(held.map((t) => projectShares.get(t.projectId)!.name))];
        return { tasks: [], waitUntil: today.endsAt.toISOString(), reason: projectShareReason(names) };
      }
    }
  }
  // Same footing as the session window: a day gate's wait is the fact that
  // matters even when the seat is also full.
  if (today && !override && candidates.length > 0) {
    const cheapest = Math.min(...candidates.map((t) => estimate(t).costUsd));
    const refusal = dayPaceRefusal(today, cheapest, now);
    if (refusal) {
      const refused = budgetRefusal({ tasks: [], ...refusal });
      if (refused) return refused;
    }
  }
  const globalFree = concurrency - running.length;
  const seatFree = seatConcurrency - seatRunning;
  const slotsFree = Math.min(globalFree, seatFree);
  if (slotsFree <= 0) {
    // Name the limit that actually bit. "concurrency limit reached" while the
    // global count plainly has room reads as a bug, and the two have very
    // different remedies - raise this seat's limit vs. raise the global one.
    // When both are full, say so: raising only one of them would look like it
    // did nothing.
    const reason =
      seatFree <= 0 && globalFree <= 0
        ? `concurrency limit (${concurrency}) reached, and this license's own limit (${seatConcurrency}) too`
        : seatFree <= 0
          ? `this license's concurrency limit (${seatConcurrency}) reached`
          : `concurrency limit (${concurrency}) reached`;
    return { tasks: [], waitUntil: null, reason };
  }

  const taken: PlannedTask[] = [];
  // With an override there is no budget ceiling to pack against - the
  // operator has said to run it regardless of what it costs.
  let budget = override ? Number.POSITIVE_INFINITY : Math.min(sessionRemainingUsd, periodRemainingUsd, todayHeadroomUsd(today));

  // Why each candidate was passed over, so the refusal can name the actual
  // obstacle. These strings are the main diagnostic surface for a system that
  // is otherwise opaque - they land in foreman's dispatch log and in `work
  // plan status`.
  let sawTooExpensive = false;

  for (const task of candidates) {
    if (taken.length >= slotsFree) break;
    const { costUsd, basis } = estimate(task);
    if (costUsd > budget && !task.budgetApproved) {
      sawTooExpensive = true;
      continue;
    }

    taken.push({
      taskId: task.id,
      title: task.title,
      projectId: task.projectId,
      priority: task.priority,
      estimatedCostUsd: costUsd,
      estimateBasis: basis,
      running: false,
    });
    if (!task.budgetApproved) budget -= costUsd;
  }

  if (taken.length === 0) {
    // Separate messages: an empty ranked list means there is simply nothing
    // eligible to run (usually everything queued is behind a dependency),
    // which is a very different situation from having candidates that don't
    // fit. This string ends up in foreman's dispatch log, so the distinction
    // is worth keeping.
    const reason =
      candidates.length === 0
        ? "nothing runnable in the queue"
        : sawTooExpensive
          ? "no runnable task fits the remaining budget"
          : "nothing startable right now";
    return { tasks: [], waitUntil: null, reason };
  }
  return { tasks: taken, waitUntil: null, reason: null };
}

// Why each queued, agent-eligible task isn't starting right now, for the Plan
// screen. Each one is put to the gate on its own: what refuses it alone is
// its own obstacle; one the gate would take alone is merely behind
// higher-ranked work for the free slots or budget.
export function waitingReasons(input: {
  queued: readonly RunnableTask[];
  blocked: ReadonlySet<number>;
  startable: StartableResult;
  estimate: (task: RunnableTask) => { costUsd: number; basis: EstimateBasis };
  gate: (task: RunnableTask) => StartableResult;
}): WaitingTask[] {
  const starting = new Set(input.startable.tasks.map((t) => t.taskId));
  const waiting: WaitingTask[] = [];
  for (const task of input.queued) {
    if (starting.has(task.id)) continue;
    let reason: string;
    let waitUntil: string | null = null;
    if (input.blocked.has(task.id)) reason = "waiting on an unfinished dependency";
    else {
      const alone = input.gate(task);
      if (alone.tasks.length) reason = "behind higher-ranked work";
      else {
        reason = alone.reason ?? "nothing startable right now";
        waitUntil = alone.waitUntil;
      }
    }
    waiting.push({
      taskId: task.id,
      title: task.title,
      projectId: task.projectId,
      priority: task.priority,
      estimatedCostUsd: input.estimate(task).costUsd,
      reason,
      waitUntil,
    });
  }
  return waiting;
}

// ---------------------------------------------------------------------------
// DB glue
// ---------------------------------------------------------------------------

export interface BudgetPeriod {
  id: number;
  startsAt: string;
  endsAt: string;
  budgetUsd: number;
  note: string | null;
  licenseId: number;
  createdAt: string;
}

function rowToPeriod(row: typeof budgetPeriods.$inferSelect): BudgetPeriod {
  return {
    id: row.id,
    startsAt: toIso(row.startsAt),
    endsAt: toIso(row.endsAt),
    budgetUsd: Number(row.budgetUsd),
    note: row.note,
    licenseId: row.licenseId,
    createdAt: toIso(row.createdAt),
  };
}

function toIso(value: unknown): string {
  return (value as Date)?.toISOString?.() ?? String(value);
}

// licenseId is an optional filter (an operator overview may want every
// license's periods at once); the planner itself always passes one - see
// getCurrentBudgetPeriod.
export async function listBudgetPeriods(limit = 20, licenseId?: number): Promise<BudgetPeriod[]> {
  const rows = await db
    .select()
    .from(budgetPeriods)
    .where(licenseId !== undefined ? eq(budgetPeriods.licenseId, licenseId) : undefined)
    .orderBy(desc(budgetPeriods.startsAt))
    .limit(limit);
  return rows.map(rowToPeriod);
}

// The period containing `now`, scoped to one license - budgets are fully
// separate per license (schema.ts's budgetPeriods note), not a shared pool.
// Periods aren't required to be contiguous, so a null here just means no
// budget was set for this license for this stretch - the planner reports
// that as unconfigured rather than assuming a number.
//
// when nothing covers `now` and the license repeats weekly, the
// missing week is inserted here (recurrence.ts), so every reader of the
// current period gets the rollover without a timer.
export async function getCurrentBudgetPeriod(licenseId: number, now = new Date()): Promise<BudgetPeriod | null> {
  const covering = async () => {
    const [row] = await db
      .select()
      .from(budgetPeriods)
      .where(and(eq(budgetPeriods.licenseId, licenseId), lt(budgetPeriods.startsAt, now), gte(budgetPeriods.endsAt, now)))
      .orderBy(desc(budgetPeriods.startsAt))
      .limit(1);
    return row ? rowToPeriod(row) : null;
  };
  const found = await covering();
  if (found) return found;
  // A concurrent caller may have inserted it instead of us, so re-read rather
  // than relying on the return value.
  return (await ensureRecurringPeriod(dbRecurrenceStore, licenseId, now)) ? covering() : null;
}

// The recurrence anchor: the license's latest period's end.
export async function latestBudgetPeriodEnd(licenseId: number): Promise<Date | null> {
  const [row] = await db
    .select({ endsAt: budgetPeriods.endsAt })
    .from(budgetPeriods)
    .where(eq(budgetPeriods.licenseId, licenseId))
    .orderBy(desc(budgetPeriods.endsAt))
    .limit(1);
  return row ? row.endsAt : null;
}

export async function createBudgetPeriod(
  budgetUsd: number,
  endsAt: Date,
  licenseId: number,
  startsAt?: Date,
  note?: string,
): Promise<BudgetPeriod> {
  const [row] = await db
    .insert(budgetPeriods)
    .values({ budgetUsd: String(budgetUsd), endsAt, licenseId, startsAt, note })
    .returning();
  return rowToPeriod(row);
}

export async function updateBudgetPeriod(
  id: number,
  patch: { budgetUsd?: number; endsAt?: Date; startsAt?: Date; note?: string | null },
): Promise<BudgetPeriod | null> {
  const values: Record<string, unknown> = {};
  if (patch.budgetUsd !== undefined) values.budgetUsd = String(patch.budgetUsd);
  if (patch.endsAt !== undefined) values.endsAt = patch.endsAt;
  if (patch.startsAt !== undefined) values.startsAt = patch.startsAt;
  if (patch.note !== undefined) values.note = patch.note;
  if (Object.keys(values).length === 0) {
    const [row] = await db.select().from(budgetPeriods).where(eq(budgetPeriods.id, id));
    return row ? rowToPeriod(row) : null;
  }
  const [row] = await db.update(budgetPeriods).set(values).where(eq(budgetPeriods.id, id)).returning();
  return row ? rowToPeriod(row) : null;
}

// Append-only - see schema.ts's usageEvents note. Called from the handoff and
// chat-usage routes rather than replacing what either already writes.
// licenseId is required (schema.ts's note on why it's denormalized here at
// write time rather than joined through agents.licenseId later) - callers
// resolve it from the spending agent, falling back to the default license
// (licenses.ts's getDefaultLicenseId) when there is no agent to resolve one
// from.
//
// Returns the new row's id, or null when nothing was written (no spend).
export async function recordUsageEvent(input: {
  costUsd: number;
  source: UsageSource;
  licenseId: number;
  taskId?: number | null;
  chatThreadId?: number | null;
  handoffId?: number | null;
  sessionId?: string | null;
  occurredAt?: Date;
}): Promise<number | null> {
  if (!Number.isFinite(input.costUsd) || input.costUsd <= 0) return null;
  const [row] = await db
    .insert(usageEvents)
    .values({
      costUsd: String(input.costUsd),
      source: input.source,
      licenseId: input.licenseId,
      taskId: input.taskId ?? null,
      chatThreadId: input.chatThreadId ?? null,
      handoffId: input.handoffId ?? null,
      sessionId: input.sessionId ?? null,
      occurredAt: input.occurredAt,
    })
    .returning({ id: usageEvents.id });
  return row?.id ?? null;
}

async function sumUsageBetween(start: Date, end: Date, licenseId: number): Promise<number> {
  const [row] = await sql<{ total: string | null }[]>`
    select coalesce(sum(cost_usd::numeric), 0) as total
    from usage_events
    where occurred_at >= ${start.toISOString()} and occurred_at <= ${end.toISOString()}
      and license_id = ${licenseId}
  `;
  return Number(row?.total ?? 0);
}

// The spend that decides today's budget and pace, in one pass: the period's
// spend before today's window began, and today's split into agent runs
// (handoffs) and the operator's own sessions (interactive, and chat threads,
// which are the operator talking to Claude through pinboard).
async function dayUsage(periodStart: Date, window: { startsAt: Date }, now: Date, licenseId: number) {
  const [row] = await sql<{ before: string | null; agent: string | null; interactive: string | null }[]>`
    select
      coalesce(sum(cost_usd::numeric) filter (where occurred_at < ${window.startsAt.toISOString()}), 0) as before,
      coalesce(sum(cost_usd::numeric) filter (where occurred_at >= ${window.startsAt.toISOString()} and source = 'handoff'), 0) as agent,
      coalesce(sum(cost_usd::numeric) filter (where occurred_at >= ${window.startsAt.toISOString()} and source <> 'handoff'), 0) as interactive
    from usage_events
    where occurred_at >= ${periodStart.toISOString()} and occurred_at <= ${now.toISOString()}
      and license_id = ${licenseId}
  `;
  return { spentBeforeDayUsd: Number(row?.before ?? 0), agentSpentUsd: Number(row?.agent ?? 0), interactiveSpentUsd: Number(row?.interactive ?? 0) };
}

export interface ProjectBudgetRow {
  id: number;
  slug: string;
  name: string;
  localPath: string | null;
  archived: boolean;
  budgetPriority: number;
  dailySharePercent: number | null;
}

// Today's budget and pace, and each project's share of it; both null without
// a period. Also returns the projects it read, which the ranking and
// GET /budget/today need too.
export async function loadToday(
  licenseId: number,
  now: Date,
  settings: Pick<PlannerSettings, "interactiveSharePercent" | "burstPercent" | "reserveReleaseHours">,
  period: BudgetPeriod | null,
): Promise<{
  today: DayPace | null;
  projectShares: Map<number, ProjectDayShare>;
  spentByProject: Map<number | null, number>;
  projects: ProjectBudgetRow[];
}> {
  const projectRows: Promise<ProjectBudgetRow[]> = db
    .select({
      id: projects.id,
      slug: projects.slug,
      name: projects.name,
      localPath: projects.localPath,
      archived: projects.archived,
      budgetPriority: projects.budgetPriority,
      dailySharePercent: projects.dailySharePercent,
    })
    .from(projects);
  if (!period) return { today: null, projectShares: new Map(), spentByProject: new Map(), projects: await projectRows };
  const periodStart = new Date(period.startsAt);
  const periodEnd = new Date(period.endsAt);
  const window = dayWindow(localDayBounds(now, config.governor.dayTimeZone), { startsAt: periodStart, endsAt: periodEnd });
  const [rows, dayUsed, spentByProject] = await Promise.all([
    projectRows,
    dayUsage(periodStart, window, now, licenseId),
    daySpendByProject(window.startsAt, now, licenseId),
  ]);
  const today = computeDayPace({
    now,
    window,
    periodEndsAt: periodEnd,
    periodBudgetUsd: period.budgetUsd,
    ...dayUsed,
    interactiveSharePercent: settings.interactiveSharePercent,
    burstPercent: settings.burstPercent,
    reserveReleaseHours: settings.reserveReleaseHours,
  });
  return { today, projectShares: computeProjectShares(today, rows, spentByProject), spentByProject, projects: rows };
}

async function recentCostEvents(since: Date, licenseId: number): Promise<CostEvent[]> {
  const rows = await db
    .select({ occurredAt: usageEvents.occurredAt, costUsd: usageEvents.costUsd })
    .from(usageEvents)
    .where(and(gte(usageEvents.occurredAt, since), eq(usageEvents.licenseId, licenseId)));
  return rows.map((r) => ({ occurredAt: r.occurredAt as unknown as Date, costUsd: Number(r.costUsd) }));
}

// the most recent session-limit report for this license whose
// reset has not yet passed, or null. Only the newest matters - an older
// report either names the same boundary or a boundary already behind us,
// and either way the newest one is what Claude said last.
//
// Returning null once the reset has passed is deliberate: the report's whole
// job is to say "not before T", so after T it carries no information and the
// derived windows take over again.
//
// `ignoreBefore` is the license's manual session reset: a report made before
// it is one the operator has explicitly said is stale.
export async function liveSessionLimitReset(licenseId: number, now: Date, ignoreBefore: Date | null = null): Promise<Date | null> {
  const [row] = await db
    .select({ resetsAt: sessionLimitReports.resetsAt })
    .from(sessionLimitReports)
    .where(
      and(
        eq(sessionLimitReports.licenseId, licenseId),
        gte(sessionLimitReports.resetsAt, now),
        ignoreBefore ? gt(sessionLimitReports.reportedAt, ignoreBefore) : undefined,
      ),
    )
    .orderBy(desc(sessionLimitReports.reportedAt))
    .limit(1);
  return row ? (row.resetsAt as unknown as Date) : null;
}

export interface PlanResult {
  generatedAt: string;
  period: {
    configured: boolean;
    id: number | null;
    startsAt: string | null;
    endsAt: string | null;
    budgetUsd: number;
    spentUsd: number;
    remainingUsd: number;
    hoursRemaining: number;
    // this seat's weekly recurrence, so the PWA can show "repeats
    // weekly, next reset <date>". See recurrence.ts's describeRecurrence.
    recurrence: { enabled: boolean; budgetUsd: number | null; nextEndsAt: string | null };
  };
  sessionWindow: {
    openStartsAt: string | null;
    endsAt: string | null;
    capUsd: number;
    spentUsd: number;
    remainingUsd: number;
    exhausted: boolean;
  };
  pace: Pace;
  binding: BindingConstraint;
  slots: PlanSlotResult[];
  load: PlanLoad;
  costModel: {
    globalMeanUsd: number | null;
    usdPerEffortPoint: number | null;
    effortLine: { interceptUsd: number; slopeUsd: number } | null;
    // Per-effort-level mean cost, for levels with enough samples to be used.
    effortMeans: Array<{ effort: number; meanUsd: number }>;
    meanDurationMs: number | null;
    sampleCount: number;
    useEffortScaling: boolean;
  };
  settings: PlannerSettings;
  // both caps, reported separately because they have different
  // remedies when one of them is what's holding work back - `seat` is this
  // license's own limit (its override, else the global default), `seatRunning`
  // how much of it this license is already using.
  concurrency: { global: number; seat: number; seatRunning: number };
  startable: StartableResult;
  // Today's budget and agent pace (computeDayPace); null without a period.
  today: {
    startsAt: string;
    endsAt: string;
    timeZone: string;
    dayBudgetUsd: number;
    agentShareUsd: number;
    // The part of the share that is the operator's unspent reserve, released to
    // agents in the period's last reserveReleaseHours (0 outside it), and when
    // that window starts (null when the release is off).
    reserveReleasedUsd: number;
    releaseStartsAt: string | null;
    agentAllowanceNowUsd: number;
    agentSpentUsd: number;
    interactiveReserveUsd: number;
    interactiveSpentUsd: number;
    // What is left of the whole period, how far over it the spend is, and when
    // it ends; at 0 remaining the card says the week is spent.
    periodRemainingUsd: number;
    periodOverUsd: number;
    periodEndsAt: string;
    // When agents may next start as far as today's budget goes; null when
    // it isn't what holds them back.
    nextFreeAt: string | null;
    // Every project with a daily share, by name.
    projectShares: Array<ProjectDayShare & { shareSpent: boolean }>;
  } | null;
  // Every queued task that is not starting right now, with why.
  waiting: WaitingTask[];
}

export interface WaitingTask {
  taskId: number;
  title: string;
  projectId: number;
  priority: number;
  estimatedCostUsd: number;
  reason: string;
  waitUntil: string | null;
}

async function loadPlannerInputs(licenseId: number, now: Date) {
  const [settings, licenseSettings, period, license] = await Promise.all([
    getPlannerSettings(),
    getLicenseSettings(licenseId),
    getCurrentBudgetPeriod(licenseId, now),
    getLicense(licenseId),
  ]);

  // The operator's manual session reset: spend before it no longer counts
  // toward the session window (the period budget still counts all of it).
  const lookbackStart = new Date(now.getTime() - SESSION_LOOKBACK_MS);
  const sessionResetAt = license?.sessionResetAt ? new Date(license.sessionResetAt) : null;
  const sessionSince = sessionResetAt && sessionResetAt > lookbackStart ? sessionResetAt : lookbackStart;

  const periodStart = period ? new Date(period.startsAt) : now;
  const periodEnd = period ? new Date(period.endsAt) : now;

  const [spentUsd, day, events, reportedResetAt, blocked, queuedRows, executingActors, historyRows, approvedRows] = await Promise.all([
    period ? sumUsageBetween(periodStart, now, licenseId) : Promise.resolve(0),
    loadToday(licenseId, now, settings, period),
    recentCostEvents(sessionSince, licenseId),
    liveSessionLimitReset(licenseId, now, sessionResetAt),
    blockedTaskIds(),
    // a queued `root-access` task is only runnable while its root
    // grant is live. One whose grant expired (or was revoked) while it sat
    // in the queue waits for the operator to grant it again.
    db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.status, "queued"),
          dsql`(not exists (
            select 1 from task_labels tl join labels l on l.id = tl.label_id
            where tl.task_id = ${tasks.id} and l.name = ${ROOT_LABEL}
          ) or (${tasks.rootGrantExpiresAt} > now() and cardinality(${tasks.rootGrantCtids}) > 0))`,
        ),
      ),
    // a task's latest claim tells us whether a *human* or an agent
    // holds it. The distinction matters: a human working a task by hand does
    // not consume an agent concurrency slot - that limit exists to stop the
    // system spawning too many paid agents at once. Same join
    // getExecutingSnapshot uses, for the same reason: `tasks` carries no
    // "current actor" column.
    sql<{ id: number; actor_type: string | null; actor_name: string | null; agent_run: boolean }[]>`
      select t.id, ev.actor_type, ev.actor_name,
        (ev.actor_type = 'agent' and t.executor_mode != 'human'
          and t.lease_expires_at is not null and t.lease_expires_at > now()) as agent_run
      from tasks t
      left join lateral (
        select actor_type, actor_name from task_events
        where task_id = t.id and event_type = 'claim'
        order by created_at desc limit 1
      ) ev on true
      where t.status = 'in_progress'
    `,
    sql<{ project_id: number; estimated_effort: number | null; cost_usd: string; duration_ms: number | null }[]>`
      select t.project_id, t.estimated_effort, h.cost_usd, h.duration_ms
      from handoffs h
      join tasks t on t.id = h.task_id
      where h.cost_usd is not null
    `,
    sql<{ task_id: number }[]>`
      select tl.task_id from task_labels tl join labels l on l.id = tl.label_id
      where l.name = ${BUDGET_APPROVED_LABEL}
    `,
  ]);
  const approvedIds = new Set(approvedRows.map((r) => r.task_id));
  const budgetPriorities = new Map(day.projects.map((p) => [p.id, p.budgetPriority]));

  const toRunnable = (row: typeof tasks.$inferSelect): RunnableTask => ({
    id: row.id,
    projectId: row.projectId,
    title: row.title,
    status: row.status,
    priority: row.priority,
    executorMode: row.executorMode,
    taskType: row.taskType,
    autonomyLevel: row.autonomyLevel,
    estimatedEffort: row.estimatedEffort,
    createdAt: toIso(row.createdAt),
    budgetApproved: approvedIds.has(row.id),
    budgetPriority: budgetPriorities.get(row.projectId) ?? DEFAULT_BUDGET_PRIORITY,
  });

  // in_progress covers a person working a task by hand, a status set by hand
  // with no claim at all, and an agent claim whose lease lapsed (a crashed
  // run); only a live agent lease is a run holding a slot, the same rule as
  // governor.ts's getExecutingSnapshot.
  const humanHeldIds = new Set(executingActors.filter((r) => !r.agent_run).map((r) => r.id));
  const executingRows = await db.select().from(tasks).where(eq(tasks.status, "in_progress"));

  // which seat each running task is held by, so a per-license
  // concurrency limit can be counted against the right one. `tasks` has no
  // actor column, so it goes the same way governor.ts's getExecutingSnapshot
  // resolves it: latest claim event -> agent name -> that agent's license.
  const agentRows = await db.select({ name: agents.name, licenseId: agents.licenseId }).from(agents);
  const licenseByAgentName = new Map(agentRows.map((a) => [a.name, a.licenseId]));
  const executingLicenseIds = new Map<number, number | null>(
    executingActors.map((r) => [r.id, r.actor_name ? (licenseByAgentName.get(r.actor_name) ?? null) : null]),
  );

  return {
    settings,
    licenseSettings,
    license,
    period,
    today: day.today,
    projectShares: day.projectShares,
    periodStart,
    periodEnd,
    spentUsd,
    events,
    reportedResetAt,
    blocked,
    humanHeldIds,
    executingLicenseIds,
    queued: queuedRows.map(toRunnable),
    executing: executingRows.map(toRunnable),
    history: historyRows.map((h) => ({
      projectId: h.project_id,
      estimatedEffort: h.estimated_effort,
      costUsd: Number(h.cost_usd),
      durationMs: h.duration_ms,
    })),
  };
}

export async function getPlan(licenseId: number, now = new Date(), override = false): Promise<PlanResult> {
  const inputs = await loadPlannerInputs(licenseId, now);
  // Read after loadPlannerInputs, so a rollover it just did is the anchor.
  const latestPeriodEnd = await latestBudgetPeriodEnd(licenseId);
  const { settings, licenseSettings, license, period, today, projectShares, periodEnd, spentUsd, events, reportedResetAt, blocked, humanHeldIds, executingLicenseIds, queued, executing, history } = inputs;
  // Agent-held runs only - see loadPlannerInputs on why a human-held task is
  // kept out of the concurrency count but still blocks its repo.
  const agentExecuting = executing.filter((t) => !humanHeldIds.has(t.id));
  // this seat's own limit, and what it is already using of it. The
  // forecast below plans against whichever of the two caps is tighter, since
  // this plan only ever describes what *this* seat can do.
  const seatConcurrency = licenseSettings.concurrencyLimit;
  const seatRunning = agentExecuting.filter((t) => executingLicenseIds.get(t.id) === licenseId).length;
  const planningConcurrency = Math.min(settings.concurrencyGlobal, seatConcurrency);

  const budgetUsd = period?.budgetUsd ?? 0;
  const remainingUsd = Math.max(0, budgetUsd - spentUsd);
  // This license's own effective settings for the fields it can override -
  // see licenses.ts's getLicenseSettings. `concurrencyGlobal` keeps its
  // literal meaning here (the cross-seat cap); the seat's own limit is
  // reported separately as `concurrency.seat` rather than shadowing it, so a
  // reader can't mistake one for the other. defaultTaskCostUsd stays global -
  // it feeds the cost model, which is not a per-seat thing.
  const effectiveSettings: PlannerSettings = { ...settings, sessionBudgetUsd: licenseSettings.sessionBudgetUsd };

  const model: CostModel = buildCostModel(history, {
    defaultTaskCostUsd: settings.defaultTaskCostUsd,
    useEffortScaling: settings.useEffortScaling,
  });
  const estimate = (task: RunnableTask) => estimateTaskCost(task, model);

  const windows = deriveSessionWindows(events);
  const sessionState: SessionWindowState = sessionWindowState(windows, effectiveSettings.sessionBudgetUsd, now, reportedResetAt);

  const ranked = rankRunnableTasks(queued, blocked);
  // Agent-eligible but for the dependency gate - i.e. what would be runnable
  // the moment whatever it waits on finishes.
  const blockedCount = rankRunnableTasks(queued, new Set()).length - ranked.length;
  const queueCostUsd = ranked.reduce((sum, t) => sum + estimate(t).costUsd, 0);

  const horizonEnd = period ? periodEnd : new Date(now.getTime() + SESSION_WINDOW_MS);
  const slots = planSlots(sessionState, now, horizonEnd);
  const pace = computePace(remainingUsd, queueCostUsd, slots.length, effectiveSettings.sessionBudgetUsd);

  // the timeline forecasts *this seat's* work, so only this seat's
  // running tasks occupy its slots - counting another seat's runs against a
  // cap this seat can't spend anyway understated its free capacity. The other
  // seats' runs still bind through startableNow's global check below, which is
  // the gate that actually decides, and through the repo-conflict rule.
  const runningPlanned: PlannedTask[] = agentExecuting
    .filter((t) => executingLicenseIds.get(t.id) === licenseId)
    .map((t) => ({
      taskId: t.id,
      title: t.title,
      projectId: t.projectId,
      priority: t.priority,
      estimatedCostUsd: estimate(t).costUsd,
      estimateBasis: estimate(t).basis,
      running: true,
    }));

  const packed = packPlan({
    slots,
    ranked,
    running: runningPlanned,
    estimate,
    pace,
    sessionCapUsd: effectiveSettings.sessionBudgetUsd,
    remainingBudgetUsd: remainingUsd,
    concurrency: planningConcurrency,
    meanDurationMs: model.meanDurationMs,
  });

  const plannedTotal = packed.slots.reduce((sum, s) => sum + s.plannedUsd, 0);
  const load: PlanLoad = {
    queueCostUsd,
    remainingBudgetUsd: remainingUsd,
    coverage: remainingUsd > 0 ? queueCostUsd / remainingUsd : 0,
    verdict: period ? loadVerdict(queueCostUsd, remainingUsd) : "unknown",
    unspendableUsd: Math.max(0, remainingUsd - plannedTotal),
    idleSlots: packed.slots.filter((s) => s.tasks.length === 0).length,
    runnableTaskCount: ranked.length,
    deferredTaskCount: packed.deferred.length,
    blockedTaskCount: blockedCount,
  };

  const gateInput = {
    running: agentExecuting.map((t) => ({ taskId: t.id })),
    estimate,
    sessionRemainingUsd: sessionState.remainingUsd,
    sessionResetsAt: sessionState.resetsAt,
    sessionLimitReported: reportedResetAt !== null,
    periodRemainingUsd: remainingUsd,
    periodConfigured: period !== null,
    concurrency: settings.concurrencyGlobal,
    seatConcurrency,
    seatRunning,
    override,
    today,
    projectShares,
    now,
  };
  const startable = startableNow({ ...gateInput, ranked });
  const waiting = waitingReasons({
    queued: rankRunnableTasks(queued, new Set()),
    blocked,
    startable,
    estimate,
    gate: (task) => startableNow({ ...gateInput, ranked: [task] }),
  });

  return {
    generatedAt: now.toISOString(),
    period: {
      configured: period !== null,
      id: period?.id ?? null,
      startsAt: period?.startsAt ?? null,
      endsAt: period?.endsAt ?? null,
      budgetUsd,
      spentUsd,
      remainingUsd,
      hoursRemaining: period ? Math.max(0, (periodEnd.getTime() - now.getTime()) / 3_600_000) : 0,
      recurrence: describeRecurrence(
        { enabled: license?.recurrenceEnabled ?? false, budgetUsd: license?.recurrenceBudgetUsd ?? null },
        latestPeriodEnd,
      ),
    },
    sessionWindow: {
      openStartsAt: sessionState.open ? sessionState.open.startsAt.toISOString() : null,
      endsAt: sessionState.resetsAt ? sessionState.resetsAt.toISOString() : null,
      capUsd: sessionState.capUsd,
      spentUsd: sessionState.open?.spentUsd ?? 0,
      remainingUsd: sessionState.remainingUsd,
      exhausted: sessionState.exhausted,
    },
    pace,
    binding: packed.binding,
    slots: packed.slots,
    load,
    costModel: {
      globalMeanUsd: model.globalMeanUsd,
      usdPerEffortPoint: model.usdPerEffortPoint,
      effortLine: model.effortLine,
      effortMeans: [...model.effortBucketMeanUsd].sort(([a], [b]) => a - b).map(([effort, meanUsd]) => ({ effort, meanUsd })),
      meanDurationMs: model.meanDurationMs,
      sampleCount: model.sampleCount,
      useEffortScaling: model.useEffortScaling,
    },
    settings: effectiveSettings,
    concurrency: { global: settings.concurrencyGlobal, seat: seatConcurrency, seatRunning },
    startable,
    today: today && {
      startsAt: today.startsAt.toISOString(),
      endsAt: today.endsAt.toISOString(),
      timeZone: config.governor.dayTimeZone,
      dayBudgetUsd: today.dayBudgetUsd,
      agentShareUsd: today.agentShareUsd,
      reserveReleasedUsd: today.reserveReleasedUsd,
      releaseStartsAt: today.releaseStartsAt?.toISOString() ?? null,
      agentAllowanceNowUsd: today.agentAllowanceNowUsd,
      agentSpentUsd: today.agentSpentUsd,
      interactiveReserveUsd: today.interactiveReserveUsd,
      interactiveSpentUsd: today.interactiveSpentUsd,
      periodRemainingUsd: today.periodRemainingUsd,
      periodOverUsd: today.periodOverUsd,
      periodEndsAt: today.periodEndsAt.toISOString(),
      nextFreeAt: dayPaceRefusal(today, ranked.length ? Math.min(...ranked.map((t) => estimate(t).costUsd)) : 0, now)?.waitUntil ?? null,
      projectShares: [...projectShares.values()]
        .map((share) => ({ ...share, shareSpent: projectShareSpent(share) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    },
    waiting,
  };
}

// The dispatcher-facing slice: just "what may I start right now", without the
// forecast. Kept as its own function so foreman's poll stays cheap - it runs
// every 60s and has no use for the slot breakdown.
export async function getPlanNext(licenseId: number, now = new Date(), override = false): Promise<
  StartableResult & {
    periodConfigured: boolean;
    periodRemainingUsd: number;
    sessionRemainingUsd: number;
    // `concurrency` is this seat's own limit; `concurrencyGlobal`
    // the cross-seat cap. foreman needs both - it counts its own in-flight
    // runs per seat and in total, and either cap can be the binding one.
    concurrency: number;
    concurrencyGlobal: number;
    seatRunning: number;
  }
> {
  const plan = await getPlan(licenseId, now, override);
  return {
    ...plan.startable,
    periodConfigured: plan.period.configured,
    periodRemainingUsd: plan.period.remainingUsd,
    sessionRemainingUsd: plan.sessionWindow.remainingUsd,
    concurrency: plan.concurrency.seat,
    concurrencyGlobal: plan.concurrency.global,
    seatRunning: plan.concurrency.seatRunning,
  };
}

// "may *this specific* task start right now?" - the gate foreman's
// `work task run <id>` path needs, as opposed to `/plan/next`'s "pick me
// something". Same rules, same code: the task becomes the sole candidate and
// startableNow decides, so the direct path and the dispatcher can't drift into
// disagreeing about what's allowed.
//
// A task already in `in_progress` (a resumed attempt) is evaluated as itself
// rather than being counted as its own competitor - otherwise a retry would
// always trip the conflict rule against its own repo.
export interface PlanGateResult {
  ok: boolean;
  reason: string | null;
  waitUntil: string | null;
  // the `--max-budget-usd` this run may spend, derived from the
  // task's own cost estimate and effort (see cost-model.ts's runBudgetForTask).
  // foreman used to hardcode $2 for every task regardless of size, which
  // meant a task genuinely needing more could never finish no matter how
  // many attempts it was given - each attempt got a fresh $2 and died at the
  // same wall. Returned on every gate response, including a refusal, so the
  // caller never has to guess at a fallback.
  budgetUsd: number;
}

export async function getPlanGate(taskId: number, licenseId: number, now = new Date(), override = false): Promise<PlanGateResult> {
  const inputs = await loadPlannerInputs(licenseId, now);
  const { settings, licenseSettings, period, today, projectShares, spentUsd, events, reportedResetAt, blocked, humanHeldIds, executingLicenseIds, queued, executing, history } = inputs;

  const model = buildCostModel(history, { defaultTaskCostUsd: settings.defaultTaskCostUsd, useEffortScaling: settings.useEffortScaling });

  const candidate = [...queued, ...executing].find((t) => t.id === taskId);
  if (!candidate) {
    return {
      ok: false,
      reason: `task ${taskId} is not queued or in_progress`,
      waitUntil: null,
      budgetUsd: RUN_BUDGET_FLOOR_USD,
    };
  }

  // computed before any refusal branch so every response carries
  // it. A caller that ignores `ok` and reads only `budgetUsd` still gets a
  // sane number rather than undefined.
  const budgetUsd = runBudgetForTask(estimateTaskCost(candidate, model).costUsd, candidate.estimatedEffort);

  // An override relaxes the dependency gate here, but only here. Before #140
  // the direct `work task run <id>` path never checked dependencies at all, so
  // an operator could always force-run a task whose blocker didn't really
  // matter; routing that path through the plan would have quietly removed that
  // escape hatch. `/plan/next` deliberately does not get the same treatment -
  // it feeds an unattended loop with no human judgement behind it, and a
  // dispatcher that ignores dependencies is just a dispatcher that runs work
  // out of order.
  const eligible = rankRunnableTasks([candidate], override ? new Set<number>() : blocked);
  if (eligible.length === 0) {
    return {
      ok: false,
      reason:
        candidate.taskType === "story"
          ? `task ${taskId} is a story, which groups tasks and never runs itself`
          : blocked.has(taskId)
            ? `task ${taskId} is waiting on an unfinished dependency`
            : `task ${taskId} is not agent-runnable (executorMode/autonomyLevel)`,
      waitUntil: null,
      budgetUsd,
    };
  }

  const sessionState = sessionWindowState(deriveSessionWindows(events), licenseSettings.sessionBudgetUsd, now, reportedResetAt);
  const others = executing.filter((t) => t.id !== taskId);
  // the same two caps the dispatcher path applies - a task this
  // gate lets through must not then be refused by the claim-time per-license
  // check in governor.ts.
  const seatRunning = others.filter((t) => !humanHeldIds.has(t.id) && executingLicenseIds.get(t.id) === licenseId).length;

  const result = startableNow({
    ranked: eligible,
    running: others.filter((t) => !humanHeldIds.has(t.id)).map((t) => ({ taskId: t.id })),
    estimate: (task: RunnableTask) => estimateTaskCost(task, model),
    sessionRemainingUsd: sessionState.remainingUsd,
    sessionResetsAt: sessionState.resetsAt,
    sessionLimitReported: reportedResetAt !== null,
    periodRemainingUsd: period ? Math.max(0, period.budgetUsd - spentUsd) : 0,
    periodConfigured: period !== null,
    concurrency: settings.concurrencyGlobal,
    seatConcurrency: licenseSettings.concurrencyLimit,
    seatRunning,
    override,
    today,
    projectShares,
    now,
  });

  return {
    ok: result.tasks.some((t) => t.taskId === taskId),
    reason: result.tasks.length ? null : result.reason,
    waitUntil: result.waitUntil,
    budgetUsd,
  };
}

