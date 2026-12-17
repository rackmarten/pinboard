import { describe, expect, it } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import type { PlanToday } from "../api.js";
import TodayCard from "./TodayCard.vue";

async function render(today: PlanToday): Promise<string> {
  const app = createSSRApp({ render: () => h(TodayCard, { today }) });
  app.use(createVuetify({ components }));
  return renderToString(app);
}

const today: PlanToday = {
  startsAt: "2026-12-08T23:00:00.000Z",
  endsAt: "2026-12-09T23:00:00.000Z",
  timeZone: "Europe/Bratislava",
  dayBudgetUsd: 100,
  agentShareUsd: 60,
  agentAllowanceNowUsd: 40,
  agentSpentUsd: 25,
  interactiveReserveUsd: 40,
  interactiveSpentUsd: 12.5,
  nextFreeAt: null,
};

describe("TodayCard", () => {
  it("shows the day budget, the agents' pace and the interactive reserve", async () => {
    const html = await render(today);
    expect(html).toContain("$37.50");
    expect(html).toContain("of $100.00 spent");
    expect(html).toContain("$25.00");
    expect(html).toContain("of $40.00 allowed so far");
    expect(html).toContain("$60.00 for the whole day");
    expect(html).toContain("$12.50");
    expect(html).toContain("of $40.00 reserved");
    expect(html).toContain("Europe/Bratislava");
    expect(html).toContain("the pace allows a start now");
  });

  it("says when the unused reserve goes to agents, only while it does", async () => {
    expect(await render(today)).not.toContain("unused reserve");
    expect(await render({ ...today, reserveReleasedUsd: 0, releaseStartsAt: "2026-12-09T11:00:00.000Z" })).not.toContain("unused reserve");
    const released = await render({ ...today, reserveReleasedUsd: 20, releaseStartsAt: "2026-12-09T11:00:00.000Z" });
    expect(released).toContain("Your unused reserve goes to agents until");
  });

  it("says when agents may start again, and when not before tomorrow", async () => {
    const later = await render({ ...today, agentSpentUsd: 40, nextFreeAt: "2026-12-09T12:00:00.000Z" });
    expect(later).toContain("agents may start again at");
    const tomorrow = await render({ ...today, nextFreeAt: today.endsAt });
    expect(tomorrow).toContain("agents wait until tomorrow");
  });

  it("lists each project with a daily share and its spend, flagging a spent one", async () => {
    const html = await render({
      ...today,
      projectShares: [
        { projectId: 1, name: "MyGame", spentUsd: 12, shareUsd: 10, shareSpent: true },
        { projectId: 2, name: "Homelab", spentUsd: 3, shareUsd: 20, shareSpent: false },
      ],
    });
    expect(html).toContain("Project shares");
    expect(html).toContain("MyGame");
    expect(html).toContain("of $10.00");
    expect(html).toContain("Homelab");
    expect(html).toContain("of $20.00");
    expect(html.match(/runs tomorrow/g)).toHaveLength(1);
    expect(await render(today)).not.toContain("Project shares");
  });

  it("says the week is spent instead of showing a $0.00 day", async () => {
    const html = await render({
      ...today,
      dayBudgetUsd: 0,
      agentShareUsd: 0,
      interactiveReserveUsd: 0,
      periodRemainingUsd: 0,
      periodOverUsd: 5.86,
      periodEndsAt: "2026-12-12T00:00:00.000Z",
      projectShares: [{ projectId: 1, name: "MyGame", spentUsd: 0, shareUsd: 0, shareSpent: true }],
    });
    expect(html).toContain("This week&#39;s budget is spent ($5.86 over), until");
    expect(html).toContain("Agents run only budget-approved tasks; you can keep working.");
    expect(html).not.toContain("$0.00");
    expect(html).not.toContain("Project shares");
    expect(await render({ ...today, periodRemainingUsd: 50, periodOverUsd: 0, periodEndsAt: today.endsAt })).not.toContain("is spent");
  });

  it("flags interactive spend past its reserve", async () => {
    const html = await render({ ...today, interactiveSpentUsd: 45 });
    expect(html).toContain("over the reserve");
  });
});
