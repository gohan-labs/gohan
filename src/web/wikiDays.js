// 我的维基 · daily pages — pure helpers (unit-tested in Node; wiki.js renders with them). docs/gohan/26:
// after an undo a day can hold only the author's answers, so the home card picks the newest day with a real review,
// and a day page shows the author's answers under Gohan's part.

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));

/** A day Gohan actually reviewed (a summary or items) — not one left holding only the author's answers. */
export const hasReview = (d) => !!(d && (String(d.summary ?? "").trim() || d.items?.length));

/** Home 「最近的复盘」: the newest reviewed day (days come newest first) and the other days for 「更早」. */
export function pickLatest(days, olderMax = 6) {
  const list = days ?? [];
  const latest = list.find(hasReview) ?? null;
  return { latest, older: list.filter((d) => d !== latest).slice(0, olderMax) };
}

/** The author's answers on a day page: each with the question it answers. HTML-escaped. */
export function answersHtml(d) {
  const rows = (d?.answers ?? []).filter((a) => String(a.answer ?? "").trim());
  if (!rows.length) return "";
  return `<div class="answers"><div class="mono dim">你的回答</div><ul>${rows.map((a) => `<li><div class="dim">${esc(a.question)}</div><div>${esc(a.answer)}</div></li>`).join("")}</ul></div>`;
}
