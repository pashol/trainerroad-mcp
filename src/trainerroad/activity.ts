import type { Raw } from "./types.js";

// Binary activity payloads, reverse-engineered from the TrainerRoad web app
// (boot-shared bundle, live-validated 2026-12-14):
//
//   GET /app/api/activities/{activityId}
//   Accept: application/vnd.trainerroad.activity-details+bin;v=2
//           (+ trainerroad-jsonformat: camel-case)
//   -> "TRAD" magic | uint32le summaryJsonLength | summary JSON (camelCase)
//      | chart-columns blob ("TRCD" magic ...)
//
// Chart-columns blob (32-byte header, all little-endian):
//   u32 magic "TRCD" | u16 version (1|2) | u16 flags | i32 rowCount |
//   u32 columnMask | i32 endingPause.firstDataPoint? | i32 endingPause.count? |
//   f64 timeBaseMs
//   flags: bit0 endingPause present, bit1 tick is identity (0..n-1),
//          bit2 recordedSecond == tick, bit3 time column is Int32 ms offsets
//          (otherwise Float64 epoch ms).
//   Columns follow in a FIXED order (see COLUMN_ORDER below); Float64 columns
//   first, then Int32, then Uint8. Int32 sentinel -2147483648 and Float64 NaN
//   both mean null. Version 2 allows column bits up to 1<<17, version 1 only 1<<16.

const TRAD_MAGIC = 1145131604; // "TRAD" as little-endian u32
const TRCD_MAGIC = 1145262676; // "TRCD"
const HEADER_BYTES = 32;
const SUMMARY_PREFIX_BYTES = 8;
const NULL_SENTINEL = -2147483648;
const MAX_ROWS = 2_000_000;

export interface EndingPause {
  firstDataPoint: number;
  dataPointCount: number;
}

export interface ActivityPoint {
  tick: number;
  recordedSecond: number | null;
  timeMs: number | null;
  watts: number | null;
  heartRate: number | null;
  cadence: number | null;
  fractionalCadence: number | null;
  workout: number | null;
  target: number | null;
  speed: number | null;
  elevationInMeters: number | null;
  latitude: number | null;
  longitude: number | null;
  grade: number | null;
  distance: number | null;
  /** 0 = none, 1 = injected, 2 = paused (web enum). */
  status: number;
  isUnriddenPlanFill: boolean;
  isHeartRateFilled: boolean;
}

export interface ActivityInterval {
  id: number | null;
  title: string | null;
  startTick: number;
  endTick: number;
  isCustom: boolean;
}

export interface DecodedActivity {
  summary: Raw;
  points: ActivityPoint[];
  endingPause: EndingPause | null;
}

const basePoint = (tick: number): ActivityPoint => ({
  tick,
  recordedSecond: null,
  timeMs: null,
  watts: null,
  heartRate: null,
  cadence: null,
  fractionalCadence: null,
  workout: null,
  target: null,
  speed: null,
  elevationInMeters: null,
  latitude: null,
  longitude: null,
  grade: null,
  distance: null,
  status: 0,
  isUnriddenPlanFill: false,
  isHeartRateFilled: false,
});

type ColumnKind = "f64" | "i32" | "u8";
interface ColumnSpec {
  name: keyof ActivityPoint;
  bit: number;
  kind: ColumnKind;
  present: (flags: number) => boolean;
}

const FLAG_ENDING_PAUSE = 1;
const FLAG_TICK_IDENTITY = 2;
const FLAG_RECORDED_MATCHES_TICK = 4;
const FLAG_TIME_INT32 = 8;

