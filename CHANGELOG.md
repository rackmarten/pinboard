# Changelog

All notable changes to `pinboard` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Each `v*` tag
publishes the container image `ghcr.io/rackmarten/pinboard` at that version.

## [Unreleased]

### Added
- A `budget-approved` label lets a queued task run past the budget: when
  the period is spent or unset, or the session window's $ is used up, the
  dispatcher still starts `budget-approved` tasks (and nothing else), and
  their estimate isn't held against what is left. A 5h limit Claude itself
  reported still stops them, and the plan's forecast places them in the
  first window that has the time. Set it with `work task label <id> add
  budget-approved` when something has to be finished.
- `POST /session-links` takes a `cwd` without `taskIds` (a session-start
  hook) and attributes the session to a project: a path segment equal,
  case-insensitively, to a project's slug or the repo name of its
  `localPath`, the deepest match winning, Windows paths included. The
  session's interactive spend can then be summed per project per day. The
  response adds `projectId`.
- A daily budget with an interactive reserve and even agent pacing. Each
  local day gets the period's remaining budget divided by the days left
  (unspent budget carries forward); `interactiveSharePercent` of it is kept
  for interactive sessions and agents get the rest, released evenly over the
  day plus a `burstPercent` head start. Dispatch waits while agents are at
  today's allowance (with a `waitUntil` for when it covers the next task)
  and until midnight once today's total is spent. `budget-approved` tasks
  skip both. The day starts at midnight in `PUSH_TIME_ZONE`, else the
  server's zone.
- `GET /plan` returns `today` (day budget, agent share, allowance so far,
  agent and interactive spend, interactive reserve, `nextFreeAt`) and
  `waiting`, the reason each queued task isn't starting now.
- The Plan screen has a Today card with those figures, lists every waiting
  task with its reason, and edits the interactive share and burst next to
  the other planner settings.
- Projects have a `budgetPriority` (0-1000, default 50) that ranks their
  queued tasks ahead of task priority, and an optional `dailySharePercent`
  (1-100) capping their share of each day's budget, agent runs plus the
  interactive sessions attributed to them. A project at its share waits
  until midnight ("<Project> daily share spent, runs tomorrow") while the
  rest of the queue runs; `budget-approved` tasks skip it. Both are set
  with `PATCH /projects/:id` and on the project page, and the Plan screen's
  Today card lists each project's share and spend.
- `GET /budget/today?sessionId=&cwd=` answers a session-start hook with one
  sentence on today's budget, plus one about the session's project while
  its daily share is spent, until `POST /budget/ack {projectId}`
  acknowledges it for the day.
- Planner settings `interactiveSharePercent` (default 40) and `burstPercent`
  (default 10) in `GET`/`PUT /settings/planner`.
- Usage tracking through server-kit and ui-kit, sent to a central usage
  ingest at `USAGE_ENDPOINT` (off while unset): one event per API call
  (route pattern, method, status, duration), the PWA's views, active time
  per screen and `data-module`, and `data-track` clicks, plus an inventory
  of the API routes, screens and features. Each event names its actor and
  surface: the PWA is the person behind it, `x-pinboard-actor` keeps its
  type (`human`, `agent`, `foreman` or `system`; foreman's older
  `system:foreman` and `agent:foreman-releases` read as `foreman`), with
  `cli` for a named human or agent and `api` for foreman and system
  callers. The "My time" tab links to `USAGE_DASHBOARD_URL`.
- `POST /otlp/v1/metrics`: an OTLP/HTTP JSON receiver for Claude Code's
  OpenTelemetry metrics. `claude_code.cost.usage` points are summed per
  session and recorded as interactive usage, the same as `POST /usage`, so
  clients that never run a statusline (such as the desktop app) are counted
  too. The license comes from a `pinboard.linux_user` resource attribute,
  or from the endpoint path (`POST /otlp/:linuxUser/v1/metrics`) when a
  client's own `OTEL_RESOURCE_ATTRIBUTES` hides it, as the desktop app does;
  only delta temporality is accepted.
  Nothing else from the payload is stored. Each export logs one line with
  metric names, counts and the reasons for any dropped points, without
  attribute values.
