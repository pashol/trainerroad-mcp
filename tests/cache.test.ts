import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ReadCache, withCacheMode } from "../src/trainerroad/cache.js";
import { TrainerRoadClient } from "../src/trainerroad/client.js";
import { Reads } from "../src/trainerroad/reads.js";
import { allToolDefs, createDeps } from "../src/server.js";

const dirs: string[] = [];
const caches: ReadCache[] = [];
function open(user = "a", dir = mkdtempSync(join(tmpdir(), "tr-cache-")), max = 100000) {
  dirs.push(dir);
  const cache = new ReadCache(dir, user, max);
  caches.push(cache);
  return cache;
}
afterEach(() => {
  for (const c of caches.splice(0)) c.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

it("exposes refresh on reads only; clearing requires a matching preview", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr-management-"));
  dirs.push(dir);
  const deps = createDeps({ trUsername: "a", trPassword: "p", host: "localhost", port: 3000, logLevel: "info", cacheDir: dir });
  const cache = deps.client.cache!;
  caches.push(cache);
  const tools = Object.fromEntries(allToolDefs(deps).map(t => [t.name, t]));
  expect(tools.get_activities.inputShape.forceRefresh).toBeDefined();
  expect(tools.schedule_workout.inputShape.forceRefresh).toBeUndefined();
  await cache.read("calendar", "x", 5000, async () => 1);
  const preview = await tools.clear_cache.handler({ group: "calendar" }) as { confirmToken: string };
  expect(await tools.get_cache_status.handler({})).toMatchObject({ entries: 1 });
  await expect(tools.clear_cache.handler({ group: "library", confirmToken: preview.confirmToken })).rejects.toThrow();
  expect(cache.status().entries).toBe(1);
  const second = await tools.clear_cache.handler({ group: "calendar" }) as { confirmToken: string };
  expect(await tools.clear_cache.handler({ group: "calendar", confirmToken: second.confirmToken })).toMatchObject({ removed: 1 });
  await expect(tools.clear_cache.handler({ group: "calendar", confirmToken: second.confirmToken })).rejects.toThrow();
});

it("retries read rate limits, never replays writes", async () => {
  const fetchFn = vi.fn(async () => new Response("", { status: 429, headers: { "Retry-After": "1" } }));
  const client = new TrainerRoadClient({ username: "a", password: "p" }, {
    signInFn: async () => ({ authCookie: "x", username: "a" }), fetchFn,
  });
  await expect(client.requestJson("POST", "/app/api/calendar/annotations")).rejects.toMatchObject({ status: 429 });
  expect(fetchFn).toHaveBeenCalledTimes(1);
  fetchFn.mockResolvedValueOnce(Response.json({ ok: true }));
  await expect(client.requestJson("GET", "/app/api/test")).resolves.toEqual({ ok: true });
  fetchFn.mockResolvedValueOnce(new Response("", { status: 429 })).mockResolvedValueOnce(Response.json({ ok: true }));
  await expect(client.requestJson("GET", "/app/api/test")).resolves.toEqual({ ok: true });
});

it("requires a successful sign-in even for persisted activity hits", async () => {
  const cache = open();
  await cache.read("activities", "9", 5000, async () => ({ summary: { id: 9 } }));
  const client = new TrainerRoadClient({ username: "a", password: "wrong" }, {
    cache, signInFn: async () => { throw Error("rejected"); },
  });
  await expect(new Reads(client).getActivityDetails(9)).rejects.toThrow("rejected");
});

it("preserves successful write results even if invalidation fails", async () => {
  const cache = open();
  vi.spyOn(cache, "clear").mockImplementation(() => { throw Error("disk"); });
  const client = new TrainerRoadClient({ username: "a", password: "p" }, {
    cache, signInFn: async () => ({ authCookie: "x", username: "a" }),
    fetchFn: async () => Response.json({ id: 42 }),
  });
  expect(await client.requestJson("POST", "/app/api/calendar/annotations")).toEqual({ id: 42 });
  expect(cache.status().enabled).toBe(false);
});

it("respects a cooldown extended by another outstanding response", async () => {
  vi.useFakeTimers();
  let calls = 0;
  const client = new TrainerRoadClient({ username: "a", password: "p" }, {
    signInFn: async () => ({ authCookie: "x", username: "a" }),
    fetchFn: async () => {
      const n = ++calls;
      if (n > 2) return Response.json({});
      if (n === 2) await new Promise(resolve => setTimeout(resolve, 100));
      return new Response("", { status: 429, headers: { "Retry-After": String(n) } });
    },
  });
  const done = Promise.all(["a", "b"].map(path => client.requestJson("GET", path)));
  await vi.advanceTimersByTimeAsync(1500);
  expect(calls).toBe(2);
  await vi.advanceTimersByTimeAsync(1000);
  await done;
});

it("survives restart, separates accounts and honors expiry, refresh and selective purge", async () => {
  vi.useFakeTimers();
  const first = open();
  let n = 0;
  const load = async () => ({ n: ++n });
  const get = (c: ReadCache) => c.read("profile", "me", 1000, load);
  expect(await Promise.all([get(first), get(first)])).toEqual([{ n: 1 }, { n: 1 }]);
  caches.pop()!.close();
  const c = open("a", dirs[0]);
  expect(await get(c)).toEqual({ n: 1 });
  expect(await get(open("b", dirs[0]))).toEqual({ n: 2 });
  expect(await withCacheMode("refresh", () => get(c))).toEqual({ n: 3 });
  vi.advanceTimersByTime(1001);
  expect(await get(c)).toEqual({ n: 4 });
  await c.read("library", "x", 5000, load);
  c.clear("profile");
  expect(c.status().entries).toBe(1);
});

it("evicts least recently used payloads and never caches failed loads", async () => {
  const c = open("a", undefined, 55);
  await expect(c.read("plans", "bad", 1000, async () => { throw Error("offline"); })).rejects.toThrow();
  for (const key of ["a", "b", "a", "c"]) await c.read("plans", key, 5000, async () => key);
  expect(c.status().bytes).toBeLessThanOrEqual(55);
  expect(await c.read("plans", "a", 5000, async () => "miss")).toBe("a");
  expect(await c.read("plans", "b", 5000, async () => "miss")).toBe("miss");
});

it("never repopulates the cache with an in-flight read after clearing", async () => {
  const c = open();
  const pending = c.read("calendar", "day", 5000, async () => "old");
  c.clear();
  await pending;
  expect(c.status().entries).toBe(0);
});

it("distinguishes request headers, bypasses previews and invalidates after writes", async () => {
  const cache = open();
  let calls = 0;
  const client = new TrainerRoadClient({ username: "a", password: "p" }, {
    cache, signInFn: async () => ({ authCookie: "x", username: "a" }),
    fetchFn: async () => Response.json({ count: ++calls }),
  });
  const read = (ids: string) => client.requestJson("GET", "/app/api/react-calendar/1/planned-activities", { headers: { ids } });
  await read("a"); await read("a"); await read("b");
  expect(calls).toBe(2);
  await withCacheMode("bypass", () => read("a"));
  await client.requestJson("POST", "/app/api/calendar/annotations");
  await client.requestJson("POST", "/app/api/calendar/annotations");
  expect(await read("a")).toEqual({ count: 6 });
});

it("shares decoded rides and refreshes after the timeline reports an edit", async () => {
  const cache = open();
  let updated = "one", rides = 0;
  const client = new TrainerRoadClient({ username: "a", password: "p" }, {
    cache, signInFn: async () => ({ authCookie: "x", username: "a" }),
    fetchFn: async url => String(url).endsWith("member-info") ? Response.json({ memberId: 1 })
      : String(url).includes("timeline") ? Response.json({ activities: [{ id: 9, updated }] })
      : Response.json({ id: 9, notes: String(++rides), dataPoints: [{ watts: 100 }] }),
  });
  const reads = new Reads(client);
  await reads.getTimeline();
  await reads.getActivityDetails(9);
  expect((await reads.getActivityDetails(9)).points[0].watts).toBe(100);
  expect(rides).toBe(1);
  await withCacheMode("refresh", () => reads.getTimeline());
  await reads.getActivityDetails(9);
  expect(rides).toBe(1);
  updated = "two";
  await withCacheMode("refresh", () => reads.getTimeline());
  expect((await reads.getActivityDetails(9)).summary.notes).toBe("2");
});

it("does not persist tokens, passwords or signed links in nested payloads", async () => {
  const c = open();
  await c.read("library", "row", 5000, async () => ({
    name: "workout", nested: { accessToken: "private", password: "private", url: "private", cookie: "private" },
  }));
  expect(await c.read("library", "row", 5000, async () => null)).toEqual({ name: "workout", nested: {} });
});
