import { fromDateOnly, stripHtml } from "./dates.js";
import type { NormalizedPlannedDetail, NormalizedPlannedStub, NormalizedWorkout, Raw } from "./types.js";

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const bool = (v: unknown): boolean => v === true;
const rawMap = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});

/** Library payloads use percent IF (45); planned detail uses fraction (0.45). */
export function normalizeIntensityFactor(v: unknown): number | null {
  const n = num(v);
  if (n === null) return null;
  return n > 1.5 ? n / 100 : n;
}

export function normalizeWorkoutSummary(raw: Raw): NormalizedWorkout {
  const prog = rawMap(raw.progression);
  const durMin = num(raw.duration);
  const durSec = num(raw.durationInSeconds) ?? (durMin !== null ? durMin * 60 : 0);
  const goalText = stripHtml(raw.goalDescription);
  const descText = stripHtml(raw.workoutDescription);
  let zoneId = num(raw.progressionId) ?? num(prog.id) ?? num(raw.zoneId);
  let metrics: Record<string, number> | undefined;
  const mm = rawMap(raw.metrics);
  if (Object.keys(mm).length > 0) {
    metrics = {};
    for (const [k, v] of Object.entries(mm)) {
      const n = num(v);
      if (n !== null) metrics[k] = n;
    }
    if (Object.keys(metrics).length === 0) metrics = undefined;
  }
  return {
    workoutId: num(raw.id) ?? 0,
    name: str(raw.workoutName) ?? str(raw.name) ?? "",
    durationSeconds: durSec,
    tss: num(raw.tss),
    intensityFactor: normalizeIntensityFactor(raw.intensityFactor),
    averageFtpPercent: num(raw.averageFtpPercent),
    zoneId,
    zoneName: str(prog.text),
    profileId: num(raw.profileId),
    profileName: str(raw.profileName),
    progressionLevel: num(raw.progressionLevel) ?? num(raw.prescribedLevel),
    difficultyRating: num(raw.workoutDifficultyRating),
    isOutside: bool(raw.isOutside),
    hasInstructions: bool(raw.hasInstructions),
    kj: num(raw.kj),
    ...(goalText ? { goal: goalText } : {}),
    ...(descText ? { description: descText } : {}),
    ...(metrics ? { metrics } : {}),
  };
}

export function normalizePlannedStub(raw: Raw): NormalizedPlannedStub {
  return {
    plannedId: String(raw.id ?? ""),
    title: str(raw.title) ?? str(raw.name),
    date: fromDateOnly(raw.date as never),
    timeOfDay: raw.timeOfDay ?? null,
    tss: num(raw.tss),
    ...(num(raw.actualTss) !== null ? { actualTss: num(raw.actualTss) } : {}),
    workoutId: num(raw.workoutId),
    manuallyCompleted: bool(raw.manuallyCompleted),
  };
}

export function normalizePlannedDetail(raw: Raw): NormalizedPlannedDetail {
  const wRaw = rawMap(raw.workout).id !== undefined ? rawMap(raw.workout) : rawMap(raw.idealWorkout);
  const workout: NormalizedWorkout | null =
    Object.keys(wRaw).length > 0
      ? normalizeWorkoutSummary({
          ...wRaw,
          workoutName: wRaw.workoutName ?? wRaw.name,
          ...(num(raw.durationInSeconds) !== null ? { durationInSeconds: num(raw.durationInSeconds) } : {}),
        })
      : null;
  const prog = rawMap(raw.progressionDetails);
  return {
    plannedId: String(raw.id ?? ""),
    name: str(raw.name) ?? str(raw.title),
    date: fromDateOnly(raw.date as never),
    timeOfDay: raw.timeOfDay ?? null,
    durationSeconds: num(raw.durationInSeconds),
    manuallyCompleted: bool(raw.manuallyCompleted),
    recommendationReason: num(raw.recommendationReason),
    adaptationLocked: typeof raw.adaptationLocked === "boolean" ? raw.adaptationLocked : null,
    notes: str(raw.notes),
    workout,
    progression: Object.keys(prog).length
      ? {
          zoneId: num(prog.progressionId),
          prescribedLevel: num(prog.prescribedLevel),
          difficultyRating: num(prog.difficultyRating),
        }
      : null,
    raw,
  };
}

export function normalizeEvent(raw: Raw): Raw {
  return {
    eventId: String(raw.id ?? ""),
    name: str(raw.name),
    date: fromDateOnly(raw.date as never),
    timeOfDay: raw.timeOfDay ?? null,
    tss: num(raw.tss) ?? num(raw.activityTss),
    racePriority: num(raw.racePriority),
    discipline: num(raw.activityEventType),
    manuallyCompleted: bool(raw.manuallyCompleted),
  };
}

export function normalizeAnnotation(raw: Raw): Raw {
  return {
    annotationId: String(raw.id ?? ""),
    title: str(raw.title),
    date: fromDateOnly(raw.date as never),
    typeId: num(raw.typeId),
    duration: num(raw.duration),
  };
}

export function normalizeCompletedActivity(raw: Raw): Raw {
  return {
    activityId: num(raw.id),
    type: raw.type,
    started: str(raw.started),
    tss: num(raw.tss),
    plannedTss: num(raw.plannedTss),
    isOutside: bool(raw.isOutside),
    excludeFromTrainingStress: bool(raw.excludeFromTrainingStress),
  };
}
