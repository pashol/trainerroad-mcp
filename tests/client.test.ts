import { describe, expect, it, vi } from "vitest";
import { signInTrainerRoad, TrainerRoadApiError, TrainerRoadClient } from "../src/trainerroad/client.js";

const cfg = { username: "someuser", password: "pw" };
const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function makeClient(fetchFn: typeof fetch, signInFn?: (u: string, p: string) => Promise<{ authCookie: string; username: string }>) {
  return new TrainerRoadClient(cfg, {
    fetchFn,
    signInFn: signInFn ?? (async () => ({ authCookie: "cookie-1", username: "someuser" })),
  });
}

describe("signInTrainerRoad (JSON login)", () => {
  it("posts JSON credentials and extracts the auth cookie", async () => {
    const seen: string[] = [];
    const fetchFn = vi.fn(async (url: any, init: any) => {
      const u = String(url);
      seen.push(u);
      if (u.endsWith("/app/api/login/login")) {
        const body = JSON.parse(init.body);
        expect(body).toMatchObject({ username: "someuser" });
        expect(typeof body.password).toBe("string");
        return new Response(JSON.stringify({ Success: true, RedirectUrl: "/app/career/someuser" }), {
          status: 200,
          headers: { "content-type": "application/json", "set-cookie": "SharedTrainerRoadAuth=abc123; Path=/; HttpOnly" },
        });
      }
      if (u.endsWith("/app/api/member-info")) {
        return okJson({ Username: "canonical-user", MemberId: 7 });
      }
      throw new Error(`unexpected ${u}`);
    }) as unknown as typeof fetch;
    const out = await signInTrainerRoad("someuser", "pw", fetchFn);
    expect(out.authCookie).toBe("abc123");
    expect(out.username).toBe("canonical-user");
    expect(out.cookieHeader).toContain("SharedTrainerRoadAuth=abc123");
  });

  it("rejects on Success:false without cookie", async () => {
    const fetchFn = vi.fn(async () => okJson({ Success: false })) as unknown as typeof fetch;
    await expect(signInTrainerRoad("u", "p", fetchFn)).rejects.toThrow(/rejected/);
  });
});

describe("TrainerRoadClient", () => {
  it("sends cookie + camel-case headers after sign-in", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const fetchFn = vi.fn(async (url: any, init: any) => {
      seen.push({ url: String(url), headers: new Headers(init.headers) });
      return okJson({ memberId: 42, username: "someuser" });
    }) as unknown as typeof fetch;
    const client = makeClient(fetchFn);
    const member = await client.getMemberInfo();
    expect(member.memberId).toBe(42);
    expect(seen[0].url).toContain("/app/api/member-info");
    expect(seen[0].headers.get("cookie")).toContain("SharedTrainerRoadAuth=cookie-1");
    expect(seen[0].headers.get("trainerroad-jsonformat")).toBe("camel-case");
  });

  it("re-signs-in once and retries a GET on 401", async () => {
    let calls = 0;
    let signIns = 0;
    const fetchFn = vi.fn(async () => {
      calls++;
      return calls === 1 ? okJson({ title: "Unauthorized", status: 401 }, 401) : okJson({ memberId: 42 });
    }) as unknown as typeof fetch;
    const signInFn = async () => ({ authCookie: `c${++signIns}`, username: "someuser" });
    const client = makeClient(fetchFn, signInFn);
    const member = await client.getMemberInfo();
    expect(member.memberId).toBe(42);
    expect(signIns).toBe(2); // initial + refresh
    expect(calls).toBe(2);
  });

  it("never retries a write on 401", async () => {
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls++;
      return okJson({ title: "Unauthorized", status: 401 }, 401);
    }) as unknown as typeof fetch;
    const client = makeClient(fetchFn);
    await expect(client.requestJson("POST", "/app/api/calendar/plannedactivities/workout", { body: { x: 1 } })).rejects.toBeInstanceOf(TrainerRoadApiError);
    expect(calls).toBe(1);
  });

  it("retries the read-only POST /app/api/workouts search once on 401", async () => {
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls++;
      return calls === 1 ? okJson({ title: "Unauthorized" }, 401) : okJson({ workouts: [], predicate: { totalCount: 0 } });
    }) as unknown as typeof fetch;
    const client = makeClient(fetchFn);
    const out = await client.requestJson<any>("POST", "/app/api/workouts", { body: { pageNumber: 0 } });
    expect(out.workouts).toEqual([]);
    expect(calls).toBe(2);
  });

  it("maps ProblemDetails to a typed error", async () => {
    const fetchFn = vi.fn(async () => okJson({ title: "Bad Request", detail: "nope", status: 400 }, 400)) as unknown as typeof fetch;
    const client = makeClient(fetchFn);
    await expect(client.getMemberInfo()).rejects.toMatchObject({ status: 400, title: "Bad Request" });
  });

  it("requestBytes returns raw bytes, applies header overrides, and can delete a default header", async () => {
    const seen: Headers[] = [];
    const fetchFn = vi.fn(async (_url: any, init: any) => {
      seen.push(new Headers(init.headers));
      return new Response(new Uint8Array([0x54, 0x52, 0x41, 0x44, 1, 2, 3]), {
        status: 200,
        headers: { "content-type": "application/vnd.trainerroad.activity-details+bin" },
      });
    }) as unknown as typeof fetch;
    const client = makeClient(fetchFn);
    const bytes = await client.requestBytes("GET", "/app/api/activities/42", {
      headers: {
        accept: "application/vnd.trainerroad.activity-details+bin;v=2",
        "trainerroad-jsonformat": null,
      },
    });
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect([...bytes]).toEqual([0x54, 0x52, 0x41, 0x44, 1, 2, 3]);
    expect(seen[0].get("accept")).toBe("application/vnd.trainerroad.activity-details+bin;v=2");
    expect(seen[0].get("trainerroad-jsonformat")).toBeNull();
  });

  it("requestBytes re-signs-in and retries a GET on 401", async () => {
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls++;
      return calls === 1
        ? okJson({ title: "Unauthorized" }, 401)
        : new Response(new Uint8Array([9, 8]), { status: 200, headers: { "content-type": "application/octet-stream" } });
    }) as unknown as typeof fetch;
    const client = makeClient(fetchFn);
    const bytes = await client.requestBytes("GET", "/app/api/activities/42");
    expect([...bytes]).toEqual([9, 8]);
    expect(calls).toBe(2);
  });

  it("does not retry a GET twice on persistent 401", async () => {
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls++;
      return okJson({ title: "Unauthorized" }, 401);
    }) as unknown as typeof fetch;
    const client = makeClient(fetchFn);
    await expect(client.getMemberInfo()).rejects.toBeInstanceOf(TrainerRoadApiError);
    expect(calls).toBe(2); // initial attempt + one retry
  });
});
