#!/usr/bin/env node
// Live smoke test against the real TrainerRoad account.
// Usage: cp .env.example .env (fill TRAINERROAD_*), npm run build,
//   SMOKE_CONFIRM=1 SCRATCH_DATE=2027-06-14 npm run smoke
// Refuses to run without SMOKE_CONFIRM=1. The write cycle only runs on
// SCRATCH_DATE strictly after the current plan end, and deletes everything
// it creates. Reads run whenever credentials are present.
import { existsSync, readFileSync } from "node:fs";

function loadDotEnv(path = ".env") {
  const env = { ...process.env };
  if (existsSync(path)) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m && !line.trim().startsWith("#")) env[m[1]] = m[2].trim();
    }
  }
  return env;
}

const env = loadDotEnv();
if (env.SMOKE_CONFIRM !== "1") {
  console.error("Refusing to run live smoke without SMOKE_CONFIRM=1");
  process.exit(2);
}
if (!env.TRAINERROAD_USERNAME || !env.TRAINERROAD_PASSWORD) {
  console.error("Set TRAINERROAD_USERNAME and TRAINERROAD_PASSWORD in .env (see .env.example)");
  process.exit(2);
}

const { loadConfig } = await import("../dist/config.js");
const { TrainerRoadClient } = await import("../dist/trainerroad/client.js");
const { Reads } = await import("../dist/trainerroad/reads.js");
const { Library } = await import("../dist/trainerroad/library.js");
const { Writes } = await import("../dist/trainerroad/writes.js");
const { addDays, todayIso } = await import("../dist/trainerroad/dates.js");

const cfg = loadConfig(env);
const client = new TrainerRoadClient({ username: cfg.trUsername, password: cfg.trPassword });
const reads = new Reads(client);
const library = new Library(client, reads);
const writes = new Writes(client, reads, library);
const tz = cfg.timezone || undefined;
const today = todayIso(new Date(), tz);
const fail = (msg, e) => { console.error(`FAIL ${msg}: ${e?.message ?? e}`); process.exitCode = 1; };
const pass = (msg, extra = "") => console.log(`PASS ${msg} ${extra}`);

// --- Reads ---
let member, career, plans, search;
try { member = await client.getMemberInfo(); pass("sign-in + member-info", `user=${member.username}`); } catch (e) { fail("sign-in", e); process.exit(1); }
try { career = await reads.getCareer(); pass("career", `ftp=${career.ftp} weightKg=${career.weightKg}`); } catch (e) { fail("career", e); }
try {
  const tl = await reads.getTimeline(addDays(today, -7), addDays(today, 30));
  pass("timeline", `planned=${tl.plannedActivities.length} activities=${tl.activities.length} events=${tl.events.length} annotations=${tl.annotations.length}`);
} catch (e) { fail("timeline", e); }
try { const lv = await reads.getLevels(); pass("career levels", `zones=${Object.keys(lv.Levels ?? lv.levels ?? {}).join(",")}`); } catch (e) { fail("levels", e); }
try { plans = await reads.getAllPlans(); pass("plans", plans.map((p) => p.name).join(", ")); } catch (e) { fail("plans", e); }
try { search = await library.searchWorkouts({ zones: ["Endurance"], minMinutes: 60, maxMinutes: 60, limit: 3 }); pass("search endurance/60min", `total=${search.totalCount} first=${search.workouts[0]?.name}`); } catch (e) { fail("search", e); }
try {
  const ff = await reads.getFfProgress();
  pass("adaptations ff-progress", `pending=${ff.pending} failed=${ff.failed}`);
} catch (e) { fail("ff-progress", e); }

// --- Write cycle on a scratch date after the current plan end ---
const planEnd = (plans ?? []).map((p) => String(p.end ?? "").slice(0, 10)).sort().at(-1);
const scratch = env.SCRATCH_DATE;
if (!scratch) {
  console.log("SKIP write cycle: set SCRATCH_DATE=YYYY-MM-DD (after plan end) to run it");
} else if (planEnd && scratch <= planEnd) {
  console.log(`SKIP write cycle: SCRATCH_DATE ${scratch} is not after current plan end ${planEnd}`);
} else if (!search?.workouts?.length) {
  console.log("SKIP write cycle: no search result to schedule");
} else {
  const workoutId = search.workouts[0].workoutId;
  const altId = search.workouts.find((w) => w.workoutId !== workoutId)?.workoutId;
  let plannedId = null;
  try {
    const r = await writes.scheduleWorkout({ workoutId, date: scratch });
    plannedId = r.plannedActivity?.id;
    pass("schedule_workout", `plannedId=${plannedId}`);
    if (!plannedId) throw new Error("no plannedActivity id in response");
    await writes.rescheduleWorkout(plannedId, addDays(scratch, 1));
    pass("reschedule_workout -> +1d");
    if (altId) { await writes.replaceWorkout(plannedId, altId); pass("replace_workout", `-> ${altId}`); }
    await writes.deletePlanned(plannedId);
    pass("delete_workout");
    try { await reads.getPlannedDetail(plannedId); fail("verify delete", new Error("still readable")); }
    catch { pass("verify delete (404/gone)"); }
    plannedId = null;
  } catch (e) { fail("write cycle", e); if (plannedId) console.log(`NOTE scratch plannedId left behind: ${plannedId} — delete it manually`); }
  try {
    const r = await writes.addAnnotation({ date: scratch, typeId: 1, durationSeconds: 86400, title: "MCP smoke scratch", text: "delete me" });
    const annId = r.annotation?.id;
    pass("add_annotation", `id=${annId}`);
    if (annId) { await writes.deleteAnnotation(annId); pass("delete_annotation"); }
  } catch (e) { fail("annotation cycle", e); }
  try {
    const r = await writes.addEvent({ name: "MCP smoke scratch event", date: scratch, discipline: 16, racePriority: 1, durationMinutes: 60, tss: 50, intensity: null });
    const evId = r.id;
    pass("add_event", `id=${evId}`);
    if (evId) { await writes.deletePlanned(evId); pass("delete_event (via planned id)"); }
  } catch (e) { fail("event cycle", e); }
}
console.log(process.exitCode ? "SMOKE FAILED" : "SMOKE OK");