- A quality card in the Usage view: per ISO week over the last 8 weeks, the
  send-back rate (moves into `rework` from any status, over the tasks that
  reached `review` or `done`) and runs per finished task (handoffs over the
  tasks that reached `done`), for all projects or one picked project.
  `GET /usage/quality?weeks=8` returns the same figures per week and
  project, plus an all-projects row per week, computed from the journal and
  handoffs (stories left out). No new data is recorded.
- Phases in the UI: the task list filters by phase (Backlog, Ready, In
  progress, Pipeline, Needs you, Done), with the exact status as an
  advanced filter, and the Dashboard counts open tasks per phase, split by
  status and project. `GET /tasks` takes `phase=` (a comma list) and every
  `GET /tasks/counts` row carries its `phase`.
- A task in a system status shows it read-only on its page, with actions
  instead: Approve in `review` (the review queue's approve), Answer in
  `needs_input`, and Pull out (to `rework`, with a comment) and Reject
  everywhere.
- The pipeline accepts `in_progress -> review`, for a run that ends with
  work and no PR.
- Stories carry a `rollup` on `GET /tasks` (`view=summary` too) and
  `GET /tasks/:id`: their children counted per phase (Backlog, Ready, In
  progress, Pipeline, Needs you, Done) and one phase for the story as a
  whole, from a single grouped query for the list. The PWA shows it wherever
  a story used to show a status chip.
- `POST /session-links` records which interactive Claude Code sessions
  touched which tasks, and `GET /now` lists the stories in play right now:
  progress, running children, what each is waiting on (open questions,
  review, human tasks), the next queued child, recent sessions and their
  interactive spend, plus finished sessions whose stories are all closed.
  `POST /usage` now stores the reporting `sessionId` for that spend sum.
- `GET /tasks?view=summary` (list rows without the description, repair
  notes, root-grant and session fields), `GET /tasks?doneSince=<ISO time>`
  (done tasks finished after it) and `GET /tasks/counts` (counts by status
  and project). `GET /tasks/:id` now carries `parentTaskId`, and `q` also
  matches `#12`.
- README screenshots (dark and light task list, task detail, inbox, plan,
  governor, and two at phone width) and `scripts/screenshots.sh`, which
  regenerates them from fictional demo data: it builds a throwaway stack
  under its own compose project, seeds it through the API
  (`scripts/demo-seed.mjs`), captures with headless Chromium in the pinned
  Playwright image and tears everything down again, volumes included.
- A 30-second demo clip at the top of the README, and
  `scripts/screenshots.sh --video`, which records it from the same demo
  stack: a scripted walk through the task list, a story with its checklist
  and children, Needs you and the plan, in the dark theme at 1440x900,
  captured from Chromium's screencast and packed into a GIF with sharp.
- `GET /events` takes `since`/`until` (ISO dates, a malformed one is a 400)
  and `to=<status>`, which keeps only status transitions into that status,
  so "every task that went to rework this week, with its reason" is one
  query.
- Operator time tracking, opt-in per operator and off by default. While on,
  the PWA counts active time (tab visible, window focused, input in the last
  30 seconds) per route and module, and clicks on primary actions marked
  `data-track`, and flushes them every minute and on page hide to
  `POST /activity`. Raw events are kept 90 days, per-minute totals
  indefinitely. A new "My time" tab on the Usage view shows active minutes
  per day, top modules and features, and week-over-week "waiting on a human"
  figures derived from the journal and asks (questions answered, time in
  review, `defined` agent tasks waiting to be queued, human tasks sitting
  queued). New routes `GET`/`PUT /me/settings` and `GET /usage/my-time`.
- `PINBOARD_USER_HEADER`: behind a reverse proxy that sends
  `PINBOARD_PROXY_SECRET`, a header naming the calling person, so each
  operator gets their own journal name and tracking setting instead of the
  shared `human:operator`.
- Per-task reasoning effort with a per-project default, for foreman to run a
  task with `--effort`. Tasks take `reasoningEffort` and projects
  `defaultReasoningEffort` (`medium`, `high` or `null`, anything else is a
  400) on create and `PATCH`, and task reads return
  `effectiveReasoningEffort` (the task's own value, else the project's
  default). The PWA has a "Reasoning effort" select in the task form, shown
  on the task page (an inherited value reads "high (project)"), and a
  "Default reasoning effort" in the project form. Independent of the
  story-point effort: readiness, cost estimates and the governor ignore it.
- Playtest review mode, a per-project `reviewMode` (`standard` by default,
  or `playtest`) for projects whose review means playing a build. In a
  playtest project a task can start while its one unmerged dependency is
  still in review with an open PR. `GET /tasks/:id` then returns that
  dependency as `stackOn`, with its open PRs, so foreman can stack the
  task's branch on the PR branch. A stacked PR can't be approved until its
  parent has merged (409 `merge #<id> first`), and rejecting a parent sends
  its stacked dependents back to rework with a comment. PR rows record
  `baseBranch`, `stackedOnTaskId` and `stackedOnSha` for restacking.
- Review checklists. `POST /tasks/:id/handoff` accepts an optional
  `checklist` (array of strings); clients that send none keep working.
  `GET`/`PATCH /tasks/:id/checklist` read the latest handoff's items with
  their ticks and tick, untick or note one item. Ticks are keyed by item text,
  so they survive a new handoff wherever an item is unchanged. The review card
  in "Needs you" and the task page show the checklist as checkboxes with a
  note per item and a "3/5 checked" count, and approving with unticked items
  asks for a comment, posted on the task before the approve runs.
- `POST /api/usage` records spend reported by an interactive Claude Code
  session (`{costUsd, source: "interactive", linuxUser, sessionId}`), with the
  license resolved from its Linux user. A repeat of the same session and cost
  within a minute is stored once. Interactive spend counts toward the
  period and session spend that gates dispatch and the governor's
  calibration, and shows as its own figure in the usage view.
- A handoff records the `model` the run used, shown on the task page's
  handoff panel with its cost.
- `GET /api/usage/models?since=` compares models: runs, total and mean cost
  per run, and the share of tasks sent back to rework, per model.

### Changed
- The PWA's API client and screen polling now come from `@rackmarten/ui-kit`
  (`createApi`, `ApiError`, `usePolling`, 0.11 and later) instead of local
  copies. Requests keep the `/api` base and the `x-pinboard-client: pwa`
  header, and the readiness lint's 422 still lists every failure. A failed
  poll no longer raises an unhandled rejection, and a poll never starts
  while the previous one is still in flight.
- The default fallback weekly reset is Friday 14:00 (`GOVERNOR_RESET_HOUR`
  was 16), in the server's time zone, UTC in the container.
- With nothing left in the budget period (or none set), `GET /budget/today` and the
  Plan screen's Today card say the week is spent, with the overshoot and when it
  resets, instead of a `$0.00` day, and no project's daily share reads as spent
  in that state, so session starts don't ask for an acknowledgement per project.
- The Plan screen is the only budget screen. The Governor view is gone from
  the nav and router; its useful part moved onto Plan as a Calibration card:
  record the weekly or 5h % reading, see the $ per 1% the last two readings
  imply, and the implied weekly budget ($/% x 100) as a hint next to the
  period budget. The budget-rate and concurrency panels are dropped from the
  UI (set a rate with `POST /governor/rates`). The `/governor/*` API routes
  stay.
- The "My time" tab keeps only the "waiting on a human" table and a link to
  the usage dashboard. `GET /usage/my-time` returns `{weeks, waiting,
  usageDashboardUrl}` and no longer takes `days`.
- Only the manual statuses (`idea`, `defined`, `queued`, `rework`, `done`,
  `rejected`) can be set by hand. The status select, the bulk edit and the
  edit form offer only those, and `PATCH /tasks/:id` and `POST /tasks`
  refuse the system statuses with a 400 naming the way in (`/claim` for
  `in_progress`, `/pipeline` for the rest); resending a task's current
  status still passes. The edit form sends the status only when it was
  changed. The statuses and phases live in one module the API and the PWA
  both build from (`app/src/task-status.ts`). Deploy foreman first: an
  older foreman sets `review` by PATCH, which this refuses; a current one
  moves there through the pipeline and works against either pinboard.
- Stories have no workflow status of their own: an open story is stored as
  `defined` and shows the phase derived from its children. Migration 0050
  makes every `decomposed` story `defined`; `decomposed` is still accepted
  on the way in, as `defined`, and a story created without a status is
  `defined`. A story's status menu offers only `defined`,
  `done` and `rejected`, and `/plan/gate` says a story never runs itself.
- Task statuses: `planned`, `handoff` and `awaiting_review` are gone and
  `executing` is now `in_progress`. `review` means one thing, a human
  approving before the change lands: a green PR held for a human (a
  migration diff, no auto-deploy, production) goes `awaiting_ci -> review`
  with a `reviewReason` the review card shows, and there is no sign-off after
  a deploy (`verifying -> done` for every executor mode, a merge with
  nothing to deploy `-> done`). A handoff no longer changes the task's
  status. Old status names are still accepted on the way in, and an older
  foreman's pipeline moves are translated, so pinboard and foreman can
  deploy in either order. Migration 0049 moves the stored rows (`handoff`
  ones to `rework`, with a comment).
- The PWA asks only for what each screen shows: lists fetch summary rows,
  the Dashboard fetches counts, the inbox only tasks done since the last
  visit, and a task's page no longer loads every task (its relation picker
  searches the server as you type). The task list's free-text box searches
  descriptions on the server, debounced. Polling pauses while the tab is
  hidden and refreshes once when it is visible again.
