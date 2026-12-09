// Which project an interactive Claude Code session worked in, so its spend
// (usage_events with that session id) can be summed per project per day.
// The session reports its cwd (POST /session-links); projectForCwd is pure so
// the matching can be tested without a database.
import { sql as sqlRaw } from "drizzle-orm";
import { db, sql } from "./db/client.js";
import { projects, sessionProjects } from "./db/schema.js";

export interface ProjectPathCandidate {
  id: number;
  slug: string;
  localPath: string | null;
  archived: boolean;
}

// Splits on both separators, so a Windows cwd (C:\Projects\Foo) and a POSIX
// one read the same way.
export function pathSegments(path: string): string[] {
  return path.split(/[\\/]+/).filter((s) => s.length > 0);
}

// The project whose slug, or the repo name (last segment) of its localPath,
// equals a segment of the cwd, case-insensitively. The deepest matching
// segment wins, so a repo nested under a folder named after another project
// goes to the nested one. On the same segment a slug match beats a repo-name
// match, an active project beats an archived one, then the lower id wins.
export function projectForCwd(cwd: string, candidates: readonly ProjectPathCandidate[]): number | null {
  const segments = pathSegments(cwd).map((s) => s.toLowerCase());
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i];
    const hits = candidates
      .map((p) => {
        const repoName = p.localPath ? pathSegments(p.localPath).at(-1)?.toLowerCase() : undefined;
        const bySlug = p.slug.toLowerCase() === segment;
        return { p, bySlug, matched: bySlug || repoName === segment };
      })
      .filter((h) => h.matched);
    if (!hits.length) continue;
    hits.sort((a, b) => Number(b.bySlug) - Number(a.bySlug) || Number(a.p.archived) - Number(b.p.archived) || a.p.id - b.p.id);
    return hits[0].p.id;
  }
  return null;
}

// Records the session's cwd and the project it resolves to. A repeat report
// widens [first_seen_at, last_seen_at] and replaces the cwd; a cwd that
// matches nothing keeps the project an earlier report resolved. Returns the
// session's project id, or null.
export async function upsertSessionProject(input: { sessionId: string; cwd: string; at: Date }): Promise<number | null> {
  const candidates = await db
    .select({ id: projects.id, slug: projects.slug, localPath: projects.localPath, archived: projects.archived })
    .from(projects);
  const projectId = projectForCwd(input.cwd, candidates);
  const [row] = await db
    .insert(sessionProjects)
    .values({ sessionId: input.sessionId, cwd: input.cwd, projectId, firstSeenAt: input.at, lastSeenAt: input.at })
    .onConflictDoUpdate({
      target: sessionProjects.sessionId,
      set: {
        cwd: input.cwd,
        projectId: sqlRaw`coalesce(excluded.project_id, ${sessionProjects.projectId})`,
        firstSeenAt: sqlRaw`least(${sessionProjects.firstSeenAt}, excluded.first_seen_at)`,
        lastSeenAt: sqlRaw`greatest(${sessionProjects.lastSeenAt}, excluded.last_seen_at)`,
      },
    })
    .returning({ projectId: sessionProjects.projectId });
  return row?.projectId ?? null;
}

// One license's interactive spend in [start, end), per project. Spend from a
// session that never reported a cwd, or whose cwd matched no project, is
// under the null key. Called with a local day's bounds, this is that day's
// interactive spend per project.
export async function interactiveSpendByProject(start: Date, end: Date, licenseId: number): Promise<Map<number | null, number>> {
  const rows = await sql<{ project_id: number | null; total: string }[]>`
    select sp.project_id, coalesce(sum(ue.cost_usd::numeric), 0) as total
    from usage_events ue
    left join session_projects sp on sp.session_id = ue.session_id
    where ue.source = 'interactive'
      and ue.license_id = ${licenseId}
      and ue.occurred_at >= ${start.toISOString()} and ue.occurred_at < ${end.toISOString()}
    group by sp.project_id
  `;
  return new Map(rows.map((r) => [r.project_id, Number(r.total)]));
}

// One license's spend in [start, end) per project, as a project's daily share
// counts it: agent runs by their task's project, chat threads by their task's
// project else their own, interactive sessions by the project their cwd
// resolved to. Spend with no project is
// under the null key.
export async function daySpendByProject(start: Date, end: Date, licenseId: number): Promise<Map<number | null, number>> {
  const rows = await sql<{ project_id: number | null; total: string }[]>`
    select coalesce(t.project_id, ct.project_id, sp.project_id) as project_id, coalesce(sum(ue.cost_usd::numeric), 0) as total
    from usage_events ue
    left join tasks t on t.id = ue.task_id
    left join chat_threads ct on ct.id = ue.chat_thread_id
    left join session_projects sp on ue.source = 'interactive' and sp.session_id = ue.session_id
    where ue.license_id = ${licenseId}
      and ue.occurred_at >= ${start.toISOString()} and ue.occurred_at < ${end.toISOString()}
    group by 1
  `;
  return new Map(rows.map((r) => [r.project_id, Number(r.total)]));
}
