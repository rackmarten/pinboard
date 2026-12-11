import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import Fastify, { type FastifyInstance } from "fastify";
import postgres from "postgres";

// GET /governor/observations and the implied $ per 1% in /governor/status. The
// database-backed tests need PINBOARD_TEST_DATABASE_URL, as in now.test.ts;
// without it only the validation test runs.
const adminUrl = process.env.PINBOARD_TEST_DATABASE_URL;
const scratchDb = `pinboard_observations_${process.pid}`;
if (adminUrl) {
  const url = new URL(adminUrl);
  url.pathname = `/${scratchDb}`;
  process.env.DATABASE_URL = url.toString();
}

const { sql } = await import("./db/client.js");
const { registerRoutes } = await import("./routes.js");
const { cycleStartFor } = await import("./governor.js");

const app: FastifyInstance = Fastify();
await registerRoutes(app);
after(async () => {
  await app.close();
  await sql.end({ timeout: 0 });
});

test("GET /governor/observations rejects an unknown source with 400", async () => {
  const res = await app.inject({ url: "/governor/observations?source=guess" });
  assert.equal(res.statusCode, 400, res.body);
});

describe("against a real database", { skip: adminUrl ? false : "PINBOARD_TEST_DATABASE_URL unset" }, () => {
  let admin: ReturnType<typeof postgres>;

  const reading = (percent: number, source: string, observedAt: Date) =>
    sql`INSERT INTO usage_observations (scope, percent_remaining, source, observed_at) VALUES ('week', ${percent}, ${source}, ${observedAt.toISOString()})`;

  before(async () => {
    admin = postgres(adminUrl!, { onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${scratchDb}`);
    await admin.unsafe(`CREATE DATABASE ${scratchDb}`);
    const conn = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
    await migrate(drizzle(conn), { migrationsFolder: "drizzle" });
    await conn.end({ timeout: 0 });
  });

  after(async () => {
    await sql.end({ timeout: 0 }).catch(() => {});
    await admin.unsafe(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`);
    await admin.end({ timeout: 0 });
  });

  test("source= filters the observations and the implied $ per 1% ignores older cycles", async () => {
    const cycleStart = cycleStartFor("week")!;
    const hour = 3_600_000;
    await reading(60, "manual", new Date(cycleStart.getTime() - 90 * 24 * hour));
    await reading(15, "derived", new Date(cycleStart.getTime() + 2 * hour));

    const manual = await app.inject({ url: "/governor/observations?scope=week&source=manual" });
    assert.equal(manual.statusCode, 200, manual.body);
    assert.deepEqual(manual.json().map((o: { source: string }) => o.source), ["manual"]);
    const derived = await app.inject({ url: "/governor/observations?scope=week&source=derived" });
    assert.deepEqual(derived.json().map((o: { source: string }) => o.source), ["derived"]);

    // the only manual reading predates this cycle, so there is no implied figure
    let status = (await app.inject({ url: "/governor/status" })).json();
    assert.equal(status.week.impliedDollarsPerPercent, null);

    // a reading this cycle gives spend since the cycle start over the % used
    await reading(50, "manual", new Date(cycleStart.getTime() + hour));
    status = (await app.inject({ url: "/governor/status" })).json();
    assert.equal(status.week.impliedDollarsPerPercent, 0); // no spend recorded: 0 / 50
  });
});
