import { describe, expect, it, vi } from "vitest";
import { Reads } from "../src/trainerroad/reads.js";
import type { TrainerRoadClient } from "../src/trainerroad/client.js";

function fakeClient(responder: (call: { method: string; path: string; opts?: any }) => any) {
  const calls: { method: string; path: string; opts?: any }[] = [];
  const client = {
    requestJson: vi.fn(async (method: string, path: string, opts?: any) => {
      const call = { method, path, opts };
      calls.push(call);
      return responder(call);
    }),
    getMemberId: vi.fn(async () => 42),
  } as unknown as TrainerRoadClient;
  return { client, calls };
}

describe("Reads", () => {
  it("getTimeline builds path with start/end and defaults missing arrays", async () => {
    const { client, calls } = fakeClient(() => ({ plannedActivities: [{ id: "p1" }] }));
    const r = new Reads(client);
    const tl = await r.getTimeline("2026-12-01", "2027-01-31");
    expect(calls[0].path).toBe("/app/api/react-calendar/42/timeline?start=2026-12-01&end=2027-01-31");
    expect(tl.plannedActivities).toHaveLength(1);
    expect(tl.activities).toEqual([]);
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
