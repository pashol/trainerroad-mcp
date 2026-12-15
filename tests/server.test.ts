import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHttpApp, TOOL_NAMES } from "../src/server.js";
import type { ToolDeps } from "../src/tools/shared.js";

function fakeDeps(): ToolDeps {
  const reads = {
    getCareer: vi.fn(async () => ({ ftp: 251, weightKg: 70 })),
    getLevels: vi.fn(async () => ({ Levels: {} })),
    getTimeline: vi.fn(async () => ({ plannedActivities: [], activities: [], events: [], annotations: [], fitnessThresholds: [], trainingApproachChanges: [], pendingAiFtpChange: null })),
    getAllPlans: vi.fn(async () => []),
    getPlanPhases: vi.fn(async () => []),
    getFfProgress: vi.fn(async () => ({ pending: false, failed: false })),
    getZoneProfiles: vi.fn(async () => []),
    getPlannedDetail: vi.fn(async () => ({ plannedId: "p", name: "X", date: "2026-12-20", workout: null })),
  };
  return {
    client: { getMemberInfo: vi.fn(async () => ({ memberId: 1, username: "u", ftp: 251 })) },
    reads,
    library: { searchWorkouts: vi.fn(async () => ({ totalCount: 0, workouts: [] })), getWorkoutSummary: vi.fn(), getWorkoutDetails: vi.fn() },
    writes: {},
    timezone: "Europe/Zurich",
    tokenStore: new Map(),
  } as unknown as ToolDeps;
}

const rpc = async (base: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE or empty */ }
  return { status: res.status, json, text };
};

describe("http server", () => {
  let server: Server;
  let base: string;
  const cfg: any = { trUsername: "u", trPassword: "p", host: "127.0.0.1", port: 0, logLevel: "info" };

  beforeAll(async () => {
    server = createHttpApp(cfg, fakeDeps());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

  it("GET /healthz without auth", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("initialize + tools/list exposes all tools", async () => {
    const init = await rpc(base, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(init.status).toBe(200);
    const { readFileSync } = await import("node:fs");
    expect(init.json.result.serverInfo.version).toBe(JSON.parse(readFileSync("package.json", "utf8")).version);
    const list = await rpc(base, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(list.status).toBe(200);
    const names = (list.json.result.tools as any[]).map((t) => t.name);
    expect(names.sort()).toEqual([...TOOL_NAMES].sort());
    expect(list.json.result.tools).toContainEqual(expect.objectContaining({
      name: "get_activities",
      inputSchema: expect.objectContaining({ properties: expect.objectContaining({
        includeRpe: expect.objectContaining({ type: "boolean" }),
      }) }),
    }));
  });

  it("tools/call get_profile works via MCP", async () => {
    await rpc(base, { jsonrpc: "2.0", method: "notifications/initialized" });
    const call = await rpc(base, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "get_profile", arguments: {} },
    });
    expect(call.status).toBe(200);
    expect(call.json.result.structuredContent).toMatchObject({ username: "u", ftp: 251 });
  });

  it("bearer token gates /mcp when configured", async () => {
    const gated = createHttpApp({ ...cfg, authToken: "secret-token" }, fakeDeps());
    await new Promise<void>((r) => gated.listen(0, "127.0.0.1", r));
    const gbase = `http://127.0.0.1:${(gated.address() as AddressInfo).port}`;
    try {
      const noauth = await rpc(gbase, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      expect(noauth.status).toBe(401);
      const auth = await rpc(gbase, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { authorization: "Bearer secret-token" });
      expect(auth.status).toBe(200);
    } finally {
      await new Promise<void>((r) => gated.close(() => r()));
    }
  });
});
