import { describe, expect, it, vi } from "vitest";
import { createReadTools } from "../src/tools/reads.js";
import type { ToolDeps } from "../src/tools/shared.js";
import { decodeActivityDetails } from "../src/trainerroad/activity.js";

function fakeDeps(overrides: Partial<ToolDeps["reads"]> = {}) {
  const reads = {
    getCareer: vi.fn(async () => ({ ftp: 251, weightKg: 70, hasCurrentCustomPlan: true })),
    getLevels: vi.fn(async () => ({
      Levels: {
        "33": { Recent: 1.2, Predicted: 1.5 },
        "85": { recent: 2.0, predicted: 2.4 },
      },
      Timestamp: "2026-12-13T00:00:00Z",
    })),
    getTimeline: vi.fn(async () => ({
      plannedActivities: [
        { id: "p1", title: "Muir", date: { year: 2026, month: 12, day: 14 }, tss: 46, workoutId: 1374, manuallyCompleted: false },
        { id: "p0", title: "Past", date: { year: 2026, month: 12, day: 1 }, tss: 50, workoutId: 10, manuallyCompleted: false },
      ],
      activities: [
        { id: 9001, type: 0, started: { year: 2026, month: 12, day: 10 }, tss: 73, plannedTss: 73, isOutside: false },
        { id: 9002, type: 0, started: { year: 2026, month: 12, day: 12 }, tss: 46, plannedTss: 46, isOutside: true },
      ],
      events: [{ id: "e1", name: "Race", date: { year: 2027, month: 6, day: 13 }, tss: 300, racePriority: 3 }],
      annotations: [{ id: "a1", title: "Holiday", date: { year: 2026, month: 12, day: 20 }, typeId: 4, duration: 86400 }],
      fitnessThresholds: [
        { id: 1, date: { year: 2026, month: 10, day: 1 }, value: 230 },
        { id: 2, date: { year: 2026, month: 12, day: 7 }, value: 251 },
      ],
      rlGlStatuses: [{ date: "2026-11-30", color: 1 }, { date: { year: 2026, month: 12, day: 1 }, color: 0, source: 2, debugValues: { load: 12 } }, { date: { year: 2026, month: 12, day: 2 }, color: 2, source: 0, debugValues: null }],
      trainingApproachChanges: [{ date: "2026-12-31T12:00:00", approach: 0, adaptationSettings: { setting: 3 } }, { date: "2027-01-01" }],
      pendingAiFtpChange: null,
    })),
    getAllPlans: vi.fn(async () => [
      { id: "x1", name: "Old Plan", start: "2025-01-01T00:00:00", end: "2025-06-01T00:00:00", discipline: 0, volume: 2, isAdHoc: false },
      { id: "x2", name: "TBR", start: "2026-10-19T00:00:00", end: "2027-06-13T00:00:00", discipline: 0, volume: 1, isAdHoc: false },
    ]),
    getPlanPhases: vi.fn(async () => [{ name: "Base 2" }, { name: "Build" }]),
    getFfProgress: vi.fn(async () => ({ pending: false, failed: false, failureReason: null, isActive: false })),
    getZoneProfiles: vi.fn(async () => [
      { id: 33, name: "Endurance" },
      { id: 85, name: "VO2Max" },
    ]),
    getActivityDetails: vi.fn(async () => ({
      summary: { id: 9001, name: "Collins -1", workoutId: 388027, durationSeconds: 4, date: "2026-12-12T09:37:20", ftp: 230, normalizedPower: 141, plannedTss: 47, isOutside: false, powerMeterName: "Wahoo", intervals: [{ id: 1, title: "E1", startTick: 0, endTick: 2, isCustom: false }, { id: 2, title: "E2", startTick: 2, endTick: 4, isCustom: false }] },
      endingPause: null,
      points: [0, 1, 2, 3].map((tick) => ({ tick, recordedSecond: tick, timeMs: 1797064640000 + tick * 1000, watts: [100, 120, 200, 220][tick], heartRate: null, cadence: 80 + tick, fractionalCadence: null, workout: [110, 130, 210, 230][tick], target: [110, 130, 210, 230][tick], speed: 18, elevationInMeters: null, latitude: null, longitude: null, grade: null, distance: null, status: tick === 3 ? 2 : 0, isUnriddenPlanFill: false, isHeartRateFilled: false })),
    })),
    ...overrides,
  };
  const deps = {
    client: { getMemberInfo: vi.fn(async () => ({ memberId: 42, username: "someuser", ftp: 251, weightKg: 70, units: 0, tzdbIdentifier: "Europe/Zurich", locale: "de" })) },
    reads,
    library: {},
    writes: {},
    timezone: "Europe/Zurich",
  } as unknown as ToolDeps;
  return { deps, reads };
}

