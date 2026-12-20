import { randomUUID, createHash } from "node:crypto";

// Short, prefixed, sortable-enough ids. Time prefix is base36 so records sort
// roughly by creation when listed. (Date.now() is fine here — this is runtime
// code, not a replayed workflow.)
export function newId(prefix: string): string {
  const t = Date.now().toString(36);
  const r = randomUUID().replace(/-/g, "").slice(0, 8);
  return `${prefix}_${t}${r}`;
}

// Deterministic id for records that are REBUILT in place and must keep their identity
// across rebuilds — e.g. a SpeakingUnit keyed by (project, topic): a confirm/correct or
// live re-ground rebuilds it, but past sessions reference unit_id, so the id must be
// stable or the topic's whole history orphans.
export function stableId(prefix: string, key: string): string {
  return `${prefix}_${createHash("sha1").update(key).digest("hex").slice(0, 12)}`;
}