/** Consumption order of the web decoder — do not reorder. */
const COLUMN_ORDER: ColumnSpec[] = [
  { name: "timeMs", bit: 1, kind: "f64", present: (f) => !(f & FLAG_TIME_INT32) },
  { name: "workout", bit: 2, kind: "f64", present: () => true },
  { name: "fractionalCadence", bit: 256, kind: "f64", present: () => true },
  { name: "target", bit: 512, kind: "f64", present: () => true },
  { name: "speed", bit: 1024, kind: "f64", present: () => true },
  { name: "elevationInMeters", bit: 2048, kind: "f64", present: () => true },
  { name: "latitude", bit: 4096, kind: "f64", present: () => true },
  { name: "longitude", bit: 8192, kind: "f64", present: () => true },
  { name: "grade", bit: 16384, kind: "f64", present: () => true },
  { name: "distance", bit: 32768, kind: "f64", present: () => true },
  { name: "timeMs", bit: 1, kind: "i32", present: (f) => !!(f & FLAG_TIME_INT32) },
  { name: "tick", bit: 4, kind: "i32", present: (f) => !(f & FLAG_TICK_IDENTITY) },
  { name: "recordedSecond", bit: 16, kind: "i32", present: (f) => !(f & FLAG_RECORDED_MATCHES_TICK) },
  { name: "watts", bit: 32, kind: "i32", present: () => true },
  { name: "heartRate", bit: 64, kind: "i32", present: () => true },
  { name: "cadence", bit: 128, kind: "i32", present: () => true },
  { name: "isUnriddenPlanFill", bit: 8, kind: "u8", present: () => true },
  { name: "status", bit: 65536, kind: "u8", present: () => true },
  { name: "isHeartRateFilled", bit: 131072, kind: "u8", present: () => true },
];

