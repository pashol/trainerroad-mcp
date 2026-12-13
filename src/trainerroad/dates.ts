export interface DateOnly {
  year: number;
  month: number;
  day: number;
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidDateOnlyString(s: string): boolean {
  const m = ISO_RE.exec(s);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function toDateOnly(iso: string): DateOnly {
  if (!isValidDateOnlyString(iso)) throw new Error(`Invalid date "${iso}": expected YYYY-MM-DD`);
  const m = ISO_RE.exec(iso) as RegExpExecArray;
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

export function fromDateOnly(d: DateOnly | null | undefined): string | null {
  if (!d || typeof d !== "object") return null;
  const { year, month, day } = d as DateOnly;
  if (![year, month, day].every((n) => Number.isInteger(n))) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const s = `${year}-${pad(month)}-${pad(day)}`;
  return isValidDateOnlyString(s) ? s : null;
}

/** Accepts {year,month,day} objects or ISO date/datetime strings; returns YYYY-MM-DD or null. */
export function dateValue(v: unknown): string | null {
  if (v && typeof v === "object") return fromDateOnly(v as DateOnly);
  if (typeof v === "string") {
    const s = v.slice(0, 10);
    return isValidDateOnlyString(s) ? s : null;
  }
  return null;
}

export function addDays(iso: string, days: number): string {
  const { year, month, day } = toDateOnly(iso);
  const dt = new Date(Date.UTC(year, month - 1, day + days));
  return fromDateOnly({ year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate() }) as string;
}

export function todayIso(now: Date = new Date(), timezone?: string): string {
  if (!timezone) {
    return fromDateOnly({ year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() }) as string;
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function stripHtml(s: unknown): string {
  if (typeof s !== "string" || s.length === 0) return "";
  return s
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6])>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}
