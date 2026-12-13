import type { ZodTypeAny } from "zod";
import type { TrainerRoadClient } from "../trainerroad/client.js";
import type { Reads } from "../trainerroad/reads.js";
import type { Library } from "../trainerroad/library.js";
import type { Writes } from "../trainerroad/writes.js";

export interface ToolDeps {
  client: TrainerRoadClient;
  reads: Reads;
  library: Library;
  writes: Writes;
  timezone?: string;
  /** Single-use confirm-token store (token -> expiry epoch ms), server-lifetime. */
  tokenStore?: Map<string, number>;
}

export interface ToolDef {
  name: string;
  description: string;
  inputShape: Record<string, ZodTypeAny>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

export const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
export const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
export const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
export const strArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