function decodeChartColumns(bytes: Uint8Array): { points: ActivityPoint[]; endingPause: EndingPause | null } {
  if (bytes.byteLength < HEADER_BYTES) {
    throw new Error(`Binary chart payload too short (${bytes.byteLength} bytes).`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== TRCD_MAGIC) {
    throw new Error(`Unexpected binary chart magic: 0x${magic.toString(16)} (expected TRCD).`);
  }
  const version = dv.getUint16(4, true);
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported binary chart version: ${version}.`);
  }
  const flags = dv.getUint16(6, true);
  if (flags & -16) {
    throw new Error(`Unknown binary chart flags: 0x${flags.toString(16)}.`);
  }
  const count = dv.getInt32(8, true);
  if (count < 0 || count > MAX_ROWS) {
    throw new Error(`Invalid binary chart row count: ${count}.`);
  }
  const mask = dv.getUint32(12, true);
  const allowedMask = version >= 2 ? (1 << 18) - 1 : (1 << 17) - 1;
  if (mask & ~allowedMask) {
    throw new Error(`Unknown binary chart column mask: 0x${mask.toString(16)}.`);
  }
  const endingPause: EndingPause | null =
    flags & FLAG_ENDING_PAUSE ? { firstDataPoint: dv.getInt32(16, true), dataPointCount: dv.getInt32(20, true) } : null;
  const timeBaseMs = dv.getFloat64(24, true);
  const tickIsIdentity = !!(flags & FLAG_TICK_IDENTITY);
  const recordedMatchesTick = !!(flags & FLAG_RECORDED_MATCHES_TICK);
  const timeIsInt32 = !!(flags & FLAG_TIME_INT32);

  if (count === 0) {
    if (bytes.byteLength !== HEADER_BYTES) {
      throw new Error(`Unexpected trailing bytes in empty binary chart payload: ${bytes.byteLength}.`);
    }
    return { points: [], endingPause };
  }

  let offset = HEADER_BYTES;
  const readF64 = (): number[] => {
    const need = count * 8;
    if (offset + need > bytes.byteLength) throw new Error("Truncated binary chart Float64 column.");
    const out = Array.from({ length: count }, (_, i) => dv.getFloat64(offset + i * 8, true));
    offset += need;
    return out;
  };
  const readI32 = (): number[] => {
    const need = count * 4;
    if (offset + need > bytes.byteLength) throw new Error("Truncated binary chart Int32 column.");
    const out = Array.from({ length: count }, (_, i) => dv.getInt32(offset + i * 4, true));
    offset += need;
    return out;
  };
  const readU8 = (): number[] => {
    if (offset + count > bytes.byteLength) throw new Error("Truncated binary chart Uint8 column.");
    const out = Array.from(bytes.subarray(offset, offset + count));
    offset += count;
    return out;
  };

  const columns = new Map<string, number[]>();
  for (const spec of COLUMN_ORDER) {
    if (!(mask & spec.bit) || !spec.present(flags)) continue;
    columns.set(spec.name, spec.kind === "f64" ? readF64() : spec.kind === "i32" ? readI32() : readU8());
  }
  if (offset !== bytes.byteLength) {
    throw new Error(`Binary chart payload size mismatch: consumed ${offset}, total ${bytes.byteLength}.`);
  }

  const points: ActivityPoint[] = [];
  for (let i = 0; i < count; i++) {
    const tick = tickIsIdentity ? i : (columns.get("tick")?.[i] ?? 0);
    const point = basePoint(tick);
    point.recordedSecond = recordedMatchesTick ? tick : intOrNull(columns.get("recordedSecond")?.[i]);
    if (timeIsInt32) {
      const raw = columns.get("timeMs")?.[i];
      point.timeMs = raw === undefined || raw === NULL_SENTINEL ? null : timeBaseMs + raw;
    } else {
      const raw = columns.get("timeMs")?.[i];
      point.timeMs = raw === undefined || Number.isNaN(raw) ? null : raw;
    }
    point.watts = intOrNull(columns.get("watts")?.[i]);
    point.heartRate = intOrNull(columns.get("heartRate")?.[i]);
    point.cadence = intOrNull(columns.get("cadence")?.[i]);
    point.fractionalCadence = floatOrNull(columns.get("fractionalCadence")?.[i]);
    point.workout = floatOrNull(columns.get("workout")?.[i]);
    point.target = floatOrNull(columns.get("target")?.[i]);
    point.speed = floatOrNull(columns.get("speed")?.[i]);
    point.elevationInMeters = floatOrNull(columns.get("elevationInMeters")?.[i]);
    point.latitude = floatOrNull(columns.get("latitude")?.[i]);
    point.longitude = floatOrNull(columns.get("longitude")?.[i]);
    point.grade = floatOrNull(columns.get("grade")?.[i]);
    point.distance = floatOrNull(columns.get("distance")?.[i]);
    const status = columns.get("status")?.[i];
    point.status = status === undefined ? 0 : status;
    point.isUnriddenPlanFill = (columns.get("isUnriddenPlanFill")?.[i] ?? 0) !== 0;
    point.isHeartRateFilled = (columns.get("isHeartRateFilled")?.[i] ?? 0) !== 0;
    points.push(point);
  }
  return { points, endingPause };
}

const intOrNull = (v: number | undefined): number | null => (v === undefined || v === NULL_SENTINEL ? null : v);
const floatOrNull = (v: number | undefined): number | null => (v === undefined || Number.isNaN(v) ? null : v);

const pick = (obj: Raw, ...keys: string[]): unknown => {
  for (const k of keys) if (obj[k] !== undefined) return obj[k];
  return undefined;
};
const asNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const asStr = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const asBool = (v: unknown): boolean => v === true;
const asRaw = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});

// Only pairs observed on ordinary responses. Follow-up labels can describe a reason.
const verifiedEffort = new Map([[1, "Easy"], [2, "Moderate"], [3, "Hard"], [4, "Very Hard"]]);
const effortLabels = new Set([...verifiedEffort.values(), "All Out"]);

export function normalizeSurvey(summary: Raw) {
  const raw = pick(summary, "surveyResponse", "SurveyResponse");
  const response = asRaw(raw);
  const rpeCode = asNum(pick(response, "rpe", "Rpe", "RPE"));
  const label = asStr(pick(response, "translatedDisplayName", "TranslatedDisplayName"));
  const text = asStr(pick(response, "text", "Text"));
  const fail = pick(response, "isFailSurvey", "IsFailSurvey");
  const children = pick(summary, "hasSurveyChildren", "HasSurveyChildren");
  const entries = pick(response, "reasons", "Reasons");
  const reasons = (Array.isArray(entries) ? entries : []).map((entry: unknown) => {
    const reason = asRaw(entry);
    return {
      id: asNum(pick(reason, "id", "Id")),
      elementKind: asNum(pick(reason, "elementKind", "ElementKind")),
      label: asStr(pick(reason, "translatedDisplayName", "TranslatedDisplayName")),
    };
  }).filter(reason => reason.id !== null || reason.label !== null || reason.elementKind !== null);
  const rpe = (rpeCode !== null ? verifiedEffort.get(rpeCode) : undefined)
    ?? (label && effortLabels.has(label) ? label : null);
  const status = raw === undefined ? "missing" : raw === null ? "unanswered"
    : rpeCode !== null || label || text || reasons.length ? "answered" : "unavailable";
  return {
    status, rpe, rpeCode, label, text, reasons,
    isFailSurvey: typeof fail === "boolean" ? fail : null,
    hasSurveyChildren: typeof children === "boolean" ? children : null,
  };
}

/** Normalize a summary object from either camelCase (binary/JSON) or PascalCase (JSON w/o jsonformat header). */
export function normalizeActivitySummary(rawIn: Raw): Raw {
  const cutShort = pick(rawIn, "isCutShort", "IsCutShort");
  const intervalsRaw = pick(rawIn, "intervals", "Intervals");
  const intervals: ActivityInterval[] = Array.isArray(intervalsRaw)
    ? intervalsRaw.map((v) => {
        const iv = asRaw(v);
        return {
          id: asNum(pick(iv, "id", "Id")),
          title: asStr(pick(iv, "title", "Title")),
          startTick: asNum(pick(iv, "startTick", "StartTick")) ?? 0,
          endTick: asNum(pick(iv, "endTick", "EndTick")) ?? 0,
          isCustom: asBool(pick(iv, "isCustom", "IsCustom")),
        };
      })
    : [];
  return {
    ...rawIn,
    id: asNum(pick(rawIn, "id", "Id")),
    name: asStr(pick(rawIn, "name", "Name")),
    workoutId: asNum(pick(rawIn, "workoutId", "WorkoutId")),
    durationSeconds: asNum(pick(rawIn, "durationSeconds", "duration", "Duration")) ?? asNum(rawIn.durationInSeconds),
    date: asStr(pick(rawIn, "date", "Date")),
    dateUtc: asStr(pick(rawIn, "dateUtc", "DateUtc")),
    ftp: asNum(pick(rawIn, "ftp", "Ftp")),
    normalizedPower: asNum(pick(rawIn, "normalizedPower", "NormalizedPower")),
    plannedTss: asNum(pick(rawIn, "workoutTss", "WorkoutTss", "plannedTss")),
    isOutside: asBool(pick(rawIn, "isOutside", "IsOutside")),
    isExternal: asBool(pick(rawIn, "isExternal", "IsExternal")),
    isCutShort: typeof cutShort === "boolean" ? cutShort : null,
    powerMeterName: asStr(pick(rawIn, "powerMeterName", "PowerMeterName")),
    notes: asStr(pick(rawIn, "notes", "Notes")),
    intervals,
  };
}

function pointsFromJsonObjects(rows: unknown[]): ActivityPoint[] {
  return rows.map((v, idx) => {
    const o = asRaw(v);
    const timeRaw = pick(o, "timeMs", "time", "Time");
    const timeMs =
      typeof timeRaw === "number" ? timeRaw : typeof timeRaw === "string" ? Date.parse(timeRaw) || null : null;
    const point = basePoint(asNum(pick(o, "tick", "Tick")) ?? idx);
    point.recordedSecond = asNum(pick(o, "recordedSecond", "RecordedSecond")) ?? point.tick;
    point.timeMs = timeMs;
    point.watts = asNum(pick(o, "watts", "Watts"));
    point.heartRate = asNum(pick(o, "heartRate", "HeartRate"));
    point.cadence = asNum(pick(o, "cadence", "Cadence"));
    point.fractionalCadence = asNum(pick(o, "fractionalCadence", "FractionalCadence"));
    point.workout = asNum(pick(o, "workout", "Workout"));
    point.target = asNum(pick(o, "target", "Target"));
    point.speed = asNum(pick(o, "speed", "Speed"));
    point.elevationInMeters = asNum(pick(o, "elevationInMeters", "ElevationInMeters"));
    point.latitude = asNum(pick(o, "latitude", "Latitude"));
    point.longitude = asNum(pick(o, "longitude", "Longitude"));
    point.grade = asNum(pick(o, "grade", "Grade"));
    point.distance = asNum(pick(o, "distance", "Distance"));
    point.status = asNum(pick(o, "status", "Status")) ?? 0;
    point.isUnriddenPlanFill = asBool(pick(o, "isUnriddenPlanFill", "IsUnriddenPlanFill"));
    point.isHeartRateFilled = asBool(pick(o, "isHeartRateFilled", "IsHeartRateFilled"));
    return point;
  });
}

function pointsFromJsonColumns(columns: Raw): ActivityPoint[] {
  const arr = (k: string): unknown[] => (Array.isArray(columns[k]) ? (columns[k] as unknown[]) : []);
  const ticks = arr("tick").map((v) => asNum(v));
  const count = ticks.length || arr("time").length || arr("watts").length;
  const numAt = (k: string, i: number): number | null => {
    const v = arr(k)[i];
    return typeof v === "number" && !Number.isNaN(v) ? v : null;
  };
  const points: ActivityPoint[] = [];
  for (let i = 0; i < count; i++) {
    const point = basePoint(ticks[i] ?? i);
    const time = arr("time")[i];
    point.timeMs = typeof time === "string" ? Date.parse(time) || null : asNum(time);
    point.recordedSecond = asNum(arr("recordedSecond")[i]) ?? point.tick;
    point.watts = numAt("watts", i);
    point.heartRate = numAt("heartRate", i);
    point.cadence = numAt("cadence", i);
    point.fractionalCadence = numAt("fractionalCadence", i);
    point.workout = numAt("workout", i);
    point.target = numAt("target", i);
    point.speed = numAt("speed", i);
    point.elevationInMeters = numAt("elevationInMeters", i);
    point.latitude = numAt("latitude", i);
    point.longitude = numAt("longitude", i);
    point.grade = numAt("grade", i);
    point.distance = numAt("distance", i);
    point.status = numAt("status", i) ?? 0;
    point.isUnriddenPlanFill = numAt("isUnriddenPlanFill", i) !== 0;
    point.isHeartRateFilled = numAt("isHeartRateFilled", i) !== 0;
    points.push(point);
  }
  return points;
}

function decodeJsonPayload(bytes: Uint8Array): DecodedActivity {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new Error("Unexpected activity payload magic (expected binary TRAD) and not valid JSON either.");
  }
  const obj = asRaw(parsed);
  if (obj.columns && typeof obj.columns === "object") {
    return {
      summary: normalizeActivitySummary({}),
      points: pointsFromJsonColumns(asRaw(obj.columns)),
      endingPause: asRaw(obj.endingPause).firstDataPoint !== undefined ? (obj.endingPause as EndingPause) : null,
    };
  }
  const summary = normalizeActivitySummary(obj);
  const rows = pick(obj, "dataPoints", "DataPoints");
  return {
    summary,
    points: Array.isArray(rows) ? pointsFromJsonObjects(rows) : [],
    endingPause:
      pick(obj, "endingPause", "EndingPause") && typeof pick(obj, "endingPause", "EndingPause") === "object"
        ? (pick(obj, "endingPause", "EndingPause") as EndingPause)
        : null,
  };
}

/**
 * Decode a GET /app/api/activities/{id} response body: TRAD binary
 * (summary JSON + TRCD chart-columns) or a JSON fallback.
 */
export function decodeActivityDetails(bytes: Uint8Array): DecodedActivity {
  if (bytes.byteLength < SUMMARY_PREFIX_BYTES) {
    throw new Error(`Binary activity details payload too short (${bytes.byteLength} bytes).`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== TRAD_MAGIC) {
    return decodeJsonPayload(bytes);
  }
  const jsonLength = dv.getUint32(4, true);
  const chartStart = SUMMARY_PREFIX_BYTES + jsonLength;
  if (jsonLength === 0 || chartStart > bytes.byteLength) {
    throw new Error(`Invalid binary activity details summary length: ${jsonLength}.`);
  }
  let summaryObj: unknown;
  try {
    summaryObj = JSON.parse(new TextDecoder().decode(bytes.subarray(SUMMARY_PREFIX_BYTES, chartStart))) as unknown;
  } catch (e) {
    throw new Error(`Binary activity details summary is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!summaryObj || typeof summaryObj !== "object" || Array.isArray(summaryObj)) {
    throw new Error("Binary activity details summary is not a JSON object.");
  }
  const { points, endingPause } = decodeChartColumns(bytes.subarray(chartStart));
  return { summary: normalizeActivitySummary(summaryObj as Raw), points, endingPause };
}

