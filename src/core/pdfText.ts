import { promises as fs, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { projectRoot } from "./env";

// PLAN_BROWSER P2 (the author chose PDFs in this round, 2026-11-01): a PDF's text with macOS PDFKit —
// tools/pdf-text, built like the keychain helper (swiftc, ad-hoc signed; asks macOS for no permission).
// An untrusted PDF is parsed in that separate process, under sandbox-exec with no network and no file writes,
// with a timeout; never by a model (no guessing).

const run = promisify(execFile);
export const PDF_PAGES = 300;
export const PDF_TIMEOUT_MS = 20_000;
const SANDBOX = "(version 1)(allow default)(deny network*)(deny file-write*)";
export interface PdfText { pages: number; read: number; text: string[]; truncated: boolean; encrypted: boolean; title?: string }

/** Build tools/pdf-text into `binDir` when it's missing or its source changed. */
export async function ensurePdfHelper(binDir: string): Promise<string> {
  const src = path.join(projectRoot(), "tools", "pdf-text", "main.swift");
  const hash = createHash("sha1").update(await fs.readFile(src)).digest("hex");
  const bin = path.join(binDir, "jarvis-pdf-text");
  const stamp = bin + ".sha1";
  if (existsSync(bin) && (await fs.readFile(stamp, "utf8").catch(() => "")) === hash) return bin;
  await fs.mkdir(binDir, { recursive: true });
  await run("swiftc", ["-O", "-o", bin, src], { timeout: 300_000 });
  await run("codesign", ["--force", "--sign", "-", bin]);
  await fs.writeFile(stamp, hash);
  return bin;
}

/** A function the web reader calls with the PDF's bytes. The helper is built on first use. */
export function pdfReader(binDir: string, maxChars: number): (pdf: Buffer, signal?: AbortSignal) => Promise<PdfText> {
  let bin: Promise<string> | null = null;
  return async (pdf, signal) => {
    bin ??= ensurePdfHelper(binDir).catch((e) => { bin = null; throw e; });
    const exe = await bin;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jvpdf-"));
    const file = path.join(dir, "page.pdf");
    try {
      await fs.writeFile(file, pdf, { mode: 0o600 });
      const { stdout } = await run("/usr/bin/sandbox-exec", ["-p", SANDBOX, exe, file, String(PDF_PAGES), String(maxChars)], { timeout: PDF_TIMEOUT_MS, maxBuffer: maxChars * 8 + 1_000_000, ...(signal ? { signal } : {}) });
      const j = JSON.parse(stdout);
      if (j.error) throw new Error(String(j.error));
      return { pages: Number(j.pages) || 0, read: Number(j.read) || 0, text: (Array.isArray(j.text) ? j.text : []).map(String), truncated: !!j.truncated, encrypted: !!j.encrypted, title: String(j.title ?? "").replace(/\s+/g, " ").trim() };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
}
