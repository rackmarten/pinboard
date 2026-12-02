import assert from "node:assert/strict";
import { after, test } from "node:test";
import Fastify from "fastify";
import { sql } from "./db/client.js";
import { registerRoutes } from "./routes.js";
import { extractCostGroups, otlpResponse } from "./otlp.js";

// Shaped like a real Claude Code 2.1.330 OTLP/HTTP JSON export: resource
// attributes repeated on each point, int64 times as strings, delta sums.
// Every identifying value here is synthetic.
const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
const resource = {
  attributes: [
    str("pinboard.linux_user", "alice"),
    str("os.type", "windows"),
    str("service.name", "claude-code"),
    str("service.version", "2.1.330"),
  ],
  droppedAttributesCount: 0,
};
const pointAttrs = (session: string, model: string) => [
  str("pinboard.linux_user", "alice"),
  str("user.id", "0000000000000000000000000000000000000000000000000000000000000000"),
  str("session.id", session),
  str("user.email", "someone@example.com"),
  str("model", model),
];
const T1 = "1796208386628000000"; // 2026-12-02T10:46:26.628Z
const T2 = "1796208446628000000"; // 60 s later

function exportOf(metrics: unknown[], res: unknown = resource) {
  return {
    resourceMetrics: [
      { resource: res, scopeMetrics: [{ scope: { name: "com.anthropic.claude_code", version: "2.1.330" }, metrics }] },
    ],
  };
}
const costMetric = (points: unknown[], aggregationTemporality = 1) => ({
  name: "claude_code.cost.usage",
  unit: "USD",
  sum: { aggregationTemporality, isMonotonic: true, dataPoints: points },
});
const sessionCount = {
  name: "claude_code.session.count",
  sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [{ attributes: pointAttrs("s-1", "x"), timeUnixNano: T1, asDouble: 1 }] },
};

test("sums cost points per session across models, ignoring other metrics", () => {
  const body = exportOf([
    sessionCount,
    costMetric([
      { attributes: pointAttrs("s-1", "claude-opus-5-5"), startTimeUnixNano: T1, timeUnixNano: T1, asDouble: 0.25 },
      { attributes: pointAttrs("s-1", "claude-haiku-5-5"), startTimeUnixNano: T1, timeUnixNano: T2, asDouble: 0.01 },
      { attributes: pointAttrs("s-2", "claude-opus-5-5"), startTimeUnixNano: T1, timeUnixNano: T1, asDouble: 1.5 },
    ]),
  ]);
  const { groups, rejectedDataPoints } = extractCostGroups(body, new Date("2026-12-02T10:50:00Z"));
  assert.equal(rejectedDataPoints, 0);
  assert.equal(groups.length, 2);
  const s1 = groups.find((g) => g.sessionId === "s-1")!;
  assert.equal(s1.linuxUser, "alice");
  assert.ok(Math.abs(s1.costUsd - 0.26) < 1e-9);
  assert.equal(s1.occurredAt.toISOString(), "2026-12-02T10:47:26.628Z");
  assert.equal(groups.find((g) => g.sessionId === "s-2")!.costUsd, 1.5);
});

test("the linux user can come from the resource alone", () => {
  const attrs = [str("session.id", "s-1")];
  const { groups } = extractCostGroups(exportOf([costMetric([{ attributes: attrs, timeUnixNano: T1, asDouble: 0.5 }])]));
  assert.deepEqual(groups.map((g) => [g.linuxUser, g.costUsd]), [["alice", 0.5]]);
});

test("reads int64 string values and falls back to now without a timestamp", () => {
  const now = new Date("2026-12-02T10:00:00Z");
  const { groups } = extractCostGroups(exportOf([costMetric([{ attributes: pointAttrs("s-1", "m"), asInt: "2" }])]), now);
  assert.equal(groups[0].costUsd, 2);
  assert.equal(groups[0].occurredAt, now);
});