/** Normalized Power: (mean of 30 s rolling-average power^4) ^ 1/4. Nulls count as 0 W. */
export function calculateNormalizedPower(watts: (number | null)[], windowSeconds = 30): number | null {
  if (watts.length === 0) return null;
  const values = watts.map((w) => w ?? 0);
  const window = Math.max(1, Math.min(windowSeconds, values.length));
  const prefix = new Array<number>(values.length + 1).fill(0);
  for (let i = 0; i < values.length; i++) prefix[i + 1] = prefix[i] + values[i];
  let sum4 = 0;
  let windows = 0;
  for (let i = 0; i + window <= values.length; i++) {
    const avg = (prefix[i + window] - prefix[i]) / window;
    sum4 += avg ** 4;
    windows++;
  }
  return windows === 0 ? null : Math.pow(sum4 / windows, 0.25);
}

const avgOf = (vals: number[]): number | null => (vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null);
const maxOf = (vals: number[]): number | null => (vals.length ? Math.max(...vals) : null);
const series = (points: ActivityPoint[], key: keyof ActivityPoint): number[] =>
  points.flatMap((p) => (typeof p[key] === "number" ? [p[key] as number] : []));

export interface ActivityStats {
  pointCount: number;
  firstTick: number | null;
  lastTick: number | null;
  spanSeconds: number | null;
  avgWatts: number | null;
  maxWatts: number | null;
  calculatedNormalizedPower: number | null;
  kilojoules: number | null;
  avgHeartRate: number | null;
  maxHeartRate: number | null;
  avgCadence: number | null;
  maxCadence: number | null;
  avgTargetWatts: number | null;
  avgSpeed: number | null;
  pausedSeconds: number;
}

