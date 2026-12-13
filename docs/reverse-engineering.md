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

All dates are `YYYY-MM-DD` strings in the legacy `calendar/*` APIs
(not the `{year,month,day}` objects of react-calendar reads).

| Operation | Request | Response |
|---|---|---|
| schedule | `POST /app/api/calendar/plannedactivities/workout` `{date, isManualComplete:false, recommendationReason:null, time:null, type:0\|1, workoutId}` | `{plannedActivity, flushForward, racePlan}` |
| reschedule | `PUT /app/api/calendar/plannedactivities/{plannedId}/workout` `{date:<new>, isManualComplete, recommendationReason, time, type, workoutId:<same>}` — preserve fields from planned detail | `{plannedActivity, flushForward, racePlan}` |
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
