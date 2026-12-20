import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  GroundedClaim,
  GroundingManifest,
  Project,
  ProjectBriefView,
  ProjectGlossary,
  Session,
  SessionPlan,
  SignpostMap,
  SpeakingUnit,
  TopicGrounding,
} from "./types";
import { auditClaimIntegrity } from "./confidence";

// LAYERED, ADDRESSABLE CACHE (brief §15.1): not one growing ProjectBrief.md.
// Each record is its own JSON file so any one piece can be updated or re-grounded
// without rewriting the whole summary, and every record is independently
// inspectable during dogfooding. A `Store` interface keeps SQLite a drop-in later.
//
// Layout:
//   data/projects/<projectId>/project.json
//   data/projects/<projectId>/signpost.json
//   data/projects/<projectId>/topics/<topicId>.json
//   data/projects/<projectId>/claims/<claimId>.json
//   data/projects/<projectId>/manifests/<manifestId>.json

export interface Store {
  saveProject(p: Project): Promise<void>;
  getProject(id: string): Promise<Project | null>;
  saveSignpost(s: SignpostMap): Promise<void>;
  getSignpost(projectId: string): Promise<SignpostMap | null>;
  saveTopic(t: TopicGrounding): Promise<void>;
  getTopic(projectId: string, topicId: string): Promise<TopicGrounding | null>;
  listTopics(projectId: string): Promise<TopicGrounding[]>;
  findTopicByName(projectId: string, topic: string): Promise<TopicGrounding | null>;
  saveClaim(c: GroundedClaim): Promise<void>;
  getClaim(projectId: string, claimId: string): Promise<GroundedClaim | null>;
  listClaims(projectId: string): Promise<GroundedClaim[]>;
  saveManifest(m: GroundingManifest): Promise<void>;
  getManifest(projectId: string, manifestId: string): Promise<GroundingManifest | null>;
  listManifests(projectId: string): Promise<GroundingManifest[]>;
  /**
   * FIX A — re-grounding REPLACES, never appends. Purge all prior records for a
   * topic scope (its topic groundings, their claims, and their manifests) before
   * writing fresh ones, so the store never accumulates stale (un-reconciled) claims.
   */
  purgeTopic(projectId: string, topicName: string): Promise<void>;
  /** Purge prior full-ingest manifests when the signpost is rebuilt. */
  purgeFullIngestManifests(projectId: string): Promise<void>;
  /** Assemble the brief VIEW from cached records (signpost + claims + manifests). */
  assembleBrief(projectId: string): Promise<ProjectBriefView | null>;
  // M1 speaking-layer records.
  saveGlossary(g: ProjectGlossary): Promise<void>;
  getGlossary(projectId: string): Promise<ProjectGlossary | null>;
  saveUnit(u: SpeakingUnit): Promise<void>;
  getUnitByTopic(projectId: string, topic: string): Promise<SpeakingUnit | null>;
  listUnits(projectId: string): Promise<SpeakingUnit[]>;
  deleteUnit(projectId: string, topic: string): Promise<void>;
  saveSessionPlan(p: SessionPlan): Promise<void>;
  getSessionPlan(projectId: string, planId: string): Promise<SessionPlan | null>;
  listSessionPlans(projectId: string): Promise<SessionPlan[]>;
  deleteSessionPlan(projectId: string, planId: string): Promise<void>;
  saveSession(s: Session): Promise<void>;
  getSession(projectId: string, sessionId: string): Promise<Session | null>;
  listSessions(projectId: string): Promise<Session[]>;
  dir(projectId: string): string;
}

const CONFIDENCE_RANK: Record<string, number> = { uncertain: 0, inferred: 1, observed: 2 };

export class JsonStore implements Store {
  constructor(private readonly root: string) {}

  dir(projectId: string): string {
    return path.join(this.root, "projects", projectId);
  }

