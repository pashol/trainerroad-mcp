import { describe, expect, it, vi } from "vitest";
import { buildSearchPredicate, deriveIntervals, Library } from "../src/trainerroad/library.js";
import type { TrainerRoadClient } from "../src/trainerroad/client.js";
import type { Reads } from "../src/trainerroad/reads.js";

describe("buildSearchPredicate", () => {
  it("defaults match the web app predicate shape", () => {
    const p = buildSearchPredicate({});
    expect(p).toMatchObject({
      pageNumber: 0, pageSize: 30, isDescending: false, sortProperty: "progressionLevel",
      restrictToTeams: false, searchText: "",
    });
    expect(p.progressions.adaptiveTrainingVersion).toBe(1000);
    expect(p.durations.oneHour).toBe(false);
  });

  it("maps zone + exact 60min bucket", () => {
    const p = buildSearchPredicate({ zoneIds: [33], minMinutes: 60, maxMinutes: 60 });
    expect(p.progressions.progressionIds).toEqual([33]);
    expect(p.durations.oneHour).toBe(true);
    expect(p.durations.fortyFive).toBe(false);
    expect(p.durations.oneHourFifteen).toBe(false);
  });

  it("spans buckets for a duration range", () => {
    const p = buildSearchPredicate({ minMinutes: 50, maxMinutes: 80 });
    expect(p.durations.fortyFive).toBe(false);
    expect(p.durations.oneHour).toBe(true);
    expect(p.durations.oneHourFifteen).toBe(true);
    expect(p.durations.oneHourThirty).toBe(false);
  });

  it("outside workouts toggle", () => {
    expect(buildSearchPredicate({ outside: true }).workoutTypes.outside).toBe(true);
  });
});

describe("deriveIntervals", () => {
  it("run-length encodes a per-second ftpPercent series", () => {
    const series = [
      { tick: 0, ftpPercent: 40, memberFtpPercent: 40 },
      { tick: 1, ftpPercent: 40, memberFtpPercent: 40 },
      { tick: 2, ftpPercent: 90, memberFtpPercent: 90 },
      { tick: 3, ftpPercent: 90, memberFtpPercent: 90 },
      { tick: 4, ftpPercent: 40, memberFtpPercent: 40 },
    ];
    expect(deriveIntervals(series)).toEqual([
      { fromSecond: 0, toSecond: 2, ftpPercent: 40 },
      { fromSecond: 2, toSecond: 4, ftpPercent: 90 },
      { fromSecond: 4, toSecond: 5, ftpPercent: 40 },
    ]);
  });
});

describe("Library.searchWorkouts pagination", () => {
  it("keeps paging until local filters yield enough results", async () => {
    const row = (id: number, tss: number) => ({ id, workoutName: `W${id}`, duration: 60, tss, intensityFactor: 50, progressionId: 33 });
    const client = {
      requestJson: vi.fn(async (_m: string, _p: string, opts: any) => {
        const page = opts.body.pageNumber as number;
        return page === 0
          ? { predicate: { totalCount: 4 }, workouts: [row(1, 10), row(2, 20)] }
          : { predicate: { totalCount: 4 }, workouts: [row(3, 90), row(4, 95)] };
      }),
    } as unknown as TrainerRoadClient;
    const reads = { resolveZoneIds: vi.fn(async () => [33]) } as unknown as Reads;
    const lib = new Library(client, reads);
    const out = await lib.searchWorkouts({ zones: ["Endurance"], minTss: 50, limit: 2, pageSize: 2 });
    expect(out.workouts.map((w) => w.workoutId).sort()).toEqual([3, 4]);
  });
});

describe("Library.searchWorkouts", () => {
  it("posts predicate, normalizes, applies local TSS filter", async () => {
    const bodies: any[] = [];
    const client = {
      requestJson: vi.fn(async (_m: string, _p: string, opts: any) => {
        bodies.push(opts.body);
        return {
          predicate: { totalCount: 2 },
          workouts: [
            { id: 1, workoutName: "A", duration: 60, tss: 20, intensityFactor: 45, progressionId: 33 },
            { id: 2, workoutName: "B", duration: 60, tss: 90, intensityFactor: 85, progressionId: 33 },
          ],
        };
      }),
    } as unknown as TrainerRoadClient;
    const reads = { resolveZoneIds: vi.fn(async () => [33]) } as unknown as Reads;
    const lib = new Library(client, reads);
    const out = await lib.searchWorkouts({ zones: ["Endurance"], minTss: 50, limit: 10 });
    expect(bodies[0].progressions.progressionIds).toEqual([33]);
    expect(out.totalCount).toBe(2);
    expect(out.workouts.map((w) => w.workoutId)).toEqual([2]);
    expect(out.workouts[0].intensityFactor).toBe(0.85);
  });
});