export function computeActivityStats(points: ActivityPoint[]): ActivityStats {
  const watts = series(points, "watts");
  return {
    pointCount: points.length,
    firstTick: points.length ? points[0].tick : null,
    lastTick: points.length ? points[points.length - 1].tick : null,
    spanSeconds: points.length ? points[points.length - 1].tick - points[0].tick + 1 : null,
    avgWatts: avgOf(watts),
    maxWatts: maxOf(watts),
    calculatedNormalizedPower: calculateNormalizedPower(points.map((p) => p.watts)),
    // Points are per-second ticks; energy = sum(watts * 1 s) / 1000.
    kilojoules: watts.length ? watts.reduce((a, b) => a + b, 0) / 1000 : null,
    avgHeartRate: avgOf(series(points, "heartRate")),
    maxHeartRate: maxOf(series(points, "heartRate")),
    avgCadence: avgOf(series(points, "cadence")),
    maxCadence: maxOf(series(points, "cadence")),
    avgTargetWatts: avgOf(series(points, "target")),
    avgSpeed: avgOf(series(points, "speed")),
    pausedSeconds: points.filter((p) => p.status === 2).length,
  };
}

export interface IntervalStats {
  intervalId: number | null;
  title: string | null;
  startTick: number;
  endTick: number;
  isCustom: boolean;
  durationSeconds: number;
  pointCount: number;
  avgWatts: number | null;
  maxWatts: number | null;
  plannedAvgWatts: number | null;
  workoutAvgWatts: number | null;
  normalizedPower: number | null;
  avgHeartRate: number | null;
  avgCadence: number | null;
  avgSpeed: number | null;
  pausedSeconds: number;
}

export function computeIntervalStats(intervals: ActivityInterval[], points: ActivityPoint[]): IntervalStats[] {
  return intervals.map((iv) => {
    const slice = points.filter((p) => p.tick >= iv.startTick && p.tick < iv.endTick);
    return {
      intervalId: iv.id,
      title: iv.title,
      startTick: iv.startTick,
      endTick: iv.endTick,
      isCustom: iv.isCustom,
      durationSeconds: iv.endTick - iv.startTick,
      pointCount: slice.length,
      avgWatts: avgOf(series(slice, "watts")),
      maxWatts: maxOf(series(slice, "watts")),
      plannedAvgWatts: avgOf(series(slice, "target")),
      workoutAvgWatts: avgOf(series(slice, "workout")),
      normalizedPower: calculateNormalizedPower(slice.map((p) => p.watts)),
      avgHeartRate: avgOf(series(slice, "heartRate")),
      avgCadence: avgOf(series(slice, "cadence")),
      avgSpeed: avgOf(series(slice, "speed")),
      pausedSeconds: slice.filter((p) => p.status === 2).length,
    };
  });
}
