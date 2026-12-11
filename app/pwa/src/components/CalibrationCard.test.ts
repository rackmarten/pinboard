import { describe, expect, it } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import type { GovernorStatus, ScopeStatus } from "../api.js";
import CalibrationCard from "./CalibrationCard.vue";

async function render(status: GovernorStatus | null): Promise<string> {
  const app = createSSRApp({ render: () => h(CalibrationCard, { status }) });
  app.use(createVuetify({ components }));
  return renderToString(app);
}

function scope(over: Partial<ScopeStatus> & Pick<ScopeStatus, "scope">): ScopeStatus {
  return {
    latestObservation: null,
    ageMs: null,
    availablePercent: null,
    state: "unconfigured",
    costSinceObservationUsd: null,
    impliedDollarsPerPercent: null,
    estimatedPercentUsedSinceObservation: null,
    ...over,
  };
}

function status(week: ScopeStatus, session: ScopeStatus): GovernorStatus {
  return {
    week,
    session,
    state: "healthy",
    reserveFloorPercent: 30,
    thresholds: { overRatePercent: 25, dangerPercent: 10, criticalPercent: 0 },
    nextWeeklyResetAt: "2026-12-11T16:00:00.000Z",
    hoursUntilWeeklyReset: 48,
    concurrency: { limits: { global: 1, perAgent: 1, perProject: 1, perProvider: 2 }, executing: [] },
  };
}

const reading = (percentRemaining: number) => ({
  id: 1,
  scope: "week" as const,
  percentRemaining,
  note: null,
  source: "manual" as const,
  observedAt: "2026-12-09T10:00:00.000Z",
  createdAt: "2026-12-09T10:00:00.000Z",
});

describe("CalibrationCard", () => {
  it("shows the readings, the implied $ per 1% and the implied weekly budget", async () => {
    const html = await render(
      status(
        scope({ scope: "week", latestObservation: reading(71), impliedDollarsPerPercent: 0.8 }),
        scope({ scope: "session", latestObservation: { ...reading(68), scope: "session" } }),
      ),
    );
    expect(html).toContain("71% left");
    expect(html).toContain("68% left");
    expect(html).toContain("~$0.80 per 1%");
    expect(html).toContain("Implied weekly budget ~$80");
    expect(html).toContain("not enough readings yet");
  });

  it("asks for readings when there is no ratio yet", async () => {
    const html = await render(status(scope({ scope: "week" }), scope({ scope: "session" })));
    expect(html).toContain("none yet");
    expect(html).toContain("Record a weekly reading this cycle");
  });
});
