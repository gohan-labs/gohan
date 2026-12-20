// Wait for what a test is about instead of guessing how long it takes: fixed sleeps fail on a busy machine.
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(done: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(5);
  }
}

/** Every held action (a send with a countdown) has run to its very end: logged, reported, and out of `inflight`. */
export function heldSettled(svc: any): Promise<void> {
  return until(() => {
    const busy = [...svc.pending.items.values()].some((p: any) => p.status === "held" || p.status === "executing");
    return !busy && svc.inflight.ctrls.size === 0;
  }, "held actions to finish");
}
