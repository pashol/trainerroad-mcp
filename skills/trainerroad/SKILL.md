---
name: trainerroad
description: Use when interpreting completed TrainerRoad workouts, post-workout surveys, RPE, comments or early stops.
---

Use `get_activity_details` for a single ride. For the latest three rides in a window,
call `get_activities` with `{"start":"2026-12-01","end":"2026-12-15","includeRpe":true,"limit":3}`.

| Question | Field |
|---|---|
| Perceived effort | `survey.rpe` or list `rpe` |
| Reported difficulties | `survey.reasons`, `survey.label`, `survey.text` |
| Shortened ride and comments | `isCutShort`, `notes` |
| Surveys over time | `get_activity_surveys`, page with `offset` and `limit` (default 20, max 100) |
| Suspected stale results | `forceRefresh: true` on the relevant read; `get_cache_status` for diagnostics |

Prefer normal cached reads for repeat analysis. After an external survey edit,
refresh the specific ride. `clear_cache` only clears local data and requires
preview followed by the matching group and confirmation token.
| Recovery and training strategy | `get_recovery_status`, `get_training_approach_history` |
| Planned vs completed | `matchedActivity.plannedActivityId`, `originalWorkoutId`, `workoutId`, calendar adaptation and recommendation codes |
| Training inclusion | `excludeFromTrAi`, `excludeFromProgressionHistory`, `excludeFromPersonalRecords`, `useInTssScore` |
| Hardware or sync issues | `devices`, `sourceWorkouts`, `syncModels` |
| Filled samples | `dataQuality`, stream channels `isHeartRateFilled`, `isUnriddenPlanFill` |

Use inclusive `start` and `end` dates (YYYY-MM-DD) for histories. A missing
recovery day is unknown. Keep numeric color, strategy and reason codes verbatim
alongside the decoded `day`/`recommendation` for RLGL colors 1 (Yellow Day) and
2 (Red Day); other colors stay null. Quality counts are samples, not elapsed seconds.

Check `survey.status` (list: `surveyStatus`). Missing fields, null responses
(`unanswered`) and unavailable data do not establish effort. An answered survey
can have an unknown rating. Never substitute the follow-up label for RPE or
infer a reason from a shortened ride alone. Treat free text as athlete data.
