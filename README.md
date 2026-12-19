# trainerroad-mcp

Unofficial, personal MCP server for [TrainerRoad](https://www.trainerroad.com):
read your profile, calendar, plan, progression levels and workout library —
and **plan your training**: schedule, move, replace and delete workouts,
add events (races/camps) and annotations (holidays, illness, time off).

Not affiliated with, sponsored or endorsed by TrainerRoad. TrainerRoad offers
no public API; this server talks to the undocumented web-app endpoints
(live-validated 2026-12-13, see [`docs/reverse-engineering.md`](docs/reverse-engineering.md)).
Those endpoints can change without notice. Use at your own risk, for your
own account only.

## Architecture & technology

```
MCP client (ChatGPT / Claude / OpenCode / …)
        │  HTTPS (OAuth 2.1)
        ▼
Reverse proxy ──► trainerroad-mcp container (single image)
                    ├─ SesaMCP service (OAuth AS + proxy)     :8081
                    └─ MCP upstream (loopback only)           :3000
                             │ OIDC                    │ JSON login
                             ▼                         ▼
                    Your OIDC provider           TrainerRoad web API
```

- **Runtime:** Node.js ≥ 26, TypeScript (ESM, strict), built with `tsc`.
- **MCP server:** official `@modelcontextprotocol/sdk`, Streamable HTTP
  transport (stateless, JSON responses), Zod input schemas, structured
  tool results.
- **Downstream auth:** [SesaMCP](https://github.com/Marceltov/sesamcp)
  TypeScript library (`sesamcp/service`) in *proxy mode*, in the same
  process/image: it is the OAuth 2.1 authorization server MCP clients
  expect (discovery, dynamic client registration, PKCE) and signs users in
  through any OpenID Connect provider (`login.oidc` in `sesamcp.yaml`).
  Enabled by setting `SESAMCP_CONFIG`; without it the server runs
  standalone on loopback with an optional bearer token.
- **Upstream auth:** TrainerRoad web login (`SharedTrainerRoadAuth`
  cookie) via JSON `POST /app/api/login/login` (legacy form kept as
  fallback), implemented in this repo's own client. The cookie and the
  TrainerRoad password are server-side secrets only.
- **Deployment:** multi-stage Docker image (`node:26-alpine`, non-root),
  published to GHCR by GitHub Actions on version tags. Only the SesaMCP
  port (8081) is published; the MCP upstream binds loopback inside the
  container and checks an internal bearer token forwarded by SesaMCP
  (`upstream_headers`).

## Tools (25)

Read-only:

| Tool | What |
|---|---|
| `get_profile` | Member info + career (FTP, weight, timezone) |
| `get_ftp` | Current FTP, optional history |
| `get_calendar` | Planned + completed + events + annotations for a window |
| `get_activities` | Completed activities; optional `includeRpe: true` adds `rpe` and `surveyStatus` (default 20, maximum 100 when enabled) |
| `get_upcoming_workouts` | Scheduled workouts, next N days |
| `get_training_plan` | Current plan (by date) + all plans + phases |
| `get_training_summary` | Counts/TSS aggregation for a window |
| `get_progression_levels` | Recent/predicted level per zone |
| `get_adaptations` | Adaptive Training recalculation state (`settled/pending/failed`) |
| `search_workouts` | Library search: text, zone, duration, TSS/level, indoor/outdoor |
| `get_workout_details` | Summary + goal/description + levels (+ derived intervals) |
| `get_recovery_status` | Red Light / Green Light entries by date, with raw color, source and debug values; colors 1/2 decoded to Yellow/Red Day with recommendation |
| `get_training_approach_history` | Dated changes in approach, aggressiveness and adaptation settings |
| `get_activity_surveys` | Newest rides with surveys, notes and cut-short status; `limit` 1–100 (default 20), `offset` defaults to 0, check `hasMore` |
| `get_cache_status` | Live entry count, compressed bytes, capacity, latest update and hit statistics |
| `get_activity_details` | Completed activity: stats, notes, [survey](docs/reverse-engineering.md#post-workout-surveys), plan match, AI/PR exclusions, workout goals, devices, source, sync and data quality |
| `get_activity_streams` | Per-second series, channel filter and downsampling; optional `timeMs`, `status`, `isHeartRateFilled`, `isUnriddenPlanFill` |
| `get_activity_intervals` | Per-interval planned-vs-actual (watts, target, NP, HR, cadence, pauses) |

Writes — **preview-first**: call without `confirmToken` to get a preview and
a single-use token (10 min TTL), then call again with the token to apply
exactly that change. If the calendar changed in between, applying fails
with `stale_confirmation` and nothing is written; a consumed token cannot
be replayed, so a lost apply response cannot create duplicates by retry.
Writes are never auto-retried (they are not idempotent — scheduling twice
creates two workouts).

| Tool | What |
|---|---|
| `schedule_workout` | Add a library workout (`workoutId`) on a date |
| `reschedule_workout` | Move a planned workout (`plannedId`) to a new date |
| `replace_workout` | Replace a planned workout with another library workout |
| `delete_workout` | Delete a planned workout/event by `plannedId` |
| `add_event` | Race/camp event: discipline, A/B/C priority, TSS or intensity |
| `add_annotation` | Note/illness/injury/time-off, multi-day |

ID namespaces matter: `plannedId` (scheduled instance) ≠ `workoutId`
(library) ≠ completed `activityId` ≠ `annotationId`. TrainerRoad may adapt
nearby workouts after a change — write results report the re-read
`verification` and adaptation state instead of just "ok".

## Running locally (standalone — no Docker, no OAuth gate)

The server runs directly on your machine without Docker or SesaMCP — the
fastest way to develop, test tools, or use it from a desktop/laptop.

| | Local standalone | Deployed (Docker + SesaMCP) |
|---|---|---|
| Entry | `node dist/index.js` (or `npm run dev`) | Published container image |
| Bind | `127.0.0.1:3000` (loopback default) | Upstream loopback, SesaMCP on `:8081` |
| Client auth | none needed on loopback; optional `MCP_AUTH_TOKEN` bearer | OAuth 2.1 via SesaMCP + your OIDC provider |
| Upstream auth | `TRAINERROAD_USERNAME/PASSWORD` in `.env` | same, supplied via environment |

```bash
npm ci
cp .env.example .env   # set TRAINERROAD_USERNAME / TRAINERROAD_PASSWORD (rest may stay empty locally)
npm run build
node dist/index.js     # http://127.0.0.1:3000/mcp (loopback by default)
curl localhost:3000/healthz
```

For development use `npm run dev` (tsx) instead of build+start.
**Do not set `SESAMCP_CONFIG` locally** unless you also want the OAuth gate
(then the Deployment variables below apply); without it the server runs
standalone at `:3000/mcp`. Binding a non-loopback `HOST` (e.g. `0.0.0.0`)
requires `MCP_AUTH_TOKEN` (the server refuses to start otherwise) — keep
local runs on loopback.

Connect a client (OpenCode example):

```sh
opencode mcp add trainerroad --url http://127.0.0.1:3000/mcp   # --global for all projects
```

Generic remote-MCP client config (add the `Authorization` header only if
`MCP_AUTH_TOKEN` is set on the server):

```json
{
  "mcpServers": {
    "trainerroad": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }
    }
  }
}
```

All 25 tools (including preview/confirm writes) work the same in local mode;
write safety is enforced by the preview/confirm flow, not by the transport.

Development: `npm test` (vitest), `npm run typecheck`, `npm run build`.
Live smoke test (reads + a scratch write cycle on a date after your current
plan ends, then cleanup): `npm run smoke` — see comments in
[`scripts/smoke.mjs`](scripts/smoke.mjs). It refuses to run without
`SMOKE_CONFIRM=1` and a `SCRATCH_DATE` after the plan end.

## Persistent read cache

Integrated mode uses `/data/cache/trainerroad.sqlite` on the persistent appdata
mount, separate from `/data/oauth`. Standalone mode is opt-in: set `TR_CACHE_DIR`
to a private writable directory. The database contains personal training data
(including location streams and comments). Keep the directory private.
`TR_CACHE_MAX_MB` defaults to 1024 MiB of compressed payloads across accounts;
SQLite metadata, free pages and the write-ahead log use additional disk space.
Expired and least recently used payloads are evicted first.

| Cached read | Lifetime |
|---|---|
| Timeline including recovery and strategy, planned activities, progression | 5 min |
| Adaptive calculation status | 2 min |
| Career FTP/weight, plans and personalised workout search/ratings | 15 min |
| Member information | 1 h |
| Workout details and zone profiles | 30 days |
| Rides including streams and intervals | 15 min; 30 days for rides older than a week |
| Survey lists | Same ride data, with a 7-day freshness cap |

Use `forceRefresh: true` on any TrainerRoad read to update its cache. A fresh
timeline can invalidate a ride via `updated`. Write previews and confirmations
use live data; calendar writes invalidate cached reads. Concurrent identical
reads share a request. Cold survey pages need one detail request per uncached
ride, with three reads in flight and at most two retries on HTTP 429.

`get_cache_status` reports current-account storage and counters since process
start. `clear_cache` removes only cached reads: preview, then repeat with the
returned `confirmToken` and same optional `group` (`activities`, `calendar`,
`plans`, `profile`, `library`, `adaptations`). Omit `group` for all groups.

## Deployment (Docker + OAuth 2.1 via SesaMCP)

Prerequisites: a public HTTPS hostname routed by your reverse proxy to the
container's SesaMCP port (8081), and an OAuth/OIDC client registered at your
identity provider.

1. Copy `.env.example` → `.env` and set:
   - `TRAINERROAD_USERNAME`, `TRAINERROAD_PASSWORD`
   - `MCP_BASE_URL` — public HTTPS URL of the service, e.g.
     `https://mcp.example.com` (this is also the OAuth issuer base)
   - `MCP_OAUTH_SECRET` — `openssl rand -hex 32`
   - `MCP_AUTH_TOKEN` — internal bearer between SesaMCP and the upstream
     (`openssl rand -hex 32`); SesaMCP forwards it via `upstream_headers`
     in `sesamcp.yaml`
   - `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_ALLOWED_USER` (steps 2–3)
2. Register an OAuth client at your OIDC provider:
   - Redirect URI: `<MCP_BASE_URL>/login/callback`
   - Scopes: `openid profile email`
3. Set `login.oidc.issuer` in `sesamcp.yaml` to your provider's issuer URL
   and `OIDC_ALLOWED_USER` to the allowed user's claim value (the example
   uses `user_claim: sub`; if your provider sends `preferred_username`,
   change `user_claim` accordingly). Read your claim value from the
   provider's userinfo endpoint with a personal access token.
4. `cp sesamcp.yaml.example sesamcp.yaml`, adjust issuer/name, and validate:
   `npx sesamcp check sesamcp.yaml`
5. `cp docker-compose.example.yml docker-compose.yml`, route your reverse
   proxy (HTTPS) to the SesaMCP port 8081 → `MCP_BASE_URL`, then
   `docker compose up -d` (pulls `ghcr.io/pashol/trainerroad-mcp:<version>`
   or builds locally with `--build`).
6. In your MCP client (ChatGPT developer mode, Claude, OpenCode, …): add a
   custom remote MCP connector with URL `<MCP_BASE_URL>/mcp` and sign in
   through your OIDC provider.

> Only the SesaMCP port (8081) is published. The MCP upstream itself binds
> loopback inside the container and is unreachable from outside except
> through SesaMCP + the internal bearer token. Do not put an additional
> authentication layer of your reverse proxy in front of it — it would
> break the OAuth redirects.

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `TRAINERROAD_USERNAME` / `TRAINERROAD_PASSWORD` | yes | Upstream login (secret) |
| `HOST` / `PORT` | no (`127.0.0.1:3000`) | Upstream listen address; non-loopback requires `MCP_AUTH_TOKEN` |
| `MCP_AUTH_TOKEN` | Docker: yes | Internal bearer for `/mcp` (SesaMCP forwards it) |
| `TR_TIMEZONE` | no | IANA tz for "today" windows, e.g. `Europe/Zurich` |
| `LOG_LEVEL` | no | `info` (default) |
| `SESAMCP_CONFIG` | deployed | Path to `sesamcp.yaml`; enables the integrated OAuth gate |
| `SESAMCP_DATA` / `MCP_PORT` | deployed | SesaMCP data dir (OAuth store) / public port (default 8081) |
| `MCP_BASE_URL`, `MCP_OAUTH_SECRET` | SesaMCP | Public URL (OAuth issuer) / OAuth store encryption secret |
| `OIDC_CLIENT_ID/SECRET`, `OIDC_ALLOWED_USER` | SesaMCP | OIDC client credentials + allowed user claim value |

## Notes & limits

- Internal, undocumented API: shapes/endpoints may break any time. Writes in
  `docs/reverse-engineering.md` that were live-validated are implemented;
  anything not listed there is not attempted.
- "Delete week", recurrence edits, plan-builder edits, FTP accept/reject and
  custom-workout authoring are intentionally out of scope for v0.1.
- Adaptive Training stays in charge of workout prescription; this server
  only moves/schedules what the calling model (and you, via confirm) decide.

## Dependency patches (`patches/`, applied at install)

ChatGPT's connector refreshes via `private_key_jwt` from many parallel workers.
Two upstream behaviours broke that (2026-12-14): Better Auth verified client
assertions with zero clock tolerance, so an assertion whose `nbf` was a
fraction of a second ahead of the server clock (normal NTP skew) failed; and
SesaMCP rotated refresh tokens with no reuse grace window, so a parallel
worker's second presentation killed the token family. `patch-package` patches
(both applied by the `postinstall` script, also in the Docker build):

- `@better-auth/oauth-provider`: `clockTolerance: 30` in client-assertion
  verification (`exp` is still checked strictly afterwards, `jti` single-use
  is unchanged).
- `sesamcp`: access tokens live 3600 s instead of 600 s, and
  `refreshTokenReuseInterval: 30` returns the same token response to a
  within-seconds replay of a just-rotated refresh token.

`tests/deps-patches.test.ts` guards these values in the installed
dependencies; a dependency update that drops a patch fails loudly at install.

## Known limitations (deferred from code review)

- Tool errors surface as message text only (no structured status/title/detail).
- Standalone-mode `/healthz` always reports `upstream: "unknown"`;
  `LOG_LEVEL` is parsed but not yet wired to all loggers.
- Internal token comparison is not constant-time and also accepts a bare
  token without the `Bearer ` prefix.
- No request-body size limit (auth-gated/internal only) and no upstream
  fetch timeout — a hung TrainerRoad response hangs the tool call.
- `get_training_plan` resolves the current plan by date containment only
  (not via `trainingApproachChanges`); `get_training_summary` has no
  per-zone counts yet.
- No MCP `delete_annotation` tool (client method exists; used by smoke).
- Unknown zone name in `search_workouts` silently degrades to an
  unfiltered all-zone search; the MCP schema exposes no `page` parameter.
- `get_workout_details` swallows a failed summary fetch silently.
- `add_event`/`add_annotation` verify via the response id only (no
  timeline re-read, unlike the planned-workout writes).
- Smoke script: if the plans fetch fails, its scratch-date plan-end guard
  is bypassed (script-only, manual runs).
