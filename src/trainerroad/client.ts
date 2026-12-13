import { TrainerRoadClient as DofekTrainerRoadClient } from "@dofek/trainerroad";

export const TRAINERROAD_BASE = "https://www.trainerroad.com";

export type SignInFn = (
  username: string,
  password: string,
  fetchFn?: typeof fetch,
) => Promise<{ authCookie: string; username: string }>;

const defaultSignIn: SignInFn = (u, p, f) => DofekTrainerRoadClient.signIn(u, p, f);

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
  headers?: Record<string, string>;
  refererPath?: string;
}

export interface ClientOptions {
  fetchFn?: typeof fetch;
  signInFn?: SignInFn;
}

export class TrainerRoadClient {
  readonly #usernameCfg: string;
  readonly #passwordCfg: string;
  readonly #fetchFn: typeof fetch;
  readonly #signInFn: SignInFn;
  #authCookie?: string;
  #username?: string;
  #memberId?: number;
  #memberInfo?: MemberInfo;
  #signingIn?: Promise<void>;

  constructor(cfg: { username: string; password: string }, opts: ClientOptions = {}) {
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
    if (this.#memberInfo) return this.#memberInfo;
    const m = await this.requestJson<MemberInfo>("GET", "/app/api/member-info");
    this.#memberInfo = m;
    this.#memberId = m.memberId;
    if (m.username) this.#username = m.username;
    return m;
  }

  async #ensureSession(force = false): Promise<void> {
    if (!force && this.#authCookie) return;
    if (this.#signingIn && !force) return this.#signingIn;
    const p = (async () => {
      const { authCookie, username } = await this.#signInFn(this.#usernameCfg, this.#passwordCfg, this.#fetchFn);
      this.#authCookie = authCookie;
      this.#username = username;
    })();
    this.#signingIn = p;
    try {
      await p;
    } finally {
      if (this.#signingIn === p) this.#signingIn = undefined;
    }
  }

  async requestJson<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    await this.#ensureSession();
    try {
      return await this.#requestOnce<T>(method, path, opts);
    } catch (err) {
      const isAuth = err instanceof TrainerRoadApiError && (err.status === 401 || err.status === 403);
      if (isAuth && method.toUpperCase() === "GET") {
        // Session expired: re-sign-in once and retry reads only. Writes are
        // never retried automatically (they are not idempotent).
        await this.#ensureSession(true);
        this.#memberInfo = undefined;
        return await this.#requestOnce<T>(method, path, opts);
      }
      throw err;
    }
  }

  async #requestOnce<T>(method: string, path: string, opts: RequestOptions): Promise<T> {
    const url = `${TRAINERROAD_BASE}${path}`;
    const refererPath = opts.refererPath ?? (this.#username ? `/app/calendar/${this.#username}` : "/app/calendar");
    const headers: Record<string, string> = {
      Accept: "application/json",
      Cookie: `SharedTrainerRoadAuth=${this.#authCookie}`,
      "trainerroad-jsonformat": "camel-case",
      "tr-cache-control": method.toUpperCase() === "GET" ? "use-cache" : "no-cache",
      referer: `${TRAINERROAD_BASE}${refererPath}`,
      ...(this.#username ? { "x-trainerroad-username": this.#username } : {}),
      ...(opts.headers ?? {}),
    };
    const init: RequestInit = { method: method.toUpperCase(), headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await this.#fetchFn(url, init);
    const text = await res.text();
    if (!res.ok) {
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
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }
}
