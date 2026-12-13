# TrainerRoad MCP v0.1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Personal TrainerRoad MCP server (Streamable HTTP, Docker/QNAP) with read tools and preview/confirm-guarded calendar write tools, built on the live-validated private web API.

**Architecture:** TypeScript MCP server (@modelcontextprotocol/sdk, Streamable HTTP). A small `TrainerRoadClient` (own code, cookie auth obtained via `@dofek/trainerroad` sign-in) talks directly to `https://www.trainerroad.com/app/api/*` with the web app's headers. Tool layer normalizes the API's mixed shapes (PascalCase legacy, camel-case react-calendar, `{year,month,day}` dates, IF as percent in library payloads vs fraction in planned detail) into stable tool outputs. Writes follow preview → confirm-token → apply-once → re-read-verify; never auto-retried.

**Tech Stack:** Node ≥22, TypeScript (ESM), @modelcontextprotocol/sdk 1.x, @dofek/trainerroad (sign-in only), zod (SDK schemas), vitest, Docker (node:22-alpine).

**Spec:** User spec 2026-12-13 (v0.1 scope incl. trainingsplanung/Schreibzugriffe) + `docs/reverse-engineering.md` (live evidence; overrides spec assumptions where they conflict).

## Global Constraints

- Tech: TypeScript, Node.js, official MCP SDK; transport Streamable HTTP; deployment Docker on QNAP.
- Upstream auth is **not** OAuth: TrainerRoad web form login → `SharedTrainerRoadAuth` cookie (password-equivalent, stored only in env/secret, never logged, never committed).
- Downstream (ChatGPT → MCP) auth: OAuth 2.1 per spec — **decision gate in Task 9** (full OAuth AS vs. static bearer for v0.1 personal use; do not silently drop it).
- Writes are part of v0.1 but preview/confirm-guarded, applied at most once, verified by re-read. No automatic write retries. No browser/Playwright at runtime.
- ID namespaces are distinct and named in every tool: `plannedId` (scheduled instance, UUID), `workoutId` (library, number), `activityId` (completed, number), `annotationId` (UUID).
- Dates in tool I/O are `YYYY-MM-DD` strings (local calendar dates, never TZ-shifted).
- Repo: private GitHub `trainerroad-mcp`. No secrets, cookies, HAR files, or personal IDs in git (see `.gitignore`).
- TrainerRoad ToS/internal-API risk is accepted explicitly by the owner for personal use; README states unofficial/unsupported.

## Review Focus

1. Stale plannedId: a planned workout deleted/moved/adapted between preview and apply → fingerprint mismatch, **no write**, error tells caller to re-preview.
2. IF scale: library payloads carry `intensityFactor: 45` (percent), planned detail `0.45` → normalized tools always emit fraction; fixture tests pin both.
3. Expired cookie mid-session: GETs re-login once and retry; writes never retry — surface `auth_expired`/uncertain state instead.
4. Empty/missing upstream fields (no current plan, no alternates metrics, empty timeline window): return explicit `null`/warnings, never crash or invent values.
5. Date handling: `{year,month,day}` ↔ `YYYY-MM-DD` round-trip under a non-UTC `TZ`; timeline `start/end` passed through verbatim.

## File Structure

```
src/
  config.ts            env parsing (TR creds, port, downstream auth token, log level)
  trainerroad/
    client.ts          HTTP core: headers, cookie, sign-in via @dofek, error mapping, GET retry-once-on-401
    types.ts           upstream + normalized types
    dates.ts           YYYY-MM-DD <-> {year,month,day}, addDays, html strip
    reads.ts           member/career/levels/timeline/plans/ff-progress/weight-history
    library.ts         POST /workouts predicate builder + search, summary, levels, workoutdetails
    writes.ts          schedule/reschedule/replace/delete/event/annotation (legacy calendar/* endpoints)
    normalize.ts       planned stub/detail, workout summary, timeline → tool shapes
  tools/
    reads.ts           get_profile, get_ftp, get_calendar, get_activities, get_upcoming_workouts,
                       get_training_plan, get_training_summary, get_progression_levels, get_adaptations
    library.ts         search_workouts, get_workout_details
    writes.ts          preview/confirm machinery + 6 write tools
  server.ts            MCP Streamable HTTP server, /healthz, auth middleware, graceful shutdown
  index.ts             entrypoint
tests/
  fixtures/            sanitized JSON payloads (no personal IDs/secrets)
  *.test.ts            vitest: dates, client (fake fetch), predicate, normalize, preview/confirm, tools (fake client)
scripts/smoke.mjs      env-gated live smoke incl. scratch write cycle after plan end
Dockerfile, docker-compose.example.yml, .env.example, README.md
```

