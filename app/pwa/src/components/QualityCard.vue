<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { getQuality, type QualityRow } from "../api.js";
import { ALL_PROJECTS, formatRate, formatRatio, qualityProjectItems, qualityWeeks } from "../quality.js";

const props = defineProps<{ projects: { projectId: number; name: string }[] }>();

const rows = ref<QualityRow[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
const projectId = ref(ALL_PROJECTS);

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    rows.value = await getQuality(8);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

const items = computed(() => qualityProjectItems(rows.value, new Map(props.projects.map((p) => [p.projectId, p.name]))));
const weeks = computed(() => qualityWeeks(rows.value, projectId.value));

function shortDay(day: string): string {
  return new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
</script>

<template>
  <v-card>
    <v-card-item>
      <template #title>Quality, last 8 weeks</template>
      <template #subtitle>
        Send-back rate: moves into rework over tasks that reached review or done. Runs per finished task: handoffs over
        tasks that reached done. Per ISO week, a project's own tasks only, stories left out.
      </template>
      <template #append>
        <v-select
          v-model="projectId"
          :items="items"
          density="compact"
          hide-details
          label="Project"
          style="min-width: 200px"
          data-track="quality-project"
        />
      </template>
    </v-card-item>
    <v-alert v-if="error" type="error" density="compact" variant="tonal" class="mx-4">{{ error }}</v-alert>
    <v-progress-linear v-if="loading" indeterminate />
    <v-table density="compact">
      <thead>
        <tr>
          <th>Week</th>
          <th class="text-right">Sent back</th>
          <th class="text-right">Reached review/done</th>
          <th class="text-right">Send-back rate</th>
          <th class="text-right">Runs</th>
          <th class="text-right">Done</th>
          <th class="text-right">Runs per done</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="w in weeks" :key="w.week">
          <td>
            {{ w.week }} <span class="text-medium-emphasis">({{ shortDay(w.weekStart) }})</span>
          </td>
          <td class="text-right tabular-nums">{{ w.sentBack }}</td>
          <td class="text-right tabular-nums">{{ w.reachedReviewOrDone }}</td>
          <td class="text-right tabular-nums font-weight-medium">{{ formatRate(w.sendBackRate) }}</td>
          <td class="text-right tabular-nums">{{ w.handoffs }}</td>
          <td class="text-right tabular-nums">{{ w.done }}</td>
          <td class="text-right tabular-nums font-weight-medium">{{ formatRatio(w.runsPerDone) }}</td>
        </tr>
      </tbody>
    </v-table>
  </v-card>
</template>

<style scoped>
.tabular-nums {
  font-variant-numeric: tabular-nums;
}
</style>
