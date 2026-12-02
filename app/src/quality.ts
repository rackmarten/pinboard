import { and, eq, gte, inArray, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { db } from "./db/client.js";
import { handoffs, taskEvents, tasks } from "./db/schema.js";
import { localDay, statusAfter, weekStart, type JournalStatusEvent } from "./activity.js";
import { canonicalStatus } from "./task-model.js";

// One quality number per project and week, so a config or workflow change
// can be judged by data instead of impressions. Both figures come from rows
// that already exist (the journal and handoffs), nothing new is recorded:
//
// - send-back rate: moves into `rework` that week, from any status (a
//   reviewer's reject, a failed pipeline, a pull-out), over the distinct
//   tasks that reached `review` or `done` that week.
// - runs per finished task: handoffs that week over the distinct tasks that
//   reached `done` that week.
//
// Weeks are ISO weeks (Monday 00:00, server-local, like the waiting figures
// in activity.ts). A ratio with nothing under it is null, not 0 or Infinity.
// Stories are left out: they finish on their own when their children do and
// never run, so they would only dilute both ratios.

export interface QualityEvent extends JournalStatusEvent {
  projectId: number;
}

export interface QualityHandoff {
  taskId: number;
  projectId: number;
  at: Date;
}

export interface QualityInputs {
  events: QualityEvent[];
  handoffs: QualityHandoff[];
}

export interface QualityRow {
  week: string; // ISO week, e.g. 2026-W49
  weekStart: string; // YYYY-MM-DD, its Monday
  projectId: number | null; // null: every project together
  sentBack: number;
  reachedReviewOrDone: number;
  sendBackRate: number | null;
  handoffs: number;
  done: number;
  runsPerDone: number | null;
}

// ISO 8601 week label of the week starting on `monday`: the year and week
// its Thursday falls in.
export function isoWeek(monday: Date): string {
  const thursday = new Date(Date.UTC(monday.getFullYear(), monday.getMonth(), monday.getDate() + 3));
  const dayOfYear = (thursday.getTime() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / 86_400_000;
  const week = Math.floor(dayOfYear / 7) + 1;
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator ? Math.round((numerator / denominator) * 1000) / 1000 : null;
}

interface Bucket {
  sentBack: number;
  reachedReviewOrDone: Set<number>;
  handoffs: number;
  done: Set<number>;
}

function emptyBucket(): Bucket {
  return { sentBack: 0, reachedReviewOrDone: new Set(), handoffs: 0, done: new Set() };
}

function row(week: Date, projectId: number | null, b: Bucket): QualityRow {
  return {
    week: isoWeek(week),
    weekStart: localDay(week),
    projectId,
    sentBack: b.sentBack,
    reachedReviewOrDone: b.reachedReviewOrDone.size,
    sendBackRate: ratio(b.sentBack, b.reachedReviewOrDone.size),
    handoffs: b.handoffs,
    done: b.done.size,
    runsPerDone: ratio(b.handoffs, b.done.size),
  };
}

// The last `weeks` weeks, oldest first, the current one included. Every week
// has an all-projects row (projectId null), even an empty one; a project
// only has a row in a week where something of its happened.
export function weeklyQuality(inputs: QualityInputs, now: Date, weeks: number): QualityRow[] {
  const starts: Date[] = [];
  const current = weekStart(now);
  for (let i = weeks - 1; i >= 0; i--) {
    const d = new Date(current);
    d.setDate(d.getDate() - 7 * i);
    starts.push(d);
  }
  const index = (at: Date): number => {
    for (let i = starts.length - 1; i >= 0; i--) if (at >= starts[i]) return i;
    return -1;
  };

  const perWeek = starts.map(() => ({ total: emptyBucket(), projects: new Map<number, Bucket>() }));
  const buckets = (at: Date, projectId: number): Bucket[] => {
    const i = index(at);
    if (i < 0) return [];
    const week = perWeek[i];
    let project = week.projects.get(projectId);
    if (!project) week.projects.set(projectId, (project = emptyBucket()));
    return [week.total, project];
  };

  for (const e of inputs.events) {
    if (e.eventType === "created") continue;
    const to = statusAfter(e);
    if (to === "rework") {
      const from = e.payload?.from;
      if (typeof from === "string" && canonicalStatus(from) === "rework") continue;
      for (const b of buckets(e.at, e.projectId)) b.sentBack++;
    } else if (to === "review" || to === "done") {
      for (const b of buckets(e.at, e.projectId)) {
        b.reachedReviewOrDone.add(e.taskId);
        if (to === "done") b.done.add(e.taskId);
      }
    }
  }
  for (const h of inputs.handoffs) for (const b of buckets(h.at, h.projectId)) b.handoffs++;

  return starts.flatMap((start, i) => [
    row(start, null, perWeek[i].total),
    ...[...perWeek[i].projects.entries()].sort(([a], [b]) => a - b).map(([projectId, b]) => row(start, projectId, b)),
  ]);
}

// --- storage -----------------------------------------------------------------

// Every journal event statusAfter reads a move from, but `created`: a task
// created straight into rework or done was never sent back or finished by a
// run.
const MOVE_EVENT_TYPES = ["status", "pipeline", "claim", "complete", "reject"];

export type QualityLoader = (since: Date) => Promise<QualityInputs>;

export const dbQualityInputs: QualityLoader = async (since) => {
  const [events, runs] = await Promise.all([
    db
      .select({
        taskId: taskEvents.taskId,
        projectId: tasks.projectId,
        at: taskEvents.createdAt,
        eventType: taskEvents.eventType,
        payload: taskEvents.payload,
      })
      .from(taskEvents)
      .innerJoin(tasks, eq(tasks.id, taskEvents.taskId))
      .where(and(inArray(taskEvents.eventType, MOVE_EVENT_TYPES), gte(taskEvents.createdAt, since), ne(tasks.taskType, "story"))),
    db
      .select({ taskId: handoffs.taskId, projectId: tasks.projectId, at: handoffs.createdAt })
      .from(handoffs)
      .innerJoin(tasks, eq(tasks.id, handoffs.taskId))
      .where(and(gte(handoffs.createdAt, since), ne(tasks.taskType, "story"))),
  ]);
  return {
    events: events.map((e) => ({ ...e, taskId: e.taskId as number, payload: e.payload as Record<string, unknown> | null })),
    handoffs: runs,
  };
};

// --- routes ------------------------------------------------------------------

const MAX_WEEKS = 52;

export async function registerQualityRoutes(app: FastifyInstance, load: QualityLoader = dbQualityInputs): Promise<void> {
  // The Usage view's quality card: GET /usage/quality?weeks=8.
  app.get("/usage/quality", async (req) => {
    const n = Number(((req.query ?? {}) as { weeks?: string }).weeks);
    const weeks = Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_WEEKS) : 8;
    const now = new Date();
    const since = weekStart(now);
    since.setDate(since.getDate() - 7 * (weeks - 1));
    return weeklyQuality(await load(since), now, weeks);
  });
}
