import type { TrainerRoadClient } from "./client.js";
import { normalizeIntensityFactor, normalizeWorkoutSummary } from "./normalize.js";
import type { Reads } from "./reads.js";
import type { NormalizedWorkout, Raw } from "./types.js";
import { stripHtml } from "./dates.js";

export const DURATION_BUCKETS = [
  { key: "lessThanFortyFive", min: 0, max: 44 },
  { key: "fortyFive", min: 45, max: 45 },
  { key: "oneHour", min: 60, max: 60 },
  { key: "oneHourFifteen", min: 75, max: 75 },
  { key: "oneHourThirty", min: 90, max: 90 },
  { key: "oneHourFortyFive", min: 105, max: 105 },
  { key: "twoHours", min: 120, max: 120 },
  { key: "twoHoursFifteen", min: 135, max: 135 },
  { key: "twoHoursThirty", min: 150, max: 150 },
  { key: "moreThanTwoHoursThirty", min: 151, max: Number.POSITIVE_INFINITY },
] as const;

export type SortMode = "level" | "duration" | "tss" | "name";

export interface SearchParams {
  searchText?: string;
  zoneIds?: number[];
  zones?: string[];
  profileIds?: number[];
  minMinutes?: number;
  maxMinutes?: number;
  minTss?: number;
  maxTss?: number;
  minLevel?: number;
  maxLevel?: number;
  outside?: boolean;
  hasInstructions?: boolean;
  sort?: SortMode;
  descending?: boolean;
  page?: number;
  pageSize?: number;
  limit?: number;
}

export function buildSearchPredicate(p: SearchParams) {
  const durations: Record<string, boolean> = Object.fromEntries(DURATION_BUCKETS.map((b) => [b.key, false]));
  if (p.minMinutes !== undefined || p.maxMinutes !== undefined) {
    for (const b of DURATION_BUCKETS) {
      const overlapsMin = p.minMinutes === undefined || b.max >= p.minMinutes;
      const overlapsMax = p.maxMinutes === undefined || b.min <= p.maxMinutes;
      if (overlapsMin && overlapsMax) durations[b.key] = true;
    }
  }
  const sortProperty =
    p.sort === "duration" ? "duration" : p.sort === "tss" ? "tss" : p.sort === "name" ? "workoutName" : "progressionLevel";
  return {
    pageNumber: p.page ?? 0,
    pageSize: p.pageSize ?? 30,
    isDescending: p.descending ?? false,
    sortProperty,
    allProfiles: { profileIds: [] as number[] },
    custom: { yup: false, nope: false, memberAccessId: 0 },
    durations,
    favorite: { yup: false, nope: false, favoriteWorkoutIds: [] as number[] },
    progressions: {
      zoneProfiles: [] as unknown[],
      profileIds: p.profileIds ?? [],
      progressionIds: p.zoneIds ?? [],
      progressionLevels: [] as number[],
      adaptiveTrainingVersion: 1000,
      workoutTypeIds: [] as number[],
    },
    restrictToTeams: false,
    teamIds: [] as number[],
    teamOptions: [] as unknown[],
    workoutDifficultyRatings: {
      productive: false, stretch: false, breakthrough: false,
      notRecommended: false, achievable: false, recovery: false, adaptiveTrainingVersion: 1000,
    },
    workoutInstructions: { yup: p.hasInstructions === true, nope: p.hasInstructions === false },
    workoutLabels: { workoutLabelIds: [] as number[] },
    workoutTags: { workoutTagIds: [] as number[] },
    workoutTypes: {
      raceSimulation: false, standard: false, test: false, video: false, warmup: false,
      outside: p.outside === true,
    },
    zoneOptions: [] as unknown[],
    searchText: p.searchText ?? "",
  };
}

export interface WorkoutDataPoint {
  tick: number;
  ftpPercent: number;
  memberFtpPercent?: number;
}

export function deriveIntervals(series: WorkoutDataPoint[]) {
  const out: { fromSecond: number; toSecond: number; ftpPercent: number }[] = [];
  for (const pt of series) {
    const last = out[out.length - 1];
    if (last && last.ftpPercent === pt.ftpPercent && last.toSecond === pt.tick) {
      last.toSecond = pt.tick + 1;
    } else {
      out.push({ fromSecond: pt.tick, toSecond: pt.tick + 1, ftpPercent: pt.ftpPercent });
    }
  }
  return out;
}

export class Library {
  constructor(
    private readonly client: TrainerRoadClient,
    private readonly reads: Reads,
  ) {}

