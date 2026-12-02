import type { QualityRow } from "./api.js";

// The Usage view's quality card (components/QualityCard.vue). The API sends
// an all-projects row for every week and a project row only for weeks where
// that project had something happen, so a project's table is zero-filled
// here. Project ids start at 1, so 0 stands for "all projects" in the
// picker (a v-select item whose value is null reads as nothing selected).
export const ALL_PROJECTS = 0;

export function formatRate(rate: number | null): string {
  return rate === null ? "-" : `${Math.round(rate * 100)}%`;
}

export function formatRatio(ratio: number | null): string {
  return ratio === null ? "-" : ratio.toFixed(1);
}

// The picked project's weeks, newest first, one row per week the API covers.
export function qualityWeeks(rows: QualityRow[], projectId: number): QualityRow[] {
  const id = projectId === ALL_PROJECTS ? null : projectId;
  const own = new Map(rows.filter((r) => r.projectId === id).map((r) => [r.week, r]));
  return rows
    .filter((r) => r.projectId === null)
    .map(
      (total) =>
        own.get(total.week) ?? {
          ...total,
          projectId: id,
          sentBack: 0,
          reachedReviewOrDone: 0,
          sendBackRate: null,
          handoffs: 0,
          done: 0,
          runsPerDone: null,
        },
    )
    .reverse();
}

// "All projects" first, then every project with a row in the range, by name.
export function qualityProjectItems(
  rows: QualityRow[],
  names: Map<number, string>,
): { value: number; title: string }[] {
  const ids = [...new Set(rows.map((r) => r.projectId).filter((id): id is number => id !== null))];
  const items = ids.map((id) => ({ value: id, title: names.get(id) ?? `Project ${id}` }));
  items.sort((a, b) => a.title.localeCompare(b.title));
  return [{ value: ALL_PROJECTS, title: "All projects" }, ...items];
}
