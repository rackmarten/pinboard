<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useBackClose } from "@rackmarten/ui-kit";
import { useRouter } from "vue-router";
import {
  addComment,
  addTaskRelation,
  deleteTaskRelation,
  getComments,
  getEvents,
  getProjects,
  getPullRequests,
  getTask,
  getTaskChatThread,
  getTaskRelations,
  getTaskSummaries,
  grantRootAccess,
  revokeRootAccess,
  ROOT_LABEL,
  RELATION_TYPES,
  updateTask,
  advancePipeline,
  approveTask,
  type ChatThread,
  type Comment,
  type Project,
  type PullRequest,
  type RelationType,
  type TaskSummary,
  type TaskDetail,
  type TaskEvent,
  type TaskRelation,
  getChecklist,
  getHandoffs,
  type ChecklistItem,
  type Handoff,
  createChatThread,
  sendChatMessage,
} from "../api.js";
import { startAskChat } from "../ask-chat.js";
import TaskFormDialog from "../components/TaskFormDialog.vue";
import TaskList from "../components/TaskList.vue";
import TaskPriorityChip from "../components/TaskPriorityChip.vue";
import TaskStatusChip from "../components/TaskStatusChip.vue";
import StoryRollupChip from "../components/StoryRollupChip.vue";
import { usePolling } from "../composables/usePolling.js";
import { useTaskSearch } from "../composables/useTaskSearch.js";
import { renderDescriptionHtml } from "../description-html.js";
import { executorModeIcon, prStateColor, taskTypeColor, taskTypeIcon } from "../display.js";
import { groupRelations } from "../relations.js";
import { isResolved, openBlockers, orderChildren } from "../story.js";
import JournalTimeline from "../components/JournalTimeline.vue";
import ChecklistPanel from "../components/ChecklistPanel.vue";
import ApproveDialog from "../components/ApproveDialog.vue";
import { approveWarningComment, checkedCountLabel, needsApproveWarning, performApprove, uncheckedItems } from "../approve.js";
import { answerLink, moveComment, statusOptions, statusReadOnly, systemStatusActions, systemStatusNote } from "../status-options.js";
import { reasoningEffortChip } from "../reasoning-effort.js";

const props = defineProps<{ id: string }>();
const router = useRouter();

const task = ref<TaskDetail | null>(null);
const comments = ref<Comment[]>([]);
// newest first; the latest one's summary sits on top of the page
// and the full handoff in a collapsed panel.
const handoffs = ref<Handoff[]>([]);
const latestHandoff = computed(() => handoffs.value[0]);
// the latest handoff's review checklist with its ticks (see ChecklistPanel).
const checklist = ref<ChecklistItem[]>([]);
const HANDOFF_FIELDS = [
  ["completed", "Completed"],
  ["changed", "Changed"],
  ["verified", "Verified"],
  ["problems", "Problems"],
  ["discovered", "Discovered"],
  ["next", "Next"],
] as const;
const pullRequests = ref<PullRequest[]>([]);
const projects = ref<Project[]>([]);
const sessionThread = ref<ChatThread | null>(null);
const relations = ref<TaskRelation[]>([]);
const events = ref<TaskEvent[]>([]);
const ACTIVITY_TAIL = { type: "activity", limit: 50 };
// the Add relation picker's options: a server search on what is typed.
const relationSearch = ref("");
const { results: relationResults, searching: relationSearching } = useTaskSearch(relationSearch);
// The last answer stays listed while the next one is in flight, and the
// picked task stays an item, so its label survives Vuetify setting the
// search to it.
const relationOptions = ref<TaskSummary[]>([]);
const relationPicked = ref<TaskSummary | null>(null);
watch(relationResults, (found) => {
  if (found) relationOptions.value = found;
});
const relationCandidates = computed(() => {
  const picked = relationPicked.value;
  const options = picked && !relationOptions.value.some((t) => t.id === picked.id) ? [picked, ...relationOptions.value] : relationOptions.value;
  return options.filter((t) => t.id !== taskId.value);
});
const loading = ref(false);
const error = ref<string | null>(null);
const showEdit = ref(false);
const newComment = ref("");
const postingComment = ref(false);
const showAddRelation = ref(false);
useBackClose(showAddRelation);
const newRelationType = ref<RelationType>("related");
const newRelationTargetId = ref<number | null>(null);
watch(newRelationTargetId, (id) => {
  relationPicked.value = id === null ? null : (relationOptions.value.find((t) => t.id === id) ?? relationPicked.value);
});
const addingRelation = ref(false);
const showActivity = ref(false);
const updatingStatus = ref(false);

// a `root-access` task is queued only through the grant modal,
// which is also the operator's approval for root on its CTIDs.
const showRootGrant = ref(false);
useBackClose(showRootGrant);
const statusMenu = ref(false);
useBackClose(statusMenu);
const rootTtlHours = ref(4);
const grantingRoot = ref(false);
const rootGrantError = ref<string | null>(null);
const isRootTask = computed(() => task.value?.labels.some((l) => l.name === ROOT_LABEL) ?? false);
const rootGrantActive = computed(() => {
  const t = task.value;
  if (!t?.rootGrantExpiresAt || !t.rootGrantCtids?.length || t.status === "done" || t.status === "rejected") return false;
  return new Date(t.rootGrantExpiresAt) > new Date();
});