const byName = (tools: ReturnType<typeof createReadTools>) => Object.fromEntries(tools.map((t) => [t.name, t]));

describe("read tools", () => {
  const detail = (summary: object) => decodeActivityDetails(new TextEncoder().encode(JSON.stringify(summary)));
  it("restricts recovery and approach history to inclusive local dates", async () => {
    const tools = byName(createReadTools(fakeDeps().deps));
    const args = { start: "2026-12-01", end: "2026-12-31" };
    expect(await tools.get_recovery_status.handler(args)).toMatchObject({
      count: 2, statuses: [
        { date: args.start, color: 0, source: 2, debugValues: { load: 12 }, day: null, recommendation: null },
        { date: "2026-12-02", color: 2, source: 0, debugValues: null, day: "Red Day", recommendation: "Rest Recommended" },
      ],
    });
    expect(await tools.get_training_approach_history.handler(args)).toMatchObject({
      count: 1, changes: [{ date: args.end, approach: 0, adaptationSettings: { setting: 3 } }],
    });
  });

  it("decodes RLGL colors 1 and 2 while keeping raw codes, unknown colors stay null", async () => {
    const tools = byName(createReadTools(fakeDeps().deps));
    const out = await tools.get_recovery_status.handler({ start: "2026-11-30", end: "2026-12-02" });
    expect(out).toMatchObject({
      statuses: [
        { date: "2026-11-30", color: 1, day: "Yellow Day", recommendation: "Recovery Recommended" },
        { date: "2026-12-01", color: 0, day: null, recommendation: null },
        { date: "2026-12-02", color: 2, day: "Red Day", recommendation: "Rest Recommended" },
      ],
    });
  });

  it("exposes selected ride metadata without external links or device identifiers", async () => {
    const { deps } = fakeDeps({ getActivityDetails: async () => detail({
      ExcludeFromTrAi: false, IsVirtual: true, WorkoutGoalDescription: "goal",
      MatchedActivity: { PlannedActivityId: "p", RecommendationReason: 27, Metrics: { power: 220 } },
      Devices: [{ Id: "private", ManufacturerName: "ACME", IsRecorder: true }],
      SyncModels: [{ Identifier: "private", Url: "private", IntegrationId: 2, IsError: false }],
      SourceWorkouts: [{ sourceUrl: "private", source: 1 }],
      dataPoints: [{ tick: 0, isHeartRateFilled: true, isUnriddenPlanFill: true }],
    }) });
    const tools = byName(createReadTools(deps));
    const out = await tools.get_activity_details.handler({ activityId: 1 });
    expect(out).toMatchObject({
      excludeFromTrAi: false, isVirtual: true, workoutGoalDescription: "goal",
      matchedActivity: { plannedActivityId: "p", recommendationReason: 27, metrics: { power: 220 } },
      devices: [{ manufacturerName: "ACME", isRecorder: true }],
      syncModels: [{ integrationId: 2, isError: false }], sourceWorkouts: [{ source: 1 }],
      dataQuality: { heartRateFilledPoints: 1, unriddenPlanFillPoints: 1 },
    });
    expect(JSON.stringify(out)).not.toContain("private");
    expect(await tools.get_activity_streams.handler({ activityId: 1, channels: ["isHeartRateFilled", "isUnriddenPlanFill"] }))
      .toMatchObject({ streams: [{ isHeartRateFilled: true, isUnriddenPlanFill: true }] });
  });

  it("returns bounded surveys with separate notes and reasons", async () => {
    const { deps } = fakeDeps({ getActivityDetails: async () => detail({ notes: "ride", surveyResponse: { rpe: 2 } }) });
    const tool = byName(createReadTools(deps)).get_activity_surveys;
    const args = { start: "2026-12-01", end: "2026-12-31", limit: 1 };
    expect(await tool.handler(args)).toMatchObject({ count: 1, hasMore: true,
      activities: [{ activityId: 9002, notes: "ride", survey: { rpe: "Moderate" } }] });
  });

  it("keeps a single-day activity query within the requested date when the timeline requires a wider window", async () => {
    const { deps, reads } = fakeDeps();
    const out = await byName(createReadTools(deps)).get_activities.handler({
      start: "2026-12-10", end: "2026-12-10", includeRpe: true,
    });
    expect(reads.getTimeline).toHaveBeenCalledWith("2026-12-10", "2026-12-11");
    expect(out).toMatchObject({ count: 1, activities: [{ activityId: 9001 }] });
    expect(reads.getActivityDetails).toHaveBeenCalledTimes(1);
  });

  it("reports effort separately from follow-up reasons, survey text and notes", async () => {
    const { deps } = fakeDeps({ getActivityDetails: async () => detail({
      Notes: "ride", IsCutShort: true, SurveyResponse: {
        Rpe: 3, IsFailSurvey: true, TranslatedDisplayName: "I Did Not Struggle",
        Reasons: [{ Id: 12, TranslatedDisplayName: "Other", Extra: "private" }], Text: "survey",
      },
    }) });
    const out = await byName(createReadTools(deps)).get_activity_details.handler({ activityId: 1 });
    expect(out).toMatchObject({ notes: "ride", isCutShort: true, survey: {
      status: "answered", rpe: "Hard", rpeCode: 3, isFailSurvey: true, text: "survey",
      label: "I Did Not Struggle", reasons: [{ id: 12, label: "Other" }],
    } });
    expect(JSON.stringify(out)).not.toContain("private");
  });

  it.each([
    [{ id: 123 }, "missing", null],
    [{ surveyResponse: null }, "unanswered", null],
    [{ surveyResponse: "bad" }, "unavailable", null],
    [{ surveyResponse: { rpe: 99 } }, "answered", null],
    [{ surveyResponse: { translatedDisplayName: "All Out" } }, "answered", "All Out"],
  ] as const)("distinguishes survey data %j", async (summary, status, rpe) => {
    const { deps } = fakeDeps({ getActivityDetails: async () => detail(summary) });
    expect(await byName(createReadTools(deps)).get_activity_details.handler({ activityId: 1 }))
      .toMatchObject({ isCutShort: null, survey: { status, rpe, reasons: [] } });
  });

  it("preserves reason metadata when the label and id are missing", async () => {
    const summary = { surveyResponse: { reasons: [{ elementKind: 8 }] } };
    const { deps } = fakeDeps({ getActivityDetails: async () => detail(summary) });
    const out = await byName(createReadTools(deps)).get_activity_details.handler({ activityId: 1 });
    expect(out).toMatchObject({ survey: { status: "answered", reasons: [{ elementKind: 8 }] } });
  });

  it("only enriches short lists on request and isolates failed detail reads", async () => {
    const getActivityDetails = vi.fn(async (id: number) => {
      if (id === 9001) throw new Error("private");
      return detail({ surveyResponse: { rpe: 4, translatedDisplayName: "Very Hard" } });
    });
    const { deps } = fakeDeps({ getActivityDetails });
    const list = byName(createReadTools(deps)).get_activities;
    const args = { start: "2026-12-01", end: "2026-12-31" };
    await list.handler(args);
    expect(getActivityDetails).not.toHaveBeenCalled();
    await expect(list.handler({ ...args, includeRpe: true, limit: 101 })).rejects.toThrow(/limit/);
    expect(await list.handler({ ...args, includeRpe: true, limit: 2 })).toMatchObject({
      activities: [{ activityId: 9002, rpe: "Very Hard" }, { activityId: 9001, surveyStatus: "unavailable", rpe: null }],
    });
  });

  it("defaults to 20 surveys, accepts 100 and reads at most three concurrently", async () => {
    let running = 0, peak = 0;
    const { deps, reads } = fakeDeps({ getActivityDetails: async () => {
      peak = Math.max(peak, ++running);
      await Promise.resolve();
      running--;
      return detail({ surveyResponse: { rpe: 2 } });
    } });
    const tl = await reads.getTimeline();
    tl.activities = Array.from({ length: 101 }, (_, i) => ({ ...tl.activities[0], id: i + 1 }));
    deps.reads.getTimeline = async () => tl;
    const tools = byName(createReadTools(deps));
    const args = { start: "2026-12-01", end: "2026-12-31" };
    expect(await tools.get_activity_surveys.handler(args)).toMatchObject({ count: 20, hasMore: true });
    expect(await tools.get_activities.handler({ ...args, includeRpe: true, limit: 100 })).toMatchObject({ count: 100 });
    expect(peak).toBe(3);
  });
  it("get_profile merges member + career", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_profile.handler({})) as any;
    expect(out).toMatchObject({ username: "someuser", ftp: 251, weightKg: 70, timezone: "Europe/Zurich", hasCurrentCustomPlan: true });
  });

  it("get_ftp with history from fitness thresholds", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_ftp.handler({ includeHistory: true })) as any;
    expect(out.ftp).toBe(251);
    expect(out.history).toEqual([
      { date: "2026-10-01", value: 230 },
      { date: "2026-12-07", value: 251 },
    ]);
  });

  it("get_upcoming_workouts filters past planned and sorts", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_upcoming_workouts.handler({ from: "2026-12-13", days: 14 })) as any;
    expect(out.workouts.map((w: any) => w.plannedId)).toEqual(["p1"]);
  });

  it("get_training_plan resolves current plan by date containment", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_training_plan.handler({})) as any;
    expect(out.currentPlan?.name).toBe("TBR");
  });

  it("get_progression_levels joins zone names and handles casing", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_progression_levels.handler({})) as any;
    expect(out.levels).toContainEqual({ zoneId: 33, zoneName: "Endurance", recent: 1.2, predicted: 1.5 });
    expect(out.levels).toContainEqual({ zoneId: 85, zoneName: "VO2Max", recent: 2.0, predicted: 2.4 });
  });

  it("get_adaptations maps ff-progress state", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_adaptations.handler({})) as any;
    expect(out.state).toBe("settled");
  });

  it("get_training_summary aggregates the window", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_training_summary.handler({ start: "2026-12-01", end: "2026-12-31" })) as any;
    expect(out.completedCount).toBe(2);
    expect(out.completedTss).toBe(119);
    expect(out.plannedCount).toBe(2);
  });

  it("get_activity_details returns summary + computed stats (no per-second stream)", async () => {
    const { deps, reads } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_activity_details.handler({ activityId: 9001 })) as any;
    expect(reads.getActivityDetails).toHaveBeenCalledWith(9001);
    expect(out).toMatchObject({ activityId: 9001, name: "Collins -1", workoutId: 388027, durationSeconds: 4, normalizedPower: 141, ftp: 230, isOutside: false });
    expect(out.stats.avgWatts).toBeCloseTo(160, 6);
    expect(out.stats.maxWatts).toBe(220);
    expect(out.stats.pausedSeconds).toBe(1);
    expect(out.points).toBeUndefined();
  });

  it("get_activity_intervals compares actual vs planned per interval", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_activity_intervals.handler({ activityId: 9001 })) as any;
    expect(out.intervals).toHaveLength(2);
    expect(out.intervals[0]).toMatchObject({ title: "E1", durationSeconds: 2 });
    expect(out.intervals[0].avgWatts).toBeCloseTo(110, 6);
    expect(out.intervals[0].plannedAvgWatts).toBeCloseTo(120, 6);
    expect(out.intervals[1].pausedSeconds).toBe(1);
  });

  it("get_activity_streams filters channels and downsamples", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_activity_streams.handler({ activityId: 9001, channels: ["watts", "cadence"], sampleEverySeconds: 2 })) as any;
    expect(out.pointCount).toBe(2);
    expect(out.streams[0]).toEqual({ tick: 0, recordedSecond: 0, watts: 100, cadence: 80 });
    expect(out.streams[1].watts).toBe(200);
    expect(out.streams[0]).not.toHaveProperty("target");
  });

  it("get_activities limits results", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(createReadTools(deps)).get_activities.handler({ start: "2026-12-01", end: "2026-12-31", limit: 1 })) as any;
    expect(out.activities).toHaveLength(1);
  });
});
