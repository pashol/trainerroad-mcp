# TrainerRoad Private API — Reverse-Engineering Notes

Status: live-validated in the logged-in web app on 2026-12-13 via browser
network capture + in-page fetch. Write operations were validated on scratch
records created after the end of the active training plan and deleted again;
calendar verified unchanged afterwards (planned-activity count and
`ff-progress` back to baseline/settled).

This API is undocumented and unsupported. Endpoints, payload shapes and the
login-form flow can change without notice. Nothing here is a public
TrainerRoad API guarantee.

## Auth (upstream, server -> TrainerRoad)

- Form login at `GET/POST /app/login`: fetch page, extract
  `__RequestVerificationToken`, POST `Username`/`Password` form-urlencoded
  with the page cookies. Response sets `SharedTrainerRoadAuth` cookie.
- Authenticated requests send `Cookie: SharedTrainerRoadAuth=<value>`.
- The cookie is password-equivalent. Expiry is not observable; on 401/403
  re-sign-in with the configured username/password.
- `@dofek/trainerroad@0.1.71` implements exactly this sign-in plus three
  reads (`getMemberInfo`, `getActivities`, `getCareer`). It has **no write
  operations and no calendar/timeline/search endpoints**, so this server
  uses it (only) for sign-in and layers its own client on the same cookie.
- **Update 2026-12-14 (live):** the legacy form flow above is dead — the
  login page is now a React app with no `__RequestVerificationToken` field
  and `POST /app/login` returns 405; `@dofek/trainerroad` sign-in therefore
  fails today. The current flow (same as `trainerroad-cli`): JSON
  `POST /app/api/login/login` `{username, password, returnUrl}` with
  `origin`/`referer` headers → `{Success:true, RedirectUrl}` + set-cookie.
  This server implements that flow itself (legacy form kept as fallback)
  and no longer depends on `@dofek/trainerroad`. The full Node-client write
  cycle (schedule → move → replace → delete + annotation/event) passed
  live against this auth on 2026-12-14.

## Common request headers (web app)

```
Accept: application/json
trainerroad-jsonformat: camel-case        # without it: PascalCase / 400s
tr-cache-control: no-cache | use-cache
referer: https://www.trainerroad.com/app/calendar/<username>   (page-dependent)
x-trainerroad-username: <username>        # workouts endpoints
Cookie: SharedTrainerRoadAuth=<value>
TrainerRoad-CorrelationId: <uuid>         # mutations in newer web flows
```

Batch reads `react-calendar/{memberId}/planned-activities` and `.../activities`
require an `ids: <id,id,...>` **header** (max 100 ids); without it they
return 400 ProblemDetails. Query-param variants do not work.

## Reads (live-validated)

