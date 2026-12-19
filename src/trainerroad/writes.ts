import { randomUUID } from "node:crypto";
import type { TrainerRoadClient } from "./client.js";
import { toDateOnly } from "./dates.js";
import type { Library } from "./library.js";
import type { Reads } from "./reads.js";
import type { Raw } from "./types.js";

export const DISCIPLINES: Record<string, number> = {
  "climbing-road-race": 0, "rolling-road-race": 1, "time-trial": 2, criterium: 3,
  "gran-fondo": 4, cyclocross: 5, "sprint-triathlon": 6, "olympic-triathlon": 7,
  "half-triathlon": 8, "full-triathlon": 9, "off-road-triathlon": 10, "xc-olympic": 11,
  "xc-marathon": 12, "short-track": 13, gravity: 14, enduro: 15, gravel: 16,
};

export const RACE_PRIORITIES: Record<string, number> = { A: 3, B: 2, C: 1 };

export const ANNOTATION_TYPES: Record<string, number> = {
  note: 1, illness: 2, sick: 2, injury: 3, "time-off": 4,
};

export interface ScheduleArgs { workoutId: number; date: string; time?: string | null; outside?: boolean }
export interface EventArgs {
  name: string; date: string; discipline: number; racePriority: number;
  durationMinutes: number; tss: number | null; intensity: number | null;
  notes?: string; time?: string | null;
}
export interface AnnotationArgs {
  date: string; typeId: number; durationSeconds: number; title: string; text?: string; colorId?: number;
}

export class Writes {
  constructor(
    private readonly client: TrainerRoadClient,
    private readonly reads: Reads,
    private readonly library: Library,
  ) {}

  async scheduleWorkout(args: ScheduleArgs): Promise<Raw> {
    return this.client.requestJson<Raw>("POST", "/app/api/calendar/plannedactivities/workout", {
      body: {
        date: args.date,
        isManualComplete: false,
        recommendationReason: null,
        time: args.time ?? null,
        type: args.outside ? 1 : 0,
        workoutId: args.workoutId,
      },
    });
  }

  async rescheduleWorkout(plannedId: string, newDate: string): Promise<Raw> {
    const detail = await this.reads.getPlannedDetail(plannedId);
    if (!detail.workout) throw new Error(`Planned workout ${plannedId} has no library workout to move`);
    if (!detail.date) throw new Error(`Planned workout ${plannedId} has no current date to move from`);
    // The web calendar drag-move uses PUT .../{id}/move for every planned
    // activity. PUT .../{id}/workout only accepts athlete-selected workouts
    // and rejects plan workouts ("not an athlete-selected workout").
    return this.client.requestJson<Raw>(
      "PUT",
      `/app/api/calendar/plannedactivities/${encodeURIComponent(plannedId)}/move`,
      {
        body: { newDate: toDateOnly(newDate), oldDate: toDateOnly(detail.date) },
        headers: { "TrainerRoad-CorrelationId": randomUUID() },
      },
    );
  }

  async getAlternateMetrics(plannedId: string, alternateWorkoutId: number): Promise<Record<string, number> | undefined> {
    for (const category of ["similar", "easier", "harder", "longer", "shorter"]) {
      try {
        const alts = await this.library.getAlternates(plannedId, category);
        const hit = alts.find((a) => a.workoutId === alternateWorkoutId);
        if (hit?.metrics) return hit.metrics;
        if (hit) return undefined; // found but no metrics payload
      } catch {
        /* try next category */
      }
    }
    return undefined;
  }

  async replaceWorkout(plannedId: string, alternateWorkoutId: number, updateDuration = false): Promise<Raw> {
    const metrics = await this.getAlternateMetrics(plannedId, alternateWorkoutId);
    return this.client.requestJson<Raw>(
      "PUT",
      `/app/api/calendar/plannedactivities/${encodeURIComponent(plannedId)}/replace-with-alternate`,
      {
        body: {
          workoutId: alternateWorkoutId,
          updateDuration,
          ...(metrics ? { metrics } : {}),
        },
      },
    );
  }

  async deletePlanned(plannedId: string): Promise<Raw> {
    return this.client.requestJson<Raw>("DELETE", `/app/api/calendar/plannedactivities/${encodeURIComponent(plannedId)}`);
  }

  async addEvent(req: EventArgs): Promise<Raw> {
    const body = {
      customPlanId: null,
      name: req.name,
      date: req.date,
      time: req.time ?? null,
      discipline: req.discipline,
      duration: req.durationMinutes * 60,
      notes: req.notes ?? "",
      racePriority: req.racePriority,
      stressEstimateType: req.tss !== null ? 1 : 2,
      stressEstimateValue: req.tss !== null ? null : req.intensity,
      tss: req.tss,
      manuallyCompleted: false,
    };
    return this.client.requestJson<Raw>("POST", "/app/api/calendar/plannedactivities/event", { body });
  }

  async addAnnotation(req: AnnotationArgs): Promise<Raw> {
    return this.client.requestJson<Raw>("POST", "/app/api/calendar/annotations", {
      body: {
        date: req.date,
        timeOfDay: null,
        duration: req.durationSeconds,
        title: req.title,
        text: req.text ?? "",
        typeId: req.typeId,
        colorId: req.colorId ?? 2,
      },
    });
  }

  async deleteAnnotation(annotationId: string): Promise<Raw> {
    return this.client.requestJson<Raw>("DELETE", `/app/api/calendar/annotations/${encodeURIComponent(annotationId)}`);
  }
}
