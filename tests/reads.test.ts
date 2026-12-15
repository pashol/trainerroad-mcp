import { describe, expect, it, vi } from "vitest";
import { Reads } from "../src/trainerroad/reads.js";
import type { TrainerRoadClient } from "../src/trainerroad/client.js";

function fakeClient(responder: (call: { method: string; path: string; opts?: any }) => any, bytesResponder?: (call: any) => Uint8Array) {
  const calls: { method: string; path: string; opts?: any }[] = [];
  const client = {
    requestJson: vi.fn(async (method: string, path: string, opts?: any) => {
      const call = { method, path, opts };
      calls.push(call);
      return responder(call);
    }),
    requestBytes: vi.fn(async (method: string, path: string, opts?: any) => {
      const call = { method, path, opts };
      calls.push(call);
      return bytesResponder ? bytesResponder(call) : new TextEncoder().encode("{}");
    }),
    getMemberId: vi.fn(async () => 42),
  } as unknown as TrainerRoadClient;
  return { client, calls };
}

function tradBytes(summary: any): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(summary));
  const chart = new ArrayBuffer(32 + 3 * 4);
  const dv = new DataView(chart);
  dv.setUint32(0, 1145262676, true); dv.setUint16(4, 1, true); dv.setUint16(6, 14, true);
  dv.setInt32(8, 3, true); dv.setUint32(12, 32, true); dv.setFloat64(24, 0, true);
  dv.setInt32(32, 100, true); dv.setInt32(36, 200, true); dv.setInt32(40, 300, true);
  const out = new Uint8Array(8 + json.length + 44);
  out.set([0x54, 0x52, 0x41, 0x44], 0);
  new DataView(out.buffer).setUint32(4, json.length, true);
  out.set(json, 8); out.set(new Uint8Array(chart), 8 + json.length);
  return out;
}

describe("Reads", () => {
  it("getTimeline builds path with start/end and defaults missing arrays", async () => {
    const { client, calls } = fakeClient(() => ({ plannedActivities: [{ id: "p1" }] }));
    const r = new Reads(client);
    const tl = await r.getTimeline("2026-12-01", "2027-01-31");
    expect(calls[0].path).toBe("/app/api/react-calendar/42/timeline?start=2026-12-01&end=2027-01-31");
    expect(tl.plannedActivities).toHaveLength(1);
    expect(tl.activities).toEqual([]);
    expect(tl.rlGlStatuses).toEqual([]);
    expect(tl.pendingAiFtpChange).toBeNull();
  });

  it("getTimeline without params hits bare timeline path", async () => {
    const { client, calls } = fakeClient(() => ({}));
    await new Reads(client).getTimeline();
    expect(calls[0].path).toBe("/app/api/react-calendar/42/timeline");
  });

  it("getPlannedByIds sends ids header and chunks at 100", async () => {
    const { client, calls } = fakeClient(() => []);
    const ids = Array.from({ length: 101 }, (_, i) => `id-${i}`);
    await new Reads(client).getPlannedByIds(ids);
    expect(calls).toHaveLength(2);
    expect(calls[0].opts.headers.ids.split(",")).toHaveLength(100);
    expect(calls[1].opts.headers.ids).toBe("id-100");
    expect(calls[0].path).toBe("/app/api/react-calendar/42/planned-activities");
  });

  it("getPlannedByIds with no ids makes no requests", async () => {
    const { client, calls } = fakeClient(() => []);
    expect(await new Reads(client).getPlannedByIds([])).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("getActivityDetails requests bin v2 and decodes summary+points", async () => {
    const { client, calls } = fakeClient(() => ({}), () => tradBytes({ id: 448, name: "Collins -1", duration: 3, normalizedPower: 140, ftp: 230, workoutId: 388027, intervals: [{ id: 1, title: "E1", startTick: 0, endTick: 3, isCustom: false }] }));
    const r = new Reads(client);
    const out = await r.getActivityDetails(448);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].path).toBe("/app/api/activities/448");
    expect(calls[0].opts.headers.accept).toContain("activity-details+bin;v=2");
    expect(calls[0].opts.headers["trainerroad-jsonformat"]).toBe("camel-case");
    expect(out.summary).toMatchObject({ id: 448, name: "Collins -1", normalizedPower: 140, ftp: 230 });
    expect(out.points.map((p: any) => p.watts)).toEqual([100, 200, 300]);
  });

  it("getCareer/getLevels/getAllPlans use memberId paths", async () => {
    const { client, calls } = fakeClient(() => ({}));
    const r = new Reads(client);
    await r.getCareer();
    await r.getLevels();
    await r.getAllPlans();
    await r.getFfProgress();
    expect(calls.map((c) => c.path)).toEqual([
      "/app/api/career/42/new",
      "/app/api/career/42/levels",
      "/app/api/plan-builder/42/all-user-plans",
      "/app/api/calendar/42/ff-progress",
    ]);
  });
});