| Endpoint | Returns |
|---|---|
| `GET /app/api/member-info` | memberId, username, ftp, weightKg, units, tz, locale, roles |
| `GET /app/api/career/{memberId}/new` | ftp, weightKg, plan/activity flags, username |
| `GET /app/api/career/{memberId}/levels` | `{levels:{<zoneId>:{recent,predicted,changeEvent}}, timestamp}` |
| `GET /app/api/react-calendar/{memberId}/timeline?start&end` | stubs: plannedActivities, activities (completed), events, annotations, fitnessThresholds (FTP history), trainingApproachChanges, pendingAiFtpChange |
| `GET /app/api/react-calendar/{memberId}/planned-activities` (header `ids`) | full planned detail incl. `workout{...}`, `progressionDetails`, `aiWorkoutDetails` |
| `GET /app/api/calendar/plannedactivities/{plannedId}` | same full planned detail, single |
| `GET /app/api/plan-builder/{memberId}/all-user-plans` | `[{id,name,start,end,discipline,volume,isAdHoc,phase,plannedActivityGroupId,inputJson}]` |
| `GET /app/api/plan-builder/{memberId}/plan-phases` | phase list |
| `POST /app/api/workouts` | workout-library search (predicate below) |
| `GET /app/api/workouts/{workoutId}/summary?withDifficultyRating=true` | `{summary:{...goalDescription(html), workoutDescription, tss, duration, ...}}` |
| `GET /app/api/workouts/{workoutId}/levels` | `{athleteLevels:{zoneId:level}, workoutLevels:[{progressionId,level,isPrimary}]}` |
| `GET /app/api/workoutdetails/{workoutId}` | details + levels + `workoutData` (per-second ftpPercent series, ~415 KB for 1 h) |
| `GET /app/api/workouts/{workoutId}/chart-data?ftp=<ftp>` | `{courseData:[{tick,ftpPercent,memberFtpPercent}], intervalData}` |
| `GET /app/api/calendar/plannedactivities/{plannedId}/alternates/{category}` | `{workouts:[summary+metrics]}`; category ∈ similar/easier/harder/longer/shorter |
| `GET /app/api/calendar/{memberId}/ff-progress` | `{pending, failed, failureReason, ...}` adaptation/recalculation status |
| `GET /app/api/weight-history/{memberId}/all` | weight records |
| `GET /app/api/workouts/workout-profiles-by-zone` | zones (Endurance 33, SweetSpot 84, Tempo 16, Threshold 83, VO2Max 85, Anaerobic 79, Sprint 41) with profile options |
| `GET /app/api/activities/{activityId}` (`Accept: application/vnd.trainerroad.activity-details+bin;v=2`, `trainerroad-jsonformat: camel-case`) | **binary** completed-activity payload (live-validated 2026-12-14): `TRAD` magic + u32le summary-JSON length + camelCase summary JSON (name, duration, normalizedPower, ftp, workoutId, intervals, …; `dataPoints` empty in this variant) + `TRCD` chart-columns blob (below). Without the `trainerroad-jsonformat` header the same Accept returns the summary as plain PascalCase JSON with empty `DataPoints` — streams exist only in the binary variant |
| `GET /app/api/react-calendar/{memberId}/activities` (header `ids`) | full completed-activity rows incl. `name`, `workout{id,name}`, `durationInSeconds`, `tss`, `plannedTss` (via `associatedPlannedActivity`), `kj`, `intensityFactor`, devices — already used by `get_activities` via timeline stubs plus this batch endpoint |
| `GET /app/api/activities/{activityId}/levels` | `{performance, prescribed}` zone levels for the ride |
| `GET /app/api/workout-information?ids={workoutId}` | library summary for a completed ride's workoutId (name, duration, planned TSS/IF/kJ in JSON) |

### Binary activity payload (`activity-details+bin` v2)

Validated live 2026-12-14 against the web app's own decoder in
`boot-shared-*.js` (activities `448651652` indoor TR workout, `445717785`
no-plan indoor, `439610355` outdoor). Layout after the `TRAD` prefix
(8-byte header, then summary JSON):

```
TRCD chart-columns (32-byte header, little-endian):
  u32 magic "TRCD" | u16 version (1|2) | u16 flags | i32 rowCount |
  u32 columnMask | i32 endingPause.first? | i32 endingPause.count? | f64 timeBaseMs
  flags: 1 endingPause present | 2 tick==index | 4 recordedSecond==tick | 8 time=Int32 ms offsets (else Float64 epoch ms)
```

Columns are **column-major** in fixed order — Float64 columns first
(time?, workout, fractionalCadence, target, speed, elevation, latitude,
longitude, grade, distance), then Int32 (time?, tick?, recordedSecond?,
watts, heartRate, cadence), then Uint8 (isUnriddenPlanFill, status,
isHeartRateFilled). Column bits: time 1, workout 2, tick 4,
isUnriddenPlanFill 8, recordedSecond 16, watts 32, heartRate 64,
cadence 128, fractionalCadence 256, target 512, speed 1024, elevation
2048, latitude 4096, longitude 8192, grade 16384, distance 32768,
status 65536, isHeartRateFilled 131072. Version 1 allows bits < 2^17,
version 2 < 2^18. Int32 sentinel `-2147483648` and Float64 `NaN` mean
null. Status enum: 0 none, 1 injected, 2 paused.

Verified decodings (consumed == total bytes, values match the web UI):
indoor ride: avg 139.4 W / max 192 W / NP~140 / cadence avg 90.1 (ui 140/192/141/90), kJ 628, HR column absent (UI shows `---`); interval
NP in the UI differs by ≤2 W from a locally computed 30 s rolling NP, so
interval NP is reported as locally calculated. Outdoor ride adds
distance/elevation/lat/lon/grade/speed columns; no HR column there either
on this account. Implemented in `src/trainerroad/activity.ts`; tools
`get_activity_details`, `get_activity_streams`, `get_activity_intervals`.

### Workout search predicate (`POST /app/api/workouts`)

