// The calibration block on the Plan screen: what Claude's own % reading
// implies about the dollar budget. The server derives the $ per 1% from the
// latest manual reading of the current cycle (governor.ts's scopeStatus); this
// turns it into the figures and hints the screen shows.

// A week is 100% of the allowance, so the implied weekly budget is the $ per
// 1% times 100. Null when there is no usable ratio yet.
export function impliedWeeklyBudgetUsd(dollarsPerPercent: number | null): number | null {
  if (dollarsPerPercent === null || !Number.isFinite(dollarsPerPercent) || dollarsPerPercent <= 0) return null;
  return dollarsPerPercent * 100;
}

export function formatDollarsPerPercent(dollarsPerPercent: number | null): string {
  return dollarsPerPercent === null ? "not enough readings yet" : `~$${dollarsPerPercent.toFixed(2)} per 1%`;
}

// The hint shown next to the period budget.
export function impliedWeeklyBudgetHint(dollarsPerPercent: number | null): string {
  const weekly = impliedWeeklyBudgetUsd(dollarsPerPercent);
  if (weekly === null) return "Record a weekly reading this cycle to see the implied weekly budget ($/% × 100).";
  return `Implied weekly budget ~$${weekly.toFixed(0)} ($${(dollarsPerPercent as number).toFixed(2)}/% × 100).`;
}

// A reading is a whole-number % remaining, 0 to 100.
export function validReading(percent: number | string | null | undefined): percent is number {
  return typeof percent === "number" && Number.isInteger(percent) && percent >= 0 && percent <= 100;
}
