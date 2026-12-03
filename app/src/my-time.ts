import { and, eq, gte, inArray, isNotNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { config } from "./config.js";
import { db } from "./db/client.js";
import { taskAsks, taskEvents, tasks } from "./db/schema.js";
import { canonicalStatus } from "./task-model.js";

// The Usage view's "My time" tab: how long work waits on a person, derived
// from the journal and asks (nothing is recorded for it). How people use
// pinboard itself is server-kit's and ui-kit's usage tracking, reported on
// the central usage dashboard the tab links to (USAGE_DASHBOARD_URL).

// Server-local calendar day, YYYY-MM-DD.
export function localDay(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// --- waiting on a human ------------------------------------------------------

export interface JournalStatusEvent {
  taskId: number;
  at: Date;
  eventType: string;
  payload: Record<string, unknown> | null;
}

export interface Interval {
  taskId: number;
  start: Date;
  end: Date;
}

// The status a journal event leaves its task in, or null for an event that
// does not move it. Most moves carry `to`; claim/complete/reject predate that
// and imply theirs. An old status name in history reads as the one it became
// (awaiting_review counts as review).
export function statusAfter(e: JournalStatusEvent): string | null {
  const to = e.payload?.to;
  if ((e.eventType === "status" || e.eventType === "pipeline") && typeof to === "string") return canonicalStatus(to);
  if (e.eventType === "created" && typeof e.payload?.status === "string") return canonicalStatus(e.payload.status);
  if (e.eventType === "claim") return "in_progress";
  if (e.eventType === "complete") return "done";
  if (e.eventType === "reject") return "rework";
  return null;
}

// Closed stretches each task spent in `status`. A stretch that began before
// the first event we were given has no start and is skipped; one still open
// has no end and is skipped too (it has not finished waiting).
export function statusIntervals(events: JournalStatusEvent[], status: string): Interval[] {
  const sorted = [...events].sort((a, b) => a.at.getTime() - b.at.getTime());
  const entered = new Map<number, Date>();
  const out: Interval[] = [];
  for (const e of sorted) {
    const next = statusAfter(e);
    if (next === null) continue;
    const since = entered.get(e.taskId);
    if (next === status) {
      if (!since) entered.set(e.taskId, e.at);
    } else if (since) {
      out.push({ taskId: e.taskId, start: since, end: e.at });
      entered.delete(e.taskId);
    }
  }
  return out;
}

// Monday 00:00, server-local.
export function weekStart(d: Date): Date {
  const start = new Date(d);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return start;
}

export interface WaitStat {
  count: number;
  medianHours: number | null;
  meanHours: number | null;
  totalHours: number;
}

export interface WaitingWeek {
  weekStart: string; // YYYY-MM-DD, a Monday
  asks: WaitStat;
  review: WaitStat;
  defined: WaitStat;
  humanQueued: WaitStat;
}

export const WAIT_CATEGORIES = ["asks", "review", "defined", "humanQueued"] as const;
export type WaitCategory = (typeof WAIT_CATEGORIES)[number];

function hours(ms: number): number {
  return Math.round((ms / 3600_000) * 100) / 100;
}

export function waitStat(durationsMs: number[]): WaitStat {
  if (!durationsMs.length) return { count: 0, medianHours: null, meanHours: null, totalHours: 0 };
  const sorted = [...durationsMs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const total = sorted.reduce((s, n) => s + n, 0);
  return { count: sorted.length, medianHours: hours(median), meanHours: hours(total / sorted.length), totalHours: hours(total) };
}

// The last `weeks` weeks, oldest first, the current one included. A wait
// counts in the week it ended.
export function weeklyWaiting(intervals: Record<WaitCategory, Interval[]>, now: Date, weeks: number): WaitingWeek[] {
  const starts: Date[] = [];
  const current = weekStart(now);
  for (let i = weeks - 1; i >= 0; i--) {
    const d = new Date(current);
    d.setDate(d.getDate() - 7 * i);
    starts.push(d);
  }
  return starts.map((start, i) => {
    const end = starts[i + 1] ?? new Date(8.64e15);
    const stat = (list: Interval[]) =>
      waitStat(list.filter((iv) => iv.end >= start && iv.end < end).map((iv) => iv.end.getTime() - iv.start.getTime()));
    return {
      weekStart: localDay(start),
      asks: stat(intervals.asks),
      review: stat(intervals.review),
      defined: stat(intervals.defined),
      humanQueued: stat(intervals.humanQueued),
    };
  });
}

export interface WaitingInputs {
  questions: { taskId: number; createdAt: Date; answeredAt: Date }[];
  events: JournalStatusEvent[];
  executorModes: Map<number, string>;
}

// Which tasks each journal-derived figure is about: review is every task,
// `defined` only tasks an agent would run, `queued` only a person's own.
export function waitingIntervals(inputs: WaitingInputs): Record<WaitCategory, Interval[]> {
  const mode = (taskId: number) => inputs.executorModes.get(taskId) ?? "human";
  return {
    asks: inputs.questions.map((q) => ({ taskId: q.taskId, start: q.createdAt, end: q.answeredAt })),
    review: statusIntervals(inputs.events, "review"),
    defined: statusIntervals(
      inputs.events.filter((e) => mode(e.taskId) !== "human"),
      "defined",
    ),
    humanQueued: statusIntervals(
      inputs.events.filter((e) => mode(e.taskId) === "human"),
      "queued",
    ),
  };
}

// --- storage -----------------------------------------------------------------

export interface MyTimeStore {
  waitingInputs(since: Date): Promise<WaitingInputs>;
}

const STATUS_EVENT_TYPES = ["status", "pipeline", "created", "claim", "complete", "reject"];

export const dbMyTimeStore: MyTimeStore = {
  async waitingInputs(since) {
    const [questions, events] = await Promise.all([
      db
        .select({ taskId: taskAsks.taskId, createdAt: taskAsks.createdAt, answeredAt: taskAsks.answeredAt })
        .from(taskAsks)
        .where(and(eq(taskAsks.kind, "question"), isNotNull(taskAsks.answeredAt), gte(taskAsks.answeredAt, since))),
      db
        .select({ taskId: taskEvents.taskId, at: taskEvents.createdAt, eventType: taskEvents.eventType, payload: taskEvents.payload })
        .from(taskEvents)
        .where(and(isNotNull(taskEvents.taskId), inArray(taskEvents.eventType, STATUS_EVENT_TYPES), gte(taskEvents.createdAt, since))),
    ]);
    const taskIds = [...new Set(events.map((e) => e.taskId as number))];
    const modes = taskIds.length
      ? await db.select({ id: tasks.id, executorMode: tasks.executorMode }).from(tasks).where(inArray(tasks.id, taskIds))
      : [];
    return {
      questions: questions.map((q) => ({ taskId: q.taskId, createdAt: q.createdAt, answeredAt: q.answeredAt as Date })),
      events: events.map((e) => ({ taskId: e.taskId as number, at: e.at, eventType: e.eventType, payload: e.payload as Record<string, unknown> | null })),
      executorModes: new Map(modes.map((m) => [m.id, m.executorMode])),
    };
  },
};

// --- routes ------------------------------------------------------------------

const MAX_WEEKS = 52;
// A wait ending in the window may have started well before it.
const WAIT_LOOKBACK_DAYS = 30;

function boundedInt(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
}

export async function registerMyTimeRoutes(
  app: FastifyInstance,
  store: MyTimeStore = dbMyTimeStore,
  dashboardUrl: string = config.usage.dashboardUrl,
): Promise<void> {
  // The waiting-on-a-human figures are everyone's, not only the caller's.
  // `usageDashboardUrl` is null when none is configured.
  app.get("/usage/my-time", async (req) => {
    const q = (req.query ?? {}) as { weeks?: string };
    const weeks = boundedInt(q.weeks, 8, MAX_WEEKS);
    const now = new Date();
    const waitStart = weekStart(now);
    waitStart.setDate(waitStart.getDate() - 7 * (weeks - 1) - WAIT_LOOKBACK_DAYS);
    const inputs = await store.waitingInputs(waitStart);
    return {
      weeks,
      waiting: weeklyWaiting(waitingIntervals(inputs), now, weeks),
      usageDashboardUrl: dashboardUrl || null,
    };
  });
}
