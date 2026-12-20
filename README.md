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

## Go release candidate

One Go process serves Streamable HTTP (`/mcp`) using the official MCP SDK.
Standalone mode binds `127.0.0.1:3000`. With `SESAMCP_CONFIG` set, the
integrated Go OAuth gateway is the only listener (`MCP_PORT`, default 8081).
The gateway calls the handler in process. `/health` and `/healthz` report
process availability; neither performs a TrainerRoad login.

**Migration from 0.5.0:** back up the entire data volume and Compose file.
The Go gateway reads the existing `login.oidc` configuration. It creates
`gateway.sqlite` beside `auth.sqlite` and uses its own encrypted grants.
The old database is left intact. Clients must reconnect and grant access
again. Do not switch production until a new sign-in has been tested and the
reconnection window has been approved. The previous image can use the
original files on rollback. Keep only one instance active per volume.
If `auth.sqlite` exists the Go gateway refuses to start by default. After
successful staging and approval, set `TR_OAUTH_MIGRATION=reconnect` in the
service environment and retain it for subsequent restarts. This explicitly
opts into separate grants and leaves the old database unchanged.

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

`clear_cache` uses a separate confirmation token bound to the requested
cache group. Restarting the process invalidates pending confirmations.

## Build and local verification

Use Go 1.27.5 with CGO and a C compiler. No Node.js runtime is required.

```sh
go mod verify
go test -race ./...
go vet ./...
go build ./...
docker build -t tr-mcp-go:check .
TR_TEST_IMAGE=tr-mcp-go:check go test -count=1 -v ./integration
```

Tests use synthetic credentials, a local OIDC provider and simulated
TrainerRoad responses. `internal/tools/testdata/reads.json` contains the 19
reference outputs captured from version 0.5.0. The tool contract lives in
`internal/server/testdata/contract.json`. The container test publishes only
random loopback ports. A local build is for testing only.

For an approved read-only check with a real TrainerRoad account, export
the credentials, unset `SESAMCP_CONFIG` and run
`SMOKE_CONFIRM=1 go test -count=1 -v -run '^TestLiveReads$' ./integration`.
This contacts TrainerRoad for five read tools and suppresses the returned
data. The former live calendar write script has been retired. Calendar
mutations are tested against an isolated HTTP test server.

For standalone use, export `TRAINERROAD_USERNAME` and `TRAINERROAD_PASSWORD`
through your secret manager, unset `SESAMCP_CONFIG` and run
`go run ./cmd/trainerroad-mcp`. Set `MCP_AUTH_TOKEN` for bearer access. It is
mandatory for non-loopback hosts. Do not expose standalone mode publicly.
`TR_TIMEZONE` accepts an IANA timezone, such as `Europe/Zurich`.

## QNAP release checklist

1. Follow [AGENTS.md](AGENTS.md). Set `internal/version/version.go` to the
   approved semver before tagging. Require the successful `docker` workflow
   for that exact commit and verify the versioned GHCR image's OCI revision.
   Never deploy a local build or a moving tag. The candidate version in the
   source tree does not imply a published image.
2. Keep existing Compose mounts and secrets. For new setups use
   `docker-compose.example.yml`, `.env.example` and `sesamcp.yaml.example`.
   Set `TR_IMAGE_VERSION` to the verified release, keep the data directory
   writable by UID/GID 1000 and mount the YAML read-only. Restrict access to
   the reverse proxy. The proxy must serve HTTPS, preserve authorization and
   forward `/mcp`, `/login/`, `/api/auth/` and `/.well-known/` without an
   additional login challenge. Do not expose port 3000.
3. Set `MCP_BASE_URL` to the external HTTPS origin, `MCP_OAUTH_SECRET` to
   a persistent random secret of at least 32 bytes, and `MCP_AUTH_TOKEN` to
   a separate random value. Configure the OIDC issuer in YAML. Register
   `<MCP_BASE_URL>/login/callback` at the provider. Set `OIDC_CLIENT_ID`,
   `OIDC_CLIENT_SECRET` and `OIDC_ALLOWED_USER` (prefer a stable `sub`).
   `SESAMCP_DATA` defaults to `/data/oauth`. Changing the OAuth secret
   invalidates grants. Use a new store when changing TrainerRoad accounts.
4. Back up Compose, pin the verified release and recreate only `trainerroad`
   with `--no-deps`. Check container health, OAuth discovery, unauthorized
   `/mcp` (401), then reconnect and check `initialize` version, `tools/list`
   (25 tools) and a read-only `get_profile`. Check refresh after reconnect.
   If a check fails restore the previous pin and configuration, recreate only
   the same service and repeat checks. Do not delete either OAuth database.

## Gateway and data handling

The Go gateway supports authorization code with S256 PKCE, dynamic client
registration, client metadata documents, `private_key_jwt`, public clients
and client secrets. Access tokens are opaque and valid for 3600 seconds.
Refresh tokens rotate and have a 30-second parallel reuse window; later
replay revokes the family. Client assertions tolerate 30 seconds of clock
skew with strict expiration and single-use `jti`. The gateway supports the
OIDC configuration in the example, not the full SesaMCP product. Existing
proxy routing keys are ignored; only this server is reachable. Use HTTPS
or local loopback redirects. Confirm the displayed client and redirect URI
before granting access.

`TR_CACHE_DIR` enables a compressed SQLite cache (`trainerroad-go.sqlite`),
defaulting to `/data/cache` in gateway mode. `TR_CACHE_MAX_MB` defaults to
1024 and limits compressed payloads; allow extra space for indexes and WAL.
Reads support `forceRefresh`. Calendar mutations bypass the cache and clear
it even after an ambiguous upstream failure. Treat the volume as sensitive:
training data may include health and location information. Chart decoding
limits payloads to 64 MiB and binary charts to 250,000 samples. The upstream
client uses TrainerRoad's JSON login endpoint. If the site changes its login
flow, service access may require an update.