// Mirrors root-grants.ts's checkGrantable: nothing that is being worked or
// is closed can be granted, so the button is not offered there.
const rootGrantable = computed(() => {
  const status = task.value?.status ?? "";
  return !["in_progress", "awaiting_ci", "awaiting_merge", "deploying", "verifying", "done", "rejected"].includes(status);
});

function openRootGrant(): void {
  rootTtlHours.value = 4;
  rootGrantError.value = null;
  showRootGrant.value = true;
}

async function grantRoot(): Promise<void> {
  grantingRoot.value = true;
  rootGrantError.value = null;
  try {
    const updated = await grantRootAccess(taskId.value, rootTtlHours.value);
    task.value = { ...task.value!, ...updated };
    showRootGrant.value = false;
  } catch (err) {
    rootGrantError.value = err instanceof Error ? err.message : String(err);
  } finally {
    grantingRoot.value = false;
  }
}

async function revokeRoot(): Promise<void> {
  try {
    const grant = await revokeRootAccess(taskId.value);
    task.value = { ...task.value!, rootGrantExpiresAt: grant.expiresAt };
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

const taskId = computed(() => Number(props.id));

// breadcrumb reflects the full hierarchy above the current task -
// ancestor projects (root -> leaf, via parentProjectId), then ancestor tasks
// (root -> immediate parent) - so a click-through can go straight to any
// level instead of only "back to tasks".
const projectChain = computed(() => {
  const chain: Project[] = [];
  let current = task.value ? (projects.value.find((p) => p.id === task.value!.projectId) ?? null) : null;
  const seen = new Set<number>();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current);
    current = current.parentProjectId !== null ? (projects.value.find((p) => p.id === current!.parentProjectId) ?? null) : null;
  }
  return chain;
});

// tasks.parentTaskId was dropped in favor of taskRelations (the
// same relationType "parent"/"child" rows foreman's runner.ts already reads
// for subtask context), so the ancestor chain is walked one relations fetch
// per level, each parent's id and title coming from its relation row. Only recomputed on a
// full load() (taskId change), not on the 5s poll - the hierarchy itself
// rarely changes and re-walking it every poll would mean N extra requests
// per tick for an N-deep chain.
type ParentTask = NonNullable<TaskRelation["otherTask"]>;

function findParent(rels: TaskRelation[]): ParentTask | null {
  const rel = rels.find(
    (r) =>
      (r.relationType === "child" && r.direction === "to") || (r.relationType === "parent" && r.direction === "from"),
  );
  return rel?.otherTask ?? null;
}

const taskAncestors = ref<ParentTask[]>([]);

async function loadTaskAncestors(): Promise<void> {
  const chain: ParentTask[] = [];
  const seen = new Set<number>();
  let current = task.value ? findParent(relations.value) : null;
  while (current !== null && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current);
    current = findParent(await getTaskRelations(current.id));
  }
  taskAncestors.value = chain;
}

function goToProject(project: Project): void {
  router.push(`/projects/${project.id}`);
}
// I9: an open, unanswered question means the running session is blocked on
// the operator - the failure mode worth surfacing prominently rather than
// leaving buried behind a click.
const hasOpenQuestion = computed(
  () => sessionThread.value?.status === "open" && sessionThread.value?.awaitingAgent === false,
);

// the task's open questions (structured asks), each resolvable in
// a new chat thread seeded with the question, so it needn't be copy-pasted.
const openQuestions = computed(() => (task.value?.asks ?? []).filter((a) => a.kind === "question" && a.status === "open"));
const startingAskChat = ref<number | null>(null);

async function resolveAskInChat(askId: number): Promise<void> {
  const t = task.value;
  const a = openQuestions.value.find((q) => q.id === askId);
  if (!t || !a) return;
  startingAskChat.value = askId;
  error.value = null;
  try {
    const thread = await startAskChat(
      { getHandoffs, createChatThread: (title, projectId) => createChatThread(title, projectId), sendChatMessage },
      [{ ...a, taskTitle: t.title, projectId: t.projectId }],
    );
    await router.push(`/chat/${thread.id}`);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    startingAskChat.value = null;
  }
}

// I19: live turn-by-turn activity from foreman's runner, tailed from a
// headless session's stream-json output - see routes.ts's POST
// /tasks/:id/events. Only the last 50 are fetched, so a long-running or
// looping attempt can't blow up the DOM or the 5s poll - the full history is
// still in pinboard's events table if needed.
const activityEvents = events;

interface ActivityDetail {
  kind: string;
  detail: { text?: string; name?: string; input?: string; isError?: boolean; content?: string };
}

function activityDetail(event: TaskEvent): ActivityDetail {
  return event.payload as ActivityDetail;
}

function activityIcon(kind: string, isError?: boolean): string {
  if (kind === "tool_result") return isError ? "mdi-alert-circle-outline" : "mdi-check-circle-outline";
  if (kind === "tool_use") return "mdi-wrench-outline";
  return "mdi-message-text-outline";
}

