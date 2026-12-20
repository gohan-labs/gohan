import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { projectRoot } from "./env";
import { localDay, localTime, redactPersonal, type Trace, type TraceSource } from "./traces";
import { redactText } from "./redaction";

// M4.2 A2 — APPLE CALENDAR as a trace source (PLAN_M4_2.md §3.1b). EventKit via a tiny
// background app (tools/calendar-day), launched with `open` so the macOS Calendar permission
// belongs to that app — identical from Terminal and from launchd. Off until the author links
// it (consent record "cal:apple"); a missing permission is an ERROR, never a quiet day.

const run = promisify(execFile);
export const CALENDAR_CONSENT_ID = "cal:apple";

export interface CalEvent {
  id: string;
  calendar: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  notes?: string; // only with --notes, only for events the author organised (helper-enforced)
}
export interface HelperResult {
  ok: boolean;
  status: string; // fullAccess | denied | notDetermined | restricted | writeOnly
  events?: CalEvent[];
  error?: string;
}
/** Runs the helper with args; injectable for tests. */
export type HelperRunner = (args: string[]) => Promise<HelperResult>;

/** Is the installed helper older than its source? (shown by `nightly --calendar-status`) */
export async function helperOutdated(dataDir: string): Promise<boolean> {
  const src = path.join(projectRoot(), "tools", "calendar-day");
  const hash = createHash("sha1").update(await fs.readFile(path.join(src, "main.swift"))).update(await fs.readFile(path.join(src, "Info.plist"))).digest("hex");
  return (await fs.readFile(path.join(appPath(dataDir), "Contents", "Resources", "source.sha1"), "utf8").catch(() => "")) !== hash;
}

export function appPath(dataDir: string) {
  return path.join(dataDir, "bin", "CalendarDay.app");
}

/** Build the app when it's missing — or, with `rebuild`, when its source changed. Every rebuild
 * changes the ad-hoc signature and macOS may ask for the permission again, so ONLY the author's
 * interactive `--link-calendar` rebuilds; unattended runs keep using the installed helper
 * (an older helper simply ignores flags it doesn't know, e.g. --notes). */
export async function ensureBuilt(dataDir: string, opts: { rebuild?: boolean } = {}): Promise<string> {
  const src = path.join(projectRoot(), "tools", "calendar-day");
  const hash = createHash("sha1")
    .update(await fs.readFile(path.join(src, "main.swift")))
    .update(await fs.readFile(path.join(src, "Info.plist")))
    .digest("hex");
  const app = appPath(dataDir);
  const stamp = path.join(app, "Contents", "Resources", "source.sha1");
  if (existsSync(stamp) && (!opts.rebuild || (await fs.readFile(stamp, "utf8")) === hash)) return app;
  await fs.rm(app, { recursive: true, force: true });
  await fs.mkdir(path.join(app, "Contents", "MacOS"), { recursive: true });
  await fs.mkdir(path.dirname(stamp), { recursive: true });
  await run("swiftc", ["-O", "-o", path.join(app, "Contents", "MacOS", "calendar-day"), path.join(src, "main.swift")], { timeout: 300_000 });
  await fs.copyFile(path.join(src, "Info.plist"), path.join(app, "Contents", "Info.plist"));
  await run("codesign", ["--force", "--sign", "-", app]);
  await fs.writeFile(stamp, hash);
  return app;
}

/** Launch through LaunchServices (`open`) and read the JSON the app writes. */
export function openRunner(app: string, timeoutMs = 120_000): HelperRunner {
  return async (args) => {
    const out = path.join(os.tmpdir(), `calday-${process.pid}-${randomBytes(4).toString("hex")}.json`);
    try {
      // no `-W`: under launchd `open -W` fails when the helper exits before open starts waiting
      // ("kevent() failed: No such process", seen 2026-10-30) — wait for the helper's JSON instead
      await run("open", ["-n", "-g", "-a", app, "--args", ...args, "--out", out], { timeout: timeoutMs });
      const end = Date.now() + timeoutMs;
      for (;;) {
        try { return JSON.parse(await fs.readFile(out, "utf8")) as HelperResult; } catch { /* not written (completely) yet */ }
        if (Date.now() > end) throw new Error("timed out waiting for the calendar helper");
        await new Promise((r) => setTimeout(r, 200));
      }
    } catch (e: any) {
      return { ok: false, status: "unknown", error: `calendar helper: ${String(e.stderr || e.message).trim().slice(0, 200)}` };
    } finally {
      await fs.rm(out, { force: true });
    }
  };
}

