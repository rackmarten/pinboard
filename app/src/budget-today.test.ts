import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import Fastify, { type FastifyInstance } from "fastify";
import postgres from "postgres";

// Project budget priority and daily share, GET /budget/today and POST
// /budget/ack. The database-backed tests need PINBOARD_TEST_DATABASE_URL, as
// in now.test.ts; without it only the pure and validation tests run.
const adminUrl = process.env.PINBOARD_TEST_DATABASE_URL;
const scratchDb = `pinboard_budget_today_${process.pid}`;
if (adminUrl) {
  const url = new URL(adminUrl);
  url.pathname = `/${scratchDb}`;
  process.env.DATABASE_URL = url.toString();
}

const { sql } = await import("./db/client.js");
const { registerRoutes } = await import("./routes.js");
const { budgetTodayLine, todayLine } = await import("./budget-today.js");

const app: FastifyInstance = Fastify();
await registerRoutes(app);
after(async () => {
  await app.close();
  await sql.end({ timeout: 0 });
});

const periodEndsAt = new Date("2026-12-12T00:00:00.000Z");
const day = {
  dayBudgetUsd: 20,
  agentSpentUsd: 6.5,
  interactiveSpentUsd: 3.25,
  interactiveReserveUsd: 8,
  periodRemainingUsd: 55,
  periodOverUsd: 0,
  periodEndsAt,
};
const spentDay = { dayBudgetUsd: 0, agentSpentUsd: 10.89, interactiveSpentUsd: 5.86, interactiveReserveUsd: 0, periodRemainingUsd: 0, periodOverUsd: 5.86, periodEndsAt };
const project = { id: 1, slug: "mygame", name: "MyGame", spentUsd: 2.5, shareUsd: 2, shareSpent: true, acknowledged: false };

test("todayLine is one sentence with the day's figures", () => {
  assert.equal(todayLine(day), "Today: $9.75 of $20.00 used (agents $6.50, you $3.25 of $8.00 reserve).");
});

test("todayLine says the week is spent, with the overshoot and the reset in the local zone, instead of a $0.00 day", () => {
  assert.equal(
    todayLine(spentDay, "Europe/Bratislava"),
    "This week's budget is spent ($5.86 over), until Sat 01:00. Agents run only budget-approved tasks; you can keep working.",
  );
  assert.equal(todayLine(spentDay, "UTC"), "This week's budget is spent ($5.86 over), until Sat 00:00. Agents run only budget-approved tasks; you can keep working.");
  assert.equal(
    todayLine({ ...spentDay, periodOverUsd: 0 }, "UTC"),
    "This week's budget is spent, until Sat 00:00. Agents run only budget-approved tasks; you can keep working.",
  );
});

test("todayLine says so when no period is set", () => {
  assert.equal(todayLine(null), "No budget period is set. Agents run only budget-approved tasks; you can keep working.");
});

test("a spent week replaces the project sentence too", () => {
  assert.equal(budgetTodayLine(spentDay, { ...project, shareSpent: false }), todayLine(spentDay));
});

test("the project sentence follows only while the share is spent and not acknowledged", () => {
  assert.equal(
    budgetTodayLine(day, project),
    "Today: $9.75 of $20.00 used (agents $6.50, you $3.25 of $8.00 reserve). MyGame has used its daily share ($2.50 of $2.00), its agent tasks wait until tomorrow.",
  );
  assert.equal(budgetTodayLine(day, { ...project, acknowledged: true }), todayLine(day));
  assert.equal(budgetTodayLine(day, { ...project, shareSpent: false }), todayLine(day));
  assert.equal(budgetTodayLine(day, null), todayLine(day));
});