  private async writeJson(file: string, data: unknown): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(data, null, 2), "utf8");
  }

  private async readJson<T>(file: string): Promise<T | null> {
    try {
      return JSON.parse(await fs.readFile(file, "utf8")) as T;
    } catch {
      return null;
    }
  }

  private async del(file: string): Promise<void> {
    try {
      await fs.rm(file, { force: true });
    } catch {
      /* already gone */
    }
  }

  private async listJson<T>(dir: string): Promise<T[]> {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return [];
    }
    const out: T[] = [];
    for (const n of names) {
      if (!n.endsWith(".json")) continue;
      const rec = await this.readJson<T>(path.join(dir, n));
      if (rec) out.push(rec);
    }
    return out;
  }

  saveProject(p: Project) {
    return this.writeJson(path.join(this.dir(p.id), "project.json"), p);
  }
  getProject(id: string) {
    return this.readJson<Project>(path.join(this.dir(id), "project.json"));
  }

  saveSignpost(s: SignpostMap) {
    return this.writeJson(path.join(this.dir(s.project_id), "signpost.json"), s);
  }
  getSignpost(projectId: string) {
    return this.readJson<SignpostMap>(path.join(this.dir(projectId), "signpost.json"));
  }

  saveTopic(t: TopicGrounding) {
    return this.writeJson(path.join(this.dir(t.project_id), "topics", `${t.id}.json`), t);
  }
  getTopic(projectId: string, topicId: string) {
    return this.readJson<TopicGrounding>(path.join(this.dir(projectId), "topics", `${topicId}.json`));
  }
  listTopics(projectId: string) {
    return this.listJson<TopicGrounding>(path.join(this.dir(projectId), "topics"));
  }
  async findTopicByName(projectId: string, topic: string) {
    const all = await this.listJson<TopicGrounding>(path.join(this.dir(projectId), "topics"));
    return all.find((t) => t.topic === topic) ?? null;
  }

  saveClaim(c: GroundedClaim) {
    return this.writeJson(path.join(this.dir(c.project_id), "claims", `${c.id}.json`), c);
  }
  getClaim(projectId: string, claimId: string) {
    return this.readJson<GroundedClaim>(path.join(this.dir(projectId), "claims", `${claimId}.json`));
  }
  listClaims(projectId: string) {
    return this.listJson<GroundedClaim>(path.join(this.dir(projectId), "claims"));
  }

  saveManifest(m: GroundingManifest) {
    return this.writeJson(path.join(this.dir(m.project_id), "manifests", `${m.id}.json`), m);
  }
  getManifest(projectId: string, manifestId: string) {
    return this.readJson<GroundingManifest>(
      path.join(this.dir(projectId), "manifests", `${manifestId}.json`),
    );
  }
  listManifests(projectId: string) {
    return this.listJson<GroundingManifest>(path.join(this.dir(projectId), "manifests"));
  }

  async purgeTopic(projectId: string, topicName: string): Promise<void> {
    const base = this.dir(projectId);
    const topics = (await this.listTopics(projectId)).filter((t) => t.topic === topicName);
    if (topics.length === 0) {
      // Still sweep any claims tagged to this topic name via a prior run with no
      // surviving topic record — defensive, but a no-op in the common case.
    }
    const topicIds = new Set(topics.map((t) => t.id));
    const manifestIds = new Set(topics.map((t) => t.manifest_id));

    // Delete claims belonging to these topics (by topic_id, and by claim_ids list).
    const claims = await this.listClaims(projectId);
    for (const c of claims) {
      if (c.topic_id && topicIds.has(c.topic_id)) await this.del(path.join(base, "claims", `${c.id}.json`));
    }
    for (const t of topics) {
      for (const cid of t.claim_ids) await this.del(path.join(base, "claims", `${cid}.json`));
      await this.del(path.join(base, "topics", `${t.id}.json`));
    }
    for (const mid of manifestIds) await this.del(path.join(base, "manifests", `${mid}.json`));
  }

  async purgeFullIngestManifests(projectId: string): Promise<void> {
    const base = this.dir(projectId);
    for (const m of await this.listManifests(projectId)) {
      if (m.scope === "full-ingest") await this.del(path.join(base, "manifests", `${m.id}.json`));
    }
  }

  // ---- M1 speaking-layer records ----
  saveGlossary(g: ProjectGlossary) {
    return this.writeJson(path.join(this.dir(g.project_id), "glossary.json"), g);
  }
  getGlossary(projectId: string) {
    return this.readJson<ProjectGlossary>(path.join(this.dir(projectId), "glossary.json"));
  }
  saveUnit(u: SpeakingUnit) {
    const safe = u.topic.replace(/[^a-zA-Z0-9_-]/g, "-");
    return this.writeJson(path.join(this.dir(u.project_id), "units", `${safe}.json`), u);
  }
  getUnitByTopic(projectId: string, topic: string) {
    const safe = topic.replace(/[^a-zA-Z0-9_-]/g, "-");
    return this.readJson<SpeakingUnit>(path.join(this.dir(projectId), "units", `${safe}.json`));
  }
  listUnits(projectId: string) {
    return this.listJson<SpeakingUnit>(path.join(this.dir(projectId), "units"));
  }
  deleteUnit(projectId: string, topic: string) {
    const safe = topic.replace(/[^a-zA-Z0-9_-]/g, "-");
    return this.del(path.join(this.dir(projectId), "units", `${safe}.json`));
  }
  saveSessionPlan(p: SessionPlan) {
    return this.writeJson(path.join(this.dir(p.project_id), "plans", `${p.id}.json`), p);
  }
  getSessionPlan(projectId: string, planId: string) {
    return this.readJson<SessionPlan>(path.join(this.dir(projectId), "plans", `${planId}.json`));
  }
  listSessionPlans(projectId: string) {
    return this.listJson<SessionPlan>(path.join(this.dir(projectId), "plans"));
  }
  deleteSessionPlan(projectId: string, planId: string) {
    return this.del(path.join(this.dir(projectId), "plans", `${planId}.json`));
  }
  saveSession(s: Session) {
    return this.writeJson(path.join(this.dir(s.project_id), "sessions", `${s.id}.json`), s);
  }
  getSession(projectId: string, sessionId: string) {
    return this.readJson<Session>(path.join(this.dir(projectId), "sessions", `${sessionId}.json`));
  }
  listSessions(projectId: string) {
    return this.listJson<Session>(path.join(this.dir(projectId), "sessions"));
  }

  async assembleBrief(projectId: string): Promise<ProjectBriefView | null> {
    const signpost = await this.getSignpost(projectId);
    if (!signpost) return null;
    const allClaims = (await this.listClaims(projectId)).sort((a, b) =>
      a.created_at.localeCompare(b.created_at),
    );
    const manifests = await this.listManifests(projectId);

    // QUARANTINE: withhold any claim that fails the integrity guard from the
    // displayed brief, but surface it loudly so a regression is noticed.
    const reasonsById = new Map<string, string[]>();
    for (const v of auditClaimIntegrity(allClaims)) {
      const list = reasonsById.get(v.claim_id) ?? [];
      list.push(v.reason);
      reasonsById.set(v.claim_id, list);
    }
    const claims = allClaims.filter((c) => !reasonsById.has(c.id));
    const withheld = allClaims
      .filter((c) => reasonsById.has(c.id))
      .map((c) => ({ claim: c, reasons: reasonsById.get(c.id)! }));

    const filesRead = new Set<string>();
    const filesSkipped = new Set<string>();
    const noEvidence = new Set<string>();
    for (const m of manifests) {
      m.files_read.forEach((f) => filesRead.add(f));
      m.files_skipped.forEach((s) => filesSkipped.add(s.path));
      m.no_evidence_topics.forEach((t) => noEvidence.add(t));
    }

    const leastCertain = [...claims]
      .sort(
        (a, b) =>
          (CONFIDENCE_RANK[a.confidence] ?? 0) - (CONFIDENCE_RANK[b.confidence] ?? 0),
      )
      .filter((c) => c.confidence !== "observed")
      .slice(0, 5);

    return {
      product_summary: signpost.product_summary,
      target_users: signpost.target_users,
      core_workflows: signpost.core_workflows,
      claims,
      least_certain: leastCertain,
      withheld,
      triage: {
        files_read: filesRead.size,
        files_skipped: filesSkipped.size,
        no_evidence_topics: [...noEvidence],
      },
    };
  }
}
