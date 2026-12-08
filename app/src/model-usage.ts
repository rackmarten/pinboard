import { and, eq, gte, inArray, ne, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { db } from "./db/client.js";
import { agents, handoffs, taskEvents, tasks } from "./db/schema.js";
import { statusAfter, type JournalStatusEvent } from "./my-time.js";
import { canonicalStatus } from "./task-model.js";

// Per-model cost and quality of agent runs, so Sonnet and Opus can be
// compared in one call (foreman's `work usage models`):
//
// - runs, total and mean cost: handoffs since the cutoff, grouped by the
//   model the run recorded. A handoff from before the model was recorded
//   falls back to its agent's configured model, else counts as "unrecorded".
// - send-back share: of the distinct tasks a model ran, those that moved into
//   `rework` (a reviewer's reject, a failed pipeline, a no-commit run) while
//   that model's run was their latest one, over all of them.
//
// Stories are left out, as in quality.ts: they never run.

export const UNRECORDED_MODEL = "unrecorded";

export interface ModelRun {
  taskId: number;
  model: string | null;
  costUsd: string | null;
  at: Date;
}

export interface ModelUsageInputs {
  runs: ModelRun[];
  events: JournalStatusEvent[];
}

export interface ModelUsageRow {
  model: string;
  runs: number;
  totalCostUsd: number;
  meanCostUsd: number;
  tasks: number;
  sentBackTasks: number;
  sendBackShare: number | null;
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

export function modelUsage(inputs: ModelUsageInputs): ModelUsageRow[] {
  const byModel = new Map<string, { runs: number; cost: number; tasks: Set<number>; sentBack: Set<number> }>();
  const bucket = (model: string) => {
    let b = byModel.get(model);
    if (!b) byModel.set(model, (b = { runs: 0, cost: 0, tasks: new Set(), sentBack: new Set() }));
    return b;
  };

  const runsByTask = new Map<number, ModelRun[]>();
  for (const run of inputs.runs) {
    const b = bucket(run.model ?? UNRECORDED_MODEL);
    b.runs++;
    b.cost += Number(run.costUsd ?? 0) || 0;
    b.tasks.add(run.taskId);
    const list = runsByTask.get(run.taskId) ?? [];
    list.push(run);
    runsByTask.set(run.taskId, list);
  }

  for (const e of inputs.events) {
    if (statusAfter(e) !== "rework") continue;
    const from = e.payload?.from;
    if (typeof from === "string" && canonicalStatus(from) === "rework") continue;
    let latest: ModelRun | undefined;
    for (const run of runsByTask.get(e.taskId) ?? []) {
      if (run.at <= e.at && (!latest || run.at > latest.at)) latest = run;
    }
    if (latest) bucket(latest.model ?? UNRECORDED_MODEL).sentBack.add(e.taskId);
  }

  return [...byModel.entries()]
    .map(([model, b]) => ({
      model,
      runs: b.runs,
      totalCostUsd: round(b.cost, 4),
      meanCostUsd: b.runs ? round(b.cost / b.runs, 4) : 0,
      tasks: b.tasks.size,
      sentBackTasks: b.sentBack.size,
      sendBackShare: b.tasks.size ? round(b.sentBack.size / b.tasks.size, 3) : null,
    }))
    .sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));
}

// --- storage -----------------------------------------------------------------

// Every journal event statusAfter can read a move into rework from.
const MOVE_EVENT_TYPES = ["status", "pipeline", "reject"];

export type ModelUsageLoader = (since: Date) => Promise<ModelUsageInputs>;

export const dbModelUsageInputs: ModelUsageLoader = async (since) => {
  const [runs, events] = await Promise.all([
    db
      .select({
        taskId: handoffs.taskId,
        model: sql<string | null>`coalesce(${handoffs.model}, ${agents.model})`,
        costUsd: handoffs.costUsd,
        at: handoffs.createdAt,
      })
      .from(handoffs)
      .innerJoin(tasks, eq(tasks.id, handoffs.taskId))
      .leftJoin(agents, eq(agents.id, handoffs.agentId))
      .where(and(gte(handoffs.createdAt, since), ne(tasks.taskType, "story"))),
    db
      .select({ taskId: taskEvents.taskId, at: taskEvents.createdAt, eventType: taskEvents.eventType, payload: taskEvents.payload })
      .from(taskEvents)
      .innerJoin(tasks, eq(tasks.id, taskEvents.taskId))
      .where(and(inArray(taskEvents.eventType, MOVE_EVENT_TYPES), gte(taskEvents.createdAt, since), ne(tasks.taskType, "story"))),
  ]);
  return {
    runs,
    events: events.map((e) => ({ ...e, taskId: e.taskId as number, payload: e.payload as Record<string, unknown> | null })),
  };
};

// --- routes ------------------------------------------------------------------

const DEFAULT_DAYS = 28;

export async function registerModelUsageRoutes(app: FastifyInstance, load: ModelUsageLoader = dbModelUsageInputs): Promise<void> {
  // GET /usage/models?since=YYYY-MM-DD, default the last 28 days.
  app.get("/usage/models", async (req, reply) => {
    const raw = ((req.query ?? {}) as { since?: string }).since;
    let since: Date;
    if (raw === undefined || raw === "") {
      since = new Date(Date.now() - DEFAULT_DAYS * 86_400_000);
    } else {
      since = new Date(raw);
      if (Number.isNaN(since.getTime())) return reply.code(400).send({ error: `since must be a date, got '${raw}'` });
    }
    return { since: since.toISOString(), models: modelUsage(await load(since)) };
  });
}
