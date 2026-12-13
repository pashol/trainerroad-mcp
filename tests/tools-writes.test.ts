import { describe, expect, it, vi } from "vitest";
import { createWriteTools } from "../src/tools/writes.js";
import type { ToolDeps } from "../src/tools/shared.js";

function fakeDeps() {
  const summary = { workoutId: 524179, name: "Lazy Mountain -1", durationSeconds: 3600, tss: 20, intensityFactor: 0.45 };
  const detail = {
    plannedId: "p-1", name: "Muir", date: "2026-12-20", manuallyCompleted: false,
    recommendationReason: 1, timeOfDay: null,
    workout: { workoutId: 1374, name: "Muir", isOutside: false, tss: 46 },
  };
  const writes = {
    scheduleWorkout: vi.fn(async () => ({ plannedActivity: { id: "new-p" }, flushForward: {} })),
    rescheduleWorkout: vi.fn(async () => ({ plannedActivity: { id: "p-1" } })),
    replaceWorkout: vi.fn(async () => ({ plannedActivity: { id: "p-1" } })),
    deletePlanned: vi.fn(async () => ({ id: "p-1" })),
    addEvent: vi.fn(async () => ({ id: "ev-1", event: {} })),
    addAnnotation: vi.fn(async () => ({ annotation: { id: "a-new" } })),
    getAlternateMetrics: vi.fn(async () => ({ "219": 0.99 })),
  };
  const reads = {
    getPlannedDetail: vi.fn(async () => detail),
    getFfProgress: vi.fn(async () => ({ pending: false, failed: false })),
    getTimeline: vi.fn(async () => ({ plannedActivities: [], activities: [], events: [{ id: "ev-1" }], annotations: [{ id: "a-new" }], fitnessThresholds: [], trainingApproachChanges: [], pendingAiFtpChange: null })),
  };
  const library = {
    getWorkoutSummary: vi.fn(async () => summary),
    getAlternates: vi.fn(async () => [{ workoutId: 30178, name: "Lazy Mountain", metrics: { "219": 0.99 } }]),
  };
  const deps = { writes, reads, library, client: {}, timezone: "Europe/Zurich" } as unknown as ToolDeps;
  return { deps, writes, reads, library };
}
const byName = (deps: ToolDeps) => Object.fromEntries(createWriteTools(deps).map((t) => [t.name, t]));