- API responses are much smaller on the wire. The `keywords` search index
  is no longer sent with tasks or projects (it was about 40% of the task
  list). API responses and the PWA's assets are gzip or brotli compressed
  for clients that accept it. JSON responses carry an ETag and
  `cache-control: no-cache`, so a poll that finds nothing new gets an
  empty 304 instead of the whole list again.
- Compression, ETags and the 304s now come from `@rackmarten/server-kit`
  0.11.0's `createApp`, and the PWA is served through its `spa` option
  again. The PWA's hashed `assets/` files are cached as immutable for a
  year; `index.html` is still revalidated on every load. A request body
  sent with a `Content-Encoding` header is no longer inflated.
- A task's page and the Workers view poll only the tail of a task's
  activity: `GET /tasks/:id/events` takes `type` and `limit` (the newest
  `limit` events, at most 500, oldest first), and task events are indexed
  by task. On a long-running task the page's 5-second events poll went from
  about 85 KB gzipped to 7 KB, and Workers' per-task poll from 85 KB to
  under 300 bytes. Without `limit` the route still returns everything.
  `scripts/measure-polls.sh` measures every polled endpoint's size and time.
- A run's budget is now $2 per effort point (was $1), with the ceiling
  raised from $10 to $26, so effort 3 gets $6 and effort 8 gets $16.
