<script setup lang="ts">
// Today's slice of the period budget: what the day gets, how far the agents'
// even pace has got, and how much of the operator's interactive reserve is
// used. The figures are the server's (plan.ts computeDayPace); this only lays
// them out.
import { computed } from "vue";
import type { PlanToday } from "../api.js";

const props = defineProps<{ today: PlanToday }>();

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
}

// Nothing left in the period: a $0.00 day would read like a bug, so say the
// week is spent instead (the server's budget-today line, same wording).
const periodSpent = computed(() => props.today.periodRemainingUsd !== undefined && props.today.periodRemainingUsd <= 0);
const periodSpentText = computed(() => {
  const over = (props.today.periodOverUsd ?? 0) >= 0.005 ? ` (${usd(props.today.periodOverUsd ?? 0)} over)` : "";
  const until = props.today.periodEndsAt
    ? `, until ${new Date(props.today.periodEndsAt).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false })}`
    : "";
  return `This week's budget is spent${over}${until}. Agents run only budget-approved tasks; you can keep working.`;
});

const percentOf = (part: number, whole: number): number => (whole > 0 ? Math.min(100, (part / whole) * 100) : 0);

const totalSpent = computed(() => props.today.agentSpentUsd + props.today.interactiveSpentUsd);
const agentBar = computed(() => percentOf(props.today.agentSpentUsd, props.today.agentShareUsd));
const allowanceBar = computed(() => percentOf(props.today.agentAllowanceNowUsd, props.today.agentShareUsd));
const interactiveBar = computed(() => percentOf(props.today.interactiveSpentUsd, props.today.interactiveReserveUsd));
const interactiveOver = computed(() => props.today.interactiveSpentUsd > props.today.interactiveReserveUsd);

// The operator's unspent reserve is the agents' until the day's window ends
// (the period's end, or midnight if that comes first).
const reserveReleased = computed(() => (props.today.reserveReleasedUsd ?? 0) > 0);
const releaseUntil = computed(() =>
  new Date(props.today.endsAt).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }),
);

// nextFreeAt at or after the day's end means nothing more starts today.
const nextFree = computed(() => {
  const at = props.today.nextFreeAt;
  if (!at) return "the pace allows a start now";
  if (new Date(at).getTime() >= new Date(props.today.endsAt).getTime()) return "agents wait until tomorrow";
  return `agents may start again at ${clock(at)}`;
});
</script>

<template>
  <v-card variant="tonal" class="mb-4">
    <v-card-text>
      <div class="d-flex align-center flex-wrap ga-2 mb-3">
        <v-icon icon="mdi-calendar-today" />
        <span class="text-subtitle-1 font-weight-medium">Today</span>
        <span class="text-caption text-medium-emphasis">until {{ clock(today.endsAt) }} ({{ today.timeZone }})</span>
        <v-spacer />
        <span v-if="!periodSpent" class="text-body-2">
          {{ usd(totalSpent) }} <span class="text-medium-emphasis">of {{ usd(today.dayBudgetUsd) }} spent</span>
        </span>
      </div>
      <div v-if="periodSpent" class="text-body-2">{{ periodSpentText }}</div>
      <div v-else class="d-flex flex-wrap ga-6">
        <div style="min-width: 200px" class="flex-grow-1">
          <div class="text-caption text-medium-emphasis">Agents</div>
          <div class="text-h6">
            {{ usd(today.agentSpentUsd) }}
            <span class="text-body-2 text-medium-emphasis">of {{ usd(today.agentAllowanceNowUsd) }} allowed so far</span>
          </div>
          <v-progress-linear
            :model-value="agentBar"
            :buffer-value="allowanceBar"
            height="6"
            rounded
            class="my-1"
          />
          <div class="text-caption text-medium-emphasis">{{ usd(today.agentShareUsd) }} for the whole day · {{ nextFree }}</div>
          <div v-if="reserveReleased" class="text-caption text-medium-emphasis">
            Your unused reserve goes to agents until {{ releaseUntil }}
          </div>
        </div>
        <div style="min-width: 200px" class="flex-grow-1">
          <div class="text-caption text-medium-emphasis">Interactive</div>
          <div class="text-h6">
            {{ usd(today.interactiveSpentUsd) }}
            <span class="text-body-2 text-medium-emphasis">of {{ usd(today.interactiveReserveUsd) }} reserved</span>
          </div>
          <v-progress-linear
            :model-value="interactiveBar"
            :color="interactiveOver ? 'warning' : undefined"
            height="6"
            rounded
            class="my-1"
          />
          <div class="text-caption text-medium-emphasis">
            <template v-if="interactiveOver">over the reserve, which leaves agents less of the day</template>
            <template v-else>kept for your own sessions</template>
          </div>
        </div>
      </div>
      <div v-if="!periodSpent && today.projectShares?.length" class="mt-3">
        <div class="text-caption text-medium-emphasis">Project shares</div>
        <div v-for="share in today.projectShares" :key="share.projectId" class="d-flex align-center ga-2 text-body-2">
          <span>{{ share.name }}</span>
          <v-spacer />
          <span :class="share.shareSpent ? 'text-warning' : undefined">
            {{ usd(share.spentUsd) }} <span class="text-medium-emphasis">of {{ usd(share.shareUsd) }}</span>
          </span>
          <v-chip v-if="share.shareSpent" size="x-small" variant="tonal" color="warning">runs tomorrow</v-chip>
        </div>
      </div>
    </v-card-text>
  </v-card>
</template>
