<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { getMyTime, type MyTime, type WaitStat } from "../api.js";

const data = ref<MyTime | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    data.value = await getMyTime();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function shortDay(day: string): string {
  return new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatWait(s: WaitStat): string {
  if (!s.count || s.medianHours === null) return "-";
  const h = s.medianHours;
  return `${h >= 48 ? `${(h / 24).toFixed(1)} d` : `${h.toFixed(1)} h`} (${s.count})`;
}

const WAIT_COLUMNS = [
  { key: "asks", label: "Questions answered" },
  { key: "review", label: "In review" },
  { key: "defined", label: "Defined, not queued" },
  { key: "humanQueued", label: "Human tasks queued" },
] as const;

// newest week first, like the rest of the tables here
const waitingWeeks = computed(() => [...(data.value?.waiting ?? [])].reverse());
</script>

<template>
  <div class="d-flex flex-column ga-4">
    <v-alert v-if="error" type="error" density="compact" variant="tonal">{{ error }}</v-alert>
    <v-progress-linear v-if="loading" indeterminate />

    <template v-if="data">
      <v-card>
        <v-card-text class="d-flex align-center flex-wrap ga-3">
          <span class="flex-1-1">
            Time spent per screen, the features used and who used them (people, agents, foreman) are on the usage
            dashboard.
          </span>
          <v-btn
            v-if="data.usageDashboardUrl"
            :href="data.usageDashboardUrl"
            target="_blank"
            rel="noopener"
            variant="tonal"
            color="primary"
            append-icon="mdi-open-in-new"
            data-track="usage-dashboard-link"
          >
            Usage dashboard
          </v-btn>
          <span v-else class="text-caption text-medium-emphasis">Set USAGE_DASHBOARD_URL to link it here.</span>
        </v-card-text>
      </v-card>

      <v-card>
        <v-card-item>
          <template #title>Waiting on a human</template>
          <template #subtitle>
            Median wait per week (count), from the journal and asks, counted in the week the wait ended. Everyone's, not
            only yours.
          </template>
        </v-card-item>
        <v-table density="compact">
          <thead>
            <tr>
              <th>Week of</th>
              <th v-for="c in WAIT_COLUMNS" :key="c.key" class="text-right">{{ c.label }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="w in waitingWeeks" :key="w.weekStart">
              <td>{{ shortDay(w.weekStart) }}</td>
              <td v-for="c in WAIT_COLUMNS" :key="c.key" class="text-right tabular-nums">{{ formatWait(w[c.key]) }}</td>
            </tr>
          </tbody>
        </v-table>
      </v-card>
    </template>
  </div>
</template>

<style scoped>
.tabular-nums {
  font-variant-numeric: tabular-nums;
}
</style>