const clean = (s: string) => redactText(s.replace(/\s+/g, " ").trim()).redacted.slice(0, 200);

/** P-C (PLAN_CALENDAR review #1): events Jarvis created itself — their notes never flow back into the nightly. */
export type OwnEventCheck = (e: CalEvent) => boolean;
export function ledgerMatcher(ledger: { start: string; title: string }[]): OwnEventCheck {
  const keys = new Set(ledger.map((l) => `${Date.parse(l.start) || l.start}|${l.title.trim()}`));
  return (e) => keys.has(`${Date.parse(e.start) || e.start}|${e.title.trim()}`);
}
export function calendarSource(runner: HelperRunner, exclude: string[] = [], opts: { notes?: boolean; isJarvisEvent?: OwnEventCheck } = {}): TraceSource {
  const skip = new Set(exclude.map((c) => c.trim().toLowerCase()));
  return {
    name: "calendar",
    async collect(day) {
      const r = await runner(["--day", day, ...(opts.notes ? ["--notes"] : [])]);
      if (!r.ok) return { traces: [], truncated: 0, errors: [r.error ? `${r.error} (${r.status})` : `calendar access: ${r.status}`] };
      const traces: Trace[] = [];
      // a merged runner: one side failed (e.g. the 7-day Google relink), the other answered → a warning, not a failed night
      const warnings = r.error ? [r.error] : [];
      for (const e of r.events ?? []) {
        if (skip.has(e.calendar.trim().toLowerCase())) continue;
        if (!e.allDay && localDay(e.start) !== day && localDay(e.end) !== day) continue;
        const when = e.allDay ? "all day" : `${localTime(e.start)}–${localTime(e.end)}`;
        traces.push({
          id: `cal:${createHash("sha1").update(`${e.id}|${e.start}`).digest("hex").slice(0, 12)}`,
          source: "calendar",
          at: e.allDay ? `${day}T00:00:00` : new Date(e.start).toISOString(),
          text: `${when} ${clean(e.title) || "(untitled)"} (${clean(e.calendar)})`,
          untrusted: true, // invites can carry arbitrary text from other people
          // notes stay in meta: rendered only inside <traces>, never in the deterministic calendar line
          meta: { allDay: e.allDay, ...(opts.notes && e.notes && !opts.isJarvisEvent?.(e) ? { notes: redactPersonal(clean(e.notes)).slice(0, 600) } : {}) },
        });
      }
      return { traces, truncated: 0, errors: [], warnings };
    },
  };
}

/** Google Calendar read directly (the author's Google account may not be in the Mac Calendar app) merged with
 * Apple Calendar; an event in both (Google added to Mac Calendar later) counts once — same start instant +
 * title. Either side may fail; only both failing is a failure. */
export function mergeRunners(primary: HelperRunner, secondary: HelperRunner): HelperRunner {
  return async (args) => {
    const [a, b] = await Promise.all([primary(args), secondary(args)]);
    if (!a.ok && !b.ok) return { ok: false, status: a.status, error: [a.error, b.error].filter(Boolean).join("; ") };
    const seen = new Set((a.events ?? []).map((e) => `${Date.parse(e.start) || e.start}|${e.title.trim()}`));
    const events = [...(a.events ?? []), ...(b.events ?? []).filter((e) => !seen.has(`${Date.parse(e.start) || e.start}|${e.title.trim()}`))];
    const err = !a.ok ? a.error : !b.ok ? b.error : undefined;
    return { ok: true, status: a.ok ? a.status : b.status, events, ...(err ? { error: err } : {}) };
  };
}
