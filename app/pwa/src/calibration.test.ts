import { describe, expect, it } from "vitest";
import { formatDollarsPerPercent, impliedWeeklyBudgetHint, impliedWeeklyBudgetUsd, validReading } from "./calibration.js";

describe("impliedWeeklyBudgetUsd", () => {
  it("is the $ per 1% times 100", () => {
    expect(impliedWeeklyBudgetUsd(0.8)).toBeCloseTo(80);
    expect(impliedWeeklyBudgetUsd(1.25)).toBeCloseTo(125);
  });

  it("is null without a usable ratio", () => {
    expect(impliedWeeklyBudgetUsd(null)).toBeNull();
    expect(impliedWeeklyBudgetUsd(0)).toBeNull();
    expect(impliedWeeklyBudgetUsd(-1)).toBeNull();
    expect(impliedWeeklyBudgetUsd(Number.NaN)).toBeNull();
  });
});

describe("formatDollarsPerPercent", () => {
  it("shows the ratio to the cent", () => {
    expect(formatDollarsPerPercent(0.8)).toBe("~$0.80 per 1%");
  });

  it("says so when no reading this cycle gives a ratio", () => {
    expect(formatDollarsPerPercent(null)).toBe("not enough readings yet");
  });
});

describe("impliedWeeklyBudgetHint", () => {
  it("states the implied budget and how it was reached", () => {
    expect(impliedWeeklyBudgetHint(0.8)).toBe("Implied weekly budget ~$80 ($0.80/% × 100).");
  });

  it("asks for readings when there is no ratio", () => {
    expect(impliedWeeklyBudgetHint(null)).toContain("Record a weekly reading this cycle");
  });
});

describe("validReading", () => {
  it("accepts whole percentages from 0 to 100", () => {
    expect(validReading(0)).toBe(true);
    expect(validReading(84)).toBe(true);
    expect(validReading(100)).toBe(true);
  });

  it("rejects blanks, fractions and out-of-range values", () => {
    expect(validReading(null)).toBe(false);
    expect(validReading("")).toBe(false);
    expect(validReading(12.5)).toBe(false);
    expect(validReading(-1)).toBe(false);
    expect(validReading(101)).toBe(false);
  });
});
