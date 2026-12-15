import { describe, expect, it } from "vitest";
import { normalizeCompletedActivity, normalizePlannedDetail, normalizePlannedStub, normalizeWorkoutSummary } from "../src/trainerroad/normalize.js";

describe("normalizeWorkoutSummary", () => {
  it("converts percent IF and minute duration (library payload)", () => {
    const out = normalizeWorkoutSummary({
      id: 524179, workoutName: "Lazy Mountain -1", duration: 60, tss: 20,
      intensityFactor: 45, averageFtpPercent: 50, progressionId: 33,
      progression: { id: 33, text: "Endurance" }, profileId: 2, profileName: "Sustained Power",
      progressionLevel: 0.8, workoutDifficultyRating: 1, isOutside: false,
      hasInstructions: true, goalDescription: "<p>Recover</p>", workoutDescription: "<p>Easy</p>", kj: 403,
    });
    expect(out).toMatchObject({
      workoutId: 524179, name: "Lazy Mountain -1", durationSeconds: 3600, tss: 20,
      intensityFactor: 0.45, zoneId: 33, zoneName: "Endurance", progressionLevel: 0.8,
      goal: "Recover", description: "Easy",
    });
  });
  it("keeps fractional IF unchanged", () => {
    const out = normalizeWorkoutSummary({ id: 1, workoutName: "X", duration: 90, intensityFactor: 0.85, tss: 80 });
    expect(out.intensityFactor).toBe(0.85);
    expect(out.durationSeconds).toBe(5400);
  });
});

describe("normalizePlannedStub", () => {
  it("maps timeline stub fields", () => {
    const out = normalizePlannedStub({
      id: "p-1", title: "Muir", date: { year: 2026, month: 12, day: 13 }, tss: 46,
      workoutId: 1374, manuallyCompleted: false, type: 0, adaptationReason: 0, isOpener: false, status: 2,
    });
    expect(out).toEqual({
      plannedId: "p-1", title: "Muir", date: "2026-12-13", tss: 46, workoutId: 1374,
      manuallyCompleted: false, timeOfDay: null, type: 0, adaptationReason: 0, isOpener: false, status: 2,
    });
  });
});

describe("normalizeCompletedActivity", () => {
  it("handles {year,month,day} started objects", () => {
    const out = normalizeCompletedActivity({ id: 5, started: { year: 2026, month: 12, day: 10 }, tss: 73 });
    expect(out.started).toBe("2026-12-10");
  });
  it("handles ISO string started timestamps", () => {
    const out = normalizeCompletedActivity({ id: 5, started: "2026-12-10T08:30:00Z", tss: 73 });
    expect(out.started).toBe("2026-12-10");
  });
});

describe("normalizePlannedDetail", () => {
  it("extracts workout + progression + flags", () => {
    const out = normalizePlannedDetail({
      id: "p-9", name: "Muir", date: { year: 2026, month: 12, day: 13 },
      durationInSeconds: 3600, recommendationReason: 1, adaptationLocked: false,
      workout: {
        id: 1374, name: "Muir", duration: 60, tss: 46, intensityFactor: 0.68,
        zoneId: 84, profileId: 2, prescribedLevel: 2.5, kj: 500, isOutside: false,
      },
      progressionDetails: { progressionId: 84, prescribedLevel: 2.5, difficultyRating: 2 },
    });
    expect(out.plannedId).toBe("p-9");
    expect(out.date).toBe("2026-12-13");
    expect(out.workout).toMatchObject({ workoutId: 1374, durationSeconds: 3600, intensityFactor: 0.68, zoneId: 84 });
    expect(out.progression).toMatchObject({ zoneId: 84, prescribedLevel: 2.5 });
    expect(out.recommendationReason).toBe(1);
  });
});
