import { readlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fromOwnWords } from "./search";

// P-C phase 2 — time and the request body (PLAN_CALENDAR v2 §2.1 + review §7 #2 #5 #6 #8 #9 #10). Pure.
// The model gives WALL-CLOCK time only; the server turns it into an instant in the author's CURRENT zone,
// refuses a time that DST skips, flags an ambiguous one, and builds the exact request the card shows.

/** The zone NOW (re-read each call: V8 caches the zone, and the author travels — review #8). */
export function currentZone(): string {
  try {
    const link = readlinkSync("/etc/localtime"); // …/zoneinfo/Europe/London
    const m = /zoneinfo\/(.+)$/.exec(link);
    if (m && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(m[1]!)) return m[1]!;
  } catch {}
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** Minutes east of UTC for an instant in a zone. */
export function offsetMinutes(instant: number, zone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(instant)).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - Math.floor(instant / 1000) * 1000) / 60000);
}

export type Resolved = { kind: "ok"; instant: number; offset: number } | { kind: "ambiguous"; instant: number; offset: number } | { kind: "gap" };
/** A wall time in a zone → the instant(s) it names. DST gap → none; overlap → the first. */
export function wallToInstant(date: string, hhmm: string, zone: string): Resolved {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const [h, mi] = hhmm.split(":").map(Number) as [number, number];
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const offs = new Set([offsetMinutes(naive - 86400000, zone), offsetMinutes(naive, zone), offsetMinutes(naive + 86400000, zone)]);
  const hits = [...offs].map((o) => naive - o * 60000).filter((inst) => {
    const o = offsetMinutes(inst, zone);
    return inst + o * 60000 === naive;
  }).sort((a, b) => a - b);
  if (!hits.length) return { kind: "gap" };
  const instant = hits[0]!;
  return { kind: hits.length > 1 ? "ambiguous" : "ok", instant, offset: offsetMinutes(instant, zone) };
}

const pad = (n: number) => String(Math.abs(n)).padStart(2, "0");
/** RFC 3339 with the zone's offset at that instant (sent together with `timeZone`). */
export function rfc3339(instant: number, zone: string): string {
  const o = offsetMinutes(instant, zone);
  const local = new Date(instant + o * 60000).toISOString().slice(0, 19);
  return `${local}${o >= 0 ? "+" : "-"}${pad(Math.trunc(o / 60))}:${pad(o % 60)}`;
}
const WD = ["日", "一", "二", "三", "四", "五", "六"];
export function weekdayOf(date: string): number { const [y, m, d] = date.split("-").map(Number) as [number, number, number]; return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); }
const ZONE_ZH: Record<string, string> = { "Europe/London": "伦敦时间", "Asia/Shanghai": "北京时间", "Asia/Hong_Kong": "香港时间", "America/New_York": "纽约时间", "America/Los_Angeles": "洛杉矶时间", "Europe/Paris": "巴黎时间", "Asia/Tokyo": "东京时间", "Asia/Singapore": "新加坡时间" };
/** 「周五 10月31日 14:00–14:30 · 伦敦时间（Europe/London，GMT+0）」 */
export function absoluteLabel(startInst: number, endInst: number, zone: string, allDay = false, date = ""): string {
  const fmt = (i: number) => { const o = offsetMinutes(i, zone); const l = new Date(i + o * 60000); return { d: l.toISOString().slice(0, 10), t: l.toISOString().slice(11, 16), wd: l.getUTCDay() }; };
  if (allDay) { const wd = weekdayOf(date); return `周${WD[wd]} ${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日 全天`; }
  const a = fmt(startInst), b = fmt(endInst);
  const o = offsetMinutes(startInst, zone);
  const gmt = `GMT${o >= 0 ? "+" : "-"}${Math.trunc(Math.abs(o) / 60)}${o % 60 ? ":" + pad(o % 60) : ""}`;
  const day = (x: typeof a) => `周${WD[x.wd]} ${Number(x.d.slice(5, 7))}月${Number(x.d.slice(8, 10))}日`;
  return `${day(a)} ${a.t}–${b.d !== a.d ? day(b) + " " : ""}${b.t} · ${ZONE_ZH[zone] ?? zone}（${zone}，${gmt}）`;
}