---

### Task 1: Scaffold + config

**Files:** `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `.env.example`, `src/config.ts`, `tests/config.test.ts`

**Interfaces:**
- Produces: `loadConfig(env): Config` with `{trUsername, trPassword, port, host, authToken?, logLevel, timezone?}`; throws listing missing vars (names only).

- [ ] **Step 1: Write failing test** — `loadConfig({})` throws naming `TRAINERROAD_USERNAME`; full env parses port default `3000`.
- [ ] **Step 2: Run** `npm i && npx vitest run tests/config.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement** scaffold (ESM, `engines.node >=22`), deps: `@modelcontextprotocol/sdk`, `@dofek/trainerroad`, `zod`; dev: `typescript`, `vitest`, `@types/node`, `tsx`. `.gitignore`: `node_modules/`, `.env`, `.trainerroad/`, `*.har`, `dist/`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: scaffold trainerroad-mcp (config, tooling)`.

### Task 2: HTTP client core + sign-in

**Files:** `src/trainerroad/client.ts`, `tests/client.test.ts`, `tests/fixtures/`

**Interfaces:**
- Consumes: `Config` (Task 1), `@dofek/trainerroad` `TrainerRoadClient.signIn(u,p)` → `{authCookie, username}`.
- Produces: `class TrainerRoadClient { constructor(cfg, fetchFn?) ; getMember(); requestJson<T>(method, path, {body?, headers?}): Promise<T>; readonly username/memberId (lazy-loaded) }`.
- Behaviour: base `https://www.trainerroad.com`; headers `Cookie: SharedTrainerRoadAuth=…`, `Accept: application/json`, `trainerroad-jsonformat: camel-case`, `tr-cache-control`, `referer` per path group, `x-trainerroad-username` for `/workouts*`. Non-2xx → `TrainerRoadApiError {status, title, detail}` from ProblemDetails. On 401/403 for **GET** only: re-sign-in once, retry once. Writes (`POST/PUT/DELETE`) never retry. Cookie/password never logged.

- [ ] **Step 1: Write failing tests** with fake fetch: (a) sends cookie+camel-case headers; (b) GET 401 → signIn called, retried once, succeeds; (c) POST 401 → throws, fetch called exactly once (no retry); (d) 400 ProblemDetails → typed error with title.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** client as specified.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: TrainerRoad HTTP client (cookie auth, error mapping)`.

### Task 3: Dates + normalization

**Files:** `src/trainerroad/dates.ts`, `src/trainerroad/normalize.ts`, `src/trainerroad/types.ts`, `tests/dates.test.ts`, `tests/normalize.test.ts`, fixtures from RE shapes.

**Interfaces:**
- Produces: `toDateOnly(iso): {year,month,day}`, `fromDateOnly(d): iso`, `addDays(iso, n)`, `stripHtml(s)`, `normalizeWorkoutSummary(raw)`, `normalizePlannedStub(raw)`, `normalizePlannedDetail(raw)`, `normalizeEvent(raw)`, `normalizeAnnotation(raw)`.
- Pinned rules: library `intensityFactor` 45 → `0.45`; planned detail `0.45` stays `0.45`; duration minutes (library) vs seconds (`durationInSeconds`) both normalized to `durationSeconds`; `{year,month,day}` → `YYYY-MM-DD`; HTML goals stripped.

- [ ] **Step 1: Write failing tests** incl. TZ set to `Europe/Zurich`, IF scales, stripHtml.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: date + payload normalization`.

### Task 4: Read client methods

**Files:** `src/trainerroad/reads.ts`, `tests/reads.test.ts` (fake client at `requestJson` seam).

**Interfaces:**
- Produces: `getMemberInfo()`, `getCareer()`, `getLevels()`, `getTimeline(start?, end?)`, `getPlannedByIds(ids[])` (ids-header, chunk 100), `getPlannedDetail(plannedId)`, `getAllPlans()`, `getPlanPhases()`, `getFfProgress()`, `getZoneProfiles()` (cached).

