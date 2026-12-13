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

## Architecture

```
ChatGPT / Claude / OpenCode
        │  HTTPS (OAuth 2.1)
        ▼
Pangolin / reverse proxy ──► trainerroad-mcp container (single image)
                               ├─ SesaMCP (TS library, OAuth AS + proxy) :8081
                               └─ MCP upstream (loopback only)          :3000
                                        │ OIDC                │ JSON login
                                        ▼                     ▼
                                  Infomaniak             TrainerRoad web API
```

- **One image, one process.** When `SESAMCP_CONFIG` is set, the
  [SesaMCP](https://github.com/Marceltov/sesamcp) TypeScript service
  (`sesamcp/service`, proxy mode) runs in the same Node process in front of
  the loopback-only MCP upstream, runs the OAuth authorization server MCP
  clients expect, and signs the user in via **Infomaniak OIDC**. Without
  `SESAMCP_CONFIG` the server runs standalone (loopback, optional bearer).
- The upstream binds loopback and checks an internal bearer token that
  SesaMCP forwards via `upstream_headers`; only the SesaMCP port (8081)
  is published / routed by Pangolin.
- **Upstream** TrainerRoad auth is the web login
  (`SharedTrainerRoadAuth` cookie): JSON `POST /app/api/login/login`
  (legacy form kept as fallback; the `@dofek/trainerroad` form flow broke
  when the login page became a React app). Everything runs through this
  repo's own client. The cookie and the TrainerRoad password are
  server-side secrets only.

## Tools (17)

Read-only:

| Tool | What |
|---|---|
| `get_profile` | Member info + career (FTP, weight, timezone) |
| `get_ftp` | Current FTP, optional history |
| `get_calendar` | Planned + completed + events + annotations for a window |
| `get_activities` | Completed activities in a window |
| `get_upcoming_workouts` | Scheduled workouts, next N days |
| `get_training_plan` | Current plan (by date) + all plans + phases |
| `get_training_summary` | Counts/TSS aggregation for a window |
| `get_progression_levels` | Recent/predicted level per zone |
| `get_adaptations` | Adaptive Training recalculation state (`settled/pending/failed`) |
| `search_workouts` | Library search: text, zone, duration, TSS/level, indoor/outdoor |
| `get_workout_details` | Summary + goal/description + levels (+ derived intervals) |

Writes — **preview-first**: call without `confirmToken` to get a preview and
a token, then call again with the token to apply exactly that change. If the
calendar changed in between, applying fails with `stale_confirmation` and
nothing is written. Writes are applied at most once and never auto-retried
(they are not idempotent — scheduling twice creates two workouts).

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

The server is not tied to the QNAP/SesaMCP deployment: you can run it
directly on your machine and point a local MCP client at it. This is the
fastest way to develop, test tools, or use it on a desktop/laptop.

| | Local standalone | Deployed (Docker + SesaMCP) |
|---|---|---|
| Entry | `node dist/index.js` (or `npm run dev`) | GHCR image in the `mcp` stack |
| Bind | `127.0.0.1:3000` (loopback default) | Upstream loopback, SesaMCP on `:8081` |
| Client auth | none needed on loopback; optional `MCP_AUTH_TOKEN` bearer | OAuth 2.1 via SesaMCP + Infomaniak OIDC |
| Upstream auth | `TRAINERROAD_USERNAME/PASSWORD` in `.env` | same, in the stack's `.env` |

Requires Node ≥ 26 (SesaMCP TS library requirement; Docker image is `node:26-alpine`).

```bash
npm ci
cp .env.example .env   # set TRAINERROAD_USERNAME / TRAINERROAD_PASSWORD (rest may stay empty locally)
npm run build
node dist/index.js     # http://127.0.0.1:3000/mcp (loopback by default)
curl localhost:3000/healthz
```

For development with auto-reload-style restarts use `npm run dev` (tsx) instead
of build+start. **Do not set `SESAMCP_CONFIG` locally** unless you also want
the OAuth gate (then `MCP_BASE_URL`/`MCP_OAUTH_SECRET`/`OIDC_*` apply as in
Deployment below); without it the server runs standalone at `:3000/mcp`.
Binding a non-loopback `HOST` (e.g. `0.0.0.0`) requires `MCP_AUTH_TOKEN`
(the server refuses to start otherwise) — keep local runs on loopback.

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

All 17 tools (including preview/confirm writes) work the same in local mode;
write safety is enforced by the preview/confirm flow, not by the transport.

Development: `npm test` (vitest), `npm run typecheck`, `npm run build`.
Live smoke test (reads + a scratch write cycle on a date after your current
plan ends, then cleanup): `npm run smoke` — see comments in
[`scripts/smoke.mjs`](scripts/smoke.mjs). It refuses to run without
`SMOKE_CONFIRM=1` and a `SCRATCH_DATE` after the plan end.

## Deployment (QNAP / Docker + SesaMCP + Infomaniak)

1. Copy `.env.example` → `.env` and set:
   - `TRAINERROAD_USERNAME`, `TRAINERROAD_PASSWORD`
   - `MCP_BASE_URL` — public HTTPS URL of SesaMCP, e.g.
     `https://mcp-tr.gggentii.ch`
   - `MCP_OAUTH_SECRET` — `openssl rand -hex 32`
   - `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_ALLOWED_USER` (below)
   - `MCP_AUTH_TOKEN` — required in Docker (non-loopback bind); SesaMCP
     forwards it via `upstream_headers` in `sesamcp.yaml`.
2. Register an OAuth client at Infomaniak (developer/OAuth app settings):
   - Redirect URI: `<MCP_BASE_URL>/login/callback`
   - Scopes: `openid profile email`
3. Set `OIDC_ALLOWED_USER` to your Infomaniak `sub` claim value (SesaMCP is
   configured with `user_claim: sub` because Infomaniak sends no
   `preferred_username`). You can read your `sub` from the userinfo endpoint
   with a personal access token, or from the SesaMCP log of a first login
   attempt.
4. `cp sesamcp.yaml.example sesamcp.yaml` and validate:
   `npx sesamcp check sesamcp.yaml`
5. `cp docker-compose.example.yml docker-compose.yml`, route your reverse
   proxy / Pangolin (HTTPS) to the SesaMCP port 8081 → `MCP_BASE_URL`, then
   `docker compose up -d --build` (or pull `ghcr.io/pashol/trainerroad-mcp:0.1.0`).
   On the QNAP this service lives in the existing `mcp` stack as
   `mcp-trainerroad`, routed by Pangolin to `mcp-trainerroad:8081`.
6. In ChatGPT (developer mode) / Claude: add a custom MCP connector with
   URL `<MCP_BASE_URL>/mcp` and sign in (Infomaniak via SesaMCP).

> Only the SesaMCP port (8081) is published. The MCP upstream itself binds
> loopback inside the container and is unreachable from outside except
> through SesaMCP + the internal bearer token.

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `TRAINERROAD_USERNAME` / `TRAINERROAD_PASSWORD` | yes | Upstream login (secret) |
| `HOST` / `PORT` | no (`127.0.0.1:3000`) | Listen address; non-loopback requires `MCP_AUTH_TOKEN` |
| `MCP_AUTH_TOKEN` | Docker: yes | Internal bearer for `/mcp` (SesaMCP forwards it) |
| `TR_TIMEZONE` | no | IANA tz for "today" windows, e.g. `Europe/Zurich` |
| `LOG_LEVEL` | no | `info` (default) |
| `MCP_BASE_URL`, `MCP_OAUTH_SECRET` | SesaMCP | Public URL / OAuth store encryption secret |
| `OIDC_CLIENT_ID/SECRET`, `OIDC_ALLOWED_USER` | SesaMCP | Infomaniak client + allowed `sub` |

## Notes & limits

- Internal, undocumented API: shapes/endpoints may break any time. Writes in
  `docs/reverse-engineering.md` that were live-validated are implemented;
  anything not listed there is not attempted.
- "Delete week", recurrence edits, plan-builder edits, FTP accept/reject and
  custom-workout authoring are intentionally out of scope for v0.1.
- Adaptive Training stays in charge of workout prescription; this server
  only moves/schedules what the calling model (and you, via confirm) decide.

## Deployment status (QNAP, stack `mcp`)

Live since 2026-12-14 as container `mcp-trainerroad`
(`ghcr.io/pashol/trainerroad-mcp:0.1.0`, CI-built from tag `v0.1.0`) in the
existing `mcp` stack on the QNAP. One remaining manual step per environment:
route the public hostname through Pangolin/reverse proxy to
`mcp-trainerroad:8081` (no extra proxy auth layer — it would break the
OAuth redirects) and make sure the Infomaniak OAuth client has
`<MCP_BASE_URL>/login/callback` registered as redirect URI.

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