// I10: a blocker worth its own banner, not just a tag in the relations list -
// any "depends_on" relation pointing at a task that isn't resolved yet
// (done, or rejected - a rejected blocker can't ever become done, so it
// shouldn't leave the blocked task stuck forever - or, an earlier story, review
// with every PR merged; the server works that out). foreman's scheduler also
// enforces this (see runner.ts's findNextRunnableTask), so this banner
// reflects a real gate, not just a human-facing warning.
const activeBlockers = computed(() =>
  relations.value.filter(
    (r) =>
      r.direction === "from" &&
      r.relationType === "depends_on" &&
      r.otherTask &&
      !r.otherTask.dependencySatisfied,
  ),
);

// I17: descriptions are markdown, rendered to sanitized HTML for display -
// this also renders a pre-I17 plain-text or HTML description correctly
// (see description-html.ts for why no separate legacy path is needed).
const descriptionHtml = computed(() => {
  const description = task.value?.description;
  if (!description) return null;
  return renderDescriptionHtml(description);
});

// effective set of projects a runner needs write access to
// for this task - the project's own repo, its standing related projects,
// and this task's own one-off additions, deduped, resolved to each
// project's localPath (or name, if it has none) for display.
const effectiveRepoPaths = computed(() => {
  if (!task.value) return [];
  const project = projects.value.find((p) => p.id === task.value?.projectId);
  const projectIds = [...(project?.relatedProjectIds ?? []), ...(task.value.relatedProjectIds ?? [])];
  const labels = [
    ...(project ? [project.localPath || project.name] : []),
    ...projectIds.map((id) => {
      const p = projects.value.find((p) => p.id === id);
      return p ? p.localPath || p.name : `#${id}`;
    }),
  ];
  return [...new Set(labels)];
});

// a story's children show as its Children relation group in run
// order (see relationGroups), so their raw parent/child rows are left out.
function isChildRelation(r: TaskRelation): boolean {
  return (r.relationType === "child" && r.direction === "from") || (r.relationType === "parent" && r.direction === "to");
}
const isStory = computed(() => task.value?.taskType === "story");
const shownRelations = computed(() =>
  isStory.value ? relations.value.filter((r) => !isChildRelation(r)) : relations.value,
);

interface StoryChild {
  task: TaskSummary;
  blockedBy: number[];
}
const storyChildren = ref<StoryChild[]>([]);

async function loadStoryChildren(): Promise<void> {
  if (!isStory.value) {
    storyChildren.value = [];
    return;
  }
  const children = await getTaskSummaries({ parentTaskId: taskId.value });
  const rels = await Promise.all(children.map((c) => getTaskRelations(c.id)));
  const dependsOn = new Map<number, number[]>();
  const satisfiedById = new Map<number, boolean>();
  children.forEach((c, i) => {
    const deps = rels[i].filter((r) => r.relationType === "depends_on" && r.direction === "from");
    dependsOn.set(c.id, deps.map((r) => r.toTaskId));
    for (const r of deps) if (r.otherTask) satisfiedById.set(r.otherTask.id, r.otherTask.dependencySatisfied);
  });
  storyChildren.value = orderChildren(children, dependsOn).map((c) => ({
    task: c,
    blockedBy: openBlockers(dependsOn.get(c.id), (id) => satisfiedById.get(id)),
  }));
}

// one TaskList per relation kind; relationIds[i] is the row's
// relation, for the delete button. A story's Children group comes from
// storyChildren instead (run order, done count, blockers).
interface RelationGroupView {
  label: string;
  note?: string;
  tasks: TaskSummary[] | NonNullable<TaskRelation["otherTask"]>[];
  relationIds: (number | undefined)[];
  blockedBy?: number[][];
}
const relationGroups = computed<RelationGroupView[]>(() => {
  const groups: RelationGroupView[] = groupRelations(shownRelations.value.filter((r) => r.otherTask)).map((g) => ({
    label: g.label,
    tasks: g.relations.map((r) => r.otherTask!),
    relationIds: g.relations.map((r) => r.id),
  }));
  if (isStory.value && storyChildren.value.length) {
    const children = storyChildren.value;
    const done = children.filter((c) => isResolved(c.task.status)).length;
    const childRelationId = (id: number) =>
      relations.value.find((r) => isChildRelation(r) && r.otherTask?.id === id)?.id;
    groups.splice(groups[0]?.label === "Parent" ? 1 : 0, 0, {
      label: "Children",
      note: `${done}/${children.length} done, in run order`,
      tasks: children.map((c) => c.task),
      relationIds: children.map((c) => childRelationId(c.task.id)),
      blockedBy: children.map((c) => c.blockedBy),
    });
  }
  return groups;
});

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    [task.value, comments.value, pullRequests.value, sessionThread.value, relations.value, events.value, handoffs.value] = await Promise.all([
      getTask(taskId.value),
      getComments(taskId.value),
      getPullRequests(taskId.value),
      getTaskChatThread(taskId.value),
      getTaskRelations(taskId.value),
      getEvents(taskId.value, ACTIVITY_TAIL),
      getHandoffs(taskId.value),
    ]);
    await Promise.all([
      loadTaskAncestors(),
      loadStoryChildren(),
      getChecklist(taskId.value).then((c) => (checklist.value = c.items)),
    ]);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