- Cost estimates now scale with a task's effort, on by default. A task with
  an effort is estimated at the mean cost of completed tasks at that effort
  level (5+ samples), else from an intercept + slope line fitted over all
  tasks with an effort. Tasks with no effort keep the project or global
  mean. `useEffortScaling` in `PUT /settings/planner` switches it off without
  a deploy, and `GET /plan`'s `costModel` reports the line and per-effort
  means.

### Removed
- The unused `GOVERNOR_PRIORITY_GATE` setting and the `priorityGate` field
  of `GET /governor/status` `thresholds`.
- pinboard's own PWA activity tracker, replaced by ui-kit's: `POST
  /activity`, `GET`/`PUT /me/settings` (the per-operator `usageTracking`
  switch) and the activity half of `GET /usage/my-time`. Migration 0051
  drops `activity_events`, `activity_minutes` and `operator_settings`.
  `scripts/deploy.sh` copies `activity_minutes` into the usage store before
  the new app starts, and stops the deploy if that fails or if there are
  rows and no `USAGE_ENDPOINT` (`ACTIVITY_COPY_SKIP=1` drops them uncopied).
  The published image alone drops them uncopied.

### Fixed
- A successful reply with an empty body (not just a 204) no longer fails to
  parse in the PWA, and an error reply's text is shown whichever of `error`
  or `message` carries it.
