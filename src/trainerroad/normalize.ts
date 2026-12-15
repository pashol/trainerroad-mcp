import { dateValue, stripHtml } from "./dates.js";
import type { NormalizedPlannedDetail, NormalizedPlannedStub, NormalizedWorkout, Raw } from "./types.js";

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const bool = (v: unknown): boolean => v === true;
const rawMap = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});

// Keep opaque metrics/settings as supplied, excluding credentials and links.
function safeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(safeValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/token|cookie|secret|password|session|authorization|url|apiKey/i.test(key))
    .map(([key, item]) => [key, safeValue(item)]));
}

export function selectFields(value: unknown, keys: string[]): Raw {
  const obj = rawMap(value);
  const result: Raw = {};
  for (const key of keys) {
    const field = Object.hasOwn(obj, key) ? key : key[0].toUpperCase() + key.slice(1);
    if (Object.hasOwn(obj, field)) result[key] = safeValue(obj[field]);
  }
  return result;
}

export function activityMetadata(summary: Raw) {
  const rows = (value: unknown, keys: string[]) =>
    Array.isArray(value) ? value.map(item => selectFields(item, keys)) : [];
  const match = summary.matchedActivity ?? summary.MatchedActivity;
  return {
    ...selectFields(summary, [
      "excludeFromPersonalRecords", "excludeFromProgressionHistory", "excludeFromTrAi", "useInTssScore",
      "isManualMatch", "isVirtual", "isVirtualPower", "isTrWorkoutCompletedInZwift",
      "workoutDescription", "workoutGoalDescription", "stressEstimateType", "stressEstimateValue",
      "type", "sport", "subSport", "distance", "customPowerZones", "effectivePowerTicks",
    ]),
    matchedActivity: match ? selectFields(match, [
      "activityId", "plannedActivityId", "originalWorkoutId", "workoutId", "profileId", "name", "date",
      "duration", "discipline", "type", "openType", "racePriority", "recommendationReason",
      "isAdaptedOverride", "isManualComplete", "actualStressType", "actualStressValue",
      "stressEstimateType", "stressEstimateValue", "metrics", "values",
    ]) : null,
    devices: rows(summary.devices ?? summary.Devices, [
      "name", "type", "manufacturerName", "manufacturerId", "modelName", "modelNumber",
      "hardwareVersion", "firmwareVersion", "networkType", "isPowerSource", "isRecorder",
    ]),
    syncModels: rows(summary.syncModels ?? summary.SyncModels, [
      "integrationId", "type", "isConnected", "isError", "isProcessing", "isSynchronized", "syncableCount",
    ]),
    sourceWorkouts: rows(summary.sourceWorkouts ?? summary.SourceWorkouts, ["name", "source", "date", "fileTicks"]),
  };
}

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
    ...selectFields(raw, ["type", "eventType", "openType", "isOpener", "wasRevealed", "status",
      "groupId", "adaptationReason", "recommendationReason", "created", "updated"]),
    title: str(raw.title) ?? str(raw.name),
    date: dateValue(raw.date),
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
    date: dateValue(raw.date),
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
    date: dateValue(raw.date),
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
    date: dateValue(raw.date),
    typeId: num(raw.typeId),
    duration: num(raw.duration),
  };
}

export function normalizeCompletedActivity(raw: Raw): Raw {
  return {
    activityId: num(raw.id),
    ...selectFields(raw, ["eventType", "updated"]),
    type: raw.type,
    started: dateValue(raw.started),
    tss: num(raw.tss),
    plannedTss: num(raw.plannedTss),
    isOutside: bool(raw.isOutside),
    excludeFromTrainingStress: bool(raw.excludeFromTrainingStress),
  };
}