test("files a point at server time when its own time is skewed or out of range", () => {
  const now = new Date("2026-12-02T12:00:00Z"); // T1 is 73 minutes earlier
  for (const timeUnixNano of [T1, "99999999999999999999", "-5", "not a number"]) {
    const { groups } = extractCostGroups(
      exportOf([costMetric([{ attributes: pointAttrs("s-1", "m"), timeUnixNano, asDouble: 1 }])]),
      now,
    );
    assert.equal(groups[0].occurredAt, now, String(timeUnixNano));
  }
});

test("keeps the same session id under two linux users apart, counting points per group", () => {
  const bob = { attributes: [str("pinboard.linux_user", "bob")], droppedAttributesCount: 0 };
  const point = (v: number) => ({ attributes: [str("session.id", "s-1")], timeUnixNano: T1, asDouble: v });
  const body = {
    resourceMetrics: [
      ...exportOf([costMetric([point(1), point(2)])]).resourceMetrics,
      ...exportOf([costMetric([point(4)])], bob).resourceMetrics,
    ],
  };
  const { groups } = extractCostGroups(body, new Date("2026-12-02T10:50:00Z"));
  assert.deepEqual(
    groups.map((g) => [g.linuxUser, g.sessionId, g.costUsd, g.points]),
    [
      ["alice", "s-1", 3, 2],
      ["bob", "s-1", 4, 1],
    ],
  );
});

test("reads non-string attribute values", () => {
  const attrs = [{ key: "session.id", value: { intValue: "42" } }];
  const { groups } = extractCostGroups(exportOf([costMetric([{ attributes: attrs, asDouble: 1 }])]));
  assert.equal(groups[0].sessionId, "42");
});

test("rejects cumulative points instead of guessing a delta", () => {
  const body = exportOf([costMetric([{ attributes: pointAttrs("s-1", "m"), timeUnixNano: T1, asDouble: 3 }], 2)]);
  const out = extractCostGroups(body);
  assert.equal(out.groups.length, 0);
  assert.equal(out.rejectedDataPoints, 1);
  assert.match(out.reasons[0], /delta/);
});

test("rejects points without a linux user or a session id", () => {
  const noUser = { attributes: [], droppedAttributesCount: 0 };
  const body = {
    resourceMetrics: [
      ...exportOf([costMetric([{ attributes: [str("session.id", "s-1")], timeUnixNano: T1, asDouble: 1 }])], noUser).resourceMetrics,
      ...exportOf([costMetric([{ attributes: [], timeUnixNano: T1, asDouble: 1 }])]).resourceMetrics,
    ],
  };
  const out = extractCostGroups(body);
  assert.equal(out.groups.length, 0);
  assert.equal(out.rejectedDataPoints, 2);
  assert.equal(out.reasons.length, 2);
  // the log gets the attribute keys of rejected points, never their values
  assert.deepEqual(out.diagnostics.rejectedAttributeKeys, ["os.type", "pinboard.linux_user", "service.name", "service.version", "session.id"]);
  assert.ok(!JSON.stringify(out.diagnostics).includes("alice"));
});

test("a linuxUser fallback fills in for a missing attribute, never over a present one", () => {
  const noUser = { attributes: [str("service.name", "claude-code")], droppedAttributesCount: 0 };
  const point = { attributes: [str("session.id", "s-1")], timeUnixNano: T1, asDouble: 0.5 };
  const now = new Date("2026-12-02T10:50:00Z");
  const missing = extractCostGroups(exportOf([costMetric([point])], noUser), now, "bob");
  assert.deepEqual(missing.groups.map((g) => [g.linuxUser, g.costUsd]), [["bob", 0.5]]);
  assert.equal(missing.rejectedDataPoints, 0);
  const present = extractCostGroups(exportOf([costMetric([point])]), now, "bob");
  assert.deepEqual(present.groups.map((g) => g.linuxUser), ["alice"]);
});

test("diagnostics name the metrics, cost points and temporalities seen", () => {
  const out = extractCostGroups(
    exportOf([sessionCount, costMetric([{ attributes: pointAttrs("s-1", "m"), timeUnixNano: T1, asDouble: 1 }], 2)]),
  );
  assert.deepEqual(out.diagnostics.metricNames, ["claude_code.session.count", "claude_code.cost.usage"]);
  assert.equal(out.diagnostics.costPoints, 1);
  assert.deepEqual(out.diagnostics.costTemporalities, ["cumulative"]);
});