for (const [name, payload] of [
  ["a budget priority over 1000", { budgetPriority: 1001 }],
  ["a negative budget priority", { budgetPriority: -1 }],
  ["a fractional budget priority", { budgetPriority: 1.5 }],
  ["a null budget priority", { budgetPriority: null }],
  ["a daily share of 0", { dailySharePercent: 0 }],
  ["a daily share over 100", { dailySharePercent: 100.5 }],
  ["a string daily share", { dailySharePercent: "10" }],
] as const) {
  test(`PATCH /projects/:id rejects ${name} with 400`, async () => {
    const res = await app.inject({ method: "PATCH", url: "/projects/1", payload });
    assert.equal(res.statusCode, 400, res.body);
  });
}

for (const [name, payload] of [
  ["a missing projectId", {}],
  ["a fractional projectId", { projectId: 1.5 }],
  ["a zero projectId", { projectId: 0 }],
] as const) {
  test(`POST /budget/ack rejects ${name} with 400`, async () => {
    const res = await app.inject({ method: "POST", url: "/budget/ack", payload });
    assert.equal(res.statusCode, 400, res.body);
  });
}

describe("against a real database", { skip: adminUrl ? false : "PINBOARD_TEST_DATABASE_URL unset" }, () => {
  let admin: ReturnType<typeof postgres>;
  let licenseId: number;
  let mygame: number;
  let other: number;
  let dayBudgetUsd: number;

  const createProject = async (payload: Record<string, unknown>) => {
    const res = await app.inject({ method: "POST", url: "/projects", payload });
    assert.equal(res.statusCode, 201, res.body);
    return res.json().id as number;
  };
  const patchProject = async (id: number, payload: Record<string, unknown>) => {
    const res = await app.inject({ method: "PATCH", url: `/projects/${id}`, payload });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const interactive = async (sessionId: string, costUsd: number) => {
    const res = await app.inject({ method: "POST", url: "/usage", payload: { costUsd, source: "interactive", linuxUser: "todaytester", sessionId } });
    assert.equal(res.statusCode, 201, res.body);
  };
  const budgetToday = async (query: string) => {
    const res = await app.inject({ url: `/budget/today?licenseId=${licenseId}&${query}` });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const queue = async (projectId: number, title: string, priority = 0) => {
    // Inserted directly: queuing through the API wants a ready task.
    const [row] = await sql<{ id: number }[]>`
      INSERT INTO tasks (project_id, title, status, executor_mode, autonomy_level, priority)
      VALUES (${projectId}, ${title}, 'queued', 'agent', 2, ${priority}) RETURNING id`;
    return row.id;
  };

  before(async () => {
    admin = postgres(adminUrl!, { onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${scratchDb}`);
    await admin.unsafe(`CREATE DATABASE ${scratchDb}`);
    const conn = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
    await migrate(drizzle(conn), { migrationsFolder: "drizzle" });
    await conn.end({ timeout: 0 });

    mygame = await createProject({ slug: "mygame", name: "MyGame" });
    other = await createProject({ slug: "other-thing", name: "Other" });
    const [license] = await sql<{ id: number }[]>`
      INSERT INTO licenses (name, provider, linux_user, session_budget_usd) VALUES ('today-test', 'anthropic', 'todaytester', '1000') RETURNING id`;
    licenseId = license.id;
    const res = await app.inject({
      method: "POST",
      url: "/plan/periods",
      payload: { budgetUsd: 100, licenseId, startsAt: new Date(Date.now() - 86_400_000).toISOString(), endsAt: new Date(Date.now() + 5 * 86_400_000).toISOString() },
    });
    assert.equal(res.statusCode, 201, res.body);
    dayBudgetUsd = (await app.inject({ url: `/plan?licenseId=${licenseId}` })).json().today.dayBudgetUsd;
    assert.ok(dayBudgetUsd > 0);
  });

  after(async () => {
    await sql.end({ timeout: 0 });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${scratchDb}`);
    await admin.end({ timeout: 0 });
  });

  test("a project's budget priority defaults to 50 and the daily share to none; PATCH sets and clears them", async () => {
    const [created] = await sql`SELECT budget_priority, daily_share_percent FROM projects WHERE id = ${mygame}`;
    assert.deepEqual({ ...created }, { budget_priority: 50, daily_share_percent: null });
    const patched = await patchProject(mygame, { budgetPriority: 120, dailySharePercent: 12.5 });
    assert.equal(patched.budgetPriority, 120);
    assert.equal(patched.dailySharePercent, 12.5);
    assert.equal((await patchProject(mygame, { dailySharePercent: null })).dailySharePercent, null);
    assert.equal((await patchProject(mygame, { dailySharePercent: 10 })).dailySharePercent, 10);
    const listed = (await app.inject({ url: "/projects" })).json().find((p: { id: number }) => p.id === mygame);
    assert.equal(listed.dailySharePercent, 10);
  });

  test("GET /budget/today without a matching cwd or a known session has no project", async () => {
    const res = await budgetToday("cwd=%2Ftmp%2Fscratch&sessionId=never-seen");
    assert.equal(res.project, null);
    assert.match(res.line, /^Today: \$0\.00 of \$\d+\.\d\d used \(agents \$0\.00, you \$0\.00 of \$\d+\.\d\d reserve\)\.$/);
  });

  test("GET /budget/today with a matching cwd reports the project's share", async () => {
    const res = await budgetToday(`cwd=${encodeURIComponent("/home/me/projects/mygame/src")}`);
    assert.ok(Math.abs(res.project.shareUsd - dayBudgetUsd * 0.1) < 1e-9, String(res.project.shareUsd));
    assert.deepEqual({ ...res.project, shareUsd: 0 }, {
      id: mygame,
      slug: "mygame",
      name: "MyGame",
      spentUsd: 0,
      shareUsd: 0,
      shareSpent: false,
      acknowledged: false,
    });
    assert.doesNotMatch(res.line, /MyGame/);
    const unshared = await budgetToday("cwd=%2Fw%2Fother-thing");
    assert.equal(unshared.project.shareUsd, null);
    assert.equal(unshared.project.shareSpent, false);
  });

  test("a spent share holds the project's queued tasks until tomorrow, and budget-approved runs anyway", async () => {
    const res = await app.inject({ method: "POST", url: "/session-links", payload: { sessionId: "pr-1", cwd: "C:\\Projects\\MyGame" } });
    assert.equal(res.json().projectId, mygame);
    await interactive("pr-1", dayBudgetUsd * 0.1 + 0.01);
    const taskId = await queue(mygame, "held");
    try {
      const next = (await app.inject({ url: `/plan/next?licenseId=${licenseId}` })).json();
      assert.deepEqual(next.tasks, []);
      assert.equal(next.reason, "MyGame daily share spent, runs tomorrow");
      assert.ok(next.waitUntil);
      const plan = (await app.inject({ url: `/plan?licenseId=${licenseId}` })).json();
      assert.deepEqual(
        plan.today.projectShares.map((s: { projectId: number; shareSpent: boolean }) => [s.projectId, s.shareSpent]),
        [[mygame, true]],
      );

      await sql`INSERT INTO labels (name) VALUES ('budget-approved') ON CONFLICT DO NOTHING`;
      await sql`INSERT INTO task_labels (task_id, label_id) SELECT ${taskId}, id FROM labels WHERE name = 'budget-approved'`;
      const approved = (await app.inject({ url: `/plan/next?licenseId=${licenseId}` })).json();
      assert.deepEqual(approved.tasks.map((t: { taskId: number }) => t.taskId), [taskId]);
    } finally {
      await sql`DELETE FROM task_labels WHERE task_id = ${taskId}`;
      await sql`DELETE FROM tasks WHERE id = ${taskId}`;
    }
  });

  test("the queue ranks a higher budget priority project first, ahead of task priority", async () => {
    // Both projects' shares spent, so both tasks are listed as waiting, in rank order.
    await patchProject(other, { dailySharePercent: 1, budgetPriority: 50 });
    await interactive("other-1", 5);
    await app.inject({ method: "POST", url: "/session-links", payload: { sessionId: "other-1", cwd: "/w/other-thing" } });
    const low = await queue(other, "other, high task priority", 9);
    const high = await queue(mygame, "mygame, low task priority", 1);
    try {
      const plan = (await app.inject({ url: `/plan?licenseId=${licenseId}` })).json();
      assert.deepEqual(plan.waiting.map((w: { taskId: number }) => w.taskId), [high, low]);
      assert.equal(plan.waiting[1].reason, "Other daily share spent, runs tomorrow");
    } finally {
      await sql`DELETE FROM tasks WHERE id in (${low}, ${high})`;
      await patchProject(other, { dailySharePercent: null });
    }
  });

  test("by session id, a spent share adds the project sentence until it is acknowledged for the day", async () => {
    const spent = await budgetToday("sessionId=pr-1");
    assert.equal(spent.project.id, mygame);
    assert.equal(spent.project.shareSpent, true);
    assert.equal(spent.project.acknowledged, false);
    assert.match(spent.line, /\. MyGame has used its daily share \(\$\d+\.\d\d of \$\d+\.\d\d\), its agent tasks wait until tomorrow\.$/);

    // An ack from another day does not count.
    await sql`INSERT INTO project_budget_acks (project_id, day) VALUES (${mygame}, '2000-01-01')`;
    assert.equal((await budgetToday("sessionId=pr-1")).project.acknowledged, false);

    const ack = await app.inject({ method: "POST", url: "/budget/ack", payload: { projectId: mygame } });
    assert.equal(ack.statusCode, 200, ack.body);
    assert.match(ack.json().day, /^\d{4}-\d{2}-\d{2}$/);
    const again = await app.inject({ method: "POST", url: "/budget/ack", payload: { projectId: mygame } });
    assert.equal(again.statusCode, 200, again.body);

    const acked = await budgetToday("sessionId=pr-1");
    assert.equal(acked.project.acknowledged, true);
    assert.doesNotMatch(acked.line, /MyGame/);
    const [{ count }] = await sql`SELECT count(*)::int AS count FROM project_budget_acks WHERE project_id = ${mygame}`;
    assert.equal(count, 2);
  });

  test("with the period spent, the line says so and no project's share reads as spent", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/plan/periods",
      payload: { budgetUsd: 1, licenseId, startsAt: new Date(Date.now() - 3_600_000).toISOString(), endsAt: new Date(Date.now() + 86_400_000).toISOString() },
    });
    assert.equal(res.statusCode, 201, res.body);
    const periodId = res.json().id as number;
    await interactive("spent-1", 2);
    try {
      const spent = await budgetToday("sessionId=pr-1");
      assert.match(spent.line, /^This week's budget is spent \(\$\d+\.\d\d over\), until \w{3} \d\d:\d\d\. Agents run only budget-approved tasks; you can keep working\.$/);
      assert.doesNotMatch(spent.line, /MyGame|\$0\.00/);
      assert.equal(spent.project.shareSpent, false);
    } finally {
      await sql`DELETE FROM budget_periods WHERE id = ${periodId}`;
    }
  });

  test("POST /budget/ack for an unknown project is a 404", async () => {
    const res = await app.inject({ method: "POST", url: "/budget/ack", payload: { projectId: 999999 } });
    assert.equal(res.statusCode, 404, res.body);
  });

  test("GET /budget/today finds the license by linux user, and rejects an unknown one", async () => {
    const res = await app.inject({ url: "/budget/today?linuxUser=todaytester&sessionId=pr-1" });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().project.id, mygame);
    assert.equal((await app.inject({ url: "/budget/today?linuxUser=nobody" })).statusCode, 400);
  });
});
