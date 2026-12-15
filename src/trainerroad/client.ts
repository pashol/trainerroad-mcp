import { policy, type ReadCache } from "./cache.js";

export const TRAINERROAD_BASE = "https://www.trainerroad.com";
export const AUTH_COOKIE = "SharedTrainerRoadAuth";

export type SignInFn = (
  username: string,
  password: string,
  fetchFn?: typeof fetch,
) => Promise<{ authCookie: string; username: string; cookieHeader?: string }>;

type Jar = Map<string, string>;
function applySetCookies(jar: Jar, res: Response): void {
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const first = c.split(";")[0] ?? "";
    const i = first.indexOf("=");
    if (i <= 0) continue;
    jar.set(first.slice(0, i).trim(), first.slice(i + 1).trim());
  }
}
const cookieHeaderOf = (jar: Jar) => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");

/**
 * Current TrainerRoad login (live-validated 2026-12-13): JSON POST to
 * /app/api/login/login sets the SharedTrainerRoadAuth cookie. The legacy
 * HTML form flow (@dofek/trainerroad) is obsolete — the login page no longer
 * contains a __RequestVerificationToken and POST /app/login returns 405.
 * The legacy form remains as fallback if the JSON endpoint disappears.
 */
export async function signInTrainerRoad(
  username: string,
  password: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<{ authCookie: string; username: string; cookieHeader: string }> {
  const jar: Jar = new Map();
  const returnPath = `/app/career/${encodeURIComponent(username)}`;
  let handled = false;

  // 1) JSON login
  const loginRes = await fetchFn(`${TRAINERROAD_BASE}/app/api/login/login`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      origin: TRAINERROAD_BASE,
      referer: `${TRAINERROAD_BASE}/app/login`,
    },
    body: JSON.stringify({ username, password, returnUrl: returnPath }),
  });
  applySetCookies(jar, loginRes);
  const loginText = await loginRes.text();
  if (loginRes.status !== 404 && loginRes.status !== 405) {
    let payload: Record<string, unknown> | null = null;
    try {
      payload = JSON.parse(loginText) as Record<string, unknown>;
    } catch {
      payload = null;
    }
    if (payload && typeof payload === "object") {
      const success = payload.Success ?? payload.success;
      if (success === false && !jar.has(AUTH_COOKIE)) {
        throw new Error("TrainerRoad login failed: rejected username or password");
      }
      if (success === true || jar.has(AUTH_COOKIE)) handled = true;
    }
  }

  // 2) Legacy form fallback
  if (!handled) {
    const pageRes = await fetchFn(`${TRAINERROAD_BASE}/app/login?ReturnUrl=${encodeURIComponent(returnPath)}`, {
      redirect: "manual",
      headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
    });
    applySetCookies(jar, pageRes);
    const html = await pageRes.text();
    const token =
      html.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/i)?.[1] ??
      html.match(/value="([^"]+)"[^>]*name="__RequestVerificationToken"/i)?.[1];
    if (!token) {
      throw new Error(
        "TrainerRoad login failed: JSON login API did not answer and login page has no __RequestVerificationToken form (flow changed again)",
      );
    }
    const returnUrl = html.match(/name="ReturnUrl"[^>]*value="([^"]+)"/i)?.[1] ?? returnPath;
    const formRes = await fetchFn(`${TRAINERROAD_BASE}/app/login`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: TRAINERROAD_BASE,
        referer: `${TRAINERROAD_BASE}/app/login?ReturnUrl=${encodeURIComponent(returnPath)}`,
        ...(jar.size ? { cookie: cookieHeaderOf(jar) } : {}),
      },
      body: new URLSearchParams({ Username: username, Password: password, ReturnUrl: returnUrl, __RequestVerificationToken: token }).toString(),
    });
    applySetCookies(jar, formRes);
    await formRes.text().catch(() => "");
  }

  const authCookie = jar.get(AUTH_COOKIE);
  if (!authCookie) throw new Error("TrainerRoad login failed — no auth cookie returned");

  // Canonical username from member-info (best effort).
  let canonical = username;
  try {
    const mRes = await fetchFn(`${TRAINERROAD_BASE}/app/api/member-info`, {
      headers: { cookie: cookieHeaderOf(jar), accept: "application/json", "trainerroad-jsonformat": "camel-case" },
    });
    if (mRes.ok) {
      const m = (await mRes.json()) as Record<string, unknown>;
      const u = (m.username ?? m.Username) as string | undefined;
      if (typeof u === "string" && u) canonical = u;
    }
  } catch {
    /* keep configured username */
  }
  return { authCookie, username: canonical, cookieHeader: cookieHeaderOf(jar) };
}

const defaultSignIn: SignInFn = (u, p, f) => signInTrainerRoad(u, p, f);

