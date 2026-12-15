import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";
import type { Raw } from "./types.js";

export const groups = ["activities", "calendar", "plans", "profile", "library", "adaptations"] as const;
type Group = typeof groups[number];
const mode = new AsyncLocalStorage<"refresh" | "bypass" | "normal">();
export const withCacheMode = <T>(value: "refresh" | "bypass" | "normal", fn: () => T) => mode.run(value, fn);
export const minute = 60_000;
export const day = 1440 * minute;

export function policy(path: string): [Group, number] {
  if (path.endsWith("/member-info")) return ["profile", 60 * minute];
  if (path.endsWith("/ff-progress")) return ["adaptations", 2 * minute];
  if (path.includes("/plan-builder/")) return ["plans", 15 * minute];
  if (path.includes("/career/") && path.endsWith("/new")) return ["profile", 15 * minute];
  if (path.includes("/workoutdetails/") || path.endsWith("/workout-profiles-by-zone")) return ["library", 30 * day];
  if (path.includes("/workouts")) return ["library", 15 * minute]; // athlete-specific difficulty
  return ["calendar", 5 * minute];
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const privateField = /token|password|cookie|authorization|secret|session|api[_-]?key|url$/i;

export class ReadCache {
  private db: DatabaseSync;
  private owner: string;
  private pending = new Map<string, Promise<unknown>>();
  private revisions = new Map<string, string>();
  private generation = 0;
  private disabled = false;
  private hits = 0;
  private misses = 0;
  private coalesced = 0;
  private sequence: number;

  constructor(dir: string, username: string, private maxBytes: number) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "trainerroad.sqlite");
    this.owner = hash(username);
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS entries(
        key TEXT PRIMARY KEY, owner TEXT, category TEXT, saved INTEGER, expires INTEGER,
        accessed INTEGER, revision TEXT, payload BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS lru ON entries(accessed);
      CREATE INDEX IF NOT EXISTS expiry ON entries(expires);
    `);
    this.sequence = Number(this.db.prepare("SELECT MAX(accessed) AS n FROM entries").get()?.n ?? 0);
    this.trim();
  }

  close() { this.db.close(); }

  disable() {
    this.disabled = true;
    this.generation++;
    this.pending.clear();
    console.error("TrainerRoad read cache disabled after a storage failure");
  }

  private key(group: Group, id: string) { return hash(JSON.stringify([this.owner, group, id])); }

  private trim() {
    this.db.prepare("DELETE FROM entries WHERE expires <= ?").run(Date.now());
    let bytes = Number(this.db.prepare("SELECT SUM(length(payload)) AS n FROM entries").get()?.n ?? 0);
    while (bytes > this.maxBytes) {
      const oldest = this.db.prepare("DELETE FROM entries WHERE key=(SELECT key FROM entries ORDER BY accessed LIMIT 1) RETURNING length(payload) AS n").get();
      if (!oldest) break;
      bytes -= Number(oldest.n);
    }
    this.db.exec("PRAGMA incremental_vacuum(64)");
  }

  status() {
    const row = this.db.prepare(`SELECT count(*) AS entries, coalesce(sum(length(payload)),0) AS bytes,
      max(saved) AS updated FROM entries WHERE owner=? AND expires>?`).get(this.owner, Date.now())!;
    return {
      enabled: !this.disabled, entries: Number(row.entries), bytes: Number(row.bytes), maxBytes: this.maxBytes,
      lastUpdated: row.updated ? new Date(Number(row.updated)).toISOString() : null,
      hits: this.hits, misses: this.misses, coalesced: this.coalesced,
      hitRate: this.hits / Math.max(1, this.hits + this.misses),
    };
  }

  clear(group?: Group) {
    this.generation++;
    this.pending.clear();
    if (!group || group === "activities") this.revisions.clear();
    return Number(this.db.prepare("DELETE FROM entries WHERE owner=? AND (? IS NULL OR category=?)")
      .run(this.owner, group ?? null, group ?? null).changes);
  }

  // Only fresh timelines may invalidate a ride; overlapping cached windows can be older.
  observeActivities(rows: Raw[]) {
    if (this.disabled) return;
    const find = this.db.prepare("SELECT revision,saved FROM entries WHERE key=?");
    for (const row of rows) {
      if (typeof row?.id !== "number" || row.updated == null) continue;
      const key = this.key("activities", String(row.id));
      const revision = JSON.stringify(row.updated);
      this.revisions.set(key, revision);
      if (this.revisions.size > 10000) this.revisions.delete(this.revisions.keys().next().value!);
      const current = find.get(key);
      if (!current && !this.pending.has(key)) continue;
      if (current?.revision === revision) continue;
      const timestamp = typeof row.updated === "string" ? Date.parse(row.updated) : NaN;
      if (current && current.revision === null && timestamp <= Number(current.saved)) {
        this.db.prepare("UPDATE entries SET revision=? WHERE key=?").run(revision, key);
      } else {
        this.db.prepare("DELETE FROM entries WHERE key=?").run(key);
        this.pending.delete(key);
      }
    }
  }

  async read<T>(group: Group, id: string, ttl: number | ((value: T) => number), load: () => Promise<T>, maxAge = Infinity): Promise<T> {
    const requestMode = mode.getStore();
    if (this.disabled || requestMode === "bypass") return load();
    const key = this.key(group, id);
    if (requestMode !== "refresh") {
      const row = this.db.prepare("SELECT payload,saved FROM entries WHERE key=? AND expires>?").get(key, Date.now());
      if (row && Date.now() - Number(row.saved) < maxAge) {
        try {
          const value = JSON.parse(gunzipSync(row.payload as Uint8Array).toString()) as T;
          this.db.prepare("UPDATE entries SET accessed=? WHERE key=?").run(++this.sequence, key);
          this.hits++;
          return value;
        } catch {
          this.db.prepare("DELETE FROM entries WHERE key=?").run(key);
        }
      }
    }
    const existing = this.pending.get(key);
    if (existing) {
      this.coalesced++;
      return existing as Promise<T>;
    }
    this.misses++;
    const generation = this.generation;
    const task = Promise.resolve().then(load).then(value => {
      if (value == null || generation !== this.generation || this.pending.get(key) !== task) return value;
      const now = Date.now();
      const expires = now + (typeof ttl === "number" ? ttl : ttl(value));
      const json = JSON.stringify(value, (name, v) => privateField.test(name) ? undefined : v);
      const payload = gzipSync(json, { level: 1 });
      if (payload.length <= this.maxBytes) {
        this.db.prepare("INSERT OR REPLACE INTO entries VALUES (?,?,?,?,?,?,?,?)")
          .run(key, this.owner, group, now, expires, ++this.sequence, this.revisions.get(key) ?? null, payload);
        this.trim();
      } else {
        this.db.prepare("DELETE FROM entries WHERE key=?").run(key);
      }
      return value;
    });
    this.pending.set(key, task);
    try { return await task; }
    finally { if (this.pending.get(key) === task) this.pending.delete(key); }
  }
}