describe("write tools preview/confirm", () => {
  it("schedule: preview does not write, returns token", async () => {
    const { deps, writes } = fakeDeps();
    const out = (await byName(deps).schedule_workout.handler({ workoutId: 524179, date: "2027-06-14" })) as any;
    expect(writes.scheduleWorkout).not.toHaveBeenCalled();
    expect(out.status).toBe("preview");
    expect(typeof out.confirmToken).toBe("string");
    expect(out.plan.workoutName).toBe("Lazy Mountain -1");
  });

  it("schedule: apply with token writes once and verifies", async () => {
    const { deps, writes } = fakeDeps();
    const tools = byName(deps);
    const preview = (await tools.schedule_workout.handler({ workoutId: 524179, date: "2027-06-14" })) as any;
    const out = (await tools.schedule_workout.handler({ workoutId: 524179, date: "2027-06-14", confirmToken: preview.confirmToken })) as any;
    expect(writes.scheduleWorkout).toHaveBeenCalledTimes(1);
    expect(writes.scheduleWorkout).toHaveBeenCalledWith(expect.objectContaining({ workoutId: 524179, date: "2027-06-14" }));
    expect(out.status).toBe("applied");
    expect(out.verification).toBe("verified");
  });

  it("schedule: stale token blocks apply without writing", async () => {
    const { deps, writes, library } = fakeDeps();
    const tools = byName(deps);
    const preview = (await tools.schedule_workout.handler({ workoutId: 524179, date: "2027-06-14" })) as any;
    (library.getWorkoutSummary as any).mockResolvedValueOnce({ workoutId: 524179, name: "Changed", durationSeconds: 3600, tss: 21, intensityFactor: 0.5 });
    await expect(tools.schedule_workout.handler({ workoutId: 524179, date: "2027-06-14", confirmToken: preview.confirmToken })).rejects.toThrow(/stale/i);
    expect(writes.scheduleWorkout).not.toHaveBeenCalled();
  });

  it("reschedule preview shows from/to, identity and preserved fields", async () => {
    const { deps, writes } = fakeDeps();
    const out = (await byName(deps).reschedule_workout.handler({ plannedId: "p-1", date: "2026-12-21" })) as any;
    expect(out.plan).toMatchObject({
      plannedId: "p-1", fromDate: "2026-12-20", toDate: "2026-12-21", workoutId: 1374,
      manuallyCompleted: false, recommendationReason: 1, timeOfDay: null,
    });
    expect(writes.rescheduleWorkout).not.toHaveBeenCalled();
  });

  it("confirm token is single-use: replaying an applied schedule does not write again", async () => {
    const { deps, writes } = fakeDeps();
    const tools = byName(deps);
    const preview = (await tools.schedule_workout.handler({ workoutId: 524179, date: "2027-06-14" })) as any;
    await tools.schedule_workout.handler({ workoutId: 524179, date: "2027-06-14", confirmToken: preview.confirmToken });
    await expect(
      tools.schedule_workout.handler({ workoutId: 524179, date: "2027-06-14", confirmToken: preview.confirmToken }),
    ).rejects.toThrow(/already used|expired|stale/i);
    expect(writes.scheduleWorkout).toHaveBeenCalledTimes(1);
  });

  it("delete verification is uncertain (not verified) on non-404 re-read errors", async () => {
    const { deps, reads } = fakeDeps();
    const tools = byName(deps);
    const preview = (await tools.delete_workout.handler({ plannedId: "p-1" })) as any;
    // apply rebuilds the plan (2nd detail read, OK), verifyGone re-reads (3rd, fails non-404)
    (reads.getPlannedDetail as any)
      .mockResolvedValueOnce({ plannedId: "p-1", name: "Muir", date: "2026-12-20", manuallyCompleted: false, recommendationReason: 1, timeOfDay: null, workout: { workoutId: 1374, name: "Muir", isOutside: false, tss: 46 } })
      .mockRejectedValueOnce(new Error("upstream 500"));
    const out = (await tools.delete_workout.handler({ plannedId: "p-1", confirmToken: preview.confirmToken })) as any;
    expect(out.verification).toBe("uncertain");
  });

  it("replace preview fingerprints the alternate metrics", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(deps).replace_workout.handler({ plannedId: "p-1", alternateWorkoutId: 30178 })) as any;
    expect(out.plan.metrics).toEqual({ "219": 0.99 });
  });

  it("add_event validates stress estimate and maps discipline/priority", async () => {
    const { deps, writes } = fakeDeps();
    const tools = byName(deps);
    await expect(tools.add_event.handler({ name: "Gravel Race", date: "2027-06-17", discipline: "gravel", priority: "B", durationMinutes: 240 })).rejects.toThrow(/tss|intensity/i);
    const out = (await tools.add_event.handler({ name: "Gravel Race", date: "2027-06-17", discipline: "gravel", priority: "B", durationMinutes: 240, tss: 180 })) as any;
    expect(writes.addEvent).not.toHaveBeenCalled();
    expect(out.plan.request).toMatchObject({ discipline: 16, racePriority: 2, duration: 14400, tss: 180, stressEstimateType: 1 });
  });

  it("add_annotation maps type and days to duration", async () => {
    const { deps } = fakeDeps();
    const out = (await byName(deps).add_annotation.handler({ type: "time-off", date: "2027-07-01", days: 3, title: "Vacation" })) as any;
    expect(out.plan.request).toMatchObject({ typeId: 4, duration: 259200, title: "Vacation" });
  });

  it("delete_workout preview then apply", async () => {
    const { deps, writes } = fakeDeps();
    const tools = byName(deps);
    const preview = (await tools.delete_workout.handler({ plannedId: "p-1" })) as any;
    expect(preview.plan.title).toBe("Muir");
    const out = (await tools.delete_workout.handler({ plannedId: "p-1", confirmToken: preview.confirmToken })) as any;
    expect(writes.deletePlanned).toHaveBeenCalledTimes(1);
    expect(out.status).toBe("applied");
  });
});