export class TrainerRoadApiError extends Error {
  readonly status: number;
  readonly title?: string;
  readonly detail?: string;
  readonly path?: string;
  constructor(status: number, message: string, extra: { title?: string; detail?: string; path?: string } = {}) {
    super(message);
    this.name = "TrainerRoadApiError";
    this.status = status;
    this.title = extra.title;
    this.detail = extra.detail;
    this.path = extra.path;
  }
}

export interface MemberInfo {
  memberId: number;
  username: string;
  firstName?: string;
  ftp?: number;
  weightKg?: number;
  units?: number;
  tzdbIdentifier?: string;
  locale?: string;
  [key: string]: unknown;
}

export interface RequestOptions {
  body?: unknown;
  /** Header overrides; a `null` value deletes the default header (e.g. trainerroad-jsonformat). */
  headers?: Record<string, string | null>;
  refererPath?: string;
}

export interface ClientOptions {
  cache?: ReadCache;
  fetchFn?: typeof fetch;
  signInFn?: SignInFn;
}

export class TrainerRoadClient {
  readonly cache?: ReadCache;
  #active = 0;
  #waiting: Array<() => void> = [];
  #retryAt = 0;
  readonly #usernameCfg: string;
  readonly #passwordCfg: string;
  readonly #fetchFn: typeof fetch;
  readonly #signInFn: SignInFn;
  #authCookie?: string;
  #cookieHeader?: string;
  #username?: string;
  #memberId?: number;
  #memberInfo?: MemberInfo;
  #signingIn?: Promise<void>;

  constructor(cfg: { username: string; password: string }, opts: ClientOptions = {}) {
    this.cache = opts.cache;
    this.#usernameCfg = cfg.username;
    this.#passwordCfg = cfg.password;
    this.#fetchFn = opts.fetchFn ?? globalThis.fetch;
    this.#signInFn = opts.signInFn ?? defaultSignIn;
  }

  get username(): string | undefined {
    return this.#username;
  }

