import { describe, expect, it, vi } from "vitest";
import { createLibraryTools } from "../src/tools/library.js";
import type { ToolDeps } from "../src/tools/shared.js";

describe("library tools", () => {
  it("search_workouts forwards zone + filters", async () => {
    const searchWorkouts = vi.fn(async () => ({ totalCount: 1, workouts: [{ workoutId: 5 }] }));
    const deps = { library: { searchWorkouts, getWorkoutSummary: vi.fn(), getWorkoutDetails: vi.fn() } } as unknown as ToolDeps;
    const tool = createLibraryTools(deps).find((t) => t.name === "search_workouts")!;
    const out = await tool.handler({ zone: "Endurance", minMinutes: 60, maxMinutes: 60, limit: 5 });
    expect(searchWorkouts).toHaveBeenCalledWith(expect.objectContaining({ zones: ["Endurance"], minMinutes: 60, maxMinutes: 60, limit: 5 }));
    expect(out).toEqual({ totalCount: 1, workouts: [{ workoutId: 5 }] });
  });

  it("get_workout_details merges summary and details", async () => {
    const deps = {
      library: {
        getWorkoutSummary: vi.fn(async () => ({ workoutId: 7, name: "X" })),
        getWorkoutDetails: vi.fn(async () => ({ workout: { workoutId: 7 }, levels: [1], athleteLevels: { 33: 1.2 }, intervals: [{ fromSecond: 0, toSecond: 60, ftpPercent: 90 }] })),
      },
    } as unknown as ToolDeps;
    const tool = createLibraryTools(deps).find((t) => t.name === "get_workout_details")!;
    const out = (await tool.handler({ workoutId: 7, includeIntervals: true })) as any;
    expect(out.workout.name).toBe("X");
    expect(out.intervals).toHaveLength(1);
  });
});