- [ ] **Step 1: Write failing tests** asserting exact paths/headers (incl. `ids` header on planned-by-ids; no query param).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** against RE endpoint table.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: read methods (member, career, timeline, plans, levels)`.

### Task 5: Read tools

**Files:** `src/tools/reads.ts`, `tests/tools-reads.test.ts` (injected fake `TrainerRoadClient`).

**Interfaces:**
- Produces MCP tools (all read-only):
  - `get_profile()` → member-info + career flags (username, ftp, weightKg, units, tz, locale).
  - `get_ftp({includeHistory?})` → current FTP (career) + optional `fitnessThresholds` history.
  - `get_calendar({start, end})` → timeline window: planned stubs, completed activities, events, annotations (compact).
  - `get_activities({start, end, limit?})` → completed only.
  - `get_upcoming_workouts({days?, from?})` → future planned, sorted, with workoutId/title/tss/date.
  - `get_training_plan()` → plans list + resolved current plan (latest `trainingApproachChanges.customPlanId` match, else plan containing today) + overlapping phase names.
  - `get_training_summary({start, end})` → counts, total/avg TSS, total hours, per-zone counts, FTP at range end.
  - `get_progression_levels()` → career levels joined with zone names (33 Endurance etc.) + `workoutLevels` not included.
  - `get_adaptations({from?, to?})` → `ff-progress` state (`settled|pending|failed`) + `pendingAiFtpChange` if present.

- [ ] **Step 1: Write failing tests** per tool with fixture timeline/plans (incl. “no current plan” → `currentPlan: null`, no crash — Review Focus 4).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** tools (zod input schemas, structured outputs, errors as MCP tool errors with upstream status).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: read tools (profile, calendar, plan, levels, adaptations…)`.

### Task 6: Workout library tools

**Files:** `src/trainerroad/library.ts`, `src/tools/library.ts`, `tests/library.test.ts`, `tests/tools-library.test.ts`.

**Interfaces:**
- Produces: `buildSearchPredicate({searchText?, zoneId?|zoneName?, profileId?, minMinutes?, maxMinutes?, outside?, sort?:"level"|"duration"|"tss"|"name", descending?, page?, pageSize?})` exactly per RE predicate (duration buckets: overlap of [min,max] with bucket ranges); `searchWorkouts()` → `{totalCount, workouts: normalized[]}` with local TSS filtering if `minTss/maxTss` given.
- Tools: `search_workouts({...above, limit?})`, `get_workout_details({workoutId, includeIntervals?})` → summary + levels + stripped goal/description; `includeIntervals` derives run-length intervals from `workoutdetails.workoutData` (`[{fromTick,toTick,ftpPercent,memberFtpPercent}]`, 1 tick = 1 s).

- [ ] **Step 1: Write failing tests** — predicate deep-equal for (a) defaults, (b) zone=Endurance+60min bucket only, (c) min/max minutes spanning buckets; details intervals from fixture series.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: workout library search + details`.

### Task 7: Write client + preview/confirm machinery

**Files:** `src/trainerroad/writes.ts`, `src/tools/writes.ts`, `tests/writes.test.ts`, `tests/tools-writes.test.ts`.

**Interfaces:**
- Generic flow: `preview(op) → {plan, token}` where `token = sha256(canonicalJson(plan))`; apply requires `token` and recomputes preview — mismatch → `stale_confirmation`, **no write**.
- Client methods (RE-validated):
  - `scheduleWorkout({workoutId, date, time?, outside?})` → POST plannedactivities/workout `{date, isManualComplete:false, recommendationReason:null, time, type:0|1, workoutId}`
  - `rescheduleWorkout(plannedId, date)` → GET detail, PUT `{date, isManualComplete: detail.manuallyCompleted, recommendationReason: detail.recommendationReason, time: detail.timeOfDay, type: detail.workout.isOutside?1:0, workoutId: detail.workout.id}`
  - `replaceWorkout(plannedId, alternateWorkoutId)` → PUT replace-with-alternate `{workoutId, updateDuration:false, metrics?}`; metrics looked up from `alternates/similar` (fallback: omit; preview reports `metricsFound`).
  - `deleteWorkout(plannedId)` → DELETE plannedactivities/{id}
  - `addEvent({...})` → POST plannedactivities/event (discipline name→id map, priority A/B/C→3/2/1, requires `tss` xor `intensity`, `durationMinutes→sec`)
  - `addAnnotation({type, date, days?, title?, text?, colorId?})` → POST calendar/annotations (type note/illness/injury/time-off→1/2/3/4, duration=days*86400)
- Tools (each: `{..., dryRun?}` absent token ⇒ preview; `confirmToken` present ⇒ apply+verify):
  `schedule_workout`, `reschedule_workout`, `replace_workout`, `delete_workout`, `add_event`, `add_annotation`.
- Apply result always includes re-read verification (`verified: plannedId/title/date` or `verification: "uncertain"` + instruction to re-read) and current `ff-progress` state. Add/delete of annotation/event verify via timeline diff in window.

- [ ] **Step 1: Write failing tests** — preview performs **zero** write calls (fake client spy); stale token apply performs zero writes; schedule apply sends exact RE body once; reschedule preserves detail fields; replace sends metrics when alternates provide them; add_event rejects missing tss+intensity; annotation days→duration.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: preview/confirm calendar write tools`.

