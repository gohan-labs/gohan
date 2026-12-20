import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecretShapes, redactText } from "../src/core/redaction";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";

// SAFETY-CRITICAL TEST: redaction must never leak a secret value.

test("masks secret-keyed assignments across env/python/json/yaml shapes", () => {
  const src = [
    'OPENAI_API_KEY = "sk-THISisAsecretVALUE1234567890"',
    "export JWT_SECRET=supersecretsigningvalue_abcdefgh",
    'PASSWORD: "hunter2hunter2hunter2"',
    '  "client_secret": "abc123clientsecretvalue9999"',
    "db_password = 'p@ssw0rd-very-secret-xyz'",
  ].join("\n");
  const { redacted, changed } = redactText(src);
  assert.equal(changed, true);
  for (const leak of [
    "sk-THISisAsecretVALUE1234567890",
    "supersecretsigningvalue_abcdefgh",
    "hunter2hunter2hunter2",
    "abc123clientsecretvalue9999",
    "p@ssw0rd-very-secret-xyz",
  ]) {
    assert.ok(!redacted.includes(leak), `leaked secret value: ${leak}`);
  }
  // Key names are kept (only the value is masked) so structure is readable.
  assert.ok(redacted.includes("OPENAI_API_KEY"));
  assert.ok(redacted.includes("JWT_SECRET"));
});

