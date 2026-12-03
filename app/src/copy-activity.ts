import { COPIED_MARK, copyActivity, type ActivityMinuteRow } from "./activity-copy.js";
import { config } from "./config.js";
import { sql } from "./db/client.js";

// `node dist/copy-activity.js`: see activity-copy.ts. Exits non-zero when the
// copy failed, which stops scripts/deploy.sh before the new app starts.

async function readRows(): Promise<ActivityMinuteRow[] | null> {
  const [found] = await sql<{ table: string | null; mark: string | null }[]>`
    select to_regclass('public.activity_minutes')::text as table,
           obj_description(to_regclass('public.activity_minutes'), 'pg_class') as mark`;
  if (!found?.table || found.mark?.startsWith(COPIED_MARK)) return null;
  const rows = await sql<(Omit<ActivityMinuteRow, "minute"> & { minute: string | Date })[]>`
    select actor_key as "actorKey", minute, kind, route, name, value
    from activity_minutes order by minute`;
  // server-kit's client hands timestamps back as strings
  return rows.map((r) => ({ ...r, minute: new Date(r.minute), value: Number(r.value) }));
}

async function markCopied(): Promise<void> {
  await sql.unsafe(`comment on table activity_minutes is '${COPIED_MARK} ${new Date().toISOString()}'`);
}

try {
  await copyActivity(config.usage.endpoint, {
    readRows,
    markCopied,
    fetch,
    log: (line) => console.log(line),
    dropUncopied: process.env.ACTIVITY_COPY_SKIP === "1",
  });
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