onMounted(async () => {
  projects.value = await getProjects({ includeArchived: true });
  await load();
});

watch(taskId, load);

// I4c: silent refresh (no `loading` flag, so it doesn't flicker the
// progress bar every 5s) so status/comments update without a manual reload.
usePolling(async () => {
  try {
    [task.value, comments.value, pullRequests.value, sessionThread.value, relations.value, events.value, handoffs.value] = await Promise.all([
      getTask(taskId.value),
      getComments(taskId.value),
      getPullRequests(taskId.value),
      getTaskChatThread(taskId.value),
      getTaskRelations(taskId.value),
      getEvents(taskId.value, ACTIVITY_TAIL),
      getHandoffs(taskId.value),
    ]);
  } catch {
    // a transient poll failure isn't worth surfacing as a page error
  }
});

// status changes inline from a click-to-open menu instead of the
// full edit modal - the modal is still there for everything else.
async function setStatus(newStatus: string): Promise<void> {
  if (!task.value || newStatus === task.value.status) return;
  if (newStatus === "queued" && isRootTask.value) {
    openRootGrant();
    return;
  }
  updatingStatus.value = true;
  try {
    const updated = await updateTask(taskId.value, { status: newStatus });
    task.value = { ...task.value, ...updated };
    // the PATCH reply has no rollup; a story closed by hand is done now.
    if (task.value.rollup && (newStatus === "done" || newStatus === "rejected")) task.value.rollup = { ...task.value.rollup, phase: "done" };
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    updatingStatus.value = false;
  }
}

// a task in a system status shows it read-only, with what a person can do
// about it instead (see status-options.ts).
const readOnlyStatus = computed(() => (task.value ? statusReadOnly(task.value) : false));
const statusActions = computed(() => (task.value && readOnlyStatus.value ? systemStatusActions(task.value.status) : []));
const answerTo = computed(() => answerLink(openQuestions.value.length, sessionThread.value?.id ?? null));
const acting = ref(false);

// Approve is the review queue's: unticked checklist items need a comment.
const approveDialog = ref(false);
const approveUnchecked = ref<string[]>([]);

async function approve(): Promise<void> {
  if (!needsApproveWarning(checklist.value)) return runApprove();
  approveUnchecked.value = uncheckedItems(checklist.value);
  approveDialog.value = true;
}

async function runApprove(comment?: string): Promise<void> {
  if (!task.value) return;
  acting.value = true;
  error.value = null;
  try {
    if (comment !== undefined) await addComment(taskId.value, approveWarningComment(approveUnchecked.value, comment));
    approveDialog.value = false;
    await performApprove(task.value, "the task page", { getPullRequests, addComment, advancePipeline, approveTask: (id) => approveTask(id) });
    await load();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    acting.value = false;
  }
}

// Pull out (-> rework, a comment required) and Reject (-> rejected).
const moveDialog = ref(false);
useBackClose(moveDialog);
const moveAction = ref<"pull_out" | "reject">("pull_out");
const moveText = ref("");

function openMove(action: "pull_out" | "reject"): void {
  moveAction.value = action;
  moveText.value = "";
  moveDialog.value = true;
}

async function confirmMove(): Promise<void> {
  if (!task.value || (moveAction.value === "pull_out" && !moveText.value.trim())) return;
  const from = task.value.status;
  const to = moveAction.value === "pull_out" ? "rework" : "rejected";
  acting.value = true;
  error.value = null;
  try {
    await addComment(taskId.value, moveComment(moveAction.value, from, moveText.value));
    await updateTask(taskId.value, { status: to, reason: moveAction.value === "pull_out" ? "pulled out" : "rejected" });
    moveDialog.value = false;
    await load();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    acting.value = false;
  }
}

async function addRelation(): Promise<void> {
  if (!newRelationTargetId.value) return;
  addingRelation.value = true;
  try {
    await addTaskRelation(taskId.value, newRelationTargetId.value, newRelationType.value);
    [relations.value] = await Promise.all([getTaskRelations(taskId.value), loadStoryChildren()]);
    showAddRelation.value = false;
    newRelationTargetId.value = null;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    addingRelation.value = false;
  }
}

