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
        │  HTTPS (OAuth 2.1, issued by SesaMCP)
        ▼
Reverse proxy (QNAP/nginx/Caddy) ──► SesaMCP ──► trainerroad-mcp (this repo, TypeScript)
                                        │ OIDC              │ cookie form-login
                                        ▼                   ▼
                                  Infomaniak            TrainerRoad web API
```

- **This server** does no downstream OAuth itself. It listens on a private
  port (compose network only) and optionally checks an internal bearer token.
- **[SesaMCP](https://github.com/Marceltov/sesamcp)** (separate AGPL service,
  Go image) sits in front in *proxy mode*, runs the OAuth authorization
  server MCP clients expect, and signs the user in via **Infomaniak OIDC**.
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

## Quickstart (local)

Requires Node ≥ 22.14.

```bash
npm ci
cp .env.example .env   # set TRAINERROAD_USERNAME / TRAINERROAD_PASSWORD
npm run build
node dist/index.js     # http://0.0.0.0:3000/mcp
curl localhost:3000/healthz
```

Remote MCP client config (token only if `MCP_AUTH_TOKEN` is set):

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

Development: `npm test` (vitest), `npm run typecheck`, `npm run build`.
Live smoke test (reads + a scratch write cycle on a date after your current
plan ends, then cleanup): `npm run smoke` — see comments in
[`scripts/smoke.mjs`](scripts/smoke.mjs). It refuses to run without
`SMOKE_CONFIRM=1` and a `SCRATCH_DATE` after the plan end.

## Deployment (QNAP / Docker + SesaMCP + Infomaniak)

1. Copy `.env.example` → `.env` and set:
   - `TRAINERROAD_USERNAME`, `TRAINERROAD_PASSWORD`
   - `MCP_BASE_URL` — public HTTPS URL of SesaMCP, e.g.
     `https://trainerroad-mcp.example.org`
   - `MCP_OAUTH_SECRET` — `openssl rand -hex 32`
   - `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_ALLOWED_USER` (below)
   - Optional `MCP_AUTH_TOKEN` — internal bearer; if set, also uncomment
     `upstream_headers` in `sesamcp.yaml`.
2. Register an OAuth client at Infomaniak (developer/OAuth app settings):
   - Redirect URI: `<MCP_BASE_URL>/login/callback`
   - Scopes: `openid profile email`
3. Set `OIDC_ALLOWED_USER` to your Infomaniak `sub` claim value (SesaMCP is
   configured with `user_claim: sub` because Infomaniak sends no
   `preferred_username`). You can read your `sub` from the userinfo endpoint
   with a personal access token, or from the SesaMCP log of a first login
   attempt.
4. `cp sesamcp.yaml.example sesamcp.yaml` and validate:
   `docker run --rm -v ./sesamcp.yaml:/c.yaml ghcr.io/marceltov/sesamcp:0.6 sesamcp check /c.yaml`
5. `cp docker-compose.example.yml docker-compose.yml`, put your reverse
   proxy (HTTPS) in front of SesaMCP port 8081 → `MCP_BASE_URL`, then
   `docker compose up -d --build`.
6. In ChatGPT (developer mode) / Claude: add a custom MCP connector with
   URL `<MCP_BASE_URL>/mcp` and sign in (Infomaniak via SesaMCP).

> The TypeScript server publishes **no port** in the compose example — it is
> only reachable by SesaMCP inside the compose network. Do not expose it
> directly to the internet without SesaMCP (or `MCP_AUTH_TOKEN`) in front.

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `TRAINERROAD_USERNAME` / `TRAINERROAD_PASSWORD` | yes | Upstream login (secret) |
| `HOST` / `PORT` | no (`0.0.0.0:3000`) | Listen address |
| `MCP_AUTH_TOKEN` | no | Internal bearer for `/mcp` (direct access only) |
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
