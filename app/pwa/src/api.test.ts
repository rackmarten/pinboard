import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@rackmarten/ui-kit";
import { createPinboardApi, getTaskChatThread } from "./api.js";

const json = (status: number, body?: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), { status });

function client(response: Response) {
  const fetchMock = vi.fn(async () => response);
  return { api: createPinboardApi(fetchMock as unknown as typeof fetch), fetchMock };
}

describe("pinboard api client", () => {
  it("prefixes /api and marks the request as coming from the PWA", async () => {
    const { api, fetchMock } = client(json(200, { ok: true }));
    await expect(api.request("/tasks/1")).resolves.toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/tasks/1");
    expect(new Headers(init.headers).get("x-pinboard-client")).toBe("pwa");
    expect(new Headers(init.headers).has("content-type")).toBe(false);
  });

  it("sends a JSON string body with a JSON content-type", async () => {
    const { api, fetchMock } = client(json(200, {}));
    await api.request("/tasks", { method: "POST", body: JSON.stringify({ a: 1 }) });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(init.body).toBe('{"a":1}');
  });

  it("resolves undefined on 204", async () => {
    const { api } = client(json(204));
    await expect(api.request("/tasks/1/labels/2", { method: "DELETE" })).resolves.toBeUndefined();
  });

  it("surfaces a route's own `error` text", async () => {
    const { api } = client(json(404, { error: "no such record" }));
    const err = await api.request("/tasks/99").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toBe("no such record");
    expect((err as ApiError).status).toBe(404);
  });

  it("prefers a thrown Fastify error's `message` over its generic `error`", async () => {
    const { api } = client(json(400, { statusCode: 400, error: "Bad Request", message: "body/title must be string" }));
    await expect(api.request("/tasks")).rejects.toThrow("body/title must be string");
  });

  it("lists every failure of the readiness lint (422)", async () => {
    const { api } = client(json(422, { error: "not ready", failures: ["no goal", "no acceptance"] }));
    const err = (await api.request("/tasks/1").catch((e: unknown) => e)) as ApiError;
    expect(err.message).toBe("not ready: no goal; no acceptance");
    expect(err.status).toBe(422);
    expect((err.body as { failures: string[] }).failures).toEqual(["no goal", "no acceptance"]);
  });

  it("falls back to the path and status when the body has no text", async () => {
    const { api } = client(new Response("<html>", { status: 502 }));
    await expect(api.request("/tasks")).rejects.toThrow("/tasks -> 502");
  });
});

describe("getTaskChatThread", () => {
  it("returns null on 404 and the thread otherwise", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json(404, { error: "none" })).mockResolvedValueOnce(json(200, { id: 7 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getTaskChatThread(1)).resolves.toBeNull();
    await expect(getTaskChatThread(2)).resolves.toEqual({ id: 7 });
    vi.unstubAllGlobals();
  });
});
