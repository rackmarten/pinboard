import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import Fastify, { type FastifyInstance } from "fastify";
import postgres from "postgres";

// Interactive spend in the plan gate, session -> project attribution and the
// planner settings round trip. The database-backed tests need
// PINBOARD_TEST_DATABASE_URL, as in now.test.ts; without it only the
// validation tests run.
const adminUrl = process.env.PINBOARD_TEST_DATABASE_URL;
const scratchDb = `pinboard_interactive_${process.pid}`;
if (adminUrl) {
  const url = new URL(adminUrl);
  url.pathname = `/${scratchDb}`;
  process.env.DATABASE_URL = url.toString();
}

const { sql } = await import("./db/client.js");
const { registerRoutes } = await import("./routes.js");
const { interactiveSpendByProject } = await import("./session-projects.js");

const app: FastifyInstance = Fastify();
await registerRoutes(app);
after(async () => {
  await app.close();
  await sql.end({ timeout: 0 });
});

for (const [name, payload] of [
  ["neither taskIds nor cwd", { sessionId: "s1" }],
  ["an empty cwd and no taskIds", { sessionId: "s1", cwd: "" }],
] as const) {
  test(`POST /session-links rejects ${name} with 400`, async () => {
    const res = await app.inject({ method: "POST", url: "/session-links", payload: payload as object });
    assert.equal(res.statusCode, 400, res.body);
  });
}

for (const [name, payload] of [
  ["a share over 100", { interactiveSharePercent: 101 }],
  ["a negative burst", { burstPercent: -1 }],
  ["a fractional share", { interactiveSharePercent: 12.5 }],
  ["a string burst", { burstPercent: "10" }],
  ["a negative release window", { reserveReleaseHours: -1 }],
  ["a fractional release window", { reserveReleaseHours: 1.5 }],
  ["a release window over a week", { reserveReleaseHours: 169 }],
] as const) {
  test(`PUT /settings/planner rejects ${name} with 400`, async () => {
    const res = await app.inject({ method: "PUT", url: "/settings/planner", payload });
    assert.equal(res.statusCode, 400, res.body);
  });
}