test("diagnostics are capped in count and length, whatever the payload holds", () => {
  const metrics = Array.from({ length: 30 }, (_, i) => ({ name: `m${i}-${"x".repeat(100)}` }));
  const out = extractCostGroups(exportOf([...metrics, costMetric([], "AGGREGATION_TEMPORALITY_DELTA" as unknown as number)]));
  assert.equal(out.diagnostics.metricNames.length, 21);
  assert.equal(out.diagnostics.metricNames.at(-1), "+11 more");
  assert.ok(out.diagnostics.metricNames.every((n) => n.length <= 64));
  assert.deepEqual(out.diagnostics.costTemporalities, ["other"]);
});

test("skips zero-cost points without rejecting them, rejects negative or non-numeric ones", () => {
  const out = extractCostGroups(
    exportOf([
      costMetric([
        { attributes: pointAttrs("s-1", "m"), timeUnixNano: T1, asDouble: 0 },
        { attributes: pointAttrs("s-1", "m"), timeUnixNano: T1, asDouble: -1 },
        { attributes: pointAttrs("s-1", "m"), timeUnixNano: T1, asDouble: "lots" },
      ]),
    ]),
  );
  assert.equal(out.groups.length, 0);
  assert.equal(out.rejectedDataPoints, 2);
});

test("tolerates bodies that are not OTLP at all", () => {
  for (const body of [{}, { resourceMetrics: "x" }, { resourceMetrics: [null, { scopeMetrics: [{ metrics: [null] }] }] }]) {
    const out = extractCostGroups(body);
    assert.deepEqual([out.groups, out.rejectedDataPoints, out.reasons], [[], 0, []]);
    assert.equal(out.diagnostics.costPoints, 0);
  }
});

test("otlpResponse is empty on full success and partialSuccess otherwise", () => {
  assert.deepEqual(otlpResponse(0, []), {});
  assert.deepEqual(otlpResponse(2, ["a", "b"]), { partialSuccess: { rejectedDataPoints: 2, errorMessage: "a; b" } });
});

// The route tests never reach the database: neither body carries a cost point.
const app = Fastify();
await registerRoutes(app);
after(async () => {
  await app.close();
  await sql.end({ timeout: 0 });
});

test("POST /otlp/v1/metrics rejects a non-object body with 400", async () => {
  const res = await app.inject({ method: "POST", url: "/otlp/v1/metrics", payload: [1, 2] });
  assert.equal(res.statusCode, 400);
});

test("POST /otlp/v1/metrics answers an export without cost points with an empty 200", async () => {
  const res = await app.inject({ method: "POST", url: "/otlp/v1/metrics", payload: exportOf([sessionCount]) });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {});
});

test("POST /otlp/v1/metrics refuses protobuf with 415", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/otlp/v1/metrics",
    headers: { "content-type": "application/x-protobuf" },
    payload: Buffer.from([0x0a, 0x00]),
  });
  assert.equal(res.statusCode, 415);
});

test("POST /otlp/:linuxUser/v1/metrics ignores an over-long linux user in the path", async () => {
  const noUser = { attributes: [], droppedAttributesCount: 0 };
  const body = exportOf([costMetric([{ attributes: [str("session.id", "s-1")], asDouble: 1 }])], noUser);
  const res = await app.inject({ method: "POST", url: `/otlp/${"u".repeat(65)}/v1/metrics`, payload: body });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().partialSuccess.rejectedDataPoints, 1);
});

test("POST /otlp/:linuxUser/v1/metrics is served like the bare path", async () => {
  const res = await app.inject({ method: "POST", url: "/otlp/alice/v1/metrics", payload: exportOf([sessionCount]) });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {});
});

test("POST /otlp/v1/metrics reports rejected points as partialSuccess", async () => {
  const body = exportOf([costMetric([{ attributes: pointAttrs("s-1", "m"), timeUnixNano: T1, asDouble: 3 }], 2)]);
  const res = await app.inject({ method: "POST", url: "/otlp/v1/metrics", payload: body });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().partialSuccess.rejectedDataPoints, 1);
});
