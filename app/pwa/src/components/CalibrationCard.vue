<script setup lang="ts">
// Calibrating the $ budget against Claude's own %: record the weekly or 5h
// reading its UI shows, and see the $ per 1% the latest reading of the cycle
// implies. The implied figures are the server's (governor.ts scopeStatus);
// this lays them out and posts a new reading.
import { ref } from "vue";
import { recordObservation, type GovernorStatus, type Scope } from "../api.js";
import { formatDollarsPerPercent, impliedWeeklyBudgetHint, validReading } from "../calibration.js";

defineProps<{ status: GovernorStatus | null }>();
const emit = defineEmits<{ recorded: [] }>();

const scope = ref<Scope>("week");
const percent = ref<number | string | null>(null);
const note = ref("");
const submitting = ref(false);
const submitError = ref<string | null>(null);

async function submit(): Promise<void> {
  if (!validReading(percent.value)) return;
  submitting.value = true;
  submitError.value = null;
  try {
    await recordObservation(scope.value, percent.value, note.value || undefined);
    percent.value = null;
    note.value = "";
    emit("recorded");
  } catch (err) {
    submitError.value = err instanceof Error ? err.message : String(err);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <v-card variant="outlined" class="mb-4">
    <v-card-item>
      <template #title>Calibration</template>
      <template #subtitle>Punch in the whole-number % remaining that Claude's own UI shows.</template>
    </v-card-item>
    <v-card-text>
      <div v-if="status" class="d-flex flex-wrap ga-6 mb-3">
        <div v-for="s in [status.week, status.session]" :key="s.scope">
          <div class="text-caption text-medium-emphasis">
            {{ s.scope === "week" ? "Weekly" : "5h session" }} reading
          </div>
          <div class="text-h6">
            <template v-if="s.latestObservation">
              {{ s.latestObservation.percentRemaining }}% left
              <span v-if="s.latestObservation.source !== 'manual'" class="text-caption text-medium-emphasis">(estimate)</span>
            </template>
            <template v-else>none yet</template>
          </div>
          <div class="text-caption text-medium-emphasis">{{ formatDollarsPerPercent(s.impliedDollarsPerPercent) }}</div>
        </div>
      </div>
      <div v-if="status" class="text-caption text-medium-emphasis mb-3">
        {{ impliedWeeklyBudgetHint(status.week.impliedDollarsPerPercent) }}
      </div>
      <v-alert v-if="submitError" type="error" density="compact" variant="tonal" class="mb-3">{{ submitError }}</v-alert>
      <div class="d-flex flex-wrap ga-2 align-start">
        <v-select
          v-model="scope"
          :items="[
            { title: 'Week', value: 'week' },
            { title: '5h session', value: 'session' },
          ]"
          label="Scope"
          density="compact"
          variant="outlined"
          hide-details
          style="max-width: 160px"
        />
        <v-text-field
          v-model.number="percent"
          type="number"
          min="0"
          max="100"
          label="% remaining"
          density="compact"
          variant="outlined"
          hide-details
          style="max-width: 140px"
        />
        <v-text-field v-model="note" label="Note (optional)" density="compact" variant="outlined" hide-details style="flex: 1; min-width: 160px" />
        <v-btn color="primary" :loading="submitting" :disabled="!validReading(percent)" @click="submit">Record</v-btn>
      </div>
    </v-card-text>
  </v-card>
</template>
