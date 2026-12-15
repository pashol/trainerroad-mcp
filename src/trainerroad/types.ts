import type { DateOnly } from "./dates.js";

export type Raw = Record<string, unknown>;

export interface Timeline {
  plannedActivities: Raw[];
  activities: Raw[];
  events: Raw[];
  annotations: Raw[];
  fitnessThresholds: Raw[];
  trainingApproachChanges: Raw[];
  rlGlStatuses: Raw[];
  pendingAiFtpChange: Raw | null;
  start?: string;
  end?: string;
  [key: string]: unknown;
}

export interface NormalizedWorkout {
  workoutId: number;
  name: string;
  durationSeconds: number;
  tss: number | null;
  intensityFactor: number | null;
  averageFtpPercent: number | null;
  zoneId: number | null;
  zoneName: string | null;
  profileId: number | null;
  profileName: string | null;
  progressionLevel: number | null;
  difficultyRating: number | null;
  isOutside: boolean;
  hasInstructions: boolean;
  kj: number | null;
  goal?: string;
  description?: string;
  metrics?: Record<string, number>;
}

export interface NormalizedPlannedStub {
  plannedId: string;
  title: string | null;
  date: string | null;
  timeOfDay: unknown;
  tss: number | null;
  actualTss?: number | null;
  workoutId: number | null;
  manuallyCompleted: boolean;
}

export interface NormalizedPlannedDetail {
  plannedId: string;
  name: string | null;
  date: string | null;
  timeOfDay: unknown;
  durationSeconds: number | null;
  manuallyCompleted: boolean;
  recommendationReason: number | null;
  adaptationLocked: boolean | null;
  notes: string | null;
  workout: NormalizedWorkout | null;
  progression: { zoneId: number | null; prescribedLevel: number | null; difficultyRating: number | null } | null;
  raw: Raw;
}

export type { DateOnly };