```json
{
  "pageNumber": 0, "pageSize": 30, "isDescending": false,
  "sortProperty": "progressionLevel",
  "allProfiles": {"profileIds": []},
  "custom": {"yup": false, "nope": false, "memberAccessId": 0},
  "durations": {"lessThanFortyFive": false, "fortyFive": false, "oneHour": true,
    "oneHourFifteen": false, "oneHourThirty": false, "oneHourFortyFive": false,
    "twoHours": false, "twoHoursFifteen": false, "twoHoursThirty": false,
    "moreThanTwoHoursThirty": false},
  "favorite": {"yup": false, "nope": false, "favoriteWorkoutIds": []},
  "progressions": {"zoneProfiles": [], "profileIds": [], "progressionIds": [33],
    "progressionLevels": [], "adaptiveTrainingVersion": 1000, "workoutTypeIds": []},
  "restrictToTeams": false, "teamIds": [], "teamOptions": [],
  "workoutDifficultyRatings": {"productive": false, "stretch": false,
    "breakthrough": false, "notRecommended": false, "achievable": false,
    "recovery": false, "adaptiveTrainingVersion": 1000},
  "workoutInstructions": {"yup": false, "nope": false},
  "workoutLabels": {"workoutLabelIds": []}, "workoutTags": {"workoutTagIds": []},
  "workoutTypes": {"raceSimulation": false, "standard": false, "test": false,
    "video": false, "warmup": false, "outside": false},
  "zoneOptions": [], "searchText": ""
}
```

Response: `{workouts: [...], predicate: {totalCount, ...}}`.
⚠️ In search/summary payloads `intensityFactor` is a **percent** (45 =
0.45 IF); in planned-activity detail `workout.intensityFactor` is a fraction.
Duration is minutes here, seconds in planned detail (`durationInSeconds`).

## Writes (live-validated on scratch records, then deleted)

Most dates are `YYYY-MM-DD` strings in the legacy `calendar/*` APIs
(not the `{year,month,day}` objects of react-calendar reads); the move
endpoint below is the exception and takes `{year,month,day}` objects.

| Operation | Request | Response |
|---|---|---|
| schedule | `POST /app/api/calendar/plannedactivities/workout` `{date, isManualComplete:false, recommendationReason:null, time:null, type:0\|1, workoutId}` | `{plannedActivity, flushForward, racePlan}` |
| reschedule (move) | `PUT /app/api/calendar/plannedactivities/{plannedId}/move` `{newDate:{year,month,day}, oldDate:{year,month,day}}` with a `TrainerRoad-CorrelationId` header — what the web calendar drag-move sends (live-validated 2026-12-19 on a plan workout, `recommendationReason=27`). The `plannedId` is kept; a dynamic workout may be re-prescribed for the new date. `PUT .../{plannedId}/workout` `{date, isManualComplete, recommendationReason, time, type, workoutId}` only accepts athlete-selected workouts and rejects plan workouts with 400 "PlannedActivity is not an athlete-selected workout" — do not use it to reschedule plan activities (it was only ever scratch-validated). | `{plannedActivity, flushForward, racePlan}` |
| replace | `PUT /app/api/calendar/plannedactivities/{plannedId}/replace-with-alternate` `{workoutId:<alternate>, updateDuration:false, metrics:{<219..224>}}` — metrics from alternates payload; acceptance without metrics still to verify in Node smoke test | `{plannedActivity, flushForward, racePlan}` |
| delete | `DELETE /app/api/calendar/plannedactivities/{plannedId}` (also deletes events) | `{id, flushForward, racePlan}` |
| add event | `POST /app/api/calendar/plannedactivities/event` `{customPlanId:null, name, date, time:null, discipline:0..16, duration:<sec>, notes, racePriority:3\|2\|1 (A\|B\|C), stressEstimateType:1\|2, stressEstimateValue, tss, manuallyCompleted:false}` | `{id, event, racePlan, flushForward}` |
| add annotation | `POST /app/api/calendar/annotations` `{date, timeOfDay:null, duration:<sec>, title, text, typeId:1 note\|2 illness\|3 injury\|4 time-off, colorId}` | `{annotation, flushForward}` |
| delete annotation | `DELETE /app/api/calendar/annotations/{annotationId}` | `{id, flushForward}` |

Disciplines: 0 climbing-road-race, 1 rolling-road-race, 2 time-trial,
3 criterium, 4 gran-fondo, 5 cyclocross, 6 sprint-triathlon,
7 olympic-triathlon, 8 half-triathlon, 9 full-triathlon,
10 off-road-triathlon, 11 xc-olympic, 12 xc-marathon, 13 short-track,
14 gravity, 15 enduro, 16 gravel.