async function removeRelation(relationId: number): Promise<void> {
  try {
    await deleteTaskRelation(taskId.value, relationId);
    [relations.value] = await Promise.all([getTaskRelations(taskId.value), loadStoryChildren()]);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

async function submitComment(): Promise<void> {
  if (!newComment.value.trim()) return;
  postingComment.value = true;
  try {
    comments.value.push(await addComment(taskId.value, newComment.value.trim()));
    newComment.value = "";
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    postingComment.value = false;
  }
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString();
}

</script>

<template>
  <div class="d-flex flex-column ga-4">
    <v-btn variant="text" prepend-icon="mdi-arrow-left" class="align-self-start" @click="router.push('/tasks')">
      Back to tasks
    </v-btn>

    <v-breadcrumbs v-if="task" density="compact" class="pa-0">
      <template v-for="project in projectChain" :key="`p${project.id}`">
        <v-breadcrumbs-item style="cursor: pointer" @click="goToProject(project)">{{ project.name }}</v-breadcrumbs-item>
        <v-breadcrumbs-divider>/</v-breadcrumbs-divider>
      </template>
      <template v-for="ancestor in taskAncestors" :key="`t${ancestor.id}`">
        <v-breadcrumbs-item :to="`/tasks/${ancestor.id}`">#{{ ancestor.id }} {{ ancestor.title }}</v-breadcrumbs-item>
        <v-breadcrumbs-divider>/</v-breadcrumbs-divider>
      </template>
      <v-breadcrumbs-item disabled>#{{ task.id }} {{ task.title }}</v-breadcrumbs-item>
    </v-breadcrumbs>

    <v-progress-linear v-if="loading" indeterminate />
    <v-alert v-if="error" type="error" density="compact" variant="tonal">{{ error }}</v-alert>

    <template v-if="task">
      <div class="d-flex align-center ga-2 flex-wrap">
        <h1 class="text-h5 mr-auto"><span class="text-medium-emphasis">#{{ task.id }}</span> {{ task.title }}</h1>
        <v-btn variant="tonal" prepend-icon="mdi-pencil" @click="showEdit = true">Edit</v-btn>
      </div>

      <div class="d-flex ga-2 flex-wrap align-center">
        <TaskStatusChip v-if="readOnlyStatus" :status="task.status" />
        <v-menu v-else v-model="statusMenu">
          <template #activator="{ props: menuProps }">
            <StoryRollupChip
              v-if="task.rollup"
              v-bind="menuProps"
              :rollup="task.rollup"
              append-icon="mdi-menu-down"
              :disabled="updatingStatus"
              style="cursor: pointer"
            />
            <TaskStatusChip
              v-else
              v-bind="menuProps"
              :status="task.status"
              append-icon="mdi-menu-down"
              :disabled="updatingStatus"
              style="cursor: pointer"
            />
          </template>
          <v-list density="compact">
            <v-list-item
              v-for="s in statusOptions(task)"
              :key="s"
              :active="s === task.status"
              :data-track="s === 'queued' ? 'queue' : 'set-status'"
              @click="setStatus(s)"
            >
              <v-list-item-title>{{ s }}</v-list-item-title>
            </v-list-item>
          </v-list>
        </v-menu>
        <v-chip size="small" variant="tonal" :color="taskTypeColor(task.taskType)" :prepend-icon="taskTypeIcon(task.taskType)">{{ task.taskType }}</v-chip>
        <v-chip size="small" variant="tonal" :prepend-icon="executorModeIcon(task.executorMode)">{{ task.executorMode }}</v-chip>
      </div>

      <v-alert v-if="statusActions.length" type="info" density="compact" variant="tonal" icon="mdi-cog-outline" data-module="system-status">
        <div class="d-flex align-center ga-2 flex-wrap">
          <span class="mr-auto">{{ systemStatusNote(task.status) }}</span>
          <v-btn v-if="statusActions.includes('answer')" size="small" variant="flat" color="primary" :to="answerTo" data-track="answer">Answer</v-btn>
          <v-btn
            v-if="statusActions.includes('approve')"
            size="small"
            variant="flat"
            color="success"
            :loading="acting"
            data-track="approve"
            @click="approve"
          >
            {{ task.reviewReason ? "Approve & merge" : "Approve" }}
          </v-btn>
          <v-btn size="small" variant="tonal" :disabled="acting" data-track="pull-out" @click="openMove('pull_out')">Pull out</v-btn>
          <v-btn size="small" variant="text" color="error" :disabled="acting" data-track="reject" @click="openMove('reject')">Reject</v-btn>
        </div>
      </v-alert>

      <v-alert v-if="isRootTask" type="warning" density="compact" variant="tonal" icon="mdi-shield-alert">
        <div class="d-flex align-center ga-2 flex-wrap">
          <span class="mr-auto">
            Root access on
            <strong>{{ task.rootScope.length ? task.rootScope.join(", ") : "no containers yet (set the root scope in Edit)" }}</strong>.
            <template v-if="rootGrantActive">
              Granted {{ task.rootGrantCtids!.join(", ") }} until {{ formatDate(task.rootGrantExpiresAt!) }}
              by {{ task.rootGrantedBy }}.
            </template>
            <template v-else-if="task.rootGrantExpiresAt">Last grant ended {{ formatDate(task.rootGrantExpiresAt) }}.</template>
            <template v-else>Not granted.</template>
          </span>
          <v-btn v-if="rootGrantActive" size="small" variant="tonal" @click="revokeRoot">Revoke</v-btn>
          <v-btn v-if="rootGrantable" size="small" color="warning" variant="flat" :disabled="!task.rootScope.length" @click="openRootGrant">
            {{ rootGrantActive ? "Extend grant" : "Queue with root access" }}
          </v-btn>
        </div>
      </v-alert>

      <v-alert v-if="activeBlockers.length" type="warning" density="compact" variant="tonal" icon="mdi-block-helper">
        Blocked by
        <template v-for="(r, i) in activeBlockers" :key="r.id">
          <router-link :to="`/tasks/${r.otherTask!.id}`">#{{ r.otherTask!.id }} {{ r.otherTask!.title }}</router-link
          ><template v-if="i < activeBlockers.length - 1">, </template>
        </template>
      </v-alert>

      <v-alert
        v-if="sessionThread"
        :type="hasOpenQuestion ? 'warning' : 'info'"
        density="compact"
        variant="tonal"
        :icon="hasOpenQuestion ? 'mdi-help-circle' : 'mdi-chat-outline'"
      >
        <div class="d-flex align-center ga-2 flex-wrap">
          <span class="mr-auto">
            {{ hasOpenQuestion ? "The running session asked a question and is waiting for your reply." : "Session chat" }}
          </span>
          <v-btn size="small" variant="tonal" :to="`/chat/${sessionThread.id}`">Open session chat</v-btn>
        </div>
      </v-alert>

      <v-alert v-for="q in openQuestions" :key="q.id" type="warning" density="compact" variant="tonal" icon="mdi-help-circle">
        <div class="d-flex align-center ga-2 flex-wrap">
          <span class="mr-auto">Open question #{{ q.id }}: {{ q.question }}</span>
          <v-btn size="small" variant="tonal" to="/inbox">Answer in inbox</v-btn>
          <v-btn size="small" variant="flat" color="primary" :loading="startingAskChat === q.id" @click="resolveAskInChat(q.id)">
            Resolve in chat
          </v-btn>
        </div>
      </v-alert>

      <!-- below md the two columns dissolve (display: contents) and
           the order-* classes interleave their sections: summary and
           description, key fields and PRs, handoffs, history, relations,
           comments. order-md-0 restores DOM order in the desktop columns. -->
      <v-row class="task-detail-layout">
        <v-col cols="12" md="8" class="d-flex flex-column ga-4">
          <div class="d-flex flex-column ga-4 order-1 order-md-0">
          <v-alert v-if="latestHandoff?.summary" type="info" variant="tonal" density="compact" icon="mdi-text-box-check-outline">
            <div class="text-caption text-medium-emphasis mb-1">Latest handoff, {{ formatDate(latestHandoff.createdAt) }}</div>
            <div class="description-html" v-html="renderDescriptionHtml(latestHandoff.summary)" />
          </v-alert>

          <v-card v-if="checklist.length" variant="outlined" data-module="checklist">
            <v-card-subtitle class="pt-3">Review checklist · {{ checkedCountLabel(checklist) }}</v-card-subtitle>
            <v-card-text>
              <ChecklistPanel v-model:items="checklist" :task-id="taskId" />
            </v-card-text>
          </v-card>

          <div v-if="descriptionHtml" class="text-body-1 description-html" v-html="descriptionHtml" />
          </div>

          <div class="d-flex flex-column ga-4 order-3 order-md-0">

          <v-expansion-panels v-if="handoffs.length" variant="accordion">
            <v-expansion-panel v-for="(h, i) in handoffs" :key="h.id" :title="i === 0 ? 'Agent handoff' : `Earlier handoff, ${formatDate(h.createdAt)}`">
              <v-expansion-panel-text>
                <div v-if="h.model || h.costUsd" class="text-caption text-medium-emphasis mb-3">
                  <span v-if="h.model">Model {{ h.model }}</span><span v-if="h.model && h.costUsd"> · </span><span v-if="h.costUsd">${{ Number(h.costUsd).toFixed(2) }}</span>
                </div>
                <template v-for="[field, label] in HANDOFF_FIELDS" :key="field">
                  <div v-if="h[field]" class="mb-3">
                    <div class="text-subtitle-2">{{ label }}</div>
                    <div class="text-body-2 description-html" v-html="renderDescriptionHtml(h[field]!)" />
                  </div>
                </template>
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>

          <template v-if="activityEvents.length">
            <v-btn
              variant="text"
              class="align-self-start"
              :prepend-icon="showActivity ? 'mdi-chevron-up' : 'mdi-chevron-down'"
              @click="showActivity = !showActivity"
            >
              Live activity ({{ activityEvents.length }})
              <v-chip
                v-if="task.status === 'in_progress'"
                size="small"
                color="primary"
                variant="tonal"
                prepend-icon="mdi-radio-tower"
                class="ml-2"
              >
                running
              </v-chip>
            </v-btn>
            <div v-if="showActivity" class="d-flex flex-column ga-1 activity-log">
              <div v-for="event in activityEvents" :key="event.id" class="d-flex ga-2 activity-row">
                <v-icon
                  :icon="activityIcon(activityDetail(event).kind, activityDetail(event).detail.isError)"
                  :color="activityDetail(event).detail.isError ? 'error' : undefined"
                  size="small"
                  class="mt-1"
                />
                <div class="flex-1-0" style="min-width: 0">
                  <div class="text-caption text-medium-emphasis">{{ formatDate(event.createdAt) }}</div>
                  <div v-if="activityDetail(event).kind === 'text'" style="white-space: pre-wrap">
                    {{ activityDetail(event).detail.text }}
                  </div>
                  <div v-else-if="activityDetail(event).kind === 'tool_use'" class="text-body-2">
                    <strong>{{ activityDetail(event).detail.name }}</strong>
                    <span class="text-medium-emphasis"> {{ activityDetail(event).detail.input }}</span>
                  </div>
                  <div v-else class="text-body-2" style="white-space: pre-wrap">
                    {{ activityDetail(event).detail.content }}
                  </div>
                </div>
              </div>
            </div>
          </template>

          </div>

          <!-- this task's journal (status changes, edits, claims,
               pipeline stages), collapsed so it doesn't push comments down. -->
          <v-expansion-panels variant="accordion" class="order-4 order-md-0">
            <v-expansion-panel title="History">
              <v-expansion-panel-text>
                <JournalTimeline :task-id="task.id" :show-task="false" :page-size="30" data-module="history" />
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>

          <div class="d-flex flex-column ga-4 order-6 order-md-0" data-module="comments">
          <v-divider />

          <h2 class="text-h6">Comments</h2>
          <div v-if="comments.length" class="d-flex flex-column ga-3">
            <v-card v-for="comment in comments" :key="comment.id" variant="tonal">
              <v-card-text>
                <div class="d-flex justify-space-between text-caption text-medium-emphasis mb-1">
                  <span>{{ comment.authorName }}<template v-if="comment.authorType !== 'human'"> ({{ comment.authorType }})</template></span>
                  <span>{{ formatDate(comment.createdAt) }}</span>
                </div>
                <div class="description-html" v-html="renderDescriptionHtml(comment.body)" />
              </v-card-text>
            </v-card>
          </div>
          <p v-else class="text-medium-emphasis">No comments yet.</p>

          <div class="d-flex ga-2">
            <v-textarea
              v-model="newComment"
              label="Add a comment"
              rows="2"
              density="comfortable"
              auto-grow
              @keydown.enter.meta="submitComment"
            />
            <v-btn icon="mdi-send" :loading="postingComment" data-track="comment" @click="submitComment" />
          </div>
          </div>
        </v-col>

        <v-col cols="12" md="4" class="d-flex flex-column ga-4">
          <div class="d-flex flex-column ga-4 order-2 order-md-0">
          <div class="d-flex ga-2 flex-wrap">
            <TaskPriorityChip :priority="task.priority" labelled />
            <v-chip v-if="task.estimatedEffort" size="small" variant="tonal" prepend-icon="mdi-weight">
              effort {{ task.estimatedEffort }}
            </v-chip>
            <v-chip v-if="task.autonomyLevel !== null" size="small" variant="tonal" prepend-icon="mdi-speedometer">
              autonomy {{ task.autonomyLevel }}
            </v-chip>
            <v-chip v-if="reasoningEffortChip(task)" size="small" variant="tonal" prepend-icon="mdi-brain">
              reasoning effort {{ reasoningEffortChip(task) }}
            </v-chip>
            <v-chip v-for="label in task.labels" :key="label.id" size="small" :color="label.color ?? undefined">
              {{ label.name }}
            </v-chip>
          </div>

          <div v-if="effectiveRepoPaths.length" class="d-flex align-center ga-2 flex-wrap">
            <span class="text-caption text-medium-emphasis">Repos:</span>
            <v-chip v-for="path in effectiveRepoPaths" :key="path" size="small" variant="tonal" prepend-icon="mdi-source-repository">
              {{ path }}
            </v-chip>
          </div>

          </div>

          <div class="d-flex flex-column ga-4 order-5 order-md-0">
          <v-divider />

          <div class="d-flex align-center ga-2">
            <h2 class="text-h6 mr-auto">Relations</h2>
            <v-btn size="small" variant="tonal" prepend-icon="mdi-plus" @click="showAddRelation = true">Add</v-btn>
          </div>
          <template v-if="relationGroups.length">
            <div v-for="g in relationGroups" :key="g.label">
              <div class="text-subtitle-2 text-medium-emphasis">
                {{ g.label }}<span v-if="g.note" class="font-weight-regular"> ({{ g.note }})</span>
              </div>
              <TaskList :tasks="g.tasks">
                <template #actions="{ index }">
                  <span v-if="g.blockedBy?.[index]?.length" class="text-caption text-warning">
                    blocked by {{ g.blockedBy[index].map((b) => `#${b}`).join(", ") }}
                  </span>
                  <v-btn
                    v-if="g.relationIds[index] != null"
                    icon="mdi-close"
                    variant="text"
                    size="x-small"
                    title="Remove relation"
                    @click.prevent.stop="removeRelation(g.relationIds[index]!)"
                  />
                </template>
              </TaskList>
            </div>
          </template>
          <p v-else class="text-medium-emphasis">No relations yet.</p>
          </div>

          <div class="d-flex flex-column ga-4 order-2 order-md-0">
          <v-divider />

          <h2 class="text-h6">Linked PRs</h2>
          <div v-if="pullRequests.length" class="d-flex flex-column ga-2">
            <v-card v-for="pr in pullRequests" :key="pr.id" variant="tonal">
              <v-card-text class="d-flex align-center ga-2">
                <v-chip size="small" :color="prStateColor(pr.state)" variant="flat">{{ pr.state }}</v-chip>
                <div class="mr-auto">
                  <a :href="pr.url" target="_blank" rel="noopener noreferrer">{{ pr.repoSlug }}<template v-if="pr.branchName"> ({{ pr.branchName }})</template></a>
                  <div class="text-caption text-medium-emphasis">
                    <template v-if="pr.attemptNumber">attempt {{ pr.attemptNumber }} · </template>{{ formatDate(pr.createdAt) }}
                  </div>
                </div>
              </v-card-text>
            </v-card>
          </div>
          <p v-else class="text-medium-emphasis">No linked PRs yet.</p>
          </div>
        </v-col>
      </v-row>

      <TaskFormDialog
        v-model="showEdit"
        :projects="projects"
        :task="task"
        @saved="load"
      />

      <v-dialog v-model="showRootGrant" max-width="520">
        <v-card title="Queue with root access">
          <v-card-text class="d-flex flex-column ga-3">
            <v-alert type="error" variant="tonal" density="compact" icon="mdi-alert">
              An agent will get root on
              <strong>{{ task.rootScope.join(", ") }}</strong>
              through the Proxmox root-proxy: it can shut down, start and reboot these containers, change their
              config and run any command inside them as root. Every call is journaled on the host.
            </v-alert>
            <p class="text-body-2">
              This queues the task for agents now. The grant ends at the time below, or when the task is done or rejected,
              whichever comes first. Requeues never extend it.
            </p>
            <v-select
              v-model="rootTtlHours"
              label="Grant lasts"
              :items="[1, 2, 4, 8, 12, 24].map((h) => ({ title: `${h} hour${h === 1 ? '' : 's'}`, value: h }))"
              density="comfortable"
            />
            <v-alert v-if="rootGrantError" type="error" density="compact" variant="tonal">{{ rootGrantError }}</v-alert>
          </v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn variant="text" @click="showRootGrant = false">Cancel</v-btn>
            <v-btn color="error" variant="flat" :loading="grantingRoot" data-track="queue-root" @click="grantRoot">Grant root and queue</v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>

      <ApproveDialog v-model="approveDialog" :unchecked="approveUnchecked" :loading="acting" @confirm="runApprove" />

      <v-dialog v-model="moveDialog" max-width="480">
        <v-card :title="moveAction === 'pull_out' ? 'Pull out into rework' : 'Reject task'">
          <v-card-text>
            <v-textarea
              v-model="moveText"
              :label="moveAction === 'pull_out' ? 'Why? (posted as a comment)' : 'Reason (optional, posted as a comment)'"
              rows="3"
              density="comfortable"
              autofocus
            />
            <div class="text-caption text-medium-emphasis">
              <template v-if="moveAction === 'pull_out'">Takes it out of {{ task.status }} and leaves it in rework for a person.</template>
              <template v-else>Closes it as rejected.</template>
              <template v-if="task.status === 'in_progress'"> A run still working on it is not stopped by this; stop it from Workers first.</template>
            </div>
          </v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn variant="text" @click="moveDialog = false">Cancel</v-btn>
            <v-btn
              :color="moveAction === 'pull_out' ? 'warning' : 'error'"
              variant="flat"
              :disabled="moveAction === 'pull_out' && !moveText.trim()"
              :loading="acting"
              :data-track="moveAction === 'pull_out' ? 'pull-out-confirm' : 'reject-confirm'"
              @click="confirmMove"
            >
              {{ moveAction === "pull_out" ? "Pull out" : "Reject" }}
            </v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>

      <v-dialog v-model="showAddRelation" max-width="480">
        <v-card title="Add relation">
          <v-card-text class="d-flex flex-column ga-3">
            <v-select
              v-model="newRelationType"
              label="Relation"
              :items="RELATION_TYPES as readonly string[]"
              density="comfortable"
            />
            <v-autocomplete
              v-model="newRelationTargetId"
              label="Task"
              v-model:search="relationSearch"
              :items="relationCandidates"
              :item-title="(t: TaskSummary) => `#${t.id} ${t.title}`"
              item-value="id"
              :loading="relationSearching"
              no-filter
              placeholder="Search by title, description or #id"
              density="comfortable"
            />
          </v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn variant="text" @click="showAddRelation = false">Cancel</v-btn>
            <v-btn color="primary" :loading="addingRelation" @click="addRelation">Add</v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>
    </template>
  </div>
</template>

<style scoped>
@media (max-width: 959.98px) {
  .task-detail-layout {
    flex-direction: column;
    flex-wrap: nowrap;
    gap: 16px;
    margin: 0;
  }
  .task-detail-layout > .v-col {
    display: contents !important;
  }
}
.activity-log {
  max-height: 420px;
  overflow-y: auto;
  padding: 8px;
  border-radius: 4px;
  background: rgba(var(--v-theme-on-surface), 0.03);
}
.activity-row {
  padding: 4px 0;
}
.description-html :deep(p) {
  margin: 0 0 0.5em;
}
.description-html :deep(p:last-child) {
  margin-bottom: 0;
}
.description-html :deep(ul),
.description-html :deep(ol) {
  margin: 0 0 0.5em;
  padding-left: 1.5em;
}
.description-html :deep(blockquote) {
  margin: 0 0 0.5em;
  padding-left: 0.75em;
  border-left: 3px solid rgba(var(--v-border-color), var(--v-border-opacity));
  color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
}
.description-html :deep(code) {
  background: rgba(var(--v-theme-on-surface), 0.08);
  border-radius: 4px;
  padding: 0 4px;
}
</style>
