# pinboard

[![Sponsor on GitHub](https://img.shields.io/badge/GitHub-sponsor-EA4AAA?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/uncikmarek)
[![Support on Ko-fi](https://img.shields.io/badge/Ko--fi-support-FF5E5B?logo=kofi&logoColor=white)](https://ko-fi.com/rackmarten)

A work database with a human UI, and the front half of a pair:

- **pinboard** (this repo) holds projects, tasks, comments, labels, agent
  definitions, budgets and releases, with a mobile-friendly PWA on top. It
  holds no credentials and has no access to anything else.
- **[foreman](https://github.com/rackmarten/foreman)** is the agent runner. It polls pinboard for queued
  tasks, runs each one as a Claude Code session in its own clone of the
  repo, opens a pull request and reports back. Nothing calls into it.

You plan and review in pinboard; foreman picks up what you queue and does it.

<p align="center">
  <img src="docs/screenshots/demo.gif" width="100%" alt="A 30-second walk through the demo data: the task list narrowed to one project with a story and its children grouped under it, the story's page with a review checklist item being ticked, Needs you with an open question and the review queue, then the plan view">
</p>

> **Scope.** This is the author's homelab tooling, published in case it is
> useful. It works for one operator and a handful of repos; it is not a
> product, and there is no hosted version.

## Screenshots

<p>
  <img src="docs/screenshots/task-list-dark.png" width="49%" alt="Task list in the dark theme: tasks from several projects with type, executor, priority, effort and status, and a story with its children grouped under it">
  <img src="docs/screenshots/task-list-light.png" width="49%" alt="The same task list in the light theme">
</p>

<p>
  <img src="docs/screenshots/task-detail-dark.png" width="49%" alt="A story's detail page: latest handoff, a review checklist with one item ticked, the description, and its children in run order with statuses and a blocked-by note">
  <img src="docs/screenshots/inbox-dark.png" width="49%" alt="Needs you: an open agent question with three options and a recommended one, above the review queue with a handoff summary and checklist">
</p>
<p>
  <img src="docs/screenshots/plan-dark.png" width="49%" alt="Plan view: budget left in the period, spend in the current session window, and queued tasks laid out across upcoming windows, with the weekly and session % calibration">
</p>
<p>
  <img src="docs/screenshots/phone-task-list-dark.png" width="24%" alt="Task list at phone width">
  <img src="docs/screenshots/phone-inbox-dark.png" width="24%" alt="Needs you at phone width, with an open question">
</p>

All the data in them is made up. `scripts/screenshots.sh` regenerates them:
it builds this checkout, seeds a throwaway stack with demo data
(`scripts/demo-seed.mjs`), captures with headless Chromium in the pinned
Playwright image and tears the stack down again. `scripts/screenshots.sh
--video` does the same for the demo clip at the top
(`scripts/capture-video.mjs`). It needs Docker with the compose plugin, and
nothing else on the host.

## Quickstart

You need Docker with the compose plugin, and an Anthropic credential for the
agent side (see below).

    git clone https://github.com/rackmarten/pinboard.git
    cd pinboard
    cp .env.example .env

Edit `.env` and set at least:

    POSTGRES_PASSWORD=<something long and random>
    ANTHROPIC_API_KEY=<your key>
    COMPOSE_PROFILES=runner

Then:

    docker compose up -d

The UI is on **port 8095** (`http://<host>:8095`, change it with `APP_PORT`).
`docker compose ps` should show `pinboard-db`, `pinboard-app`,
`pinboard-backup` and `pinboard-foreman` running, and
`curl http://localhost:8095/health` answers `ok`.

Leave `COMPOSE_PROFILES` unset to run pinboard alone, without the runner.

To build both images from source instead of pulling them (for contributors,
with a foreman checkout next to this one at `../foreman`):

    docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build

`scripts/smoke-public-stack.sh [--build|--image]` runs that whole path end to
end: it brings the stack up under its own project name, checks both health
paths, queues a task through the API, waits for foreman to pick it up and
tears everything down again.

### Before foreman can do real work

The runner starts with nothing to work on. In the UI:

1. Set a **budget period** on the default license (Plan page): the planner
   starts nothing while no period covers the current time.
2. Create an **agent** (Settings → Agents): a name, model and autonomy level,
   attached to the default license, with executor `cli` (the form's
   default). foreman only hands queued tasks to `cli` agents; `cli-host` is
   the chat persona and `8ball` the LLM gateway executor, reached only
   through a routing rule.
3. Create a **project** per repository, with `localPath` set to
   `<org>/<repo>` and `repoUrl` to its GitHub URL.
4. Set `GH_TOKEN` in `.env` (a token with repo and workflow access to those
   repositories) so foreman can clone, push and open pull requests.
5. Create a task, set its executor to `agent`, and queue it.

foreman's README covers its internals: how a run is set up, the autonomy
levels, the post-PR pipeline and its own configuration.

## What you need from Anthropic

foreman runs [Claude Code](https://docs.anthropic.com/en/docs/claude-code).
Either of these works:

- `ANTHROPIC_API_KEY`: an API key from the Anthropic Console, billed per
  token. The simplest choice.
- `CLAUDE_CODE_OAUTH_TOKEN`: a long-lived token from `claude setup-token`,
  which runs against a Claude subscription instead.

pinboard's budget views track spend per license (seat); set a license's
allowance in the UI to have the planner hold autonomous work back before it
runs past it.

## Configuration

`.env.example` lists every variable. The ones you are most likely to set:

| Variable | Default | What it does |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | (required) | Database password |
| `APP_PORT` | `8095` | Host port of the UI and API |
| `COMPOSE_PROFILES` | unset | `runner` starts the foreman runner too |
| `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` | unset | Claude credential for the runner |
| `GH_TOKEN` | unset | GitHub token the runner pushes and opens PRs with |
| `PINBOARD_TAG`, `FOREMAN_TAG` | `latest` | Image tags to run |
| `PINBOARD_IMAGE`, `FOREMAN_IMAGE` | `ghcr.io/rackmarten/...` | Image names, for a fork's own images |
| `PINBOARD_PUBLIC_URL` | `http://localhost:8095` | Base URL that notification links open |
| `PINBOARD_SQL_DIR`, `PINBOARD_BACKUP_DIR` | named volumes | Host paths for the database and dumps |
| `BACKUP_RETENTION_DAYS`, `BACKUP_KEEP_MIN` | `7`, `3` | Dump retention |
| `PUSH_TIME_ZONE` | `Europe/Bratislava` | Your time zone (e.g. `Europe/Berlin`). Its midnight starts the planner's budget day, and push quiet hours are counted in it. An unknown zone makes the budget day use the server's zone instead, with a warning in the log |

Optional integrations, each off until its variables are set (startup logs one
`mail:`, `push:`, `root grants:` and `usage tracking:` line saying which are on):

| Integration | Variables |
| --- | --- |
| Daily digest mail | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `DIGEST_TO` (default: the SMTP account), `DIGEST_HOUR` |
| Phone push via [ntfy](https://ntfy.sh) | `NTFY_URL`, `NTFY_TOKEN_PINBOARD`, `NTFY_TOPIC`, `PUSH_QUIET_START`/`END`, `PUSH_DIGEST_AT`, `PUSH_TIME_ZONE` |
| Reverse-proxy root grants | `PINBOARD_PROXY_SECRET` |
| Per-person identity behind a reverse proxy | `PINBOARD_PROXY_SECRET`, `PINBOARD_USER_HEADER` |
| Usage tracking to a central usage store | `USAGE_ENDPOINT`, `USAGE_DASHBOARD_URL` |

There is no login screen: pinboard trusts its network. Keep it on a private
network or behind an authenticating reverse proxy, never directly on the
internet.

## This repo's own deployment

The author runs pinboard on a dedicated host with `scripts/deploy.sh` (builds
from source via `docker-compose.dev.yml`, never starts the runner) and checks
it with `scripts/healthcheck.sh`; foreman runs on a separate machine from its
own compose file. `scripts/measure-polls.sh <base-url> <task-id>
<chat-thread-id>` prints a table of every endpoint the PWA polls (raw and
gzip size, fastest of three round trips); point it at the busiest task and
thread to spot a poll that has grown heavy.

- Hostname: `pinboard`
- Working directory: `/app`

### API reference

No auth beyond `tailnet-trust` (`@rackmarten/server-kit`) - single
user, tailnet only.

Every endpoint below lives under `/api` (the shared server-kit URL
convention): `GET /tasks/12` in this table is `GET /api/tasks/12` on the
wire, e.g. `curl -s http://pinboard:8095/api/tasks/12`. The root paths are
the PWA's pages (`/tasks/12` opens the task in a browser). `/health` stays at
the root. Old root API calls are no longer aliased.

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Liveness + DB check |
| `GET /projects` / `POST /projects` | List / create projects (`localPath` is the local checkout's path relative to `work`'s workspace root, e.g. `my-org/my-repo`; used by `work plan sync`) |
| `GET /projects/:id` / `PATCH /projects/:id` | Read / update a project. `reviewMode` is `standard` or `playtest` (400 otherwise). `defaultReasoningEffort` is `medium`, `high` or `null` (see "Reasoning effort"). `budgetPriority` is an integer 0-1000 (default 50) and `dailySharePercent` a number 1-100 or `null` (no cap), see "Project budget priority and daily share" |
| `GET /projects/:id/handoffs?limit=` | Latest handoffs for a project, most recent first - powers `work plan sync` |
| `GET /tasks?projectId=&status=&phase=&taskType=&executorMode=&parentTaskId=&q=&doneSince=&view=` | Filtered task list. `status` and `phase` take comma lists; `phase` (see "Phases and stories", an unknown one is a 400) is narrowed by `status` when both are given. Each row carries `parentTaskId` (from `parent`/`child` relations, `null` if none); `parentTaskId=` lists that task's children. `q` matches the id (`12` or `#12`) or title and description keywords. `doneSince=<ISO time>` keeps `done` tasks updated after it. `view=summary` leaves out `description`, the repair notes, the root-grant and session fields, which is what the PWA's lists ask for. A `story` row also carries its `rollup` (see "Phases and stories") |
| `GET /tasks/counts` | Task counts as `[{status, phase, projectId, count}]`, for the Dashboard; per-phase counts are the sum over a phase's rows |
| `POST /tasks` | Create a task. `status`/`taskType`/`executorMode` must be known values (list in `app/src/task-model.ts`) or it's a 400; an old status name (`backlog`, `planned`, `executing`, ..., see "Task statuses") is rewritten to its current one. `reasoningEffort` is `medium`, `high` or `null`. Same rules on `PATCH /tasks/:id`, and both refuse a system status with a 400 (see "Task statuses") |
| `GET /tasks/:id` | Task detail, including its `parentTaskId`, labels, open asks, `stackOn` (see "Playtest review") and, on a `story`, its `rollup` (see "Phases and stories") |
| `PATCH /tasks/:id` | Update a task. `status` takes only the manual statuses (`idea`, `defined`, `queued`, `rework`, `done`, `rejected`); any other is a 400 that names the way in (`/claim` for `in_progress`, `/pipeline` for the rest). Resending the status the task already has passes. When a child of a `story` task reaches `done`/`rejected` (here, via `/complete` or the pipeline) and all its siblings are too, the story moves to `done` with a `status` event from `system`/`pinboard`. A `story` is never ranked runnable by `/plan` |
| `GET /tasks/:id/comments` / `POST /tasks/:id/comments` | Task discussion thread |
| `GET /tasks/:id/root-grant` | Root grant state: `{ active, ctids, expiresAt, grantedAt, grantedBy }`. What a root proxy asks before every call |
| `POST /tasks/:id/root-grant` | Operator only (see "Root access"): `{ ttlHours? }` (default 4, max 24) grants the task's `rootScope` and queues it |
| `DELETE /tasks/:id/root-grant` | Revoke a grant now. Open to anyone |
| `GET /events?taskId=&projectId=&beforeId=&limit=&types=&since=&until=&to=` | The journal: every task, project, chat and config change, newest first, keyset-paged by `beforeId`. `since`/`until` (ISO dates, a malformed one is a 400) bound `createdAt`; `to=<status>` keeps only status transitions into that status (the `status` and `pipeline` events), e.g. `to=rework&since=...` for the past week's reworks. Writes with no explicit `actorType`/`actorName` are attributed from `x-pinboard-actor: <type>:<name>`, else `x-pinboard-client: pwa` (human/operator, or human/`<user>` behind a proxy that names people, see "Usage tracking"), else `system/api`. Payloads older than 3 months are pruned nightly at 03:00; the rows stay |
| `GET /releases` | Releases view: every project with probed deploy targets, each target's deployed and default-branch sha, pending count and commits, and the project's latest Deploy-now request |
| `PUT /releases/targets/:projectId` | foreman's probe replaces a project's targets: `{ targets: [{ host, app, deployedSha, mainSha, pendingCount, pendingCommits, probeError, release?, deployedVersion? }] }` |
| `POST /releases/deploys` | One `deploy-service.sh` step finished: `{ repo, host, app?, sha?, outcome: succeeded\|failed, taskId?, requestId?, durationMs? }`, journaled as `deploy` |
| `POST /releases/:projectId/deploy` | Deploy now: queues a request (409 if one is already queued or running for that project) |
| `POST /releases/:projectId/release` | Release to production: `{ bump?: patch\|minor\|major }` (default patch) queues a `kind: release` request. 400 unless the project's probe reported a release target, 409 if any request is already queued or running for it |
| `POST /releases/requests/claim` / `POST /releases/requests/:id/finish` | foreman claims the oldest queued request, deploy or release (204 when none; a deploy running over 45 minutes or a release over 90 is failed as abandoned first) and reports `{ ok, output, version? }` |
| `GET /notifications?unread=&beforeId=&limit=` / `GET /notifications/unread-count` | Things needing attention, derived from journal events by `app/src/notifications.ts` (failures, review, approval, questions, completions; never a human's own action). Global read state, no per-operator split yet |
| `POST /notifications/:id/read` / `POST /notifications/read-all` | Mark read |
| `POST /push/test` | Publish a test notification to pinboard's ntfy topic; `{ sent: true }`, 503 when ntfy isn't configured, 502 when the publish failed |
| `POST /alerts/grafana` | Grafana webhook contact point: one task and push per alert, see "Grafana alerts" |
| `POST /tasks/:id/claim` / `POST /tasks/:id/complete` | Zero-autonomy write path - body `{actorType, actorName}`, stamps a `task_events` row. `claim` moves the task to `in_progress`, also takes an optional `leaseSeconds` (I4a's agent-runner claim) and 409s while an existing lease is still live |
| `POST /tasks/:id/reject` | I4b's review-queue reject - body `{actorType, actorName}`, moves the task back to `rework` |
| `POST /tasks/:id/control` | I4c's running-workers stop/kill - body `{actorType, actorName, action: "stop"\|"kill"}`, sets `controlAction`/`controlRequestedAt` for `foreman`'s runner to notice and act on |
| `GET /pipeline/next` | every task currently in the post-PR pipeline, with what a stateless poller needs to act - stage, when it entered it, attempt count, the project's slug/`localPath`/`autoDeployAllowed`, and the task's latest PR url/branch/repo. Oldest stage first, so a backlog drains in the order it built up. Nothing drives this yet; #154's increment 2 builds the poller |
| `POST /tasks/:id/pipeline` | advance, park or hand back one task - body `{actorType, actorName, to, repairReason?, repairContext?, reviewReason?}` (`reviewReason`: `migration`/`no_auto_deploy`/`production`, only with `to: review`). The legal moves live in `app/src/pipeline.ts` and are checked here in one place, so a poller bug can't walk a task into a state the UI has no meaning for; an illegal move is a 409 naming what *was* allowed. A handback to `queued` requires a `repairReason` (`ci_failed`/`merge_conflict`/`deploy_failed`) and carries the evidence in `repairContext`. a handback to `queued` is refused unless the task is `executorMode: agent`; a `human+agent` task is parked in `rework` with the same `repairReason`/`repairContext`, and a later PATCH from `rework` to `queued` keeps them (any other PATCH to `queued`/`rework` clears them). Records one `pipeline` task event per transition |
| `POST /tasks/:id/handoff` | Records a `handoffs` row (usage fields, `next`, an optional markdown TL;DR `summary`, an optional review `checklist` (array of strings, at most 50), the `model` the run used, etc.) and leaves the task's status alone (a handoff is an event; the caller moves the task on) - body as above plus the handoff fields and an optional `agentName` |
| `GET /tasks/:id/checklist` | The review checklist: `{handoffId, items: [{item, checked, note, checkedAt, checkedBy}]}`, the latest handoff's items merged with the reviewer's ticks. Ticks are stored per item text, so they survive a new handoff wherever an item is unchanged, and an item the new handoff dropped is no longer listed. `items` is empty when the latest handoff has no checklist |
| `PATCH /tasks/:id/checklist` | Tick, untick or note one item - body `{actorType, actorName, item, checked?, note?}` (an empty `note` clears it). 400 for an item not on the latest checklist. Returns the merged checklist |
| `POST /tasks/:id/asks` | a run's structured ask - `{kind: "question"\|"assumption", question, context?, options: [{label, rationale?, recommended?}], defaultOption?, threadId?}`. A question needs 2-4 options with exactly one `recommended`, or none for a free-text question; an assumption needs none. A new question notifies (kind `question`) with its text as the body. `GET /tasks/:id` returns open asks and those answered in the last 7 days as `asks` |
| `GET /asks?status=open&taskId=` | Asks across all projects (newest first, max 200), each with `taskTitle`/`taskStatus`/`projectSlug`/`projectName`; `status` takes a comma list |
| `POST /asks/:id/answer` | `{option?, text?}` (a question needs one of them; an assumption answered this way is `accepted`). Posts the answer into the ask's thread (or the task's latest one) as a human message, so a session waiting in `work task ask` picks it up, and moves a `needs_input` task back to `queued` (a `root-access` task with an ended grant lands in `rework`, as with `/pipeline`). 409 once already answered |
| `POST /asks/answer-recommended` | Answers every open question with its recommended option |
| `POST /asks/:id/veto` | Assumptions only: `{text}` (required). Marks it `vetoed`, posts the veto into the thread, and moves the task to `rework` with the text as the status event's reason |
| `GET /tasks/:id/events?type=&limit=` | The task's append-only audit trail (claim/comment/handoff/complete, each with actor provenance), oldest first. `type` keeps one event type; `limit` (a positive integer, else a 400; above 500 it is capped at 500) keeps only the newest that many, which is what the PWA polls (`type=activity&limit=50` on a task's page, `limit=1` on Workers) |
| `GET /tasks/:id/chat-thread` | I9: the task's current session chat thread (most recently updated), 404 if none - see `GET /chat/threads?taskId=` below |
| `GET /chat/threads?projectId=&taskId=&status=&awaitingAgent=` / `POST /chat/threads` | I8/I9: chat threads - `taskId=<id>` filters to one task's session thread, `taskId=none` excludes task-scoped threads (used to keep I8's planning-chat poller and PWA list from touching them) |
| `GET /chat/threads/:id/messages` / `POST /chat/threads/:id/messages` | Thread messages - posting flips `awaitingAgent` to whichever role didn't just speak |
| `POST /chat/threads/:id/events` / `GET /chat/threads/:id/events?since=&turn=&limit=` | the live-session transcript (tool calls, text deltas, thinking, cost ticks). **With no `since`, GET returns the *newest* `limit` rows (default 500, oldest-first in the response) - the live tip.** With `since`, it replays forward from that id. returning the oldest page instead pinned a caller to a stale high-water mark, so a thread past 500 events could never reach what was happening now. POST takes a **batch** (`{events: [{kind, payload?, turn?, seq?}]}`, max 500) because a live turn emits hundreds of deltas and one request each would cost more in HTTP than in inference; GET replays from an id so reloading mid-turn doesn't lose the transcript. Every POST also trims the thread back to its 2000-event cap and reports how many rows that dropped |
| `GET /chat/threads/:id/permission-rules?turn=&includeRevoked=` / `POST` / `DELETE /chat/threads/:id/permission-rules/:ruleId` | what "don't ask again" granted, in the Claude Agent SDK's own rule shape (`{toolName, ruleContent?, behavior, scope, turn?}`) so foreman's `canUseTool` hands it straight back to the SDK - pinboard stores rules and never matches them itself. `scope: "thread"` is the real "don't ask again"; `scope: "turn"` needs a `turn` and stops applying when it ends. DELETE revokes (sets `revokedAt`), it doesn't delete |
| `POST /chat/threads/:id/permission-decision` | the operator's answer to a `permission_request` - `{requestId, behavior: "allow"\|"deny", updatedPermissions?, message?}`. Keyed by `requestId` rather than inferred from "the most recent human message after the question" (what `permission-server.ts` had to do), because that inference cannot tell two concurrent requests apart and has nowhere to carry the rule a "don't ask again" creates. `updatedPermissions` is the Agent SDK's own `PermissionUpdate[]`, passed through untouched. Recorded on the transcript and delivered on both streams |
| `POST /chat/threads/:id/question-answer` | the operator's picks for a `question` event - `{requestId, answers: {"<question text>": "<answer>"}, annotations?}`. Its own route rather than a reuse of permission-decision: an approval is allow/deny plus SDK permission updates pinboard passes through opaquely, while this is free text that ends up inside the tool's own input, so every value is validated as a string here (a non-string would reach the model as `[object Object]`, and an empty map would stop the session waiting while handing the tool the same nothing a missed question produces). `answers` is keyed by the question's own text, which is the key the SDK's `AskUserQuestion` schema uses; a multi-select answer is the chosen labels joined with a comma. Recorded on the transcript and delivered on both streams. **First answer wins**: a second POST for the same `requestId` is a 409, because foreman writes its own `question_answer` when its wait times out and a reply landing after that was never delivered to the tool call - recording it would show real-looking answers for a question the agent provably did not have |
| `GET /chat/stream?threadId=` (SSE) | foreman subscribes **outbound** and holds it open, so a human message, a new permission rule, an interrupt or a thread change reaches the live session in under a second instead of on its next poll. No inbound path to that LXC is created - the connection is always foreman's to open. Its own transcript events are filtered out. Heartbeat `: ping` every 20s |
| `GET /chat/threads/:id/stream` (SSE) | the PWA's stream for one thread - everything concerning it, transcript included, so the live transcript renders without polling |
| `POST /chat/threads/:id/interrupt` | the stop button's backend half - signals the live session on the stream (there is a session to interrupt now, not just a process to kill) and records it on the transcript. A stop delivered on the next poll has already let the tool call it meant to stop run |
| `GET /agents` / `POST /agents` | List / create agent definitions - credentials never live here, see `credentialRef` in the schema. `licenseId` is required on create (see `/licenses` below). `executor` must be one of `cli`, `cli-host`, `8ball` (the values foreman runs) or it's a 400, on `PATCH` too; existing rows with another value stay readable |
| `PATCH /agents/:id` | Update an agent, including reassigning `licenseId`. Name isn't patchable |
| `GET /licenses` / `POST /licenses` / `PATCH /licenses/:id` | an account/license under a provider (e.g. a second person's Claude seat) - `{name, provider, linuxUser, tokenEnvVar?, sessionBudgetUsd?, concurrencyLimit?, enabled?}`. `tokenEnvVar` is the name of the env var on foreman holding the seat's OAuth token (e.g. `CLAUDE_OAUTH_TOKEN_PETER`), never the token itself; null means foreman's own login. `sessionBudgetUsd`/`concurrencyLimit` are nullable overrides of the appSettings-level defaults. `recurrenceEnabled`/`recurrenceBudgetUsd` turn on weekly recurring budget periods; the amount must be positive while recurrence is on (400 otherwise). Mirrors `/agents`' CRUD shape - name isn't patchable |
| `GET /labels` / `POST /labels` | List / create labels |
| `GET /plan?licenseId=` | the full work plan - period/session budgets, pacing, the 5h slot timeline, the load verdict and the cost model behind the estimates, all scoped to one license's own budget/usage. Recomputed on every read, never stored. `licenseId` defaults to the `default` license (the 0024 migration's backfill target) when omitted. Returns `concurrency: {global, seat, seatRunning}` - since a past task a license carries its own limit (nullable, inheriting the global default), so the concurrency figure is no longer one global number. `period.recurrence: {enabled, budgetUsd, nextEndsAt}` is the seat's weekly repeat; `nextEndsAt` is where the next auto-created week will end, null when off or there is no period yet. Reading the plan is what rolls a repeating seat over to its next week. `today` (null without a period) is the day budget and agent pace: `{startsAt, endsAt, timeZone, dayBudgetUsd, agentShareUsd, agentAllowanceNowUsd, agentSpentUsd, interactiveReserveUsd, interactiveSpentUsd, nextFreeAt}`, see "Daily budget and agent pace" below. `waiting` lists every queued, agent-eligible task that is not starting right now with its `reason` (and `waitUntil` when waiting helps): a dependency, the budget, today's pace, concurrency, or `behind higher-ranked work` when only the tasks ahead of it hold it back. The *backlog* is still shared across licenses rather than partitioned (see a past task's plan doc) - by design as of #152, since either seat taking the next unrouted task is the point |
| `GET /plan/next?licenseId=&override=` | The dispatcher-facing slice: which task(s) may start right now, or a `waitUntil` when waiting will help (sleep rather than re-poll): the session window is spent but not expired, the agents are at today's allowance (until it covers the cheapest queued task), or today's budget is spent (until midnight). `override=true` skips the budget gates only. A queued task labelled `budget-approved` skips them on its own, without `override`: when the period is spent (or unset), the session window's $ is used up or today's budget or pace says wait, only `budget-approved` tasks start, and their cost isn't held against what is left. A 5h limit Claude itself reported still stops them. `licenseId` defaults to the `default` license when omitted; foreman's dispatcher asks once per enabled license since a past task. `concurrency` is the asking seat's own limit, `concurrencyGlobal` the cross-seat cap and `seatRunning` what that seat already holds - both caps apply (#155) |
| `GET /plan/gate/:taskId?licenseId=&override=` | Whether one specific task may start now - what `work task run <id>` asks, as opposed to `/plan/next`'s "pick me something". Same rules, evaluated with that task as the sole candidate. Same `licenseId` default as `/plan/next`. also returns `budgetUsd`, the `--max-budget-usd` that run may spend, sized from that task's own cost estimate (2x the estimate, floored at $2 and capped at $26 - see `cost-model.ts`'s `runBudgetForEstimate`). also floored at $2 per `estimatedEffort` point (effort 3 gets $6, effort 5 gets $10, effort 8 gets $16, capped at $26), since the estimate is the project mean and would otherwise give every task about $2 (`runBudgetForTask`). A task with no effort keeps the estimate-only budget. Present on refusals too, so a caller never needs a fallback constant |
| `POST /usage` | Spend reported by an interactive Claude Code session (e.g. a session-end hook) - body `{costUsd (> 0), source: "interactive", linuxUser, sessionId}`. `linuxUser` picks the license whose `linuxUser` matches (unknown user: 400). Returns `201 {id}`; the same `(sessionId, costUsd)` posted again within a minute is not stored twice and returns `200 {id, duplicate: true}` (kept in memory, so a restart inside that minute can let one duplicate through). It counts toward the period and session spend `GET /plan` reports and dispatch gates on (the period budget is the whole seat's week, by hand or by agent), toward the governor's calibration, and shows separately in the usage view (`GET /usage/summary`'s `interactive`). The `sessionId` is stored, so `GET /now` can sum a story's interactive spend and a session that reported its cwd to `POST /session-links` is counted toward that project |
| `POST /otlp/v1/metrics` / `POST /otlp/:linuxUser/v1/metrics` | Claude Code's OpenTelemetry metrics over OTLP/HTTP JSON (protobuf is refused with 415). Only `claude_code.cost.usage` is read; every other metric and attribute (account ids, email) is ignored and never stored. Its points are summed per `(pinboard.linux_user, session.id)` and each sum is recorded exactly like `POST /usage` (source `interactive`, gated like any other spend), so a session writes one usage row per export interval it was active in (60 s by default). A row is timed at its latest point, or at server time when that is more than 10 minutes off. When the `pinboard.linux_user` attribute is missing (a client may start Claude Code with its own `OTEL_RESOURCE_ATTRIBUTES`, hiding the one in settings, as the desktop app does), the `:linuxUser` path segment (up to 64 characters) supplies it; the attribute wins when both are present. It is a path segment because Claude Code's exporter drops a query string from the endpoint. Delta temporality only (Claude Code's default); cumulative points, points without a linux user or `session.id` and users with no license are dropped and reported in an OTLP `partialSuccess`. Each export with cost points logs one line (`otlp export` at info, or a warning `otlp export: cost points dropped`; exports without cost points log at debug) with the metric names, cost point count, temporalities, whether the path named a linux user, the attribute keys of dropped points and the reasons, each list capped; attribute values and user names are never logged (the `partialSuccess` message returned to the client does name an unknown user). Returns `200` for a JSON object, `400` for anything else (including a gzip-compressed body: leave `OTEL_EXPORTER_OTLP_COMPRESSION` unset), `415` for protobuf, and `500` if an insert fails, which exporters do not retry, so that export's remaining cost is lost rather than counted twice. A machine opts in with these in its Claude Code settings `env`: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=<pinboard origin>/api/otlp/<the license's linux user>/v1/metrics`, `OTEL_RESOURCE_ATTRIBUTES=pinboard.linux_user=<the same user>`. Opting in replaces a `POST /usage` session-end hook on that machine: remove the hook in the same step, or the session is counted twice. Unattended agent runs, whose spend already arrives with the handoff, must opt out through command-line settings (`claude --settings '{"env":{"CLAUDE_CODE_ENABLE_TELEMETRY":"0"}}'`), since the user's settings `env` takes precedence over the process environment |
| `POST /session-links` | An interactive Claude Code session touched these tasks (e.g. a hook that saw `work task show <id>`), and/or reports its working directory (e.g. a session-start hook) - body `{sessionId, cwd?, taskIds?: [positive ints], at?: ISO time}`, with `taskIds` or a non-empty `cwd` (`at` defaults to now). One row per `(sessionId, taskId)`; ids that are not tasks are skipped. A repeat report widens the first/last-seen window and replaces `cwd` only when it carries one. A `cwd` also attributes the session to a project: a path segment equal (case-insensitive) to a project's slug or to the repo name (last segment) of its `localPath`, the deepest matching segment winning, so `C:\Projects\Games\Mods\MyMod` and `/home/me/projects/my-org/mymod/src` both go to `mymod`. On the same segment a slug beats a repo name, an active project an archived one. A later cwd that matches another project moves the whole session (all its spend) there; one that matches nothing keeps the earlier project. That session's interactive spend is then summed per project per day. Returns `{linked: <rows written>, projectId: <the session's project, or null>}` |
| `GET /now` | `{generatedAt, stories, finishedSessions}`. `stories`: open (not done/rejected) stories with a child in the queue, a run, the post-PR pipeline, review, `needs_input` or `rework`, or with journal or session activity on the story or a child in the last 14 days. Each has `project {id, slug, name}`, `progress {done, total}` (children, rejected ones left out), `running` (children in `in_progress`), `waiting` (`ask`: open questions on the story or a child; `review`: children in `review`; `human`: human-executor children in `queued`/`defined`), `next` (first queued child in dispatch order: priority, then oldest), `sessions` (last 3 linked to the story or a child, newest first), `interactiveCostUsd` (interactive spend of those linked sessions, each usage row once) and `lastActivityAt`. Stories waiting on something come first, then by `lastActivityAt`. `finishedSessions`: up to 20 linked sessions seen in the last 90 days, newest first, whose every task belongs to a done/rejected story (a story counts as itself, a child as its parent story, a task with no story as itself), each with the `stories` it touched |
| `POST /usage/events` | server-kit's usage relay for the PWA's tracker (views, active time, `data-track` clicks), stamped with the caller the server resolves and passed on to `USAGE_ENDPOINT`. Always `204`. See "Usage tracking" |
| `GET /usage/models?since=YYYY-MM-DD` | Agent runs per model since the date (default the last 28 days): `{since, models: [{model, runs, totalCostUsd, meanCostUsd, tasks, sentBackTasks, sendBackShare}]}`, busiest first. A run is a handoff, grouped by its `model` (an older handoff without one falls back to its agent's model, else `unrecorded`). `sendBackShare` is the share of the model's tasks that moved into `rework` (including a reviewer's reject) while that model's run was their latest. Stories are left out. A bad date is a 400. foreman's `work usage models` prints it |
| `GET /usage/my-time?weeks=8` | The "My time" tab: everyone's waiting-on-a-human figures per week (`waiting[]`: `asks`, `review`, `defined`, `humanQueued`, each `{count, medianHours, meanHours, totalHours}`), plus `usageDashboardUrl` (`USAGE_DASHBOARD_URL`, or null) |
| `POST /plan/session-limit` | record where Claude said the 5h session window actually resets - body `{resetsAt, licenseId?, taskId?, rawError?}`. foreman posts this after parsing `You've hit your session limit - resets <time> (UTC)` out of a failed run. This is the only ground truth pinboard gets about the boundary; everything else is inferred from spend |
| `POST /plan/session-reset` | Body `{licenseId?}`. Forget the seat's derived session spend and any session-limit report made before now, so dispatch can resume when pinboard's estimate is wrong. Returns the license |
| `GET /plan/session-limit?licenseId=` | The currently-live reported reset for a license, or `null` once it has passed. Diagnostic - the plan already folds it in - but it answers "why is the dispatcher asleep?" in one call |
| `GET /plan/periods?limit=&licenseId=` / `POST /plan/periods` | List (optionally filtered by license) / create budget periods - body `{budgetUsd, endsAt, licenseId?, startsAt?, note?}`. `licenseId` defaults to the `default` license on create; a period's license can't be changed after creation |
| `GET /plan/periods/current?licenseId=` | The period containing now for one license, 404 if none does. `licenseId` defaults to the `default` license |
| `PATCH /plan/periods/:id` | Update a period's budget, dates or note |
| `GET /settings/planner` / `PUT /settings/planner` | Session window budget, cold-start task cost, the global concurrency limit, `useEffortScaling` (default `true`), `interactiveSharePercent` (share of each day's budget kept for interactive sessions, default `40`) and `burstPercent` (how far agents may run ahead of an even daily pace, in percent of the day budget, default `10`); both percents are integers 0-100, editable in the Plan screen's settings. Other unset fields fall back to the `GOVERNOR_*` env defaults |
| `POST /tasks/:id/labels` / `DELETE /tasks/:id/labels/:labelId` | Assign / remove a label |
| `GET /budget/today?sessionId=&cwd=&licenseId=&linuxUser=` | Today's budget for a session-start hook: `{line, project}`. `line` is one sentence, `Today: $X of $Y used (agents $A, you $B of $R reserve).`, followed by a sentence about the session's project while its daily share is spent and not acknowledged today. With nothing left in the period, or no period set, `line` says so instead of a `$0.00` day (`This week's budget is spent ($X over), until Sat 01:00. Agents run only budget-approved tasks; you can keep working.`, the reset in the plan's time zone) and `shareSpent` stays false for every project. `project` is `{id, slug, name, spentUsd, shareUsd, shareSpent, acknowledged}` (`shareUsd` null without a share) or `null`: the project the `cwd` resolves to (same matching as `POST /session-links`), else the one the session id was attributed to earlier. The license is `licenseId`, else the one running as `linuxUser` (unknown: 400), else the default |
| `POST /budget/ack` | `{projectId}`: the operator saw that project's spent share; `GET /budget/today` leaves its sentence out for the rest of the local day. Idempotent; returns `{projectId, day}`, 404 for an unknown project |

#### Weekly cycle

The weekly cycle (the "since reset" totals, the governor's weekly readings and
the implied dollars per 1%, and the next reset `work usage status` reports)
follows the default license's current budget period: it starts when the period
starts and resets when it ends. The reset day and hour are only a fallback for
when no period covers now: the governor uses `GOVERNOR_RESET_DAY_OF_WEEK` and
`GOVERNOR_RESET_HOUR` (default Friday 14:00), the usage totals use the reset
set on the Usage screen, which starts from those. They are read in the
server's time zone, so UTC in the container.

#### Daily budget and agent pace

The period budget is spread over its days. Each local day (midnight to
midnight in `PUSH_TIME_ZONE`, default `Europe/Bratislava`) gets what was left of
the period when the day began, divided by the days left, so a day that
underspends leaves more for the rest. A day the period starts or ends in
counts as its fraction (the period's last day gets all that is left). The
figure is derived from the period and the spend before the day, so it stays
fixed for the day unless the period itself is edited.

`interactiveSharePercent` of the day is kept for the operator's own sessions
(interactive usage and chat threads). Agents get the rest, released evenly
over the day: by any moment they may have spent their share times the
fraction of the day gone, plus `burstPercent` of the day budget, never more
than their share. A new run starts only when its estimate fits under that
allowance and under what is left of the day budget; otherwise
`/plan/next` says why and when it fits again. Once agents and interactive
together have spent the day budget, agents wait until midnight. The period
and 5h window gates still apply on top.

In the last `reserveReleaseHours` of the period (default 12, 0 turns it off)
the operator's unspent reserve is released too: the agents' share for the rest
of the day becomes the larger of their normal share and the day budget minus
what interactive sessions have spent today. The extra is released evenly from
the start of that window to the period's end (or the day's end, if that comes
first), on top of the normal allowance, and the day total above still caps
agents plus interactive. `GET /plan` reports it as `today.reserveReleasedUsd`
(0 outside the window) and `today.releaseStartsAt`; the Today card says when
it is active. The setting sits next to the other two in the Plan screen's
settings and in `PUT /settings/planner`. A `budget-approved` task skips the
day gates as it skips the others. A task estimated above the agents' whole
share waits for a day with more budget (one that inherits underspend, or the
period's last day). Two limits: a run's cost counts only once its handoff
lands, so runs already going don't hold back the next start; and the slot
timeline is a forecast against the period and 5h windows that doesn't model
the day gates.

#### Project budget priority and daily share

The dispatcher ranks queued tasks by their project's `budgetPriority`
(higher first, default 50), then task priority, then oldest first, so the
project the operator ranks higher gets the day's budget first.

A project with a `dailySharePercent` gets at most that share of each day's
budget. Its spend today is its agent runs, its chat threads (by their task's
project, else the thread's own) plus the interactive sessions attributed to it by cwd. Once that
reaches the share, its queued tasks wait until midnight with the reason
`<Project> daily share spent, runs tomorrow`, and the rest of the queue
carries on. A `budget-approved` task skips the share as it skips the other
budget gates. The Plan screen's Today card lists every project with a share
and its spend; once the period is spent it shows the spent-week sentence
instead. Both fields are edited on the project page.

`estimatedEffort` is constrained to `1, 2, 3, 5, 8, 13` (a story-point-like
AI effort scale, not engineering time) - the I0 spike found an
unconstrained integer let the model invent a value of `1000`.

**Reasoning effort.** Separate from `estimatedEffort`, which sizes the work,
`reasoningEffort` on a task and `defaultReasoningEffort` on a project say how
hard the model should think when foreman runs it (`claude -p --effort`).
Both are `medium`, `high` or `null`; anything else is a 400, and `null`
clears it. Every task read (`GET /tasks`, `GET /tasks/:id`, and the task
returned by create, `PATCH` and `/claim`) also carries
`effectiveReasoningEffort`: the task's own value, else its project's default,
else `null` (foreman's default). It has no effect on readiness, cost
estimates or the governor. In the PWA it is the "Reasoning effort" select in
the task form (Inherit / Medium / High) and "Default reasoning effort" in the
project form.

**Cost estimates.** The planner estimates each queued task's cost from
completed tasks with a recorded cost (`app/src/cost-model.ts`). Cost rises
with effort, so with `useEffortScaling` on (the default) a task with an
effort gets the mean cost of completed tasks at that effort level, once that
level has 5 or more samples, and otherwise a least-squares
intercept + slope line over every task with an effort. A task with no effort,
or any task with scaling off, gets its project's mean (3+ samples), then the
global mean, then the configured cold-start cost. `GET /plan`'s `costModel`
reports `useEffortScaling`, the line and the per-effort means. Turn scaling
off with `PUT /settings/planner {"useEffortScaling": false}`, no deploy
needed.

A past task: the **post-PR pipeline**. Everything
between an agent opening a PR and the change being live - poll CI, merge,
deploy, healthcheck - is plain code with no judgement in it, so it runs on
foreman's cheap poller rather than inside the agent's session. Pinboard owns
it as state: four `tasks.status` values (`awaiting_ci`, `awaiting_merge`,
`deploying`, `verifying`), a single table of legal transitions between them
(`app/src/pipeline.ts`), and the two endpoints above for a poller to read and
drive them.

They are ordinary `tasks.status` values rather than a separate column on
purpose: the governor counts concurrency with `where status = 'in_progress'`,
so a task entering the pipeline frees its agent slot with nothing new to
teach it. A *failed* stage is deliberately not a status - it puts the task
back to `queued` with `repair_reason`/`repair_context` set, so the existing
dispatch, gating and attempt-cap path picks it up unchanged and a repair loop
ends the same way any other retry does.

#### Task statuses

Thirteen, one meaning each (`TASK_STATUSES` in `app/src/task-status.ts`,
the one module the API and the PWA both build from):

| Status | Meaning |
| --- | --- |
| `idea`, `defined` | Written down; `defined` is ready to be refined and queued |
| `queued` | Waiting for a run |
| `in_progress` | Being worked on, by a person (a claim) or an agent run (a leased claim). The agent concurrency limit counts only tasks an agent run holds |
| `needs_input` | An agent parked on a question nobody answered yet |
| `awaiting_ci`, `awaiting_merge`, `deploying`, `verifying` | The post-PR pipeline, driven by foreman |
| `review` | A human approves the result **before** it lands. With an open PR, Approve merges it (`review -> awaiting_merge`); with no PR (research, a draft), Approve accepts it (`/complete`, `-> done`) |
| `rework` | Sent back, for a human or a requeue |
| `done`, `rejected` | Closed |

Only six are set by hand (`MANUAL_STATUSES`): `idea`, `defined`, `queued`,
`rework`, `done` and `rejected`. They are all the status select, the bulk
edit, `PATCH /tasks/:id` and `work task update --status` offer. The other
seven are system statuses: each means something happened, so only the call
that makes it happen sets it. `in_progress` comes from `POST
/tasks/:id/claim` (`work task claim`), the rest from foreman's run and
poller through `POST /tasks/:id/pipeline`. A PATCH or a create naming one
gets a 400 that says so. In the PWA a task in a system status shows it
read-only with what a person can do instead: Approve in `review` (the same
approve as the review queue: release a hold, merge an open PR, or accept
the result), Answer in `needs_input` (the open question in the inbox, or the
session chat it was asked in), and everywhere Pull out (to `rework`, with a
comment) and Reject (to `rejected`).

A handoff is an event, not a status: `POST /tasks/:id/handoff`
records it and leaves the status alone, and the caller moves the task on.
The pipeline's moves: `in_progress -> awaiting_ci` (the session ended at a
PR) or `-> review` (it ended with work and no PR, for a human to accept),
`awaiting_ci -> awaiting_merge` (green, auto-deploy allowed) or
`-> review` (green but held for a human), `review -> awaiting_merge`,
`awaiting_merge -> deploying`, or `-> done` when the repo has nothing to
deploy, `deploying -> verifying -> done` for every executor mode. There is no
sign-off after a deploy; testing by hand is its own human task in the story.

#### Phases and stories

The UI groups statuses into phases (`STATUS_PHASES` in
`app/src/task-status.ts`): Backlog (`idea`, `defined`), Ready (`queued`),
In progress (`in_progress`), Pipeline (`awaiting_ci`, `awaiting_merge`,
`deploying`, `verifying`), Needs you (`needs_input`, `review`, `rework`) and
Done (`done`, and `rejected`, hidden by default). The task list filters by
phase (the exact status is an advanced filter behind "Exact status", and
the only way to list `rejected`), and the Dashboard counts open tasks per
phase, each split by status and project.

A `story` has no workflow status of its own. It is stored as `defined` while
open (`decomposed`, its old label, is still accepted and stored as
`defined`) and moves to `done` by itself once every child is `done` or
`rejected`; closing it by hand (`done`, `rejected`) still works. The
dispatcher skips a story by its type, whatever its status. What a story
shows is its `rollup`, derived from its children on `GET /tasks` and
`GET /tasks/:id` with one grouped query for the whole list:

- `counts`: children per phase (`backlog`, `ready`, `in_progress`,
  `pipeline`, `needs_you`, `done`), rejected ones left out and empty phases
  omitted.
- `phase`: `needs_you` if any child is there, else `in_progress`, else
  `pipeline`, else `ready`, else `backlog`; `done` when the story is closed
  or every child is `done` or `rejected`. A story with no children is
  `backlog`.

A task held in `review` carries a `reviewReason`, shown on its review card:
`migration` (the diff touches a drizzle migration, so main never carries an
unreviewed one; the card warns to open the PR first), `no_auto_deploy` (the
project has no auto-deploy opt-in) or `production`. It is set by the
pipeline's move into `review` and cleared by any other status change.

Old status names are still accepted on the way in (task create and update,
the `status` filter, the pipeline endpoint; on create and update one that
names a system status is refused like the status itself), so a script or foreman from
before this change keeps working:
`planned`, `todo` and `backlog` mean `defined`, `executing` means
`in_progress`, and `awaiting_review` means `review` with reason `migration`.
A pipeline move to `review` from `awaiting_merge` or `verifying` (the old
post-deploy sign-off) lands in `done`. Migration 0049 moved the stored rows
the same way, and a task left in `handoff` to `rework` with a comment.
A foreman from before the manual-status change still PATCHes `review` for a
run with no PR, which is now refused, so deploy foreman before pinboard; a
current foreman moves through the pipeline and works with either.

A past task adds three guards:

- **Approve merges.** Approving a task in `review` that still has a PR row
  not `merged`/`closed` moves it `review -> awaiting_merge` (comment
  "Approved via review queue - merging.") so foreman merges it, instead of
  closing it over an unmerged branch. `POST /tasks/:id/complete` and
  `PATCH status=done` return 409 while such a row exists unless the body has
  `force: true` (the review queue's "Mark done without merging").
  `PATCH /tasks/:id/pull-requests/:prId` accepts `state` `open|merged|closed`
  so foreman can sync PR state; pinboard itself never calls GitHub. Both PR
  routes also take `baseBranch`, `stackedOnTaskId` and `stackedOnSha` (see
  "Playtest review" below); a PATCH with only those and no `state` leaves the
  state alone.
- **Review checklist.** A handoff can carry a `checklist`; the review card in
  "Needs you" and the task page show it as checkboxes with an optional note
  per item, and the card shows a "3/5 checked" count. Approving with any
  unticked item opens a warning listing them, with a required comment that is
  posted on the task before the approve runs. All ticked, or no checklist,
  approves as before.
- **`needs_input` status.** An agent parked on an unanswered question:
  `queued`/`in_progress -> needs_input` via `POST /tasks/:id/pipeline`, and
  back out to `queued` (operator answered, no `repairReason`, not an
  attempt), `rework` or `rejected`. Pushes "Agent needs input: #id",
  linking to `/chat/<threadId>` when the event payload carries one.
- **Readiness lint** (`app/src/readiness.ts`). Moving an
  `executorMode=agent` task into `queued` (PATCH, or create with
  `status: queued`) returns 422 `{ error, failures[] }` unless: effort is
  set and <= 8, priority > 0, autonomyLevel set, the description is >= 200
  chars with an `Acceptance`/`Done when` line, every other workspace repo it
  mentions as a path or `repo#N` is in `relatedProjectIds`, and no line
  starts with `TBD`, a lone `?`, `Open question(s)` or the word `Decide`,
  also behind a quote, list bullet, unticked `[ ]` checkbox or bold (a
  ticked `[x]` item is settled, and so is "Open questions: none", n/a,
  resolved, settled or answered). `force: true`
  bypasses it; the task form shows the failures and a "Queue anyway" button.
  A move from `in_progress` or `needs_input` is not linted: that is foreman
  handing back a task that already ran, and refusing it strands the task.

A pipeline move to `done` (after `verifying`, or a merge with nothing to
deploy) has `/complete`'s side effects (root grant revoked, a `complete`
event for the releases history and notifications, parent story closed if
this was its last open child). The `depends_on` gate: a target in `review`
with at least one PR and every PR `merged` satisfies it (its change is
already on main, only the human's approval is left), both in
`app/src/dependencies.ts`'s `blockedTaskIds()` and in the PWA's "blocked
by" hints (via the relations endpoint's `otherTask.dependencySatisfied`).

### Playtest review

A project's `reviewMode` is `standard` (the default) or `playtest`, set in
the project form ("Playtest review") or with `PATCH /projects/:id`. Playtest
is for projects where review means playing a build, so a task waiting in
`review` shouldn't hold back the work that builds on it:

- **Stacking.** A task whose `depends_on` targets are all satisfied except
  one, and that one is in `review` with an open PR, is runnable. `GET
  /tasks/:id` returns `stackOn: { taskId, pullRequests: [{ url, repoSlug,
  branchName }] }` for it (otherwise `null`), and foreman cuts its branch
  from that PR's branch and opens its PR against it. Two or more unmerged
  targets still block, as in a standard project. The rule is
  `dependencyGate()` in `app/src/task-model.ts`; the planner, `stackOn` and
  the approve guard all go through `app/src/dependencies.ts`.
- **Approve order.** Moving a task from `review` to
  `awaiting_merge` returns 409 `merge #<id> first` while one of its
  dependencies is unmerged, since a stacked PR contains its parent's branch.
  The review queue shows that message.
- **Rejecting a parent.** When a task moves to `rejected`, each dependent
  with an open PR, or still in progress, gets the comment "Parent #<id> was
  rejected. Rebuild this on main without it.", and those in `review` move to
  `rework`. A dependent that hasn't started now runs
  off main. Sending a parent back to `rework` from the review queue doesn't
  touch its dependents; foreman restacks them once the parent's branch moves.

Nothing drives any of this yet - foreman's poller is #154's increment 2, and
the handbacks that resume an agent are increment 3. Until then this pinboard
simply never sees a task in a pipeline status.


### Usage tracking

pinboard reports which API routes, screens and features are used, and by
whom, to a central usage store, through `@rackmarten/server-kit`'s and
`@rackmarten/ui-kit`'s usage tracking. It is off until `USAGE_ENDPOINT`
points at a usage ingest (the server-kit contract, `POST /v1/events` and
`/v1/inventory`); unset, nothing is recorded or sent. Sending is
fire-and-forget: an unreachable ingest loses events, it never fails a
request.

What is recorded:

- **API calls**: one event per request, with the route pattern
  (`/api/tasks/:id`, never the URL), method, status, duration, actor and
  surface.
- **The PWA** (AppShell's tracker, posting to `POST /api/usage/events`): a
  view per screen (`/tasks/:id`, not the task), active seconds per minute,
  screen and module (the closest `data-module` panel around what was last
  touched; active means the tab is visible, the window has focus and there
  was input in the last 30 seconds), and a click per element marked
  `data-track="<feature>"` (queue, approve, reject, veto, answer, comment,
  deploy now, ...).
- **Inventory**: on startup, the API routes plus the PWA's screens and
  features (`app/src/usage-inventory.ts`, regenerated by
  `UPDATE_USAGE_INVENTORY=1 npm test` in `app/pwa`; the test fails while it
  is stale), which is what "never used" is measured against.

Never ids, free text, request bodies or query strings.

Who the actor is, by the headers pinboard already knows (`identity.ts`'s
`usageActor`):

| Caller | Sends | Actor | Surface |
| --- | --- | --- | --- |
| The PWA | `x-pinboard-client: pwa` (tracker: `x-homelab-client: pwa`, `?client=pwa`) | `human:operator`, or `human:<user>` behind a proxy that names people | `pwa` |
| `work` CLI run by a person | `x-pinboard-actor: human:<os user>` | `human` | `cli` |
| `work` from a Claude Code session, or an agent foreman runs | `x-pinboard-actor: agent:<name>` (`WORK_ACTOR_TYPE`/`WORK_ACTOR_NAME`, else `agent:<os user>` inside Claude Code) | `agent` | `cli` |
| foreman's dispatcher, chat, pipeline and releases services | `x-pinboard-actor: foreman:<service>` (older foreman: `system:foreman`, `agent:foreman-releases`) | `foreman` | `api` |
| Scripts naming themselves (`system:pinboard-backup`, ...) | `x-pinboard-actor: system:<name>` | `system` | `api` |
| Anything else | nothing | `system:api` | `api` |

`x-homelab-actor: <type>:<name>` (server-kit's own header) is honoured too
and wins over these. The headers are self-asserted: they label usage, they
don't authenticate.

Without a login every browser is the same `human:operator`. Behind a reverse
proxy that knows who is calling, set `PINBOARD_USER_HEADER` to the header it
puts the person's user id in; pinboard trusts that header only on requests
that also carry `PINBOARD_PROXY_SECRET`, and then each person has their own
name in the usage data and the journal.

The Usage view's "My time" tab links to the usage dashboard
(`USAGE_DASHBOARD_URL`) and keeps the "waiting on a human" table, which
records nothing new: it is derived from the journal and asks, per week the
wait ended: how long questions took to be answered, how long tasks sat in
`review`, how long `defined` agent tasks waited to be queued, and how long
human-executor tasks sat in `queued`. Journal payloads are pruned after
three months, so older weeks read empty.

Before this, the PWA had a tracker of its own, opt-in per operator, kept in
`activity_events` and `activity_minutes`. Migration 0051 drops those tables
(and `operator_settings`); `scripts/deploy.sh` first copies
`activity_minutes` into the usage store (`app/src/activity-copy.ts`), and
stops the deploy, with the old version still running, if that fails or if
there are rows and no `USAGE_ENDPOINT`. `ACTIVITY_COPY_SKIP=1
./scripts/deploy.sh` drops them uncopied instead. An install that runs the
published image without `scripts/deploy.sh` drops them uncopied.

## Local development

    cd app
    npm install
    npm run dev

Requires a reachable Postgres (`DATABASE_URL`) - either `docker compose up
db` from the repo root, or point at any local Postgres instance.
Dependencies, `@rackmarten/server-kit` included, come from the public npm
registry.

### PWA (`app/pwa`)

    cd app/pwa
    npm install
    npm run dev

Dev mode proxies API requests to the live
pinboard instance in `app/pwa/vite.config.ts` rather than needing a local
backend too.

In production the backend serves the built PWA itself -
`app/pwa/dist` → `./public` at image build time, one container (see
`app/Dockerfile`'s `pwa-build` stage and the `spa` option in
`app/src/index.ts`). Pages use clean URLs (`/tasks/12`, vue-router web
history via ui-kit's `createHomelabRouter`): any page path the server doesn't
know as a file gets `index.html`, and an old `/#/tasks/12` link is rewritten
to `/tasks/12` at boot. The back button closes an open dialog or menu first
(ui-kit's `useBackClose`, wired into every overlay). No frontend login
screen - same `tailnet-trust` gate as the API.

### Tests

    cd app && npm test        # node:test, the server's pure modules
    cd app/pwa && npm test    # vitest, the PWA's pure modules

Both cover the logic that has no UI and no database in it - normalisation,
folding, planning, cost - so the parts most likely to be got wrong twice do
not have to be re-checked by hand. The server suite needs no live Postgres
(its `DATABASE_URL` is a placeholder that nothing connects to). A few
database-backed tests (migrations on an existing database, reasoning-effort
reads) run only when `PINBOARD_TEST_DATABASE_URL` points at a Postgres server
they may create and drop a scratch database on, e.g.
`PINBOARD_TEST_DATABASE_URL=postgresql://test:test@localhost:5433/postgres npm test`. The PWA suite
arrived with a past task and starts with `foldChatEvents`, the chat
transcript's event fold.

### Schema changes

    cd app
    npm run db:generate

Generates a new Drizzle migration under `app/drizzle/` from changes to
`src/db/schema.ts`. Migrations run automatically on app startup
(`src/db/migrate.ts`).


## Backups

`docker-compose.yml`'s `backup` service (`scripts/backup.sh`) runs a
nightly-ish `pg_dump` loop (dump, prune anything older than
`BACKUP_RETENTION_DAYS`, sleep 24h - not wall-clock cron), writing gzipped
dumps to `${PINBOARD_BACKUP_DIR:-/app/backups}` on the host's own disk.

Each run:

- waits for Postgres to accept connections first (the stack restarts
  together on deploys and reboots, and an immediate dump used to hit a db
  that wasn't up yet, leaving empty 20-byte files),
- dumps with `pipefail`, so a failed `pg_dump` fails the run,
- restores the dump into a scratch database (`<db>_restore_check`, dropped
  afterwards) and checks that `projects` and `tasks` row counts are non-zero
  and no higher than live,
- only then moves the file into place. A failed run leaves no file,
  retries after `BACKUP_RETRY_SECONDS` (default 15 minutes), and posts to
  `POST /backups/report`, which journals a `backup` event and raises a
  "Pinboard backup failed" notification (bell + push). Successful runs are
  journaled without a notification.

Foreman reports its own operator-attention conditions (an executor failing, a
seat logged out, the workdir disk full) the same way, to
`POST /health/report` with `{check, status: "failing"|"recovered", project?,
detail?}`: a `health` journal event and a bell entry per transition (task
#321; see foreman's README, "Operator alerts").

Pruning removes dumps older than `BACKUP_RETENTION_DAYS` but always keeps
the newest `BACKUP_KEEP_MIN` (default 3), so a streak of failures can't
age out every good copy.

`./scripts/backup-now.sh` takes one backup immediately and
exits non-zero on failure. `docker logs pinboard-backup` shows every run.

Restoring: `gunzip -c /app/backups/pinboard-<ts>.sql.gz | docker exec -i
pinboard-db psql -U pinboard -d <target db>`. Restore into a fresh database
and copy what you need across, rather than over the live one.

Copying the dumps off the machine is left to whatever backs up the host.

### Upgrading Postgres across a major version

`docker-compose.yml`'s pin (`db` and `backup` services, must move together
since `backup` runs `pg_dump`/`psql` against `db`) is on a major version, not
just a patch. A major Postgres bump changes the on-disk data format, so
pulling the new image and restarting in place crash-loops with "database
files are incompatible with server" - `scripts/deploy.sh`'s plain `pull` +
`up -d` cannot carry a major bump on its own.

`scripts/migrate-postgres-18.sh` (a past task, 16-alpine -> 18-alpine) does the
actual migration: dumps the running cluster with `pg_dump` (the same plain-SQL
format `scripts/backup.sh` already uses and already proves restores cleanly),
moves the old data directory aside (renamed, not deleted), brings up a fresh
cluster on the new image, restores the dump into it, and checks `projects`/
`tasks` row counts match before starting the rest of the stack. Run it by
hand during a maintenance window, after the version bump in
`docker-compose.yml` is already deployed - `docker compose down` briefly
stops the app. The old data directory and the dump it made are left in place
for manual cleanup once the new cluster is confirmed good.

Postgres 16 -> 18 itself carries no SQL-level breaking change expected to
affect this app (Drizzle-generated schema/queries, no reliance on removed
features) - the risk is entirely the data-format jump, which the dump/restore
step above sidesteps rather than using `pg_upgrade` in place. See
https://www.postgresql.org/docs/release/ for the full per-version release
notes if a future bump needs a closer look.

## Support this project

If pinboard saves you time, you can support its development on
[GitHub Sponsors](https://github.com/sponsors/uncikmarek) or
[Ko-fi](https://ko-fi.com/rackmarten):

[![Sponsor on GitHub](https://img.shields.io/badge/GitHub-sponsor-EA4AAA?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/uncikmarek)
[![Support on Ko-fi](https://img.shields.io/badge/Ko--fi-support-FF5E5B?logo=kofi&logoColor=white)](https://ko-fi.com/rackmarten)
