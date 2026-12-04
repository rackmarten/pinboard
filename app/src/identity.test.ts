import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { actorFromHeaders, resolveUsageActor, usageActor } from "./identity.js";
import { PROXY_SECRET_HEADER } from "./root-grants.js";

const off = { proxySecret: "", userHeader: "" };
const on = { proxySecret: "s3cret", userHeader: "x-forwarded-user" };

test("the PWA is the one operator when no user header is configured", () => {
  assert.deepEqual(actorFromHeaders({ "x-pinboard-client": "pwa", "x-forwarded-user": "alice" }, off), {
    actorType: "human",
    actorName: "operator",
  });
});

test("a named actor and an unnamed caller resolve as before", () => {
  assert.deepEqual(actorFromHeaders({ "x-pinboard-actor": "agent:foreman-runner" }, on), { actorType: "agent", actorName: "foreman-runner" });
  assert.deepEqual(actorFromHeaders({}, on), { actorType: "system", actorName: "api" });
});

test("the user header names the person only alongside the proxy's secret", () => {
  const viaProxy = { "x-pinboard-client": "pwa", [PROXY_SECRET_HEADER]: "s3cret", "x-forwarded-user": "alice" };
  assert.deepEqual(actorFromHeaders(viaProxy, on), { actorType: "human", actorName: "alice" });
  assert.equal(actorFromHeaders({ ...viaProxy, [PROXY_SECRET_HEADER]: "guess" }, on).actorName, "operator");
  assert.equal(actorFromHeaders({ ...viaProxy, [PROXY_SECRET_HEADER]: undefined }, on).actorName, "operator");
  assert.equal(actorFromHeaders({ ...viaProxy, "x-forwarded-user": "a:b c" }, on).actorName, "operator");
});

test("a beacon marks itself as the PWA from the query string", () => {
  assert.deepEqual(actorFromHeaders({}, off, { client: "pwa" }), { actorType: "human", actorName: "operator" });
});

// --- usage tracking ------------------------------------------------------------

test("usage: the work CLI's human and agent callers keep their type, on the cli surface", () => {
  assert.deepEqual(usageActor({ "x-pinboard-actor": "human:alice" }, off), { actorType: "human", actorName: "alice", surface: "cli" });
  assert.deepEqual(usageActor({ "x-pinboard-actor": "agent:foreman-runner" }, off), { actorType: "agent", actorName: "foreman-runner", surface: "cli" });
});

test("usage: foreman's services are foreman on the api surface, older names included", () => {
  assert.deepEqual(usageActor({ "x-pinboard-actor": "foreman:dispatcher" }, off), { actorType: "foreman", actorName: "dispatcher", surface: "api" });
  assert.deepEqual(usageActor({ "x-pinboard-actor": "system:foreman" }, off), { actorType: "foreman", actorName: "foreman", surface: "api" });
  assert.deepEqual(usageActor({ "x-pinboard-actor": "agent:foreman-releases" }, off), { actorType: "foreman", actorName: "foreman-releases", surface: "api" });
  assert.deepEqual(usageActor({ "x-pinboard-actor": "system:pinboard-backup" }, off), { actorType: "system", actorName: "pinboard-backup", surface: "api" });
});

test("usage: the PWA is the person behind it, from any of its markers", () => {
  const human = { actorType: "human", actorName: "operator", surface: "pwa" };
  assert.deepEqual(usageActor({ "x-pinboard-client": "pwa" }, off), human);
  assert.deepEqual(usageActor({ "x-homelab-client": "pwa" }, off), human);
  assert.deepEqual(usageActor({}, off, { client: "pwa" }), human);
  const viaProxy = { "x-homelab-client": "pwa", [PROXY_SECRET_HEADER]: "s3cret", "x-forwarded-user": "alice" };
  assert.deepEqual(usageActor(viaProxy, on), { ...human, actorName: "alice" });
});

test("usage: anything else falls through to server-kit's system:api", () => {
  assert.equal(usageActor({}, off), null);
  assert.equal(usageActor({ "x-pinboard-actor": "robot:r2" }, off), null);
  assert.equal(usageActor({ "x-pinboard-actor": "human:not a name" }, off), null);
  assert.equal(usageActor({ "x-pinboard-actor": "human:" }, off), null);
});

test("usage: ?client=pwa marks the PWA only on the usage relay route", async () => {
  const app = Fastify();
  const seen: (string | null)[] = [];
  const record = async (req: Parameters<typeof resolveUsageActor>[0]) => {
    seen.push(resolveUsageActor(req)?.surface ?? null);
    return {};
  };
  app.post("/api/usage/events", record);
  app.get("/api/tasks", record);
  await app.inject({ method: "POST", url: "/api/usage/events?client=pwa" });
  await app.inject({ method: "GET", url: "/api/tasks?client=pwa" });
  assert.deepEqual(seen, ["pwa", null]);
  await app.close();
});