  async searchWorkouts(p: SearchParams): Promise<{ totalCount: number; workouts: NormalizedWorkout[] }> {
    const zoneIds = [...(p.zoneIds ?? [])];
    if (p.zones && p.zones.length > 0) {
      const resolved = await this.reads.resolveZoneIds(p.zones);
      zoneIds.push(...resolved);
    }
    const limit = p.limit ?? 30;
    const pageSize = p.pageSize ?? Math.min(Math.max(limit, 1), 50);
    const passesLocal = (w: NormalizedWorkout): boolean => {
      if (p.minTss !== undefined && (w.tss === null || w.tss < p.minTss)) return false;
      if (p.maxTss !== undefined && (w.tss === null || w.tss > p.maxTss)) return false;
      if (p.minLevel !== undefined && (w.progressionLevel === null || w.progressionLevel < p.minLevel)) return false;
      if (p.maxLevel !== undefined && (w.progressionLevel === null || w.progressionLevel > p.maxLevel)) return false;
      if (p.minMinutes !== undefined && w.durationSeconds / 60 < p.minMinutes) return false;
      if (p.maxMinutes !== undefined && w.durationSeconds / 60 > p.maxMinutes) return false;
      if (p.outside !== undefined && w.isOutside !== p.outside) return false;
      return true;
    };
    // Keep paging until the *locally filtered* result reaches the limit
    // (an explicit page request fetches exactly that page).
    const filtered: NormalizedWorkout[] = [];
    let totalCount = 0;
    let page = p.page ?? 0;
    let rawFetched = 0;
    const maxPages = p.page !== undefined ? 1 : 10;
    for (let fetched = 0; fetched < maxPages; fetched++) {
      const predicate = buildSearchPredicate({ ...p, zoneIds, page, pageSize });
      const payload = await this.client.requestJson<Raw>("POST", "/app/api/workouts", {
        body: predicate,
        refererPath: "/app/workouts/list",
      });
      const rows = Array.isArray(payload.workouts) ? (payload.workouts as Raw[]) : [];
      totalCount = typeof payload.predicate === "object" && payload.predicate !== null
        ? Number((payload.predicate as Raw).totalCount ?? rows.length)
        : rows.length;
      rawFetched += rows.length;
      for (const w of rows.map(normalizeWorkoutSummary)) {
        if (passesLocal(w)) filtered.push(w);
      }
      if (filtered.length >= limit || rows.length === 0) break;
      if (totalCount > 0 && rawFetched >= totalCount) break;
      page++;
    }
    // Local re-sort for non-default modes (server sort names are not fully documented).
    let result = filtered;
    if (p.sort) {
      const key = p.sort === "duration" ? "durationSeconds" : p.sort === "tss" ? "tss" : p.sort === "name" ? "name" : "progressionLevel";
      result = [...filtered].sort((a, b) => {
        const av = (a as any)[key], bv = (b as any)[key];
        const cmp = typeof av === "string" ? String(av).localeCompare(String(bv)) : (av ?? 0) - (bv ?? 0);
        return p.descending ? -cmp : cmp;
      });
    }
    return { totalCount, workouts: result.slice(0, limit) };
  }

  async getWorkoutSummary(workoutId: number): Promise<NormalizedWorkout> {
    const raw = await this.client.requestJson<Raw>("GET", `/app/api/workouts/${workoutId}/summary?withDifficultyRating=true`, {
      refererPath: "/app/workouts/list",
    });
    const summary = (raw.summary as Raw) ?? raw;
    return normalizeWorkoutSummary(summary);
  }

  async getWorkoutLevels(workoutId: number): Promise<Raw> {
    return this.client.requestJson<Raw>("GET", `/app/api/workouts/${workoutId}/levels`, { refererPath: "/app/workouts/list" });
  }

  async getWorkoutDetails(workoutId: number, includeIntervals = false): Promise<Raw> {
    const raw = await this.client.requestJson<Raw>("GET", `/app/api/workoutdetails/${workoutId}`, {
      refererPath: "/app/workouts/list",
    });
    const w = (raw.workout as Raw) ?? {};
    const details = (w.details as Raw) ?? {};
    const workout = normalizeWorkoutSummary({
      ...details,
      intensityFactor: normalizeIntensityFactor(details.intensityFactor) ?? details.intensityFactor,
    });
    const out: Raw = {
      workout,
      levels: w.levels ?? [],
      athleteLevels: w.memberProgressionLevels ?? {},
    };
    if (includeIntervals) {
      const series = (Array.isArray(w.workoutData) ? (w.workoutData as WorkoutDataPoint[]) : []);
      out.intervals = deriveIntervals(series);
      out.intervalSource = series.length ? "workoutData ftpPercent series" : "unavailable";
    }
    return out;
  }

  async getAlternates(plannedId: string, category: string): Promise<NormalizedWorkout[]> {
    const raw = await this.client.requestJson<Raw>(
      "GET",
      `/app/api/calendar/plannedactivities/${encodeURIComponent(plannedId)}/alternates/${encodeURIComponent(category)}`,
    );
    const rows = Array.isArray(raw.workouts) ? (raw.workouts as Raw[]) : [];
    return rows.map(normalizeWorkoutSummary);
  }

  /** Goal/description text helper (already normalized in summaries). */
  static textOf(workout: NormalizedWorkout): { goal?: string; description?: string } {
    return {
      ...(workout.goal ? { goal: stripHtml(workout.goal) } : {}),
      ...(workout.description ? { description: stripHtml(workout.description) } : {}),
    };
  }
}