- The weekly cycle follows the budget period instead of a fixed Friday 16:00:
  the since-reset totals, the governor's weekly readings and implied dollars
  per 1%, and the next reset in `GET /governor/status` use the start and end
  of the default license's current budget period. The configured reset is
  only the fallback when no period covers now.
- The implied weekly budget on the Plan screen paired the two most recent
  weekly readings whatever their age, so readings weeks apart (spanning
  several resets) made the $ per 1% far too high. It now uses the latest
  reading of the current weekly cycle and the spend from the cycle start to
  that reading, and is hidden until a reading is recorded after each reset.
- `GET /governor/observations` ignored its `source` filter and returned
  derived rows when asked for manual ones. It now honours `source=manual` or
  `source=derived`, and rejects other values with 400.
- The budget day and the times in the budget line used the server's zone
  (often UTC) when `PUSH_TIME_ZONE` was unset, so the day started at the
  wrong local hour. They now share push's default, `Europe/Bratislava`; an
  unknown zone still falls back to the server's, with a warning.
- The readiness lint missed open-question markers written as list items,
  quotes or bold (`- TBD: ...`, `1. Decide whether ...`,
  `- [ ] Open question: ...`, `**TBD**:`), so those tasks queued. It now
  looks past a blockquote, list bullet, unticked checkbox and bold. A ticked
  `[x]` item counts as settled, and `?` is a marker only when a space or the
  end of the line follows it, so a bulleted `?phase=...` line passes.
- The readiness lint read a settled "Open questions: none" line as an open
  question. A line that says the open questions are none, n/a, resolved,
  settled or answered now passes, unless the rest of it hedges with a `?`,
  except, but, yet or other than.
- The readiness lint read any line starting with "Decide" as an open
  question, so a settled "Decided in planning: ..." line refused the move to
  `queued` with "unresolved questions". It now matches only the whole word
  (`Decide:`, `Decide whether ...`), and `Decided` lines pass.
- The README screenshots were saved as 256-colour PNGs, which turned the
  faint background glow into hard-edged bands with stray blue dithering.
  `scripts/capture-screenshots.mjs` now writes lossless truecolour PNGs, and
  the screenshots are regenerated.
- `scripts/smoke-public-stack.sh` created its agent with executor `claude-code`,
  which foreman never dispatches to, so the pickup check always timed out. It
  now uses `cli`, and the README quickstart says agents need executor `cli`.
  Without a GitHub token foreman stops before claiming the task, so the script
  also accepts foreman's own "started" log line as the pickup.
- The agent form's Executor was free text ("e.g. cli, api, human"), so an
  agent could be saved with a value foreman never runs and its tasks sat in
  `queued`. It is now a select of `cli` (the default), `cli-host` and `8ball`,
  each with a one-line hint, and `POST`/`PATCH /agents` reject any other
  executor with a 400. Agents saved earlier with another value still load.

## [0.1.0] - 2026-10-13

### Added
- First public release. Projects, tasks (stories, increments, `depends_on`
  ordering), comments, labels, agent definitions, per-seat budgets and a
  releases view, with a Vue/Vuetify PWA on top and the foreman runner behind
  it. One `docker compose up -d` with only a database password brings the
  stack up; mail, push notifications and other integrations stay off until
  configured.

[Unreleased]: https://github.com/rackmarten/pinboard/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/rackmarten/pinboard/releases/tag/v0.1.0
