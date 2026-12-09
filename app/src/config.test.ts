import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DEFAULT_TIME_ZONE, resolveDayTimeZone } from "./config.js";

function loadedZones(pushTimeZone: string | undefined): { push: string; day: string } {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", DATABASE_URL: "postgresql://test:test@localhost:5432/test" };
  if (pushTimeZone !== undefined) env.PUSH_TIME_ZONE = pushTimeZone;
  const script = 'const { config } = await import("./config.ts");\nconsole.log(JSON.stringify({ push: config.push.timeZone, day: config.governor.dayTimeZone }));';
  const out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: import.meta.dirname,
    env: { ...env, TZ: "UTC" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

test("an unset or empty PUSH_TIME_ZONE gives the push default for the budget day", () => {
  assert.equal(resolveDayTimeZone(undefined), DEFAULT_TIME_ZONE);
  assert.equal(resolveDayTimeZone(""), DEFAULT_TIME_ZONE);
  assert.deepEqual(loadedZones(undefined), { push: DEFAULT_TIME_ZONE, day: DEFAULT_TIME_ZONE });
  assert.deepEqual(loadedZones(""), { push: DEFAULT_TIME_ZONE, day: DEFAULT_TIME_ZONE });
});

test("a valid PUSH_TIME_ZONE is used for both", () => {
  assert.equal(resolveDayTimeZone("Europe/Berlin"), "Europe/Berlin");
  assert.deepEqual(loadedZones("America/New_York"), { push: "America/New_York", day: "America/New_York" });
});

test("an invalid PUSH_TIME_ZONE falls back to the server's zone for the day", () => {
  const server = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (m: string) => void warnings.push(m);
  try {
    assert.equal(resolveDayTimeZone("Mars/Olympus"), server);
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Mars\/Olympus.*not a known time zone/);
  assert.equal(loadedZones("Mars/Olympus").day, "UTC");
});
