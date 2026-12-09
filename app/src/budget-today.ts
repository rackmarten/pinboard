// GET /budget/today: one answer a Claude Code session-start hook can print,
// today's budget in a sentence plus, when the session's project has spent its
// daily share, a sentence about that until the operator acknowledges it for
// the day (POST /budget/ack). The wording is pure so it can be tested without
// a database.
import { and, eq } from "drizzle-orm";
import { config } from "./config.js";
import { db } from "./db/client.js";
import { projectBudgetAcks, projects, sessionProjects } from "./db/schema.js";
import { getCurrentBudgetPeriod, loadToday, localDateKey, projectShareSpent, type DayPace } from "./plan.js";
import { projectForCwd } from "./session-projects.js";
import { getPlannerSettings } from "./settings.js";

export interface BudgetTodayProject {
  id: number;
  slug: string;
  name: string;
  spentUsd: number;
  // Null when the project has no daily share (or no period covers today).
  shareUsd: number | null;
  shareSpent: boolean;
  acknowledged: boolean;
}

export interface BudgetToday {
  line: string;
  project: BudgetTodayProject | null;
}

const usd = (value: number) => `$${value.toFixed(2)}`;

export function todayLine(today: Pick<DayPace, "dayBudgetUsd" | "agentSpentUsd" | "interactiveSpentUsd" | "interactiveReserveUsd"> | null): string {
  if (!today) return "Today: no budget period covers today.";
  const used = today.agentSpentUsd + today.interactiveSpentUsd;
  return `Today: ${usd(used)} of ${usd(today.dayBudgetUsd)} used (agents ${usd(today.agentSpentUsd)}, you ${usd(today.interactiveSpentUsd)} of ${usd(today.interactiveReserveUsd)} reserve).`;
}

export function projectShareSentence(project: Pick<BudgetTodayProject, "name" | "spentUsd" | "shareUsd">): string {
  return `${project.name} has used its daily share (${usd(project.spentUsd)} of ${usd(project.shareUsd ?? 0)}), its agent tasks wait until tomorrow.`;
}

export function budgetTodayLine(today: Parameters<typeof todayLine>[0], project: BudgetTodayProject | null): string {
  const line = todayLine(today);
  return project?.shareSpent && !project.acknowledged ? `${line} ${projectShareSentence(project)}` : line;
}

// 0-1000, whole numbers.
export function validateBudgetPriority(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1000) {
    throw new Error("budgetPriority must be an integer from 0 to 1000");
  }
  return value;
}

// 1-100, or null for no cap.
export function validateDailySharePercent(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > 100) {
    throw new Error("dailySharePercent must be a number from 1 to 100, or null");
  }
  return value;
}

// The session's project: its cwd when given and it matches one, else what an
// earlier POST /session-links resolved for the session id.
export async function getBudgetToday(input: { licenseId: number; sessionId?: string; cwd?: string; now?: Date }): Promise<BudgetToday> {
  const now = input.now ?? new Date();
  const [settings, period] = await Promise.all([getPlannerSettings(), getCurrentBudgetPeriod(input.licenseId, now)]);
  const day = await loadToday(input.licenseId, now, settings, period);

  let projectId = input.cwd ? projectForCwd(input.cwd, day.projects) : null;
  if (projectId === null && input.sessionId) {
    const [row] = await db
      .select({ projectId: sessionProjects.projectId })
      .from(sessionProjects)
      .where(eq(sessionProjects.sessionId, input.sessionId));
    projectId = row?.projectId ?? null;
  }
  const row = projectId === null ? undefined : day.projects.find((p) => p.id === projectId);
  if (!row) return { line: todayLine(day.today), project: null };

  const share = day.projectShares.get(row.id);
  const [ack] = await db
    .select({ projectId: projectBudgetAcks.projectId })
    .from(projectBudgetAcks)
    .where(and(eq(projectBudgetAcks.projectId, row.id), eq(projectBudgetAcks.day, localDateKey(now, config.governor.dayTimeZone))));
  const project: BudgetTodayProject = {
    id: row.id,
    slug: row.slug,
    name: row.name,
    spentUsd: day.spentByProject.get(row.id) ?? 0,
    shareUsd: share?.shareUsd ?? null,
    shareSpent: projectShareSpent(share),
    acknowledged: ack !== undefined,
  };
  return { line: budgetTodayLine(day.today, project), project };
}

// Records that the operator has seen the project's spent share today.
// Returns null for an unknown project.
export async function acknowledgeProjectBudget(projectId: number, now = new Date()): Promise<{ projectId: number; day: string } | null> {
  const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId));
  if (!project) return null;
  const day = localDateKey(now, config.governor.dayTimeZone);
  await db.insert(projectBudgetAcks).values({ projectId, day }).onConflictDoNothing();
  return { projectId, day };
}
