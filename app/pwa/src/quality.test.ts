import { describe, expect, it } from "vitest";
import type { QualityRow } from "./api.js";
import { ALL_PROJECTS, formatRate, formatRatio, qualityProjectItems, qualityWeeks } from "./quality.js";

function row(over: Partial<QualityRow>): QualityRow {
  return {
    week: "2026-W49",
    weekStart: "2026-11-30",
    projectId: null,
    sentBack: 0,
    reachedReviewOrDone: 0,
    sendBackRate: null,
    handoffs: 0,
    done: 0,
    runsPerDone: null,
    ...over,
  };
}

const rows: QualityRow[] = [
  row({ week: "2026-W48", weekStart: "2026-11-23", sentBack: 1, reachedReviewOrDone: 3, sendBackRate: 0.333, handoffs: 4, done: 2, runsPerDone: 2 }),
  row({ week: "2026-W48", weekStart: "2026-11-23", projectId: 9, sentBack: 1, reachedReviewOrDone: 3, sendBackRate: 0.333, handoffs: 4, done: 2, runsPerDone: 2 }),
  row({ week: "2026-W49", handoffs: 1 }),
  row({ week: "2026-W49", projectId: 7, handoffs: 1 }),
];

describe("quality formatting", () => {
  it("shows a rate as a whole percent and a missing one as a dash", () => {
    expect(formatRate(0.333)).toBe("33%");
    expect(formatRate(0)).toBe("0%");
    expect(formatRate(1.5)).toBe("150%");
    expect(formatRate(null)).toBe("-");
  });

  it("shows runs per done to one decimal and a missing one as a dash", () => {
    expect(formatRatio(1.5)).toBe("1.5");
    expect(formatRatio(2)).toBe("2.0");
    expect(formatRatio(null)).toBe("-");
  });
});

describe("qualityWeeks", () => {
  it("returns the all-projects rows newest first", () => {
    const weeks = qualityWeeks(rows, ALL_PROJECTS);
    expect(weeks.map((w) => [w.week, w.projectId, w.handoffs])).toEqual([
      ["2026-W49", null, 1],
      ["2026-W48", null, 4],
    ]);
  });

  it("zero-fills a project's quiet weeks so every week shows", () => {
    const weeks = qualityWeeks(rows, 7);
    expect(weeks).toHaveLength(2);
    expect(weeks[0]).toMatchObject({ week: "2026-W49", projectId: 7, handoffs: 1 });
    expect(weeks[1]).toEqual(
      row({ week: "2026-W48", weekStart: "2026-11-23", projectId: 7 }),
    );
  });
});

describe("qualityProjectItems", () => {
  it("puts all projects first, then projects in range by name, with a fallback title", () => {
    const items = qualityProjectItems(rows, new Map([[9, "alpha"]]));
    expect(items).toEqual([
      { value: ALL_PROJECTS, title: "All projects" },
      { value: 9, title: "alpha" },
      { value: 7, title: "Project 7" },
    ]);
  });
});