  async getMemberId(): Promise<number> {
    if (this.#memberId !== undefined) return this.#memberId;
    const m = await this.getMemberInfo();
    return m.memberId;
  }

  async getMemberInfo(): Promise<MemberInfo> {
    if (!this.cache && this.#memberInfo) return this.#memberInfo;
    const raw = await this.requestJson<Record<string, unknown>>("GET", "/app/api/member-info");
    const m: MemberInfo = {
      ...(raw as MemberInfo),
      memberId: (raw.memberId as number) ?? (raw.MemberId as number),
      username: (raw.username as string) ?? (raw.Username as string),
      firstName: ((raw.firstName ?? raw.FirstName) as string) ?? undefined,
      ftp: (raw.ftp as number) ?? (raw.Ftp as number) ?? undefined,
      weightKg: (raw.weightKg as number) ?? (raw.WeightKg as number) ?? undefined,
      units: (raw.units as number) ?? (raw.Units as number) ?? undefined,
      tzdbIdentifier: ((raw.tzdbIdentifier ?? raw.TzdbIdentifier) as string) ?? undefined,
      locale: (raw.locale as string) ?? (raw.Locale as string) ?? undefined,
    };
    this.#memberInfo = m;
    this.#memberId = m.memberId;
    if (m.username) this.#username = m.username;
    return m;
  }

  async #ensureSession(force = false): Promise<void> {
    if (!force && this.#authCookie) return;
    if (this.#signingIn && !force) return this.#signingIn;
    const p = (async () => {
      if (force) this.#authCookie = undefined;
      const { authCookie, username, cookieHeader } = await this.#signInFn(this.#usernameCfg, this.#passwordCfg, this.#fetchFn);
      this.#authCookie = authCookie;
      this.#cookieHeader = cookieHeader;
      this.#username = username;
    })();
    this.#signingIn = p;
    try {
      await p;
    } finally {
      if (this.#signingIn === p) this.#signingIn = undefined;
    }
  }

  async authenticatedCache() {
    if (this.cache) await this.#ensureSession();
    return this.cache;
  }

  async requestJson<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const read = method.toUpperCase() === "GET" ||
      (method.toUpperCase() === "POST" && path.split("?")[0] === "/app/api/workouts");
    if (!read) {
      try { return await this.#json<T>(method, path, opts); }
      finally {
        // The server may have applied a write even if the response was lost.
        try { this.cache?.clear(); }
        catch { this.cache?.disable(); }
        this.#memberInfo = undefined;
      }
    }
    const load = () => this.#limited(() => this.#json<T>(method, path, opts));
    const cache = await this.authenticatedCache();
    if (!cache) return load();
    const [group, ttl] = policy(path);
    return cache.read(group, JSON.stringify([method, path, opts.headers, opts.body]), ttl, async () => {
      const value = await load();
      if (path.split("?")[0].endsWith("/timeline")) {
        const rows = (value as { activities?: Record<string, unknown>[] })?.activities;
        if (Array.isArray(rows)) this.cache?.observeActivities(rows);
      }
      return value;
    });
  }

  async #limited<T>(load: () => Promise<T>): Promise<T> {
    if (this.#active >= 3) await new Promise<void>(resolve => this.#waiting.push(resolve));
    else this.#active++;
    try {
      for (let attempt = 0; ; attempt++) {
        while (this.#retryAt > Date.now()) {
          const wait = this.#retryAt - Date.now();
          if (wait > 30_000) throw new TrainerRoadApiError(429, "TrainerRoad rate limit; retry later");
          await new Promise(resolve => setTimeout(resolve, wait));
        }
        try { return await load(); }
        catch (error) {
          if (!(error instanceof TrainerRoadApiError) || error.status !== 429 || attempt >= 2) throw error;
          this.#retryAt = Math.max(this.#retryAt, Date.now() + 1000 * 2 ** attempt);
        }
      }
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active--;
    }
  }

  async #json<T>(method: string, path: string, opts: RequestOptions): Promise<T> {
    await this.#ensureSession();
    try {
      return await this.#requestOnce<T>(method, path, opts);
    } catch (err) {
      const isAuth = err instanceof TrainerRoadApiError && (err.status === 401 || err.status === 403);
      // Read-only requests may re-login + retry once: GETs and the workout
      // library search (POST /app/api/workouts has no side effects).
      // Writes are never retried automatically (they are not idempotent).
      const isReadOnlyRetry =
        method.toUpperCase() === "GET" ||
        (method.toUpperCase() === "POST" && path.split("?")[0] === "/app/api/workouts");
      if (isAuth && isReadOnlyRetry) {
        await this.#ensureSession(true);
        this.#memberInfo = undefined;
        return await this.#requestOnce<T>(method, path, opts);
      }
      throw err;
    }
  }

  /** Raw-byte GET (or other read) for binary payloads such as activity-details+bin. Same once-only 401 retry as requestJson. */
  async requestBytes(method: string, path: string, opts: RequestOptions = {}): Promise<Uint8Array> {
    if (method.toUpperCase() === "GET") return this.#limited(() => this.#bytes(method, path, opts));
    return this.#bytes(method, path, opts);
  }

  async #bytes(method: string, path: string, opts: RequestOptions): Promise<Uint8Array> {
    await this.#ensureSession();
    try {
      return await this.#requestOnce(method, path, opts, true) as Uint8Array;
    } catch (err) {
      const isAuth = err instanceof TrainerRoadApiError && (err.status === 401 || err.status === 403);
      const isReadOnlyRetry = method.toUpperCase() === "GET";
      if (isAuth && isReadOnlyRetry) {
        await this.#ensureSession(true);
        this.#memberInfo = undefined;
        return await this.#requestOnce(method, path, opts, true) as Uint8Array;
      }
      throw err;
    }
  }

  async #requestOnce<T>(method: string, path: string, opts: RequestOptions, asBytes = false): Promise<T> {
    const url = `${TRAINERROAD_BASE}${path}`;
    const refererPath = opts.refererPath ?? (this.#username ? `/app/calendar/${this.#username}` : "/app/calendar");
    const headers: Record<string, string> = {
      Accept: "application/json",
      Cookie: this.#cookieHeader ?? `SharedTrainerRoadAuth=${this.#authCookie}`,
      "trainerroad-jsonformat": "camel-case",
      "tr-cache-control": method.toUpperCase() === "GET" ? "use-cache" : "no-cache",
      referer: `${TRAINERROAD_BASE}${refererPath}`,
      ...(this.#username ? { "x-trainerroad-username": this.#username } : {}),
    };
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === k.toLowerCase()) delete headers[existing];
      }
      if (v !== null) headers[k] = v;
    }
    const init: RequestInit = { method: method.toUpperCase(), headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await this.#fetchFn(url, init);
    if (res.status === 429) {
      const retry = res.headers.get("retry-after");
      if (retry) {
        const until = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        if (Number.isFinite(until)) this.#retryAt = Math.max(this.#retryAt, until);
      }
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let title: string | undefined;
      let detail: string | undefined;
      try {
        const j = JSON.parse(text) as { title?: string; detail?: string };
        title = j.title;
        detail = j.detail;
      } catch {
        /* non-JSON error body */
      }
      throw new TrainerRoadApiError(res.status, `TrainerRoad API error (${res.status}) for ${method.toUpperCase()} ${path}${title ? `: ${title}` : ""}${detail ? ` — ${detail}` : ""}`, { title, detail, path });
    }
    if (asBytes) return new Uint8Array(await res.arrayBuffer()) as T;
    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }
}