### Task 8: MCP server (Streamable HTTP) + health

**Files:** `src/server.ts`, `src/index.ts`, `tests/server.test.ts`.

**Interfaces:**
- Produces: `createServer(cfg, client)` → Express app: MCP endpoint `POST/GET/DELETE /mcp` (Streamable HTTP transport from SDK), `GET /healthz` → `{ok, upstream:"unknown"|"ok"}` (no data leak), auth middleware per Task 9 decision.
- Registers all tools from Tasks 5–7. Graceful SIGTERM shutdown.

- [ ] **Step 1: Write failing test** — start on ephemeral port, `tools/list` contains all 17 tool names; `/healthz` 200 without auth.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: Streamable HTTP MCP server`.

### Task 9: Downstream auth decision + implementation

**Files:** `src/auth.ts` (or SDK OAuth provider wiring), `tests/auth.test.ts`, README section.

**Decision gate (ask owner before implementing):**
- **A (spec):** OAuth 2.1 authorization server via SDK provider (DCR + auth-code, single-user approval) — needed for ChatGPT custom-connector OAuth flow.
- **B (v0.1 pragmatic):** static Bearer token (`MCP_AUTH_TOKEN`) for all `/mcp` requests; OAuth follows before exposing beyond personal clients that support tokens.

- [ ] **Step 1:** Owner picks A or B. **Step 2:** failing tests (401 without/with wrong token; OAuth metadata endpoints if A). **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit `feat: downstream MCP auth (<choice>)`.

### Task 10: Docker/QNAP + README

**Files:** `Dockerfile`, `.dockerignore`, `docker-compose.example.yml`, `README.md`.

- [ ] Multi-stage build (deps → tsc → runtime `node:22-alpine`, non-root user, `NODE_ENV=production`), compose example with `env_file: .env`, port mapping, `restart: unless-stopped`; no mounted secrets beyond env.
- [ ] README: unofficial disclaimer, quickstart, env table, tool table (incl. preview/confirm semantics + ID namespaces), QNAP deploy steps, ChatGPT/OpenCode connector snippets, “writes are not idempotent” warning.
- [ ] Verify: `docker build` + run with dummy env → `/healthz` OK. Commit `feat: Docker deployment + docs`.

### Task 11: Live smoke (manual, env-gated)

**Files:** `scripts/smoke.mjs`.

- Reads: sign-in (dofek), member-info, career/FTP, levels, timeline window, plan, search (Endurance/60 min), details — assert shapes/non-empty where expected.
- Writes: on `SCRATCH_DATE` (must be after current plan end; script refuses otherwise): schedule → reschedule (+1d) → replace → delete; annotation add/delete; event add/delete; assert cleanup via timeline diff + `ff-progress` settled. Refuses to run without `SMOKE_CONFIRM=1`.
- [ ] Run against owner-provided `.env`; fix client discrepancies (metrics acceptance, move body fields, header requirements) with tests first.
- [ ] Commit `test: live smoke script + fixes from live validation`.

## Self-Review

- Spec coverage: all 6 original read tools (Task 5) + plan/levels/adaptations/search/details (Tasks 5–6) + all 6 write tools (Task 7) + Docker/OAuth/HTTP/repo (Tasks 1, 8–10). Browser/HAR requirement satisfied by `docs/reverse-engineering.md` live evidence instead of user-exported HARs.
- Corrections to spec assumptions (evidence in RE doc): `@dofek/trainerroad` cannot write; `trainerroad-cli` move/replace/add endpoints are dead (404/405) — real endpoints are the legacy `calendar/plannedactivities/*` ones; upstream auth is cookie form-login, OAuth 2.1 applies only downstream.
- Review Focus items 1–5 each map to tests in Tasks 2, 3, 5, 7.
- Open decisions: Task 9 (A/B), QNAP public HTTPS URL/reverse-proxy for ChatGPT (deploy time), owner `.env` credentials for Task 11.