## Dead ends (do not use)

- `trainerroad-cli@0.5.0` endpoints `POST /app/api/react-calendar/planned-tr-workout`
  (404 live) and `PUT /app/api/react-calendar/planned-activity/{id}/move` and
  `.../replace-with-alternate` (405 live) no longer exist. Its other contracts
  (annotation/event/delete, headers, search predicate) matched live behaviour.
- `GET react-calendar/{id}/planned-activities|activities|annotations` without
  the `ids` header → 400.
- `@dofek/trainerroad` legacy `getActivities`/`getCareer` work but are
  superseded by timeline/career-by-memberId for this server.

## Write-safety rules for the MCP layer

1. Writes are **not idempotent** (add/copy create new records). Never retry a
   write automatically; on error/uncertainty re-read the calendar first.
2. Two-phase tools: `dryRun` preview (reads current state, returns plan +
   fingerprint) → explicit confirm with the fingerprint. No
   `--yes`-equivalent shortcut in v0.1 tools.
3. After every write, re-read the affected planned activity / window and
   check `ff-progress`; surface `pending` adaptation instead of claiming done.
4. TrainerRoad may adapt nearby workouts after a change. Surface this; do not
   hide it behind a bare 200.
5. IDs: planned-activity id ≠ workout (library) id ≠ completed-activity id ≠
   annotation id. Tools must name which namespace they take.
## Post-workout surveys

`GET /app/api/activities/{activityId}` includes `surveyResponse` in the TRAD v2 summary.
The decoder keeps it; `get_activity_details` now selects `survey` without another request.
`notes` is the ride comment, distinct from `survey.text`. `isCutShort` describes the ride,
not why it ended. `survey.reasons` preserves reported `id`, `elementKind` and `label`
(`translatedDisplayName`) for difficulties or early stops without inferring causality.
`isFailSurvey` and `hasSurveyChildren` are nullable API flags.

`survey.status` describes the payload, not an independently verified UI state:
`missing` = field absent; `unanswered` = explicit null (no response returned;
does not prove a question was shown); `answered` = response data present;
`unavailable` = unreadable response or failed list detail lookup. A failed standalone
activity request still fails the tool.

Observed `rpeCode` → `rpe`: 1 Easy, 2 Moderate, 3 Hard, 4 Very Hard.
Unknown codes are retained; a recognized English effort label, including All Out,
can supply the rating directly. No numeric All Out mapping was verified.
`survey.label` can instead describe a follow-up (e.g. “I Did Not Struggle” with RPE 3).
The calendar timeline lacks ratings. `get_activities` only reads details with
`includeRpe: true` (one full detail request per cache miss, up to three concurrently).

## Recovery, history and ride context

`GET /app/api/react-calendar/{memberId}/timeline` supplies `rlGlStatuses` and
`trainingApproachChanges`. Pass inclusive `start` and `end` (YYYY-MM-DD) to
`get_recovery_status`, `get_training_approach_history` and `get_activity_surveys`.
History may extend beyond the requested dates: filter locally. For one-day
queries these tools and `get_activities` request through the next day and trim.
Survey pages default to 20 rides and accept up to 100. Decoded activities are shared
with detail, stream and interval tools through the [read cache](../README.md#persistent-read-cache).
Advance `offset` by `count` while `hasMore` is true.

`color` 1 decodes to Yellow Day (Recovery Recommended) and 2 to Red Day
(Rest Recommended) in `get_recovery_status`; other colors stay raw with
`day`/`recommendation` null. `source`, `debugValues`, strategy settings and planned workout
`adaptationReason`/`recommendationReason` are upstream values, not decoded enums.
An absent day is not evidence of a green light. Planned rows also expose status,
opener/reveal flags, grouping, type and creation/update timestamps when supplied.

The same TRAD summary supplies `matchedActivity` (plan link, original and matched
workouts, stress, metrics and override flags), workout descriptions and goals,
virtual/Zwift flags, `excludeFromTrAi`, `excludeFromProgressionHistory`,
`excludeFromPersonalRecords`, `useInTssScore`, `devices`, `sourceWorkouts` and
`syncModels`. Sync URLs, device IDs and account identifiers are omitted.
`dataQuality` counts flagged samples, not elapsed seconds. Request the two fill
flags as stream channels for individual points. Zero means no flags were decoded;
the decoder defaults absent flags to false.
