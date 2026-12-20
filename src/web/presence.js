// Tells the server Gohan's page is in use, for the adoption metric. It sends one boolean and nothing else: no URL, page
// or text. A page left open and unattended stops counting, and a failed send never affects the conversation.
export const TICK_MS = 15_000;
export const IDLE_MS = 5 * 60_000;

/** Whether this moment counts: the page is visible and someone used it recently. */
export const inUse = ({ visible, now, lastUse }) => visible && now - lastUse < IDLE_MS;

let lastUse = Date.now();
/** Call when the author acts by voice, which leaves no pointer or key event. */
export const noteUse = () => { lastUse = Date.now(); };

function start() {
  for (const type of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"]) {
    window.addEventListener(type, noteUse, { passive: true, capture: true });
  }
  const tick = () => {
    if (!inUse({ visible: document.visibilityState === "visible", now: Date.now(), lastUse })) return;
    fetch("/api/presence", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ focused: document.hasFocus() }) }).catch(() => {});
  };
  setInterval(tick, TICK_MS);
  tick();
}
if (typeof document !== "undefined") start();
