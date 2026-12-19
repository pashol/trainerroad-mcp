import { z } from "zod";
import { computeActivityStats, computeIntervalStats, normalizeSurvey, type ActivityPoint } from "../trainerroad/activity.js";
import { addDays, dateValue, fromDateOnly, todayIso } from "../trainerroad/dates.js";
import { activityMetadata, normalizeAnnotation, normalizeCompletedActivity, normalizeEvent, normalizePlannedStub, selectFields } from "../trainerroad/normalize.js";
import type { Raw } from "../trainerroad/types.js";
import { bool, num, str, type ToolDef, type ToolDeps } from "./shared.js";

const KNOWN_ZONES: Record<number, string> = {
  16: "Tempo", 33: "Endurance", 41: "Sprint", 79: "Anaerobic", 83: "Threshold", 84: "SweetSpot", 85: "VO2Max",
};

const RLGL_DAYS: Record<number, { day: string; recommendation: string }> = {
  1: { day: "Yellow Day", recommendation: "Recovery Recommended" },
  2: { day: "Red Day", recommendation: "Rest Recommended" },
};

const dateLike = (v: unknown): string =>
  fromDateOnly(v as never) ??
  (typeof v === "string" ? v.slice(0, 10) : "");

const STREAM_CHANNELS = ["watts", "heartRate", "cadence", "fractionalCadence", "workout", "target", "speed", "elevationInMeters", "latitude", "longitude", "grade", "distance", "timeMs", "status", "isHeartRateFilled", "isUnriddenPlanFill"] as const;
type StreamChannel = (typeof STREAM_CHANNELS)[number];

const activityIdArg = (args: Record<string, unknown>): number => {
  const id = num(args.activityId);
  if (id === undefined || !Number.isInteger(id) || id <= 0) throw new Error("activityId (positive integer from get_activities) is required");
  return id;
};

