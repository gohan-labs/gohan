// M0 web UI: trigger ingest, render the cited brief, click a citation to see the
// real source excerpt. Wording is deliberate: a resolving citation reads as
// "citation resolves" (file:line exists), NEVER "claim confirmed".

const $ = (id) => document.getElementById(id);
let currentProject = null;

function badge(conf) {
  return `<span class="badge ${conf}">${conf}</span>`;
}

function citeEl(project, c) {
  const loc = c.line != null ? `${c.file}:${c.line}${c.lines ? "-" + c.lines[1] : ""}` : c.file;
  const mark = c.resolves
    ? `<span class="ok">✓ citation resolves</span>`
    : `<span class="bad">✗ does not resolve</span>`;
  let support = "";
  if (c.support) {
    support = ` · support: ${escapeHtml(c.support.supports)}`;
    if (c.support.unsupported_span) support += ` · unsupported: “${escapeHtml(c.support.unsupported_span)}”`;
  }
  const a = document.createElement("span");
  a.className = "cite";
  a.innerHTML = `${escapeHtml(loc)} — ${mark}${support}`;
  a.title = c.resolveNote;
  if (c.resolves && c.line != null) {
    a.onclick = () => showExcerpt(project, c);
  }
  return a;
}

function claimEl(project, c) {
  const div = document.createElement("div");
  div.className = "claim";
  const downgrade =
    c.model_confidence && c.model_confidence !== c.confidence
      ? `<span class="note"> (model said ${escapeHtml(c.model_confidence)} → downgraded so the badge never out-runs evidence)</span>`
      : "";
  div.innerHTML = `<div>${badge(c.confidence)}${escapeHtml(c.text)}${downgrade}</div>`;
  const cites = document.createElement("div");
  cites.className = "cites";
  if (c.citations.length === 0) {
    cites.innerHTML = `<span class="cite bad">no citations — flagged</span>`;
  } else {
    c.citations.forEach((ci) => cites.appendChild(citeEl(project, ci)));
  }
  div.appendChild(cites);
  div.appendChild(confirmRow(c));
  return div;
}

// M2 W3 — confirm/correct: the builder vouches for (or fixes) each claim, so the coach
// only trains them on facts they've confirmed. A correction's text is what gets taught.
async function postConfirm(claimId, status, correction) {
  await fetch("/api/claim/confirm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ claimId, status, correction }),
  });
}
function confirmRow(c) {
  const row = document.createElement("div");
  row.className = "confirm";
  const state = document.createElement("span");
  const paint = (st, corr) => {
    state.className = "cstate " + (st === "confirmed" ? "ok" : st === "corrected" ? "fixed" : "muted");
    state.textContent =
      st === "confirmed" ? "✓ you confirmed this" : st === "corrected" ? `✎ corrected: ${corr}` : "unverified — is this right?";
  };
  paint(c.user_status, c.user_correction);
  const ok = document.createElement("button");
  ok.className = "cbtn";
  ok.textContent = "✓ Confirm";
  ok.onclick = async () => { await postConfirm(c.id, "confirmed"); paint("confirmed", null); };
  const fix = document.createElement("button");
  fix.className = "cbtn";
  fix.textContent = "✎ Correct";
  fix.onclick = async () => {
    const t = prompt("Correct this claim — say it the right way:", c.user_correction || c.text);
    if (t && t.trim()) { await postConfirm(c.id, "corrected", t.trim()); paint("corrected", t.trim()); }
  };
  row.append(state, ok, fix);
  return row;
}

function section(title, sub) {
  const s = document.createElement("section");
  s.innerHTML = `<h2>${title}${sub ? ` <span class="note">${sub}</span>` : ""}</h2>`;
  return s;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[m]));
}

