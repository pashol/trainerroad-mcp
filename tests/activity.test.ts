import { describe, expect, it } from "vitest";
import {
  calculateNormalizedPower,
  computeActivityStats,
  computeIntervalStats,
  decodeActivityDetails,
  normalizeSurvey,
  type ActivityPoint,
} from "../src/trainerroad/activity.js";

const SENT = -2147483648;

/** Build a chart-columns (TRCD) buffer in the exact wire order of the web decoder. */
function buildChart(opts: {
  version?: number;
  flags: number;
  count: number;
  mask: number;
  timeBaseMs?: number;
  endingPause?: { firstDataPoint: number; dataPointCount: number } | null;
  f64Cols?: number[][]; // in consumption order
  i32Cols?: number[][];
  u8Cols?: number[][];
}): Uint8Array {
  const size =
    32 +
    (opts.f64Cols ?? []).reduce((s, c) => s + c.length * 8, 0) +
    (opts.i32Cols ?? []).reduce((s, c) => s + c.length * 4, 0) +
    (opts.u8Cols ?? []).reduce((s, c) => s + c.length, 0);
  const buf = new ArrayBuffer(size);
  const dv = new DataView(buf);
  dv.setUint32(0, 1145262676, true); // TRCD
  dv.setUint16(4, opts.version ?? 1, true);
  dv.setUint16(6, opts.flags, true);
  dv.setInt32(8, opts.count, true);
  dv.setUint32(12, opts.mask, true);
  if (opts.flags & 1) {
    dv.setInt32(16, opts.endingPause?.firstDataPoint ?? 0, true);
    dv.setInt32(20, opts.endingPause?.dataPointCount ?? 0, true);
  }
  dv.setFloat64(24, opts.timeBaseMs ?? 1797064640000, true);
  let p = 32;
  for (const col of opts.f64Cols ?? []) for (const v of col) { dv.setFloat64(p, v, true); p += 8; }
  for (const col of opts.i32Cols ?? []) for (const v of col) { dv.setInt32(p, v, true); p += 4; }
  const u8 = new Uint8Array(buf);
  for (const col of opts.u8Cols ?? []) for (const v of col) { u8[p] = v; p += 1; }
  return new Uint8Array(buf);
}

function buildTrad(summary: Record<string, unknown>, chart: Uint8Array): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(summary));
  const out = new Uint8Array(8 + json.length + chart.length);
  out.set([0x54, 0x52, 0x41, 0x44], 0); // TRAD
  new DataView(out.buffer).setUint32(4, json.length, true);
  out.set(json, 8);
  out.set(chart, 8 + json.length);
  return out;
}

describe("decodeActivityDetails (TRAD + TRCD chart-columns)", () => {
  it("decodes summary JSON and typed columns with sentinel nulls", () => {
    // flags: timeInt32(8) | tickIdentity(2) | recordedSecondMatchesTick(4) = 14
    // mask: time(1) workout(2) isUnriddenPlanFill(8) watts(32) heartRate(64) cadence(128) target(512) speed(1024) status(65536)
    const mask = 1 + 2 + 8 + 32 + 64 + 128 + 512 + 1024 + 65536;
    const chart = buildChart({
      flags: 14,
      count: 5,
      mask,
      f64Cols: [
        [100, 110, 120, 130, 140], // workout
        [105, 115, 125, 135, 145], // target
        [5, 6, 7, 8, 9], // speed
      ],
      i32Cols: [
        [0, 1000, 2000, SENT, 4000], // timeInt32 (ms offsets)
        [100, 120, SENT, 140, 160], // watts
        [100, 110, 120, 130, 140], // heartRate
        [80, 85, 90, 95, 100], // cadence
      ],
      u8Cols: [
        [0, 0, 0, 0, 0], // isUnriddenPlanFill
        [0, 0, 2, 0, 0], // status (2 = paused)
      ],
    });
    const payload = buildTrad(
      { id: 42, name: "Test Ride", duration: 5, normalizedPower: 123, workoutId: 7, ftp: 230, isOutside: false, intervals: [{ id: 1, title: "A", startTick: 1, endTick: 4, isCustom: false }] },
      chart,
    );
    const out = decodeActivityDetails(payload);
    expect(out.summary.name).toBe("Test Ride");
    const ride = decodeActivityDetails(buildTrad({ id: 449159803, name: "Gendarme +2",
      surveyResponse: { rpe: 4, translatedDisplayName: "Very Hard", isFailSurvey: false } }, chart));
    expect(normalizeSurvey(ride.summary)).toMatchObject({ status: "answered", rpe: "Very Hard", rpeCode: 4 });
    expect(out.summary.id).toBe(42);
    expect(out.points).toHaveLength(5);
    expect(out.points[1]).toMatchObject({
      tick: 1,
      recordedSecond: 1,
      timeMs: 1797064640000 + 1000,
      watts: 120,
      heartRate: 110,
      cadence: 85,
      workout: 110,
      target: 115,
      speed: 6,
      status: 0,
    });
    // sentinel handling
    expect(out.points[2].watts).toBeNull();
    expect(out.points[2].status).toBe(2);
    expect(out.points[3].timeMs).toBeNull();
    expect(out.endingPause).toBeNull();
  });

  it("decodes v2 Float64 time with explicit tick/recordedSecond columns and endingPause", () => {
    // flags: endingPause(1) only -> time is Float64, tick + recordedSecond are explicit Int32 columns
    // mask: time(1) tick(4) recordedSecond(16) watts(32) = 53
    const chart = buildChart({
      version: 2,
      flags: 1,
      count: 3,
      mask: 53,
      endingPause: { firstDataPoint: 2, dataPointCount: 1 },
      f64Cols: [[1797064640000, 1797064641000, 1797064642000]], // timeFloat64 (epoch ms)
      i32Cols: [
        [10, 11, 12], // tick
        [100, SENT, 102], // recordedSecond
        [150, 160, 170], // watts
      ],
    });
    const out = decodeActivityDetails(buildTrad({ id: 9, name: "X" }, chart));
    expect(out.endingPause).toEqual({ firstDataPoint: 2, dataPointCount: 1 });
    expect(out.points[0]).toMatchObject({ tick: 10, recordedSecond: 100, timeMs: 1797064640000, watts: 150 });
    expect(out.points[1].recordedSecond).toBeNull();
    expect(out.points[2]).toMatchObject({ tick: 12, recordedSecond: 102 });
  });

  it("falls back to JSON summary with inline dataPoints", () => {
    const payload = new TextEncoder().encode(
      JSON.stringify({
        id: 5,
        name: "Json Ride",
        duration: 2,
        dataPoints: [
          { tick: 0, watts: 150, heartRate: 120, cadence: 88, target: 140 },
          { tick: 1, watts: 160, heartRate: null, cadence: 90, target: 140 },
        ],
      }),
    );
    const out = decodeActivityDetails(payload);
    expect(out.summary.name).toBe("Json Ride");
    expect(out.points).toHaveLength(2);
    expect(out.points[1]).toMatchObject({ tick: 1, watts: 160, cadence: 90 });
    expect(out.points[1].heartRate).toBeNull();
  });

  it("throws on bad magic, truncation, and unknown column mask bits", () => {
    expect(() => decodeActivityDetails(new TextEncoder().encode("not a payload"))).toThrow(/magic|TRAD|JSON/i);
    const good = buildTrad({ id: 1 }, buildChart({ flags: 14, count: 1, mask: 32, i32Cols: [[100]] }));
    expect(() => decodeActivityDetails(good.slice(0, good.length - 2))).toThrow(/truncat|size|short/i);
    const badMask = buildTrad({ id: 1 }, buildChart({ version: 1, flags: 14, count: 1, mask: 1 << 18, i32Cols: [[0]] }));
    expect(() => decodeActivityDetails(badMask)).toThrow(/mask|column/i);
  });
});