describe("against a real database", { skip: adminUrl ? false : "PINBOARD_TEST_DATABASE_URL unset" }, () => {
  let admin: ReturnType<typeof postgres>;
  let licenseId: number;
  const projectIds: Record<string, number> = {};

  const createProject = async (payload: Record<string, unknown>) => {
    const res = await app.inject({ method: "POST", url: "/projects", payload });
    assert.equal(res.statusCode, 201, res.body);
    return res.json().id as number;
  };
  const report = async (payload: Record<string, unknown>) => {
    const res = await app.inject({ method: "POST", url: "/session-links", payload });
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { linked: number; projectId: number | null };
  };
  const interactive = async (sessionId: string, costUsd: number) => {
    const res = await app.inject({ method: "POST", url: "/usage", payload: { costUsd, source: "interactive", linuxUser: "budgettester", sessionId } });
    assert.equal(res.statusCode, 201, res.body);
  };
  const plan = async () => {
    const res = await app.inject({ url: `/plan?licenseId=${licenseId}` });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };

  before(async () => {
    admin = postgres(adminUrl!, { onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${scratchDb}`);
    await admin.unsafe(`CREATE DATABASE ${scratchDb}`);
    const conn = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
    await migrate(drizzle(conn), { migrationsFolder: "drizzle" });
    await conn.end({ timeout: 0 });

    projectIds.mymod = await createProject({ slug: "mymod", name: "MyMod" });
    projectIds.homelab = await createProject({ slug: "homelab-tools", name: "Homelab", localPath: "my-org/homelab" });
    const [license] = await sql<{ id: number }[]>`INSERT INTO licenses (name, provider, linux_user) VALUES ('budget-test', 'anthropic', 'budgettester') RETURNING id`;
    licenseId = license.id;
  });

  after(async () => {
    await sql.end({ timeout: 0 });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${scratchDb}`);
    await admin.end({ timeout: 0 });
  });

  test("interactive spend reduces the period's remaining budget and the session window", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/plan/periods",
      payload: { budgetUsd: 100, licenseId, startsAt: new Date(Date.now() - 86_400_000).toISOString(), endsAt: new Date(Date.now() + 5 * 86_400_000).toISOString() },
    });
    assert.equal(res.statusCode, 201, res.body);
    const before = await plan();
    assert.equal(before.period.spentUsd, 0);
    assert.equal(before.period.remainingUsd, 100);

    await interactive("plan-s1", 12.5);
    const after = await plan();
    assert.equal(after.period.spentUsd, 12.5);
    assert.equal(after.period.remainingUsd, 87.5);
    assert.equal(after.sessionWindow.spentUsd, 12.5);
  });

  test("GET /plan shows today's budget, and /plan/next waits once the agent allowance is reached", async () => {
    const today = (await plan()).today;
    assert.ok(today, "a period is set, so today is too");
    assert.equal(today.interactiveSpentUsd, 12.5);
    assert.equal(today.agentSpentUsd, 0);
    assert.ok(today.dayBudgetUsd > 0 && today.dayBudgetUsd <= 100, String(today.dayBudgetUsd));
    assert.ok(Math.abs(today.agentShareUsd - today.dayBudgetUsd * 0.6) < 1e-9);
    assert.ok(Math.abs(today.interactiveReserveUsd - today.dayBudgetUsd * 0.4) < 1e-9);
    // The period ends in days, so the reserve is not released yet.
    assert.equal(today.reserveReleasedUsd, 0);

    // A roomy 5h window, so the day gate is the one that answers.
    await sql`UPDATE licenses SET session_budget_usd = 1000 WHERE id = ${licenseId}`;
    // Inserted directly: queuing through the API wants a ready task.
    const [created] = await sql<{ id: number }[]>`
      INSERT INTO tasks (project_id, title, status, executor_mode, autonomy_level)
      VALUES (${projectIds.mymod}, 'paced', 'queued', 'agent', 2) RETURNING id`;
    await sql`INSERT INTO usage_events (cost_usd, source, license_id) VALUES (${today.agentShareUsd}, 'handoff', ${licenseId})`;

    try {
      const next = (await app.inject({ url: `/plan/next?licenseId=${licenseId}` })).json();
      assert.deepEqual(next.tasks, []);
      assert.match(next.reason, /today's budget|share/);
      assert.ok(next.waitUntil);
      const after = await plan();
      assert.deepEqual(after.waiting.map((w: { taskId: number }) => w.taskId), [created.id]);
      assert.equal(after.waiting[0].reason, next.reason);
    } finally {
      await sql`DELETE FROM usage_events WHERE source = 'handoff' AND license_id = ${licenseId}`;
      await sql`DELETE FROM tasks WHERE id = ${created.id}`;
      await sql`UPDATE licenses SET session_budget_usd = null WHERE id = ${licenseId}`;
    }
  });

  test("POST /session-links with a cwd and no taskIds attributes the session to a project", async () => {
    assert.deepEqual(await report({ sessionId: "win", cwd: "C:\\Projects\\Games\\Mods\\MyMod" }), { linked: 0, projectId: projectIds.mymod });
    assert.deepEqual(await report({ sessionId: "posix", cwd: "/home/me/projects/my-org/homelab/scripts" }), { linked: 0, projectId: projectIds.homelab });
    assert.deepEqual(await report({ sessionId: "nowhere", cwd: "/tmp/scratch" }), { linked: 0, projectId: null });
    // A later cwd that matches nothing keeps the project; one that matches replaces it.
    assert.deepEqual(await report({ sessionId: "win", cwd: "C:\\Users\\me" }), { linked: 0, projectId: projectIds.mymod });
    assert.deepEqual(await report({ sessionId: "posix", cwd: "/w/mymod" }), { linked: 0, projectId: projectIds.mymod });
    await report({ sessionId: "posix", cwd: "/w/homelab" });
    const [row] = await sql`SELECT cwd, project_id FROM session_projects WHERE session_id = 'win'`;
    assert.deepEqual({ ...row }, { cwd: "C:\\Users\\me", project_id: projectIds.mymod });
  });

  test("interactive spend sums per project over a day, unattributed sessions under null", async () => {
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    const baseline = await interactiveSpendByProject(dayStart, dayEnd, licenseId);
    await interactive("win", 2);
    await interactive("win", 3);
    await interactive("posix", 1.5);
    await interactive("nowhere", 0.25);
    await interactive("never-reported", 0.75);
    const byProject = await interactiveSpendByProject(dayStart, dayEnd, licenseId);
    assert.equal(byProject.get(projectIds.mymod), 5);
    assert.equal(byProject.get(projectIds.homelab), 1.5);
    assert.equal((byProject.get(null) ?? 0) - (baseline.get(null) ?? 0), 1);
    const yesterday = await interactiveSpendByProject(new Date(dayStart.getTime() - 86_400_000), dayStart, licenseId);
    assert.equal(yesterday.size, 0);
  });

  test("interactiveSharePercent and burstPercent default to 40 and 10 and round-trip through PUT /settings/planner", async () => {
    const initial = await app.inject({ url: "/settings/planner" });
    assert.equal(initial.statusCode, 200, initial.body);
    assert.equal(initial.json().interactiveSharePercent, 40);
    assert.equal(initial.json().burstPercent, 10);

    const put = await app.inject({ method: "PUT", url: "/settings/planner", payload: { interactiveSharePercent: 25 } });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().interactiveSharePercent, 25);
    assert.equal(put.json().burstPercent, 10);

    await app.inject({ method: "PUT", url: "/settings/planner", payload: { burstPercent: 0 } });
    const read = (await app.inject({ url: "/settings/planner" })).json();
    assert.equal(read.interactiveSharePercent, 25);
    assert.equal(read.burstPercent, 0);
    assert.equal((await plan()).settings.interactiveSharePercent, 25);
  });

  test("reserveReleaseHours defaults to 12, round-trips, and 0 turns it off", async () => {
    assert.equal((await app.inject({ url: "/settings/planner" })).json().reserveReleaseHours, 12);
    const put = await app.inject({ method: "PUT", url: "/settings/planner", payload: { reserveReleaseHours: 0 } });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().reserveReleaseHours, 0);
    assert.equal((await plan()).settings.reserveReleaseHours, 0);
    await app.inject({ method: "PUT", url: "/settings/planner", payload: { reserveReleaseHours: 12 } });
  });
});
