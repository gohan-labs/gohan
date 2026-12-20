// Types for the browser-side safe Markdown renderer (md.js), so the unit tests can import it.
export type Inline =
  | { t: "text"; v: string }
  | { t: "br" }
  | { t: "code"; v: string }
  | { t: "strong" | "em" | "del"; kids: Inline[] }
  | { t: "img"; alt: string; src: string }
  | { t: "link"; href: string; kids: Inline[] };
export type Block =
  | { t: "h"; level: number; kids: Inline[] }
  | { t: "p"; kids: Inline[] }
  | { t: "pre"; lang: string; v: string }
  | { t: "hr" }
  | { t: "quote"; kids: Block[] }
  | { t: "ul" | "ol"; items: { task: boolean | null; kids: Block[] }[] }
  | { t: "table"; head: Inline[][]; rows: Inline[][][] };
export function safeHref(raw: string): { href: string; label: string } | null;
export function parseMarkdown(src: string): Block[];
export function renderMarkdown(src: string, doc?: unknown): unknown;
