import { promises as fs } from "node:fs";
import path from "node:path";
import { controlState, readControl, today } from "./activity";

// How long Gohan's own page is in use: the adoption metric's numerator, now that Chrome history isn't read (F38).
// Only two daily totals are stored: no URL, page, text or timestamp. It honours the same pause and off as the helper.
export const TICK_MS = 15_000;
const MAX_GAP_MS = TICK_MS + 7_000; // a longer gap means the page was hidden or asleep: don't count it
const presenceDir = (actDir: string) => path.join(actDir, "presence");

export interface DayPresence { visibleSec: number; focusedSec: number }

export async function readPresence(actDir: string, day: string): Promise<DayPresence | null> {
  const raw = await fs.readFile(path.join(presenceDir(actDir), `${day}.json`), "utf8").catch(() => null);
  if (raw == null) return null;
  try {
    const d = JSON.parse(raw);
    return Number.isFinite(d.visibleSec) && Number.isFinite(d.focusedSec) ? { visibleSec: d.visibleSec, focusedSec: d.focusedSec } : null;
  } catch { return null; }
}

export class PresenceLog {
  private last: number | null = null; // shared by every tab, so two open tabs still add up to wall-clock time
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly actDir: string, private readonly now: () => number = Date.now) {}

  tick(focused: boolean): Promise<void> {
    const run = this.queue.then(() => this.add(focused));
    this.queue = run.catch(() => {});
    return run;
  }

  private async add(focused: boolean) {
    const now = this.now();
    if (controlState(await readControl(this.actDir), now) !== "on") { this.last = null; return; }
    const gap = this.last == null ? null : now - this.last;
    this.last = now;
    if (gap == null || gap <= 0 || gap > MAX_GAP_MS) return;
    const day = today(now);
    const current = (await readPresence(this.actDir, day)) ?? { visibleSec: 0, focusedSec: 0 };
    const seconds = gap / 1000;
    const next = { visibleSec: current.visibleSec + seconds, focusedSec: current.focusedSec + (focused ? seconds : 0) };
    await fs.mkdir(presenceDir(this.actDir), { recursive: true, mode: 0o700 });
    const file = path.join(presenceDir(this.actDir), `${day}.json`), tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(next) + "\n", { mode: 0o600 });
    await fs.rename(tmp, file);
  }
}
