import { describe, expect, it } from "vitest";
import { addDays, fromDateOnly, stripHtml, toDateOnly, todayIso } from "../src/trainerroad/dates.js";

describe("dates", () => {
  it("round-trips YYYY-MM-DD <-> {year,month,day}", () => {
    expect(toDateOnly("2027-06-14")).toEqual({ year: 2027, month: 6, day: 14 });
    expect(fromDateOnly({ year: 2027, month: 6, day: 14 })).toBe("2027-06-14");
    expect(fromDateOnly(toDateOnly("2024-02-29"))).toBe("2024-02-29");
  });
  it("rejects invalid dates", () => {
    expect(() => toDateOnly("2027-13-01")).toThrow();
    expect(() => toDateOnly("2027-02-30")).toThrow();
    expect(() => toDateOnly("14.06.2027")).toThrow();
    expect(() => toDateOnly("")).toThrow();
  });
  it("adds days across month/year boundaries without TZ shift", () => {
    expect(addDays("2027-06-14", 1)).toBe("2027-06-15");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2027-03-01", -1)).toBe("2027-02-28");
  });
  it("fromDateOnly rejects impossible dates", () => {
    expect(fromDateOnly({ year: 2027, month: 13, day: 1 })).toBeNull();
    expect(fromDateOnly({ year: 2027, month: 2, day: 30 })).toBeNull();
  });
  it("fromDateOnly tolerates null/undefined", () => {
    expect(fromDateOnly(null)).toBeNull();
    expect(fromDateOnly(undefined)).toBeNull();
  });
  it("todayIso uses the given timezone", () => {
    expect(todayIso(new Date("2027-06-14T23:30:00Z"), "Pacific/Auckland")).toBe("2027-06-15");
  });
});

describe("stripHtml", () => {
  it("strips tags and entities", () => {
    expect(stripHtml("<p>Easy &amp; steady<br>ride</p>")).toBe("Easy & steady ride");
    expect(stripHtml("")).toBe("");
    expect(stripHtml(null)).toBe("");
  });
});
