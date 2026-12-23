import { ref, watch, type Ref } from "vue";
import { getTaskSummaries, type TaskSummary, type TaskFilter } from "../api.js";
import { usePolling } from "@rackmarten/ui-kit";

export function useTasks(filter: Ref<TaskFilter>) {
  const tasks = ref<TaskSummary[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  async function load(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      tasks.value = await getTaskSummaries(filter.value);
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      loading.value = false;
    }
  }

  watch(filter, load, { immediate: true, deep: true });
  // I4c: keep the list current without a manual reload. Silent (no
  // `loading` flag) so it doesn't flicker the progress bar every 5s.
  usePolling(() =>
    getTaskSummaries(filter.value)
      .then((t) => {
        tasks.value = t;
      })
      .catch(() => {}),
    5_000,
    { immediate: false },
  );

  return { tasks, loading, error, load };
}
