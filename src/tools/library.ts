import { z } from "zod";
import { num, str, strArray, bool, type ToolDef, type ToolDeps } from "./shared.js";

export function createLibraryTools(deps: ToolDeps): ToolDef[] {
  const { library } = deps;
  return [
    {
      name: "search_workouts",
      description:
        "Search the TrainerRoad workout library by text, zone (e.g. Endurance, Threshold, VO2Max, SweetSpot, Tempo, Anaerobic), duration range in minutes, TSS/level range, indoor/outdoor. Returns compact normalized workouts (durationSeconds, tss, intensityFactor as fraction).",
      inputShape: {
        searchText: z.string().optional().describe("Free text search, e.g. a workout name fragment"),
        zone: z.string().optional().describe("Single zone name, e.g. Endurance"),
        zones: z.array(z.string()).optional().describe("Zone names"),
        minMinutes: z.number().optional().describe("Minimum duration minutes"),
        maxMinutes: z.number().optional().describe("Maximum duration minutes"),
        minTss: z.number().optional().describe("Minimum TSS (local filter)"),
        maxTss: z.number().optional().describe("Maximum TSS (local filter)"),
        minLevel: z.number().optional().describe("Minimum progression level (local filter)"),
        maxLevel: z.number().optional().describe("Maximum progression level (local filter)"),
        outside: z.boolean().optional().describe("True: outside variants only"),
        sort: z.enum(["level", "duration", "tss", "name"]).optional().describe("Sort mode (default level)"),
        descending: z.boolean().optional(),
        limit: z.number().int().positive().optional().describe("Max results (default 20)"),
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const zones = [...strArray(args.zones)];
        const zone = str(args.zone);
        if (zone) zones.push(zone);
        const out = await library.searchWorkouts({
          searchText: str(args.searchText),
          zones,
          minMinutes: num(args.minMinutes),
          maxMinutes: num(args.maxMinutes),
          minTss: num(args.minTss),
          maxTss: num(args.maxTss),
          minLevel: num(args.minLevel),
          maxLevel: num(args.maxLevel),
          outside: bool(args.outside),
          sort: (args.sort as any) ?? undefined,
          descending: bool(args.descending),
          limit: num(args.limit) ?? 20,
        });
        return out;
      },
    },
    {
      name: "get_workout_details",
      description:
        "Library workout by workoutId: normalized summary (TSS, IF, duration, zone, level), goal/description text, per-zone levels, and optionally intervals derived from the ftpPercent series.",
      inputShape: {
        workoutId: z.number().int().describe("Library workout id (from search_workouts)"),
        includeIntervals: z.boolean().optional().describe("Derive interval structure from the per-second power series"),
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const workoutId = num(args.workoutId);
        if (workoutId === undefined) throw new Error("workoutId is required");
        // Summary (clean goal/description) + details (levels, optional intervals)
        const [summary, details] = await Promise.all([
          library.getWorkoutSummary(workoutId).catch(() => null),
          library.getWorkoutDetails(workoutId, bool(args.includeIntervals) ?? false),
        ]);
        const workout = summary ?? details.workout;
        return { workout, levels: details.levels, athleteLevels: details.athleteLevels, ...(details.intervals ? { intervals: details.intervals, intervalSource: details.intervalSource } : {}) };
      },
    },
  ];
}
