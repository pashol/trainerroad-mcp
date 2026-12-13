import { createHash } from "node:crypto";
import { z } from "zod";
import { addDays, isValidDateOnlyString } from "../trainerroad/dates.js";
import { ANNOTATION_TYPES, DISCIPLINES, RACE_PRIORITIES, type AnnotationArgs, type EventArgs } from "../trainerroad/writes.js";
import { TrainerRoadApiError } from "../trainerroad/client.js";
import type { Raw } from "../trainerroad/types.js";
import { bool, num, str, type ToolDef, type ToolDeps } from "./shared.js";

function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const keys = Object.keys(v as Raw).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Raw)[k])}`).join(",")}}`;
}

export function planToken(plan: unknown): string {
  return createHash("sha256").update(canonical(plan)).digest("hex");
}

class StaleConfirmation extends Error {
  constructor(op: string) {
    super(`stale_confirmation: ${op} preview no longer matches current calendar state; re-run without confirmToken to preview again`);
    this.name = "StaleConfirmation";
  }
}

function requireDate(v: unknown, field: string): string {
  const s = str(v);
  if (!s || !isValidDateOnlyString(s)) throw new Error(`${field} must be a valid YYYY-MM-DD date`);
  return s;
}
function requireNum(v: unknown, field: string): number {
  const n = num(v);
  if (n === undefined) throw new Error(`${field} is required and must be a number`);
  return n;
}
function requireStr(v: unknown, field: string): string {
  const s = str(v);
  if (!s) throw new Error(`${field} is required`);
  return s;
}
function optionalTime(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  if (!/^\d{2}:\d{2}$/.test(s)) throw new Error(`time must be HH:mm`);
  return s;
}

function plannedIdFrom(raw: Raw | undefined): string | null {
  const pa = (raw?.plannedActivity ?? raw) as Raw | undefined;
  const id = pa?.id ?? pa?.Id;
  return typeof id === "string" ? id : null;
}

export const TOKEN_TTL_MS = 10 * 60 * 1000;