// ---- attendees: only what the author said / typed this turn (review #6) ----
/** "alice at example dot com" / "alice艾特example点com" → alice@example.com, on the AUTHOR'S sentence only. */
export function normaliseSpokenEmails(s: string): string {
  return s.normalize("NFKC")
    .replace(/\s*(?:\bat\b|艾特|圈a|圈儿a)\s*/gi, "@")
    .replace(/\s*(?:\bdot\b|点)\s*(?=[a-z0-9])/gi, ".")
    .replace(/(\S+@\S+)/g, (m) => m.replace(/\s+/g, ""))
    .toLowerCase();
}
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
export type Known = Record<string, { email: string; name?: string }>; // email → last confirmed invite
export function resolveAttendees(asked: string[], utterance: string, known: Known): { ok: string[]; refused: string[]; firstTime: string[] } {
  // whole addresses only: a substring match let "bob@x.com" through when the author said "mybob@x.com" (red team)
  const said = new Set(normaliseSpokenEmails(utterance).match(/[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/g) ?? []);
  const saidRaw = utterance.normalize("NFKC").toLowerCase();
  const ok: string[] = [], refused: string[] = [], firstTime: string[] = [];
  for (const raw of asked.slice(0, 10)) {
    const a = String(raw).trim().toLowerCase();
    if (EMAIL.test(a) && said.has(a)) { ok.push(a); if (!known[a]) firstTime.push(a); continue; }
    // a name the author said, matching someone invited before (known list is written only after confirmed invites)
    const byName = Object.values(known).find((k) => k.name && a && saidRaw.includes(k.name.toLowerCase()) && (a === k.name.toLowerCase() || a === k.email));
    if (byName) { ok.push(byName.email); continue; }
    refused.push(String(raw).slice(0, 80));
  }
  return { ok: [...new Set(ok)], refused, firstTime };
}

/** A client-chosen event id (base32hex, 26 chars) — the same request can't create two events (review #2). */
export function newEventId(): string {
  const alpha = "0123456789abcdefghijklmnopqrstuv";
  const b = randomBytes(16);
  let bits = 0, val = 0, out = "";
  for (const byte of b) { val = (val << 8) | byte; bits += 8; while (bits >= 5) { out += alpha[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits) out += alpha[(val << (5 - bits)) & 31];
  return out;
}

export interface CreateInput { title: string; date: string; start: string; end: string; minutes: number; all_day: boolean; attendees: string[]; meet: boolean; description: string }
export interface BuiltRequest {
  method: "POST"; path: string; query: Record<string, string>;
  body: Record<string, unknown>;
}
export interface Built {
  request: BuiltRequest;
  id: string;
  attendees: string[];
  label: string;
  warnings: string[];
  firstTime: string[];
  descriptionDropped: boolean;
  titleFromAuthor: boolean;
  /** for the nightly ledger */ start: string;
}
export class CalendarInputError extends Error {}

const WEEKDAY_IN_TEXT = /(?:周|星期|礼拜)([一二三四五六日天])/g;
/** Build the exact request. Throws CalendarInputError with a sentence the assistant can say. */
export function buildCreate(input: CreateInput, ctx: { zone: string; utterance: string; now: Date; known: Known; id?: string }): Built {
  const title = String(input.title ?? "").replace(/[\r\n\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!title) throw new CalendarInputError("日程需要一个标题");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new CalendarInputError("日期不对");
  const warnings: string[] = [];
  // a weekday the author said must match the date (the model does 下周二 arithmetic — review #9)
  // any weekday said counts: "周一试用，周三安装" is two events (the first-match rule refused the 周三 one — simulated author)
  const said = [...ctx.utterance.matchAll(WEEKDAY_IN_TEXT)].map((m) => (m[1] === "天" ? "日" : m[1]!));
  if (said.length && !said.map((w) => "日一二三四五六".indexOf(w)).includes(weekdayOf(input.date)))
    throw new CalendarInputError(`你说的是周${[...new Set(said)].join("、周")}，但日期 ${input.date} 是周${WD[weekdayOf(input.date)]}——请再说一次是哪天`);
  // 00:00–04:00 and "明天": which tomorrow? (review #9)
  const nowZoneHour = new Date(ctx.now.getTime() + offsetMinutes(ctx.now.getTime(), ctx.zone) * 60000).getUTCHours();
  if (/明天/.test(ctx.utterance) && nowZoneHour < 4) warnings.push(`现在是凌晨，「明天」按 ${input.date}（周${WD[weekdayOf(input.date)]}）算——不对的话请取消`);
  const who = resolveAttendees(Array.isArray(input.attendees) ? input.attendees : [], ctx.utterance, ctx.known);
  if (who.refused.length) throw new CalendarInputError(`没有认出 ${who.refused.join("、")} 的邮箱——第一次邀请请把邮箱打出来（或清楚地说一遍）`);
  const meeting = who.ok.length > 0 || !!input.meet;
  const id = ctx.id ?? newEventId();
  let start: Record<string, string>, end: Record<string, string>, label: string, startIso: string;
  if (input.all_day) {
    const [y, m, d] = input.date.split("-").map(Number) as [number, number, number];
    const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    start = { date: input.date }; end = { date: next }; // exclusive end date
    label = absoluteLabel(0, 0, ctx.zone, true, input.date);
    startIso = input.date;
  } else {
    if (!/^\d{2}:\d{2}$/.test(input.start)) throw new CalendarInputError("需要开始时间");
    const s = wallToInstant(input.date, input.start, ctx.zone);
    if (s.kind === "gap") throw new CalendarInputError(`${input.date} ${input.start} 因为夏令时调整不存在——请换个时间`);
    if (s.kind === "ambiguous") warnings.push(`${input.start} 这天出现两次（夏令时结束），按第一次算`);
    let endInst: number;
    if (input.end && /^\d{2}:\d{2}$/.test(input.end)) {
      const e = wallToInstant(input.date, input.end, ctx.zone);
      if (e.kind === "gap") throw new CalendarInputError("结束时间因为夏令时调整不存在");
      endInst = e.instant;
      if (endInst <= s.instant) {
        endInst += 86400000; // crosses midnight: only if the result is ≤ 12 h (both dates are shown)
        if (endInst - s.instant > 12 * 3600000) throw new CalendarInputError("结束时间早于开始时间——请再说一次");
      }
    } else {
      const mins = input.minutes > 0 ? Math.min(input.minutes, 12 * 60) : meeting ? 30 : 15; // author's defaults
      endInst = s.instant + mins * 60000; // elapsed minutes on the instant (correct across DST)
    }
    start = { dateTime: rfc3339(s.instant, ctx.zone), timeZone: ctx.zone };
    end = { dateTime: rfc3339(endInst, ctx.zone), timeZone: ctx.zone };
    label = absoluteLabel(s.instant, endInst, ctx.zone);
    startIso = start.dateTime!;
  }
  // description: only the author's own words, else dropped (and the card says so — review #10)
  const desc = String(input.description ?? "").trim().slice(0, 500);
  const descOk = !!desc && fromOwnWords(desc, ctx.utterance).ok;
  const body: Record<string, unknown> = {
    id, summary: title, start, end,
    ...(descOk ? { description: desc } : {}),
    ...(who.ok.length ? { attendees: who.ok.map((email) => ({ email })) } : {}),
    visibility: "private",
    reminders: { useDefault: true },
    extendedProperties: { private: { jarvis: "1", jarvisId: id } },
    ...(input.meet ? { conferenceData: { createRequest: { requestId: newEventId(), conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}),
  };
  const query: Record<string, string> = { sendUpdates: who.ok.length ? "all" : "none", ...(input.meet ? { conferenceDataVersion: "1" } : {}) };
  return {
    request: { method: "POST", path: "/calendar/v3/calendars/primary/events", query, body },
    id, attendees: who.ok, label, warnings, firstTime: who.firstTime,
    descriptionDropped: !!desc && !descOk,
    titleFromAuthor: fromOwnWords(title, ctx.utterance).ok,
    start: startIso,
  };
}
