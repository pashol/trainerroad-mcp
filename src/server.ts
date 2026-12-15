import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ReadCache, withCacheMode } from "./trainerroad/cache.js";
import { createCacheTools } from "./tools/cache.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "./config.js";
import { TrainerRoadClient } from "./trainerroad/client.js";
import { Library } from "./trainerroad/library.js";
import { Reads } from "./trainerroad/reads.js";
import { Writes } from "./trainerroad/writes.js";
import { createLibraryTools } from "./tools/library.js";
import { createReadTools } from "./tools/reads.js";
import type { ToolDef, ToolDeps } from "./tools/shared.js";
import { createWriteTools } from "./tools/writes.js";

export const TOOL_NAMES = [
  "get_cache_status", "clear_cache",
  "get_profile", "get_ftp", "get_calendar", "get_activities", "get_upcoming_workouts",
  "get_training_plan", "get_training_summary", "get_progression_levels", "get_adaptations",
  "get_activity_details", "get_activity_streams", "get_activity_intervals",
  "get_recovery_status", "get_training_approach_history", "get_activity_surveys",
  "search_workouts", "get_workout_details",
  "schedule_workout", "reschedule_workout", "replace_workout", "delete_workout", "add_event", "add_annotation",
] as const;

export function createDeps(cfg: Config): ToolDeps {
  const cache = cfg.cacheDir ? new ReadCache(cfg.cacheDir, cfg.trUsername, cfg.cacheMaxBytes ?? 1024 ** 3) : undefined;
  const client = new TrainerRoadClient({ username: cfg.trUsername, password: cfg.trPassword }, { cache });
  const reads = new Reads(client);
  const library = new Library(client, reads);
  const writes = new Writes(client, reads, library);
  return { client, reads, library, writes, timezone: cfg.timezone || undefined, tokenStore: new Map() };
}

export function allToolDefs(deps: ToolDeps): ToolDef[] {
  const reads = [...createReadTools(deps), ...createLibraryTools(deps)].map(def => ({
    ...def,
    inputShape: { ...def.inputShape, forceRefresh: z.boolean().optional().describe("Fetch fresh TrainerRoad data and update cached reads") },
    handler: (args: Record<string, unknown>) => withCacheMode(args.forceRefresh === true ? "refresh" : "normal", () => def.handler(args)),
  }));
  const writes = createWriteTools(deps).map(def => ({
    ...def,
    handler: (args: Record<string, unknown>) => withCacheMode("bypass", () => def.handler(args)),
  }));
  return [...reads, ...writes, ...createCacheTools(deps)];
}

function buildMcpServer(deps: ToolDeps): McpServer {
  const { version } = createRequire(import.meta.url)("../package.json");
  const server = new McpServer({ name: "trainerroad-mcp", version });
  for (const def of allToolDefs(deps)) {
    server.registerTool(
      def.name,
      { description: def.description, inputSchema: def.inputShape, annotations: def.annotations },
      (async (args: Record<string, unknown>) => {
        try {
          const out = await def.handler(args ?? {});
          const obj = out && typeof out === "object" ? (out as Record<string, unknown>) : { value: out };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
            structuredContent: obj,
          };
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          return {
            content: [{ type: "text" as const, text: message }],
            isError: true,
          };
        }
      }) as any,
    );
  }
  return server;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function authorized(req: IncomingMessage, cfg: Config): boolean {
  if (!cfg.authToken) return true;
  const h = req.headers.authorization ?? "";
  const token = h.toLowerCase().startsWith("bearer ") ? h.slice(7) : h;
  return token === cfg.authToken;
}

export function createHttpApp(cfg: Config, deps: ToolDeps = createDeps(cfg)): Server {
  const server = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, upstream: "unknown" }));
        return;
      }
      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (!authorized(req, cfg)) {
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const body = req.method === "POST" ? await readBody(req) : undefined;
      const mcp = buildMcpServer(deps);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => {
        transport.close().catch(() => {});
        mcp.close().catch(() => {});
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
    }
  });
  return server;
}
