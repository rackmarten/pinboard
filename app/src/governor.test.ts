import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { config } from "./config.js";
import { cycleStartFor, deriveState, estimatePercent, impliedSpan, nextWeeklyReset, worstState } from "./governor.js";

test("deriveState is unconfigured with no observation", () => {
  assert.equal(deriveState(null), "unconfigured");
});

test("deriveState ranks available percent against configured thresholds", () => {
  const t = config.governor;
  assert.equal(deriveState(t.overRateThresholdPercent + 1), "healthy");
  assert.equal(deriveState(t.overRateThresholdPercent), "over_rate");
  assert.equal(deriveState(t.dangerThresholdPercent), "danger");
  assert.equal(deriveState(t.criticalThresholdPercent), "critical");
});

test("worstState only reports unconfigured when both sides lack data", () => {
  assert.equal(worstState("unconfigured", "healthy"), "healthy");
  assert.equal(worstState("healthy", "unconfigured"), "healthy");
  assert.equal(worstState("unconfigured", "danger"), "danger");
  assert.equal(worstState("unconfigured", "unconfigured"), "unconfigured");
});

test("worstState ranks danger above over_rate above healthy", () => {
  assert.equal(worstState("healthy", "danger"), "danger");
  assert.equal(worstState("over_rate", "danger"), "danger");
  assert.equal(worstState("critical", "healthy"), "critical");
});

test("nextWeeklyReset rolls forward to the configured day/hour", () => {
  // 2026-09-08 is a Tuesday; default reset is Friday (5) 14:00.
  const now = new Date("2026-09-08T10:00:00");
  const next = nextWeeklyReset(now);
  assert.equal(next.getDay(), config.governor.resetDayOfWeek);
  assert.equal(next.getHours(), config.governor.resetHour);
  assert.ok(next.getTime() > now.getTime());
  assert.ok(next.getTime() - now.getTime() <= 7 * 24 * 3_600_000);
});

test("nextWeeklyReset skips to next week once today's reset has passed", () => {
  const now = new Date("2026-09-11T17:00:00"); // Friday, after 14:00
  if (now.getDay() === config.governor.resetDayOfWeek && now.getHours() >= config.governor.resetHour) {
    const next = nextWeeklyReset(now);
    assert.ok(next.getTime() - now.getTime() > 6 * 24 * 3_600_000);
  }
});

test("cycleStartFor has no tracked cycle boundary for the rolling session window", () => {
  assert.equal(cycleStartFor("session"), null);
});

test("cycleStartFor returns the most recent weekly reset for the week scope", () => {
  // 2026-09-08 is a Tuesday; default reset is Friday (5) 14:00, so the most
  // recent one is the prior Friday.
  const now = new Date("2026-09-08T10:00:00");
  const start = cycleStartFor("week", now);
  assert.ok(start);
  assert.equal(start!.getDay(), config.governor.resetDayOfWeek);
  assert.equal(start!.getHours(), config.governor.resetHour);
  assert.ok(start!.getTime() <= now.getTime());
});

test("cycleStartFor follows a covering budget period's start, whatever the configured reset", () => {
  const now = new Date("2026-12-12T10:00:00Z");
  const period = { startsAt: "2026-12-11T14:00:00.000Z", endsAt: "2026-12-18T14:00:00.000Z" };
  assert.equal(cycleStartFor("week", now, period)!.toISOString(), "2026-12-11T14:00:00.000Z");
  // without a period the configured day/hour applies
  const fallback = cycleStartFor("week", now, null)!;
  assert.equal(fallback.getDay(), config.governor.resetDayOfWeek);
  assert.equal(fallback.getHours(), config.governor.resetHour);
  // the rolling session window never has a cycle start
  assert.equal(cycleStartFor("session", now, period), null);
});

test("nextWeeklyReset is the covering period's end, else the configured day/hour", () => {
  const now = new Date("2026-12-12T10:00:00Z");
  const period = { startsAt: "2026-12-11T14:00:00.000Z", endsAt: "2026-12-18T14:00:00.000Z" };
  assert.equal(nextWeeklyReset(now, period).toISOString(), "2026-12-18T14:00:00.000Z");
  assert.equal(nextWeeklyReset(now, null).getHours(), config.governor.resetHour);
});

test("the fallback reset is Friday 14:00", () => {
  assert.equal(config.governor.resetDayOfWeek, 5);
  assert.equal(config.governor.resetHour, 14);
});

test("estimatePercent converts cost to a %-of-window using a $-per-% rate", () => {
  assert.equal(estimatePercent(10, 2), 5);
  assert.equal(estimatePercent(10, null), null);
  assert.equal(estimatePercent(10, 0), null);
});

describe("impliedSpan", () => {
  const cycleStart = new Date("2026-12-04T16:00:00Z");
  const at = (iso: string, percentRemaining: number) => ({ observedAt: iso, percentRemaining });

  test("readings from different cycles give no pair", () => {
    // one reading in the current cycle is needed, a reading before it must not stand in
    assert.equal(impliedSpan([at("2026-12-03T10:00:00Z", 15), at("2026-09-14T10:00:00Z", 60)], cycleStart), null);
  });

  test("a lone same-cycle reading spans the cycle start to the reading", () => {
    const span = impliedSpan([at("2026-12-10T10:00:00Z", 15), at("2026-09-14T10:00:00Z", 60)], cycleStart);
    assert.ok(span);
    assert.equal(span.from.getTime(), cycleStart.getTime());
    assert.equal(span.to.toISOString(), "2026-12-10T10:00:00.000Z");
    assert.equal(span.percentUsed, 85);
  });

  test("the latest same-cycle reading wins over an earlier one", () => {
    const span = impliedSpan([at("2026-12-10T10:00:00Z", 5), at("2026-12-07T10:00:00Z", 60)], cycleStart);
    assert.equal(span?.percentUsed, 95);
    assert.equal(span?.from.getTime(), cycleStart.getTime());
  });

  test("a full-allowance reading has nothing used to divide by", () => {
    assert.equal(impliedSpan([at("2026-12-10T10:00:00Z", 100)], cycleStart), null);
  });

  test("without a cycle boundary the two latest readings are paired when the percent dropped", () => {
    const span = impliedSpan([at("2026-12-10T12:00:00Z", 40), at("2026-12-10T10:00:00Z", 70)], null);
    assert.equal(span?.percentUsed, 30);
    assert.equal(span?.from.toISOString(), "2026-12-10T10:00:00.000Z");
    assert.equal(impliedSpan([at("2026-12-10T12:00:00Z", 90), at("2026-12-10T10:00:00Z", 70)], null), null);
    assert.equal(impliedSpan([at("2026-12-10T12:00:00Z", 90)], null), null);
  });
});