export function createReadTools(deps: ToolDeps): ToolDef[] {
  const { client, reads } = deps;
  const today = () => todayIso(new Date(), deps.timezone);
  const windowShape = {
    start: z.string().date().describe("First day YYYY-MM-DD inclusive"),
    end: z.string().date().describe("Last day YYYY-MM-DD inclusive"),
  };
  const windowTimeline = async (args: Raw) => {
    const start = args.start as string, end = args.end as string;
    if (start > end) throw new Error("start must not be after end");
    // Timeline can include history outside the requested window.
    const timeline = await reads.getTimeline(start, start === end ? addDays(end, 1) : end);
    const inWindow = (date: string | null) => date !== null && date >= start && date <= end;
    const history = (rows: Raw[], fields: string[]) => rows.flatMap(row => {
      const date = dateValue(row.date);
      return date && inWindow(date) ? [{ date, ...selectFields(row, fields) }] : [];
    }).sort((a, b) => a.date.localeCompare(b.date));
    const completed = () => timeline.activities.map(normalizeCompletedActivity)
      .filter(row => inWindow(dateValue(row.started)))
      .sort((a, b) => String(b.started).localeCompare(String(a.started)));
    return { start, end, timeline, history, completed };
  };
  const readSurvey = async (activity: Raw) => {
    const id = num(activity.activityId);
    const detail = id ? await reads.getActivityDetails(id, true).catch(() => null) : null;
    const summary = detail?.summary;
    return {
      notes: summary?.notes ?? null, isCutShort: summary?.isCutShort ?? null,
      survey: summary ? normalizeSurvey(summary) : { ...normalizeSurvey({}), status: "unavailable" },
    };
  };

  const surveyPage = async (rows: Raw[], compact: boolean) => {
    const results = [];
    for (let i = 0; i < rows.length; i += 3) {
      const batch = await Promise.all(rows.slice(i, i + 3).map(async row => {
        const detail = await readSurvey(row);
        return compact ? { ...row, rpe: detail.survey.rpe, surveyStatus: detail.survey.status } : { ...row, ...detail };
      }));
      results.push(...batch);
    }
    return results;
  };

  return [
    {
      name: "get_recovery_status",
      description: "Red Light / Green Light history by day: raw TrainerRoad color, source and debugValues, plus decoded day/recommendation for colors 1 (Yellow Day) and 2 (Red Day); other colors stay null.",
      inputShape: windowShape,
      annotations: { readOnlyHint: true },
      handler: async args => {
        const { start, end, timeline, history } = await windowTimeline(args);
        const statuses = history(timeline.rlGlStatuses, ["color", "source", "debugValues"]).map((status: Raw) => {
          const decoded = typeof status.color === "number" ? RLGL_DAYS[status.color] : undefined;
          return { ...status, day: decoded?.day ?? null, recommendation: decoded?.recommendation ?? null };
        });
        return { start, end, count: statuses.length, statuses };
      },
    },
    {
      name: "get_training_approach_history",
      description: "Training approach changes by date, including plan, settings, aggressiveness and raw adaptation settings.",
      inputShape: windowShape,
      annotations: { readOnlyHint: true },
      handler: async args => {
        const { start, end, timeline, history } = await windowTimeline(args);
        const changes = history(timeline.trainingApproachChanges, [
          "id", "customPlanId", "approach", "setting", "adaptationSettings", "customAggressiveness", "customApproach",
        ]);
        return { start, end, count: changes.length, changes };
      },
    },
    {
      name: "get_activity_surveys",
      description: "Newest rides with surveys, reasons, notes and cut-short flags. Default 20, maximum 100; three concurrent detail reads.",
      inputShape: { ...windowShape, limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().nonnegative().optional() },
      annotations: { readOnlyHint: true },
      handler: async args => {
        const { start, end, completed } = await windowTimeline(args);
        const offset = num(args.offset) ?? 0, limit = num(args.limit) ?? 20;
        if (limit > 100) throw new Error("limit must be <= 100");
        const rows = completed();
        const activities = await surveyPage(rows.slice(offset, offset + limit), false);
        return { start, end, offset, count: activities.length, hasMore: offset + limit < rows.length, activities };
      },
    },
    {
      name: "get_profile",
      description: "Athlete profile: member info + career summary (FTP, weight, units, timezone, plan flags).",
      inputShape: {},
      annotations: { readOnlyHint: true },
      handler: async () => {
        const [member, career] = await Promise.all([client.getMemberInfo(), reads.getCareer()]);
        return {
          username: member.username,
          memberId: member.memberId,
          firstName: member.firstName ?? null,
          ftp: (career.ftp as number) ?? member.ftp ?? null,
          weightKg: (career.weightKg as number) ?? member.weightKg ?? null,
          units: member.units ?? null,
          timezone: member.tzdbIdentifier ?? null,
          locale: member.locale ?? null,
          hasCurrentCustomPlan: career.hasCurrentCustomPlan ?? null,
          hasNextPlannedActivity: career.hasNextPlannedActivity ?? null,
          upcomingEventCount: career.upcomingEventCount ?? null,
          ...selectFields(career, ["weightSource", "hasHealthConnected", "hasUpcomingMilestone", "hasRecentActivity", "futurePlanCount"]),
        };
      },
    },
    {
      name: "get_ftp",
      description: "Current FTP (and weight). Set includeHistory=true for FTP history from calendar fitness thresholds.",
      inputShape: { includeHistory: z.boolean().optional().describe("Include FTP history") },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const career = await reads.getCareer();
        const out: Record<string, unknown> = {
          ftp: career.ftp ?? null,
          weightKg: career.weightKg ?? null,
        };
        if (bool(args.includeHistory)) {
          const tl = await reads.getTimeline();
          out.history = tl.fitnessThresholds
            .map((t) => ({ date: dateLike(t.date), value: t.value ?? null }))
            .filter((h) => h.date)
            .sort((a, b) => a.date.localeCompare(b.date));
        }
        return out;
      },
    },
    {
      name: "get_calendar",
      description: "Training calendar: planned workouts with status, opener flags and raw adaptation/recommendation codes, completed activities, events and annotations. Dates are YYYY-MM-DD inclusive.",
      inputShape: {
        start: z.string().optional().describe("Start date YYYY-MM-DD (default: 7 days ago)"),
        end: z.string().optional().describe("End date YYYY-MM-DD (default: 30 days ahead)"),
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const end = str(args.end) ?? addDays(today(), 30);
        const start = str(args.start) ?? addDays(today(), -7);
        const tl = await reads.getTimeline(start, end);
        return {
          start, end,
          planned: tl.plannedActivities.map(normalizePlannedStub),
          completed: tl.activities.map(normalizeCompletedActivity),
          events: tl.events.map(normalizeEvent),
          annotations: tl.annotations.map(normalizeAnnotation),
        };
      },
    },
    {
      name: "get_activities",
      description: "Completed activities, newest first. Optional includeRpe adds rpe and surveyStatus (default 20, max 100).",
      inputShape: {
        start: z.string().describe("Start date YYYY-MM-DD"),
        end: z.string().describe("End date YYYY-MM-DD"),
        limit: z.number().int().positive().optional().describe("Max results (default 50)"),
        includeRpe: z.boolean().optional().describe("Fetch survey effort (default 20, max 100)."),
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const includeRpe = args.includeRpe === true;
        const limit = num(args.limit) ?? (includeRpe ? 20 : 50);
        if (includeRpe && limit > 100) throw new Error("includeRpe requires limit <= 100");
        const { start, end, completed } = await windowTimeline(args);
        const rows = completed().slice(0, limit);
        const activities = includeRpe ? await surveyPage(rows, true) : rows;
        return { start, end, count: activities.length, activities };
      },
    },
    {
      name: "get_upcoming_workouts",
      description: "Planned (scheduled) workouts from a date for the next N days.",
      inputShape: {
        from: z.string().optional().describe("Start date YYYY-MM-DD (default today)"),
        days: z.number().int().positive().optional().describe("Window length in days (default 14)"),
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const from = str(args.from) ?? today();
        const days = num(args.days) ?? 14;
        const end = addDays(from, days);
        const tl = await reads.getTimeline(from, end);
        const workouts = tl.plannedActivities
          .map(normalizePlannedStub)
          .filter((w) => w.date !== null && w.date >= from)
          .sort((a, b) => String(a.date).localeCompare(String(b.date)));
        return { from, days, end, count: workouts.length, workouts };
      },
    },
    {
      name: "get_training_plan",
      description: "Current training plan (resolved by date containment) plus all plans and phase names.",
      inputShape: {},
      annotations: { readOnlyHint: true },
      handler: async () => {
        const [plans, phases] = await Promise.all([reads.getAllPlans(), reads.getPlanPhases()]);
        const t = today();
        const slim = plans.map((p: Raw) => ({
          id: String(p.id ?? ""),
          name: (p.name as string) ?? null,
          start: typeof p.start === "string" ? p.start.slice(0, 10) : null,
          end: typeof p.end === "string" ? p.end.slice(0, 10) : null,
          discipline: p.discipline ?? null,
          volume: p.volume ?? null,
          isAdHoc: p.isAdHoc ?? null,
        }));
        const current =
          slim
            .filter((p) => p.start && p.end && p.start <= t && t <= p.end)
            .sort((a, b) => String(b.start).localeCompare(String(a.start)))[0] ?? null;
        return {
          currentPlan: current,
          plans: slim,
          phases: phases.map((p) => ({ name: (p.name as string) ?? null, start: typeof p.start === "string" ? p.start.slice(0, 10) : (p.start ?? null), end: typeof p.end === "string" ? p.end.slice(0, 10) : (p.end ?? null) })),
        };
      },
    },
    {
      name: "get_training_summary",
      description: "Aggregated training load for a window: counts and TSS for completed/planned, events, annotations, FTP at window end.",
      inputShape: {
        start: z.string().describe("Start date YYYY-MM-DD"),
        end: z.string().describe("End date YYYY-MM-DD"),
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const start = str(args.start) as string;
        const end = str(args.end) as string;
        const tl = await reads.getTimeline(start, end);
        const completedTss = tl.activities.reduce((s, a) => s + (typeof a.tss === "number" ? a.tss : 0), 0);
        const plannedTss = tl.plannedActivities.reduce((s, p) => s + (typeof p.tss === "number" ? p.tss : 0), 0);
        const thresholds = tl.fitnessThresholds
          .map((t) => ({ date: dateLike(t.date), value: typeof t.value === "number" ? t.value : null }))
          .filter((h) => h.date && h.value !== null && h.date <= end)
          .sort((a, b) => a.date.localeCompare(b.date));
        return {
          start, end,
          completedCount: tl.activities.length,
          completedTss,
          plannedCount: tl.plannedActivities.length,
          plannedTss,
          eventCount: tl.events.length,
          annotationCount: tl.annotations.length,
          ftpAtEnd: thresholds.length ? thresholds[thresholds.length - 1].value : null,
        };
      },
    },
    {
      name: "get_progression_levels",
      description: "Progression levels per training zone (recent + predicted), with zone names.",
      inputShape: {},
      annotations: { readOnlyHint: true },
      handler: async () => {
        const [careerLevels, profiles] = await Promise.all([reads.getLevels(), reads.getZoneProfiles()]);
        const names = new Map<number, string>(Object.entries(KNOWN_ZONES).map(([k, v]) => [Number(k), v]));
        for (const z of profiles) {
          const zid = typeof z.id === "number" ? z.id : typeof z.Id === "number" ? (z.Id as number) : null;
          const name = (z.name as string) ?? (z.Name as string);
          if (zid !== null && name) names.set(zid, name);
        }
        const rawLevels = (careerLevels.Levels ?? careerLevels.levels ?? {}) as Record<string, Raw>;
        const levels = Object.entries(rawLevels)
          .map(([zoneId, v]) => ({
            zoneId: Number(zoneId),
            zoneName: names.get(Number(zoneId)) ?? null,
            recent: (v.Recent ?? v.recent ?? null) as number | null,
            predicted: (v.Predicted ?? v.predicted ?? null) as number | null,
          }))
          .sort((a, b) => a.zoneId - b.zoneId);
        return { levels, timestamp: careerLevels.Timestamp ?? careerLevels.timestamp ?? null };
      },
    },
    {
      name: "get_adaptations",
      description: "Adaptive Training recalculation status (settled/pending/failed). Optionally include a pending AI FTP change for a window.",
      inputShape: {
        start: z.string().optional().describe("Optional window start YYYY-MM-DD to also read pendingAiFtpChange"),
        end: z.string().optional().describe("Optional window end YYYY-MM-DD"),
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const ff = await reads.getFfProgress();
        const state = ff.failed === true ? "failed" : ff.pending === true ? "pending" : "settled";
        const out: Record<string, unknown> = {
          state, pending: ff.pending ?? null, failed: ff.failed ?? null,
          failureReason: ff.failureReason ?? null, isActive: ff.isActive ?? null,
        };
        if (str(args.start) && str(args.end)) {
          const tl = await reads.getTimeline(str(args.start), str(args.end));
          out.pendingAiFtpChange = tl.pendingAiFtpChange;
        }
        return out;
      },
    },
    {
      name: "get_activity_details",
      description: "Completed ride, stats, matchedActivity, AI/PR exclusions, devices, syncModels, sourceWorkouts, dataQuality, notes, isCutShort and post-workout survey (answered, unanswered, missing or unavailable; rpe, rpeCode, label, text, reasons, isFailSurvey, hasSurveyChildren). Follow-up labels are not necessarily effort ratings.",
      inputShape: {
        activityId: z.number().int().positive().describe("Completed activity id (from get_activities)"),
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const decoded = await reads.getActivityDetails(activityIdArg(args));
        const s = decoded.summary;
        return {
          activityId: s.id ?? null,
          name: s.name ?? null,
          workoutId: s.workoutId ?? null,
          date: s.date ?? null,
          dateUtc: s.dateUtc ?? null,
          durationSeconds: s.durationSeconds ?? null,
          isOutside: s.isOutside ?? null,
          isExternal: s.isExternal ?? null,
          normalizedPower: s.normalizedPower ?? null,
          plannedTss: s.plannedTss ?? null,
          ftp: s.ftp ?? null,
          powerMeterName: s.powerMeterName ?? null,
          notes: s.notes ?? null,
          isCutShort: s.isCutShort ?? null,
          survey: normalizeSurvey(s),
          ...activityMetadata(s),
          dataQuality: {
            totalPoints: decoded.points.length,
            heartRateFilledPoints: decoded.points.filter(p => p.isHeartRateFilled).length,
            unriddenPlanFillPoints: decoded.points.filter(p => p.isUnriddenPlanFill).length,
          },
          endingPause: decoded.endingPause,
          stats: computeActivityStats(decoded.points),
        };
      },
    },
    {
      name: "get_activity_streams",
      description: "Per-second time series for a completed activity (activityId from get_activities). Filter channels (default: watts, heartRate, cadence, target, workout, speed) and downsample with sampleEverySeconds. Null values are omitted per point.",
      inputShape: {
        activityId: z.number().int().positive().describe("Completed activity id (from get_activities)"),
        channels: z.array(z.enum(STREAM_CHANNELS)).optional().describe("Channels to return"),
        sampleEverySeconds: z.number().int().positive().optional().describe("Downsample: keep every Nth second (default 1)"),
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const activityId = activityIdArg(args);
        const decoded = await reads.getActivityDetails(activityId);
        const requested = (Array.isArray(args.channels) && args.channels.length ? args.channels : ["watts", "heartRate", "cadence", "target", "workout", "speed"]) as StreamChannel[];
        const channels = requested.filter((c) => (STREAM_CHANNELS as readonly string[]).includes(c));
        const step = Math.max(1, Math.floor(num(args.sampleEverySeconds) ?? 1));
        const kept = decoded.points.filter((_, i) => i % step === 0);
        const streams = kept.map((p: ActivityPoint) => {
          const row: Record<string, unknown> = { tick: p.tick, recordedSecond: p.recordedSecond };
          for (const c of channels) {
            const v = p[c];
            if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) row[c] = v;
          }
          return row;
        });
        return { activityId, sampleEverySeconds: step, channels, pointCount: streams.length, totalPoints: decoded.points.length, streams };
      },
    },
    {
      name: "get_activity_intervals",
      description: "Interval-by-interval planned-vs-actual for a completed activity (activityId from get_activities): duration, avg/max watts, planned (target) and prescribed (workout) avg watts, NP, HR, cadence, paused seconds per summary interval.",
      inputShape: {
        activityId: z.number().int().positive().describe("Completed activity id (from get_activities)"),
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const activityId = activityIdArg(args);
        const decoded = await reads.getActivityDetails(activityId);
        const intervals = Array.isArray(decoded.summary.intervals) ? decoded.summary.intervals : [];
        return { activityId, name: decoded.summary.name ?? null, intervalCount: intervals.length, intervals: computeIntervalStats(intervals as never, decoded.points) };
      },
    },
  ];
}