export function createWriteTools(deps: ToolDeps): ToolDef[] {
  const { reads, library, writes } = deps;
  // Single-use confirm tokens: preview registers the token; a successful
  // apply consumes it, so replaying the same token+args cannot duplicate a
  // write even if the apply response was lost. The store lives in deps
  // (server-lifetime) because HTTP handling is stateless per request.
  const tokenStore: Map<string, number> = deps.tokenStore ?? new Map();
  const pruneTokens = () => {
    const now = Date.now();
    for (const [t, exp] of tokenStore) if (exp < now) tokenStore.delete(t);
  };

  async function adaptation() {
    try {
      const ff = await reads.getFfProgress();
      return ff.failed === true ? "failed" : ff.pending === true ? "pending" : "settled";
    } catch {
      return "unknown";
    }
  }

  async function verifyPlanned(plannedId: string | null) {
    if (!plannedId) return { verification: "uncertain" as const, note: "Write was submitted but no planned id was returned; re-read the calendar before retrying (writes are not idempotent)." };
    try {
      const d = await reads.getPlannedDetail(plannedId);
      return { verification: "verified" as const, plannedId, title: d.name, date: d.date, workoutId: d.workout?.workoutId ?? null };
    } catch (e) {
      return { verification: "uncertain" as const, plannedId, note: `Re-read failed: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  async function verifyGone(plannedId: string) {
    try {
      await reads.getPlannedDetail(plannedId);
      return { verification: "uncertain" as const, plannedId, note: "Planned workout still readable after delete; inspect calendar." };
    } catch (e) {
      // Only a 404 proves deletion; transient/auth errors stay uncertain.
      if (e instanceof TrainerRoadApiError && e.status === 404) {
        return { verification: "verified" as const, plannedId, deleted: true };
      }
      return { verification: "uncertain" as const, plannedId, note: `Delete verification inconclusive: ${e instanceof Error ? e.message : String(e)} — re-read the calendar before assuming deletion.` };
    }
  }

  async function twoPhase<T extends Raw>(op: string, args: Record<string, unknown>, buildPlan: () => Promise<T>, apply: (plan: T) => Promise<Raw>, verify: (plan: T, raw: Raw) => Promise<Raw>) {
    const plan = await buildPlan();
    const token = planToken(plan);
    const confirmToken = str(args.confirmToken);
    pruneTokens();
    if (!confirmToken) {
      tokenStore.set(token, Date.now() + TOKEN_TTL_MS);
      return { status: "preview", operation: op, plan, confirmToken: token, instructions: `Call ${op} again with confirmToken="${token}" (same other arguments) within 10 minutes to apply exactly this preview. The token is single-use: after applying (even if the response is lost) it cannot be replayed — re-preview and re-read the calendar instead. Writes are never auto-retried.` };
    }
    if (confirmToken !== token) throw new StaleConfirmation(op);
    const exp = tokenStore.get(token);
    if (exp === undefined || exp < Date.now()) {
      throw new Error("confirm token expired or already used; preview again and re-read the calendar before applying (the previous apply may already have taken effect)");
    }
    tokenStore.delete(token); // consume before applying: no replay, even on lost responses
    const raw = await apply(plan);
    const verificationDetail = await verify(plan, raw);
    return {
      status: "applied", operation: op, plan,
      verification: (verificationDetail.verification as string) ?? "uncertain",
      verificationDetail, adaptationState: await adaptation(), response: raw,
    };
  }

  const writeAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

  return [
    {
      name: "schedule_workout",
      description: "Schedule a library workout on a calendar date. Preview-first: call without confirmToken to preview, then again with the returned confirmToken to apply. Applying twice creates duplicates — never retry blindly.",
      inputShape: {
        workoutId: z.number().int().describe("Library workout id (from search_workouts)"),
        date: z.string().describe("Date YYYY-MM-DD"),
        time: z.string().optional().describe("Optional start time HH:mm (local)"),
        outside: z.boolean().optional().describe("Schedule outside variant (default false)"),
        confirmToken: z.string().optional().describe("Token from a previous preview call to apply it"),
      },
      annotations: writeAnnotations,
      handler: async (args) => {
        const workoutId = requireNum(args.workoutId, "workoutId");
        const date = requireDate(args.date, "date");
        const time = optionalTime(args.time);
        const outside = bool(args.outside) ?? false;
        return twoPhase("schedule_workout", args,
          async () => {
            const w = await library.getWorkoutSummary(workoutId);
            return { workoutId, date, time, outside, workoutName: w.name, durationSeconds: w.durationSeconds, tss: w.tss } as Raw;
          },
          (plan) => writes.scheduleWorkout({ workoutId: plan.workoutId as number, date: plan.date as string, time: plan.time as string | null, outside: plan.outside as boolean }),
          async (_plan, raw) => verifyPlanned(plannedIdFrom(raw)) as Promise<Raw>,
        );
      },
    },
    {
      name: "reschedule_workout",
      description: "Move a planned workout (by plannedId) to a new date, preserving its workout, time and manual flags. Preview-first with confirmToken.",
      inputShape: {
        plannedId: z.string().describe("Planned activity id (UUID from calendar/upcoming)"),
        date: z.string().describe("New date YYYY-MM-DD"),
        confirmToken: z.string().optional(),
      },
      annotations: writeAnnotations,
      handler: async (args) => {
        const plannedId = requireStr(args.plannedId, "plannedId");
        const date = requireDate(args.date, "date");
        return twoPhase("reschedule_workout", args,
          async () => {
            const d = await reads.getPlannedDetail(plannedId);
            return {
              plannedId, fromDate: d.date, toDate: date,
              workoutId: d.workout?.workoutId ?? null, title: d.name,
              manuallyCompleted: d.manuallyCompleted, recommendationReason: d.recommendationReason,
              timeOfDay: d.timeOfDay ?? null, outside: d.workout?.isOutside ?? false,
            } as Raw;
          },
          (plan) => writes.rescheduleWorkout(plan.plannedId as string, plan.toDate as string),
          async (plan) => verifyPlanned(plan.plannedId as string) as Promise<Raw>,
        );
      },
    },
    {
      name: "replace_workout",
      description: "Replace a planned workout with a different library workout (alternateWorkoutId from search_workouts). Preview-first with confirmToken.",
      inputShape: {
        plannedId: z.string().describe("Planned activity id (UUID)"),
        alternateWorkoutId: z.number().int().describe("Replacement library workout id"),
        updateDuration: z.boolean().optional().describe("Allow duration adaptation (default false)"),
        confirmToken: z.string().optional(),
      },
      annotations: writeAnnotations,
      handler: async (args) => {
        const plannedId = requireStr(args.plannedId, "plannedId");
        const alternateWorkoutId = requireNum(args.alternateWorkoutId, "alternateWorkoutId");
        const updateDuration = bool(args.updateDuration) ?? false;
        return twoPhase("replace_workout", args,
          async () => {
            const d = await reads.getPlannedDetail(plannedId);
            const metrics = await writes.getAlternateMetrics(plannedId, alternateWorkoutId);
            return { plannedId, title: d.name, date: d.date, currentWorkoutId: d.workout?.workoutId ?? null, alternateWorkoutId, updateDuration, metricsFound: Boolean(metrics), metrics: metrics ?? null } as Raw;
          },
          (plan) => writes.replaceWorkout(plan.plannedId as string, plan.alternateWorkoutId as number, plan.updateDuration as boolean),
          async (plan) => verifyPlanned(plan.plannedId as string) as Promise<Raw>,
        );
      },
    },
    {
      name: "delete_workout",
      description: "Delete a planned workout or event by plannedId. Preview-first with confirmToken. This cannot be undone.",
      inputShape: {
        plannedId: z.string().describe("Planned activity id (UUID)"),
        confirmToken: z.string().optional(),
      },
      annotations: { ...writeAnnotations, destructiveHint: true },
      handler: async (args) => {
        const plannedId = requireStr(args.plannedId, "plannedId");
        return twoPhase("delete_workout", args,
          async () => {
            const d = await reads.getPlannedDetail(plannedId);
            return { plannedId, title: d.name, date: d.date, workoutId: d.workout?.workoutId ?? null } as Raw;
          },
          (plan) => writes.deletePlanned(plan.plannedId as string),
          async (plan) => verifyGone(plan.plannedId as string) as Promise<Raw>,
        );
      },
    },
    {
      name: "add_event",
      description: "Add a race/event (or training camp) to the calendar. Discipline by name (e.g. gravel, gran-fondo, climbing-road-race) or id 0-16. Priority A/B/C. Provide tss (preferred) or intensity 1-10. A/B events can trigger plan adaptation. Preview-first with confirmToken.",
      inputShape: {
        name: z.string(),
        date: z.string().describe("YYYY-MM-DD"),
        discipline: z.union([z.string(), z.number()]).describe("Discipline name or numeric id 0-16"),
        priority: z.enum(["A", "B", "C"]).describe("Race priority"),
        durationMinutes: z.number().positive().describe("Duration in minutes"),
        tss: z.number().optional().describe("Estimated TSS (preferred stress estimate)"),
        intensity: z.number().min(1).max(10).optional().describe("Intensity estimate 1-10 if no TSS"),
        notes: z.string().optional(),
        time: z.string().optional().describe("Start time HH:mm (local)"),
        confirmToken: z.string().optional(),
      },
      annotations: writeAnnotations,
      handler: async (args) => {
        const name = requireStr(args.name, "name");
        const date = requireDate(args.date, "date");
        const durationMinutes = requireNum(args.durationMinutes, "durationMinutes");
        if (durationMinutes <= 0) throw new Error("durationMinutes must be positive");
        let discipline: number;
        if (typeof args.discipline === "number") {
          discipline = args.discipline;
          if (!Number.isInteger(discipline) || discipline < 0 || discipline > 16) throw new Error("discipline id must be an integer 0-16");
        } else {
          const key = requireStr(args.discipline, "discipline").toLowerCase();
          const found = DISCIPLINES[key];
          if (found === undefined) throw new Error(`Unknown discipline "${key}". Known: ${Object.keys(DISCIPLINES).join(", ")}`);
          discipline = found;
        }
        const priorityRaw = requireStr(args.priority, "priority").toUpperCase();
        const racePriority = RACE_PRIORITIES[priorityRaw];
        if (racePriority === undefined) throw new Error("priority must be A, B or C");
        const tss = num(args.tss) ?? null;
        const intensity = num(args.intensity) ?? null;
        if (tss === null && intensity === null) throw new Error("add_event needs either tss or intensity so TrainerRoad can estimate stress");
        const req: EventArgs = { name, date, discipline, racePriority, durationMinutes, tss, intensity, notes: str(args.notes), time: optionalTime(args.time) };
        const request = {
          customPlanId: null, name, date, time: req.time, discipline,
          duration: durationMinutes * 60, notes: req.notes ?? "", racePriority,
          stressEstimateType: tss !== null ? 1 : 2, stressEstimateValue: tss !== null ? null : intensity,
          tss, manuallyCompleted: false,
        };
        return twoPhase("add_event", args,
          async () => ({ request, priority: priorityRaw, ...(racePriority >= 2 ? { adaptiveWarning: "A/B events can cause TrainerRoad to adapt/reshape the plan around this event. Re-read the calendar afterwards." } : {}) } as Raw),
          () => writes.addEvent(req),
          async (_plan, raw) => {
            const id = plannedIdFrom(raw);
            if (!id) return { verification: "uncertain", note: "Event accepted without id; re-read calendar" } as Raw;
            return { verification: "verified", eventId: id } as Raw;
          },
        );
      },
    },
    {
      name: "add_annotation",
      description: "Add a calendar annotation: time-off (vacation), illness/sick, injury, or note. Multi-day via days or endDate. Preview-first with confirmToken.",
      inputShape: {
        type: z.enum(["note", "illness", "sick", "injury", "time-off"]).describe("Annotation type"),
        date: z.string().describe("Start date YYYY-MM-DD"),
        days: z.number().int().positive().optional().describe("Duration in days (default 1)"),
        endDate: z.string().optional().describe("End date YYYY-MM-DD (alternative to days)"),
        title: z.string().optional(),
        notes: z.string().optional().describe("Annotation text"),
        colorId: z.number().int().positive().optional(),
        confirmToken: z.string().optional(),
      },
      annotations: writeAnnotations,
      handler: async (args) => {
        const typeKey = requireStr(args.type, "type").toLowerCase();
        const typeId = ANNOTATION_TYPES[typeKey];
        if (typeId === undefined) throw new Error(`Unknown annotation type "${typeKey}"`);
        const date = requireDate(args.date, "date");
        let days = num(args.days) ?? 1;
        if (args.endDate !== undefined) {
          const endDate = requireDate(args.endDate, "endDate");
          // compute inclusive days via UTC diff
          const a = Date.parse(`${date}T00:00:00Z`), b = Date.parse(`${endDate}T00:00:00Z`);
          if (b < a) throw new Error("endDate is before date");
          days = Math.round((b - a) / 86400000) + 1;
        }
        if (!Number.isInteger(days) || days < 1) throw new Error("days must be a positive integer");
        const title = str(args.title) ?? typeKey.split("-").map((p) => p[0]!.toUpperCase() + p.slice(1)).join(" ");
        const req: AnnotationArgs = {
          date, typeId, durationSeconds: days * 86400, title,
          text: str(args.notes), colorId: num(args.colorId),
        };
        const request = { date, timeOfDay: null, duration: req.durationSeconds, title, text: req.text ?? "", typeId, colorId: req.colorId ?? 2, endDate: addDays(date, days - 1) };
        return twoPhase("add_annotation", args,
          async () => ({ request, type: typeKey } as Raw),
          () => writes.addAnnotation(req),
          async (_plan, raw) => {
            const ann = (raw.annotation ?? {}) as Raw;
            const id = typeof ann.id === "string" ? ann.id : null;
            return id ? ({ verification: "verified", annotationId: id } as Raw) : ({ verification: "uncertain", note: "Annotation accepted without id; re-read calendar" } as Raw);
          },
        );
      },
    },
  ];
}
