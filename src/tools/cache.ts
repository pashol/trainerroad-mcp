import { randomUUID } from "node:crypto";
import { z } from "zod";
import { groups } from "../trainerroad/cache.js";
import { TOKEN_TTL_MS } from "./writes.js";
import type { ToolDef, ToolDeps } from "./shared.js";

export function createCacheTools(deps: ToolDeps): ToolDef[] {
  const cache = deps.client.cache;
  const store = deps.tokenStore ??= new Map<string, number>();
  return [
    {
      name: "get_cache_status",
      description: "Persistent TrainerRoad cache: entries, compressed bytes, capacity, last update and process-local hit statistics.",
      inputShape: {},
      annotations: { readOnlyHint: true },
      handler: async () => cache?.status() ?? { enabled: false },
    },
    {
      name: "clear_cache",
      description: "Clear local cached reads only. Preview without confirmToken, then repeat with the same group and token within 10 minutes.",
      inputShape: { group: z.enum(groups).optional().describe("Omit for all groups"), confirmToken: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true },
      handler: async args => {
        if (!cache) return { enabled: false };
        const group = z.enum(groups).optional().parse(args.group);
        const prefix = `cache:${group ?? "all"}:`;
        const now = Date.now();
        for (const [key, expiry] of store) if (expiry <= now) store.delete(key);
        if (args.confirmToken === undefined) {
          const confirmToken = randomUUID();
          store.set(prefix + confirmToken, now + TOKEN_TTL_MS);
          return { preview: true, group: group ?? "all", confirmToken };
        }
        if (!store.delete(prefix + args.confirmToken)) throw new Error("Invalid or expired cache confirmation");
        return { removed: cache.clear(group), group: group ?? "all" };
      },
    },
  ];
}
