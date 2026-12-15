import { decodeActivityDetails, type DecodedActivity } from "./activity.js";
import { day, minute } from "./cache.js";
import type { TrainerRoadClient } from "./client.js";
import { normalizePlannedDetail } from "./normalize.js";
import type { NormalizedPlannedDetail, Raw, Timeline } from "./types.js";

const chunk = <T,>(arr: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

export class Reads {

  constructor(private readonly client: TrainerRoadClient) {}

  async getCareer(): Promise<Raw> {
    const id = await this.client.getMemberId();
    return this.client.requestJson<Raw>("GET", `/app/api/career/${id}/new`);
  }

  async getLevels(): Promise<Raw> {
    const id = await this.client.getMemberId();
    return this.client.requestJson<Raw>("GET", `/app/api/career/${id}/levels`);
  }

  async getTimeline(start?: string, end?: string): Promise<Timeline> {
    const id = await this.client.getMemberId();
    const qs = new URLSearchParams();
    if (start) qs.set("start", start);
    if (end) qs.set("end", end);
    const q = qs.toString();
    const raw = await this.client.requestJson<Raw>("GET", `/app/api/react-calendar/${id}/timeline${q ? `?${q}` : ""}`);
    const arr = (k: string) => (Array.isArray(raw[k]) ? (raw[k] as Raw[]) : []);
    return {
      plannedActivities: arr("plannedActivities"),
      activities: arr("activities"),
      events: arr("events"),
      annotations: arr("annotations"),
      fitnessThresholds: arr("fitnessThresholds"),
      trainingApproachChanges: arr("trainingApproachChanges"),
      rlGlStatuses: arr("rlGlStatuses"),
      pendingAiFtpChange: (raw.pendingAiFtpChange as Raw) ?? null,
      start: typeof raw.start === "string" ? raw.start : undefined,
      end: typeof raw.end === "string" ? raw.end : undefined,
    };
  }

  async getPlannedByIds(ids: string[]): Promise<Raw[]> {
    if (ids.length === 0) return [];
    const id = await this.client.getMemberId();
    const out: Raw[] = [];
    for (const batch of chunk(ids, 100)) {
      const rows = await this.client.requestJson<Raw[]>("GET", `/app/api/react-calendar/${id}/planned-activities`, {
        headers: { ids: batch.join(",") },
      });
      if (Array.isArray(rows)) out.push(...rows);
    }
    return out;
  }

  async getPlannedDetailRaw(plannedId: string): Promise<Raw> {
    return this.client.requestJson<Raw>("GET", `/app/api/calendar/plannedactivities/${encodeURIComponent(plannedId)}`);
  }

  async getPlannedDetail(plannedId: string): Promise<NormalizedPlannedDetail> {
    return normalizePlannedDetail(await this.getPlannedDetailRaw(plannedId));
  }

  async getActivityDetails(activityId: number, surveyOnly = false): Promise<DecodedActivity> {
    const cache = await this.client.authenticatedCache?.();
    if (!cache) return this.fetchActivity(activityId);
    return cache.read("activities", String(activityId), ride => {
      const date = Date.parse(String(ride.summary.dateUtc ?? ride.summary.date));
      return Date.now() - date > 7 * day ? 30 * day : 15 * minute;
    }, () => this.fetchActivity(activityId), surveyOnly ? 7 * day : Infinity);
  }

  private async fetchActivity(activityId: number): Promise<DecodedActivity> {
    const bytes = await this.client.requestBytes("GET", `/app/api/activities/${encodeURIComponent(String(activityId))}`, {
      headers: {
        accept: "application/vnd.trainerroad.activity-details+bin;v=2, application/vnd.trainerroad.activity-details+bin;q=0.95, application/json;q=0.9",
        "trainerroad-jsonformat": "camel-case",
      },
    });
    return decodeActivityDetails(bytes);
  }

  async getAllPlans(): Promise<Raw[]> {
    const id = await this.client.getMemberId();
    const rows = await this.client.requestJson<Raw[]>("GET", `/app/api/plan-builder/${id}/all-user-plans`);
    return Array.isArray(rows) ? rows : [];
  }

  async getPlanPhases(): Promise<Raw[]> {
    const id = await this.client.getMemberId();
    const rows = await this.client.requestJson<Raw[]>("GET", `/app/api/plan-builder/${id}/plan-phases`);
    return Array.isArray(rows) ? rows : [];
  }

  async getFfProgress(): Promise<Raw> {
    const id = await this.client.getMemberId();
    return this.client.requestJson<Raw>("GET", `/app/api/calendar/${id}/ff-progress`);
  }

  async getZoneProfiles(): Promise<Raw[]> {
    const rows = await this.client.requestJson<Raw[]>("GET", "/app/api/workouts/workout-profiles-by-zone", {
      refererPath: "/app/workouts/list",
    });
    return Array.isArray(rows) ? rows : [];
  }

  async resolveZoneIds(zones: string[]): Promise<number[]> {
    if (zones.length === 0) return [];
    const profiles = await this.getZoneProfiles();
    const wanted = new Set(zones.map((z) => z.toLowerCase()));
    const ids: number[] = [];
    for (const z of profiles) {
      const name = typeof z.name === "string" ? z.name : typeof z.Name === "string" ? z.Name : "";
      const zid = typeof z.id === "number" ? z.id : typeof z.Id === "number" ? z.Id : null;
      if (zid !== null && wanted.has(name.toLowerCase())) ids.push(zid);
    }
    return ids;
  }
}