async function showExcerpt(project, c) {
  const start = c.line;
  const end = c.lines ? c.lines[1] : c.line + 15;
  const r = await fetch(`/api/excerpt?project=${encodeURIComponent(project)}&file=${encodeURIComponent(c.file)}&start=${start}&end=${end}`);
  const j = await r.json();
  $("excerptBox").style.display = "block";
  $("excerptLoc").textContent = j.error ? "" : `${j.file}:${j.start}-${j.end} (file has ${j.total} lines)`;
  $("excerpt").textContent = j.error ? j.error : j.excerpt;
  $("excerptBox").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function render(result) {
  const { project, brief, signpost, cacheHits, auditPath } = result;
  currentProject = project.id;
  const out = $("out");
  out.innerHTML = "";

  if (brief.withheld && brief.withheld.length) {
    const warn = section(`⚠ Withheld — failed integrity (${brief.withheld.length})`, "not shown below; regression to investigate");
    warn.style.borderColor = "var(--uncertain)";
    warn.innerHTML +=
      brief.withheld
        .map(
          (w) =>
            `<div class="claim"><div class="bad">${badge(w.claim.confidence)}${escapeHtml(w.claim.text)}</div>` +
            `<div class="note">${w.reasons.map((r) => escapeHtml(r)).join(" · ")}</div></div>`,
        )
        .join("");
    out.appendChild(warn);
  }

  const sum = section("Product summary", "from signpost — high-signal files");
  sum.innerHTML += `<div class="summary">${escapeHtml(brief.product_summary)}</div>`;
  out.appendChild(sum);

  const users = section("Target users");
  users.innerHTML += "<ul>" + brief.target_users.map((u) => `<li>${escapeHtml(u)}</li>`).join("") + "</ul>";
  out.appendChild(users);

  const flows = section("Core workflows");
  flows.innerHTML += "<ul>" + brief.core_workflows.map((w) => `<li>${escapeHtml(w)}</li>`).join("") + "</ul>";
  out.appendChild(flows);

  if (brief.least_certain.length) {
    const lc = section("What I'm least sure about", "verify these first");
    brief.least_certain.forEach((c) => lc.appendChild(claimEl(project.id, c)));
    out.appendChild(lc);
  }

  const claims = section("Grounded claims", "cited to file:line");
  const disc = document.createElement("div");
  disc.className = "disclaimer";
  disc.textContent =
    '“Citation resolves” means the file:line exists in your repo — NOT that the code confirms the claim. ' +
    "Semantic confirmation happens in the M2 confirm/correct pass.";
  claims.appendChild(disc);
  brief.claims.forEach((c) => claims.appendChild(claimEl(project.id, c)));
  out.appendChild(claims);

  const tri = section("Triage");
  const noEv = brief.triage.no_evidence_topics.length
    ? `<div class="triage">no evidence for: ${brief.triage.no_evidence_topics.join(", ")}</div>`
    : "";
  tri.innerHTML +=
    `<div class="triage">files read: ${brief.triage.files_read} · files skipped: ${brief.triage.files_skipped} · ` +
    `cache: signpost=${cacheHits.signpost ? "hit" : "built"}, topic=${cacheHits.topic ? "hit" : "built"}</div>` +
    noEv +
    `<div style="margin-top:8px">candidate topics: ${signpost.candidate_topics.map((t) => `<span class="pill">${escapeHtml(t)}</span>`).join("")}</div>` +
    `<div class="triage" style="margin-top:8px">audit log: ${escapeHtml(auditPath)}</div>`;
  out.appendChild(tri);
}

async function run() {
  $("go").disabled = true;
  $("status").innerHTML = "Reading code, grounding claims… (first run hits the API; this can take a minute)";
  try {
    const r = await fetch("/api/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repoPath: $("repo").value.trim(),
        topic: $("topic").value.trim() || undefined,
        reingest: $("reingest").checked,
      }),
    });
    const j = await r.json();
    if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
    $("status").textContent = "";
    render(j);
  } catch (e) {
    $("status").innerHTML = `<span class="err">Failed: ${escapeHtml(e.message)}</span>`;
  } finally {
    $("go").disabled = false;
  }
}

async function viewAudit() {
  if (!currentProject) {
    $("status").textContent = "Run an ingest first.";
    return;
  }
  const r = await fetch(`/api/audit?project=${encodeURIComponent(currentProject)}`);
  const j = await r.json();
  $("excerptBox").style.display = "block";
  $("excerptLoc").textContent = j.file || "";
  $("excerpt").textContent = (j.entries || [])
    .map((e) => JSON.stringify(e, null, 2))
    .join("\n\n");
  $("excerptBox").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

$("go").onclick = run;
$("audit").onclick = viewAudit;
