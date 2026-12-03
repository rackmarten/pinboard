import { timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { USAGE_RELAY_ROUTE, type UsageActor, type UsageSurface } from "@rackmarten/server-kit";
import { config } from "./config.js";
import { PROXY_SECRET_HEADER } from "./root-grants.js";

// Who is behind a request, from its headers alone. The PWA marks itself with
// `x-pinboard-client: pwa` (a person at a browser), a script or agent can name
// itself with `x-pinboard-actor: <type>:<name>`, and anything else is an
// unnamed API caller rather than a guess.
//
// pinboard has no login, so every browser is the same "operator" unless the
// reverse proxy says who it is. With PINBOARD_USER_HEADER set, a PWA request
// carrying that header and the proxy's shared secret is that person instead.
// The secret is what makes the header trustworthy: a caller reaching
// pinboard's port directly has no secret, so it cannot claim to be someone.

export interface Actor {
  actorType: string;
  actorName: string;
}

export interface IdentitySettings {
  proxySecret: string;
  userHeader: string;
}

type Headers = Record<string, string | string[] | undefined>;

function headerValue(headers: Headers, name: string): string {
  const value = headers[name];
  return (Array.isArray(value) ? value[0] : value ?? "").trim();
}

function secretsMatch(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// `pwa` is also accepted from the query string, because navigator.sendBeacon
// (the usage tracker's last flush on pagehide) cannot set headers.
export function actorFromHeaders(headers: Headers, settings: IdentitySettings, query: Record<string, unknown> = {}): Actor {
  const named = headers["x-pinboard-actor"];
  if (typeof named === "string" && named.includes(":")) {
    const [actorType, ...rest] = named.split(":");
    return { actorType, actorName: rest.join(":") };
  }
  if (headers["x-pinboard-client"] === "pwa" || query.client === "pwa") {
    return { actorType: "human", actorName: proxiedUser(headers, settings) ?? "operator" };
  }
  return { actorType: "system", actorName: "api" };
}

function proxiedUser(headers: Headers, settings: IdentitySettings): string | null {
  if (!settings.userHeader || !settings.proxySecret) return null;
  const secret = headerValue(headers, PROXY_SECRET_HEADER);
  if (!secret || !secretsMatch(secret, settings.proxySecret)) return null;
  const user = headerValue(headers, settings.userHeader);
  // a bare id, never something that could pass for a type:name pair
  return /^[\w.@-]{1,64}$/.test(user) ? user : null;
}

export function actorKey(actor: Actor): string {
  return `${actor.actorType}:${actor.actorName}`;
}

export function identitySettings(): IdentitySettings {
  return { proxySecret: config.rootGrants.proxySecret, userHeader: config.identity.userHeader };
}

// --- usage tracking ----------------------------------------------------------

// server-kit's usage tracking (README's "Usage tracking") names every caller
// as human, agent, foreman or system. This is pinboard's resolveActor hook:
// it maps what pinboard's own headers say onto those, and returns null for
// anything else, which server-kit records as system:api.
//
// - The PWA (`x-pinboard-client: pwa`, or ui-kit's tracker with
//   `x-homelab-client: pwa` / `?client=pwa`) is the person behind it, the
//   same name the journal uses.
// - `x-pinboard-actor: <type>:<name>` keeps its type when it is one of the
//   four, so the `work` CLI's human or agent and foreman's own services
//   (`foreman:dispatcher`, ...) come through as themselves. Two names foreman
//   used before it had a type of its own read as foreman too.
// - Surface: `pwa` for the PWA, `cli` for a named human or agent (the `work`
//   CLI and scripts a person runs), `api` for foreman and system callers.
const USAGE_ACTOR_TYPES = new Set(["human", "agent", "foreman", "system"]);
const USAGE_ACTOR_NAME = /^[\w.@-]{1,64}$/;
const FOREMAN_SERVICES = new Set(["system:foreman", "agent:foreman-releases"]);

export type PinboardUsageActor = UsageActor & { surface: UsageSurface };

export function usageActor(headers: Headers, settings: IdentitySettings, query: Record<string, unknown> = {}): PinboardUsageActor | null {
  const named = headers["x-pinboard-actor"];
  if (typeof named === "string" && named.includes(":")) {
    const actor = actorFromHeaders(headers, settings);
    const actorType = FOREMAN_SERVICES.has(actorKey(actor)) ? "foreman" : actor.actorType;
    if (!USAGE_ACTOR_TYPES.has(actorType) || !USAGE_ACTOR_NAME.test(actor.actorName)) return null;
    const surface = actorType === "human" || actorType === "agent" ? "cli" : "api";
    return { actorType: actorType as UsageActor["actorType"], actorName: actor.actorName, surface };
  }
  const isPwa = headerValue(headers, "x-pinboard-client") === "pwa" || headerValue(headers, "x-homelab-client") === "pwa" || query.client === "pwa";
  if (!isPwa) return null;
  return { actorType: "human", actorName: actorFromHeaders(headers, settings, { client: "pwa" }).actorName, surface: "pwa" };
}

// `?client=pwa` counts only on server-kit's relay route (the tracker's
// beacon), as server-kit itself does.
export function resolveUsageActor(request: FastifyRequest): PinboardUsageActor | null {
  const query = request.routeOptions.url === USAGE_RELAY_ROUTE ? ((request.query ?? {}) as Record<string, unknown>) : {};
  return usageActor(request.headers, identitySettings(), query);
}