test("masks secret VALUE SHAPES regardless of key name", () => {
  // [label, line-containing-the-secret, the-exact-secret-substring]
  const cases: [string, string, string][] = [
    ["aws", "thing_id = AKIAIOSFODNN7EXAMPLE goes here", "AKIAIOSFODNN7EXAMPLE"],
    ["openai", "x = sk-abcdefghijklmnop1234567890ABCD now", "sk-abcdefghijklmnop1234567890ABCD"],
    ["slack", "x = xoxb-123456789012-abcdefghijklmnop ok", "xoxb-123456789012-abcdefghijklmnop"],
    ["github", "x = ghp_abcdefghijklmnopqrstuvwxyz0123456789 ok", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["google", "x = AIzaSyA1234567890abcdefghijklmnopqrstuv ok", "AIzaSyA1234567890abcdefghijklmnopqrstuv"],
    [
      "jwt",
      "x = eyJhbGciOiJIUzI1Ni019.eyJzdWIiOiIxMjM0NTY3ODk0349.SflKxwRJSMeKKF2QT4f end",
      "eyJhbGciOiJIUzI1Ni019.eyJzdWIiOiIxMjM0NTY3ODk0349.SflKxwRJSMeKKF2QT4f",
    ],
  ];
  for (const [label, line, secret] of cases) {
    const { redacted } = redactText(line);
    assert.ok(!redacted.includes(secret), `${label}: leaked ${secret}`);
  }
});

test("FIX 2: secret-keyed literal masked regardless of delimiter, length, or list-item form", () => {
  const cases = [
    "PASSWORD=tidewell", // equals-form short literal — the reported audit-log gap
    "PASSWORD: tidewell", // colon form
    "  - POSTGRES_PASSWORD=tidewell", // docker-compose env list item (leading bullet)
    '    - "POSTGRES_PASSWORD=tidewell"', // quoted compose list item
    "export DB_PASSWORD=tidewell", // exported shell form
  ];
  for (const line of cases) {
    const { redacted, changed } = redactText(line);
    assert.equal(changed, true, `not masked: ${line}`);
    assert.ok(!redacted.includes("tidewell"), `leaked value in: ${line} -> ${redacted}`);
  }
});

test("FIX 2 policy: ${VAR:-default} interpolations are left intact (documented decision)", () => {
  const lines = [
    "JWT_SECRET=${JWT_SECRET:-dev_secret_change_me}",
    "S3_SECRET_ACCESS_KEY: ${S3_SECRET_ACCESS_KEY:-minioadmin}",
  ];
  for (const line of lines) {
    const { redacted } = redactText(line);
    assert.ok(redacted.includes("${"), `interpolation wrongly masked: ${line} -> ${redacted}`);
  }
  // The committed dev-default placeholder is intentionally preserved (it's a
  // variable reference, not a live secret).
  const r = redactText("JWT_SECRET=${JWT_SECRET:-dev_secret_change_me}").redacted;
  assert.ok(r.includes("dev_secret_change_me"));
});

test("masks credentials embedded in a connection URL but keeps host", () => {
  const { redacted } = redactText("DATABASE_URL=postgres://admin:topsecretpw@db.internal:5432/app");
  assert.ok(!redacted.includes("topsecretpw"), "leaked url password");
  assert.ok(!redacted.includes("admin:topsecretpw"));
  assert.ok(redacted.includes("db.internal"), "host should remain for structure");
});

test("masks PEM private key blocks", () => {
  const pem =
    "KEY = -----BEGIN RSA PRIVATE KEY-----\nMIIabc123secretkeymaterial\nmore+secret/lines==\n-----END RSA PRIVATE KEY-----";
  const { redacted } = redactText(pem);
  assert.ok(!redacted.includes("MIIabc123secretkeymaterial"));
  assert.ok(!redacted.includes("more+secret/lines=="));
});

test("does NOT over-mask ordinary non-secret config or code", () => {
  const src = [
    'PROJECT_NAME = "tidewell-core"',
    "PORT=8000",
    "DEBUG=true",
    "API_KEY=${OPENAI_API_KEY}", // env interpolation, not a literal
    "host = os.environ.get('DB_HOST')",
    "def create_app(): return FastAPI(title='Tidewell')",
  ].join("\n");
  const { redacted } = redactText(src);
  for (const keep of [
    "tidewell-core",
    "PORT=8000",
    "DEBUG=true",
    "${OPENAI_API_KEY}",
    "os.environ.get('DB_HOST')",
    "FastAPI(title='Tidewell')",
  ]) {
    assert.ok(redacted.includes(keep), `wrongly masked: ${keep}`);
  }
});

// A typical backend .env, all values FICTIONAL (this used to read a real .env from another repo on the
// author's machine; tests use made-up data only). Same assertions: every secret-keyed value is redacted.
const FIXTURE_ENV = [
  "# fictional backend settings",
  "APP_NAME=tidewell-core",
  "DEBUG=false",
  "DATABASE_URL=postgresql://app:${DB_PASSWORD}@localhost:5432/app",
  "DB_PASSWORD=Xq7vR2mLp9TzW4kN8sYb",
  "export JWT_SECRET='f3c9a1e7b5d2084c6a9e1f7b3d5c8a2e'",
  'OPENAI_API_KEY="fake-openai-key-0123456789abcdefABCDEF"',
  "STRIPE_SECRET_KEY=fake_stripe_live_00000000000000000000",
  "GOOGLE_CLIENT_SECRET=fake-google-client-secret-1234567",
  "AWS_ACCESS_KEY_ID=FAKEACCESSKEY1234567890",
  "AWS_SECRET_ACCESS_KEY=fakeSecretAccessKey/abcdefghijklmnop0123",
  "ENCRYPTION_KEY=0011223344556677889900aabbccddeeff",
  "AUTH_TOKEN_TTL=3600",
  "REDIS_URL=redis://localhost:6379/0",
  "SENTRY_AUTH_TOKEN=${SENTRY_TOKEN_FROM_CI}",
  "SHORT_SECRET=abc",
].join("\n");
test("fictional backend .env: every secret-keyed value is redacted", () => {
  const content = FIXTURE_ENV;
  const { redacted, changed } = redactText(content);
  assert.equal(changed, true, "redactor did nothing on a backend .env");

  const SECRET_KEY =
    /(secret|token|password|passwd|api[_-]?key|apikey|private[_-]?key|client[_-]?secret|credential|access[_-]?key|signing|encryption|auth)/i;

  let checked = 0;
  for (const line of content.split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.\-]*)\s*=\s*(.+)$/);
    if (!m) continue;
    const key = m[1]!;
    let value = m[2]!.trim().replace(/^["']|["']$/g, "");
    if (!SECRET_KEY.test(key)) continue;
    if (value.length < 16) continue; // skip trivial/placeholder values
    if (/^\$\{?[A-Za-z_]/.test(value)) continue; // interpolation
    checked++;
    assert.ok(!redacted.includes(value), `leaked real secret for key ${key}`);
  }
  // Sanity: a backend .env should have at least one substantive secret to check.
  assert.ok(checked >= 7, `expected every long secret-keyed value of the fixture to be checked, got ${checked}`);
});

test("F06: OAuth, Notion and bearer tokens are masked by shape, wherever they appear", () => {
  const secrets = ["ya29.a0AfB_byC1234567890abcdefghijk", "1//0gabcdefghijklmnopqrstuvwxyz012345", "GOCSPX-abcdefghijklmnopqrstuv", "ntn_abcdefghijklmnopqrstuvwxyz012", "secret_abcdefghijklmnopqrstuvwxyz0123456"];
  for (const secret of secrets) {
    assert.ok(!redactText(`note ${secret} end`).redacted.includes(secret), secret);
    assert.ok(!redactSecretShapes(`note ${secret} end`).includes(secret), secret);
  }
  assert.equal(redactSecretShapes("Authorization: Bearer abcdefghijklmnopqrstuvwxyz.012345").includes("abcdefghijklmnop"), false);
});

test("F06: tool results keep ordinary fields that only look secret by name", () => {
  const json = '{"nextPageToken":"abc123","threadId":"18f2a","title":"secret plans","url":"https://example.com/a?token=short"}';
  assert.equal(redactSecretShapes(json), json);
});

test("F06: a token inside a tool result never reaches the model", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "redact-turn-"));
  const wiki = new JsonWikiStore(path.join(dir, "wiki"));
  const token = "ya29.a0AfB_byC1234567890abcdefghijk";
  await wiki.upsertPage({ title: "部署笔记", type: "topic", summary: `部署用的是 ${token}`, summaryProvenance: "confirmed", summarySources: [] }, "test");
  const seen: string[] = [];
  let calls = 0;
  const create: CreateMessage = async (params) => {
    seen.push(JSON.stringify(params.messages));
    const first = calls++ === 0;
    return { id: "m", type: "message", role: "assistant", model: "scripted", stop_sequence: null, stop_reason: first ? "tool_use" : "end_turn",
      content: first ? [{ type: "tool_use", id: "t", name: "search_wiki", input: { query: "部署" } }] : [{ type: "text", text: "找到了。" }],
      usage: { input_tokens: 0, output_tokens: 0 } } as any;
  };
  const assistant = new Assistant(wiki, create, { model: "scripted", logDir: path.join(dir, "log") });
  await assistant.turn("c", "查一下部署");
  assert.equal(calls, 2);
  assert.match(seen[1]!, /部署/, "the result itself still arrives");
  assert.equal(seen[1]!.includes(token), false);
});