describe("activity stats", () => {
  const pt = (over: Partial<ActivityPoint>): ActivityPoint => ({
    tick: 0, recordedSecond: 0, timeMs: null, watts: null, heartRate: null, cadence: null,
    fractionalCadence: null, workout: null, target: null, speed: null, elevationInMeters: null,
    latitude: null, longitude: null, grade: null, distance: null, status: 0,
    isUnriddenPlanFill: false, isHeartRateFilled: false, ...over,
  });

  it("computed NP of constant power is that power; short series falls back to mean", () => {
    expect(calculateNormalizedPower(Array(60).fill(100))).toBeCloseTo(100, 6);
    expect(calculateNormalizedPower([50, 100])).toBeCloseTo(75, 6);
    expect(calculateNormalizedPower([])).toBeNull();
  });

  it("stats average non-null values (incl. 0), report max, and null HR when absent", () => {
    const points = [
      pt({ tick: 0, watts: 100, cadence: 80 }),
      pt({ tick: 1, watts: null, cadence: 90, heartRate: 120 }),
      pt({ tick: 2, watts: 300, cadence: 100, heartRate: 140 }),
    ];
    const stats = computeActivityStats(points);
    expect(stats.pointCount).toBe(3);
    expect(stats.avgWatts).toBeCloseTo(200, 6);
    expect(stats.maxWatts).toBe(300);
    expect(stats.avgHeartRate).toBeCloseTo(130, 6);
    expect(stats.maxCadence).toBe(100);
    expect(stats.kilojoules).toBeCloseTo(0.4, 6);
  });

  it("interval stats slice by tick and compare actual vs target power", () => {
    const points = [0, 1, 2, 3, 4, 5].map((tick) =>
      pt({
        tick,
        recordedSecond: tick,
        watts: [100, 100, 200, 200, 100, 300][tick],
        target: [110, 110, 210, 210, 110, 310][tick],
        cadence: 80 + tick,
        heartRate: tick === 3 ? null : 120,
        status: tick === 4 ? 2 : 0,
      }),
    );
    const [iv] = computeIntervalStats([{ id: 1, title: "A", startTick: 2, endTick: 5, isCustom: false }], points);
    expect(iv.title).toBe("A");
    expect(iv.durationSeconds).toBe(3);
    expect(iv.avgWatts).toBeCloseTo((200 + 200 + 100) / 3, 6);
    expect(iv.plannedAvgWatts).toBeCloseTo((210 + 210 + 110) / 3, 6);
    expect(iv.avgCadence).toBeCloseTo(83, 6);
    expect(iv.pausedSeconds).toBe(1);
    // slice shorter than the 30 s NP window -> NP falls back to mean power
    expect(iv.normalizedPower).toBeCloseTo(iv.avgWatts ?? NaN, 6);
  });
});
