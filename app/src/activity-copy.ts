import type { UsageActorType, UsageEvent } from "@rackmarten/server-kit";

// One-off: the PWA's own activity tracker (retired for ui-kit's) kept what it
// recorded in activity_minutes, and migration 0051 drops that table. This
// copies its rows into the central usage store first, as the events ui-kit's
// tracker would have sent: one `active` event per row (seconds in that
// minute, the module on screen) and one `click` event per click. Rows from
// activity_events are not copied, they are the same data before it was
// summed per minute.
//
// scripts/deploy.sh runs it (copy-activity.ts) from the new image before the
// new app starts, so a failed copy stops the deploy with the old version
// still running and nothing dropped (so does finding rows with no
// USAGE_ENDPOINT to send them to). Once the copy succeeded the table is
// marked, so a deploy that fails later does not copy it twice (minutes the
// old app records after that are not copied either); a copy that fails
// halfway can still send its first batches again on the next try.

export const COPIED_MARK = "copied to the usage store";
const BATCH = 1000;
const ACTOR_TYPES = new Set<string>(["human", "agent", "foreman", "system"]);

export interface ActivityMinuteRow {
  actorKey: string;
  minute: Date;
  kind: string;
  route: string;
  name: string;
  value: number;
}

export function activityToUsageEvents(rows: ActivityMinuteRow[]): UsageEvent[] {
  const events: UsageEvent[] = [];
  for (const row of rows) {
    const separator = row.actorKey.indexOf(":");
    const actorType = row.actorKey.slice(0, separator);
    const actorName = row.actorKey.slice(separator + 1);
    if (separator < 1 || !actorName || !ACTOR_TYPES.has(actorType)) continue;
    const base = {
      ts: row.minute.toISOString(),
      route: row.route,
      actorType: actorType as UsageActorType,
      actorName,
      surface: "pwa" as const,
    };
    if (row.kind === "active" && row.value >= 1) {
      events.push({ ...base, kind: "active", module: row.name, value: Math.min(60, row.value) });
    } else if (row.kind === "click") {
      for (let i = 0; i < row.value; i++) events.push({ ...base, kind: "click", feature: row.name });
    }
  }
  return events;
}

export interface CopyDeps {
  // null when there is nothing to copy: the table is gone or already copied.
  readRows(): Promise<ActivityMinuteRow[] | null>;
  markCopied(): Promise<void>;
  fetch: typeof fetch;
  log(line: string): void;
  // ACTIVITY_COPY_SKIP=1: no usage store, drop the rows uncopied.
  dropUncopied?: boolean;
}

export async function copyActivity(endpoint: string, deps: CopyDeps): Promise<number> {
  const rows = await deps.readRows();
  if (rows === null) {
    deps.log("activity copy: nothing to copy (activity_minutes is gone or already copied)");
    return 0;
  }
  if (!endpoint) {
    // Rows with nowhere to go stop the deploy rather than vanish, unless the
    // operator says to drop them.
    if (rows.length && !deps.dropUncopied) {
      throw new Error(
        `activity copy: ${rows.length} activity_minutes rows and no USAGE_ENDPOINT to copy them to. ` +
          "Set USAGE_ENDPOINT, or ACTIVITY_COPY_SKIP=1 to let the next migration drop them uncopied.",
      );
    }
    deps.log(`activity copy: no USAGE_ENDPOINT, ${rows.length} activity_minutes rows will be dropped uncopied`);
    return 0;
  }
  const events = activityToUsageEvents(rows);
  const url = `${endpoint.replace(/\/+$/, "")}/v1/events`;
  for (let i = 0; i < events.length; i += BATCH) {
    const res = await deps.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: "pinboard", events: events.slice(i, i + BATCH) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`activity copy: ${url} -> ${res.status} ${await res.text().catch(() => "")}`);
    const body = (await res.json().catch(() => ({}))) as { dropped?: number };
    if (body.dropped) deps.log(`activity copy: the ingest dropped ${body.dropped} invalid events`);
  }
  await deps.markCopied();
  deps.log(`activity copy: ${rows.length} activity_minutes rows sent as ${events.length} usage events`);
  return events.length;
}
