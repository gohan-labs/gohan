# Design spec: the precision instrument

How Gohan's pages look, move and speak. Interface text is in Chinese, so labels are quoted in Chinese here. The values below are the ones in `src/web/brand.css` and the pages' own `:root` blocks; if they differ, the code is right and this file needs a fix.

Goal: a calm **precision instrument that tells the truth**. The conversation is a voice you glance at while speaking; 烂笔头 (Ink, the notes) is a quiet reading room. Content arrives the way an optic focuses, controls answer instantly, earlier context steps back instead of vanishing, and every fact shows where it can be checked.

## Principles

- **Voice first.** The dial is always present. Content is brought in beside it (the dial docks to the left) instead of replacing it. A text view (「看文字」) shows today's conversation for people who want to read it; 「只说」 is the default.
- **Two speeds.** Content arrives slowly and deliberately; controls answer fast. Nothing loops except the state rings, the waveform and the caret, which carry information.
- **Orange works, ice needs you.** Two colours carry meaning and nothing else may use them. No glow, no neon, no drop-shadow light; a 1px edge light is allowed.
- **Show the evidence.** Text the model inferred has a dotted underline; sources are tappable footnotes.
- **Remove, don't shrink.** On narrow screens drop what isn't essential instead of making it tiny.
- **Say what is true.** A status that can't be read says so; it never looks like "nothing" or "not connected".
- **Accessible by default.** Visible focus, AA contrast, reduced-motion parity, quiet live regions.

## Tokens

Dark only (`color-scheme: dark`).

| Token | Value | Use |
|---|---|---|
| `--bg` | `#05070b` | page |
| `--panel` | `rgba(8,12,19,.92)` (`.9` on the reading pages) | brought-in content, cards |
| `--line` / `--line-soft` | `rgba(170,180,192,.18)` / `.1` | hairlines |
| `--ink` | `#e6ebf0` (16.8:1 on `--bg`) | primary text |
| `--ink2` | `#aab4c0` (9.6:1) | secondary text |
| `--ink3` | `#7f8a99` (5.76:1) | labels and metadata; the lowest allowed for text |
| `--work` | `#e8734a` (6.7:1) | brand and working state, see 跨端品牌 |
| `--need` | `#8fe3f0` (13.84:1) | needs you, see 跨端品牌 |
| `--sans` | Geist, Noto Sans SC, then system fonts | text |
| `--mono` | Geist Mono, Noto Sans SC, then system fonts | labels, times |
| `--edge` | 1px inset light above, 1px inset dark below | surfaces, buttons |

**Motion tokens**

| Token | Value | Use |
|---|---|---|
| `--ease-arrive` | `cubic-bezier(.17,.67,.24,.99)` | content arriving |
| `--ease-ui` | `cubic-bezier(.22,1,.36,1)` | control feedback |
| `--ease-mech` | `cubic-bezier(.45,0,.2,1)` | docking, mechanical moves |
| `--t-ui` | `.2s` | hover, press, colour and opacity changes |
| `--t-arrive` | `.6s` | content arrival |
| `--t-mech` | `.45s` | step-backs, panel moves |
| `--t-dock` | `.75s` | the dial docking |
| `--t-spin-slow` / `--t-spin` / `--t-pulse` / `--t-breathe` / `--t-caret` | `14s` / `1.1s` / `1.8s` / `3s` / `1s` | the loops (state rings, caret) |

Rules: no literal durations or easings in a transition or animation outside `:root`. Hover and press change colour and opacity only. `tests/designTokens.test.ts` checks the first rule on the main pages, plus the colour values, the 13px floor, the self-hosted fonts, a focus style and a reduced-motion block. It reads the stylesheets; it can't tell you a page looks right.

## Typography

- Body weight 400, headings and labels 500; 300 for long reading text and captions at 16px and up.
- CJK body text has a line height of 1.5 to 1.9; headings no less than 1.1.
- **No text below 13px**, small mono labels included. Reading text is 16px or more.
- All text has at least 4.5:1 contrast on its background. Decorative glyphs are `aria-hidden`.
- Dates are written 「12 月 11 日」, with the spaces.

## Pages

A shared left rail (`src/web/nav.js`) leads to four layers, with settings at the bottom. It folds to icons; below a window width of 1000px it folds by itself.

### 对话 Talk (`/`)

The dial (state rings and waveform) sits in the centre, the reply caption below it, the previous reply dimmed above. When content is brought in, the dial docks left (`--t-dock`) and the panel arrives on the right; Back and Esc close it. At 900px and below, the dial docks in the bottom left corner and the panel takes the full width.

**Result cards.** A result first shows as a small card with at most three lines and one button. Cards are neutral; only something that needs an answer is ice.

**The quote card.** When a reply says your own words from an earlier day, the card is titled 「原话 · 12 月 11 日」, then 「周五 14:03」 and a link 「去烂笔头看」, then the words in 「」, folded to at most three lines and complete in the panel. The panel lists your lines from that day, with the quoted one marked by a neutral bar, and reads them from the server directly, never through the model. If the line can't be shown, the panel says why in one sentence.

**Leaving the page.** The microphone lives on this page only. So links that would cut something off open a new tab: to 烂笔头 from a result while Gohan thinks or speaks, an undo counts down or a permission waits; to settings and 任务 in those cases and while listening. While it is only listening, the link to 烂笔头 opens in the same tab, with a note that the microphone must be started again. The rail's other links leave at once. Words typed but not sent are kept for the tab.

### 烂笔头 Ink (`/ink`)

Three columns: the days on the left, newest first; the chosen day, page, story line or search result in the middle; on the right what waits for you (等你回复), the nightly run, weekly patterns, story lines, mood and life, about me, pages.

The layout follows the width of the main area, not the window: three columns from 1040px; two from 720px, with the right column under the middle; one below that, with the days behind 「选日期」.

- **Story lines**: beats on a dashed spine. Inferred beats are dotted until you confirm or remove them.
- **那天你说的话**: under a day's notes, only your own lines in time order, time on the left. The first 8, then all of them, then 50 more at a time. No quotation marks, never the inferred style. A source that is one of your lines links to it; the line found gets a neutral bar, not orange.

### 工具 Tools (`/tools`) and 任务 Tasks (`/tasks`)

Tools has one block per connected service, the web pages waiting from Chrome, and the documents. Tasks has three columns (等你看, 进行中, 做完了), then the terminal and the projects. A failed task counts as 等你看.

### 设置 Settings (`/connections`, also `/settings`)

In order: 需要处理, 第一次设置, AI 和语音, Claude Code 和 Codex, 项目授权, 连接的服务, 记忆, 高级.

### 练习 Practice (`/practice`)

Explaining a project out loud in English. Also opens inside the conversation page.

## States

`body[data-state]` on the conversation page is `idle`, `listening` (the waveform reacts to the microphone), `thinking` or `speaking`. The rings and the state label carry the state. Colour is never the only cue: the label says it in words. Known gap: at 900px and below the label is hidden and only the dial shows the state.

## Accessibility

- Every control has a `:focus-visible` ring in `--work`. Content that arrives by itself does not take the focus. One exception: a line or message the page has just jumped to takes the focus from code and shows its own bar instead of the ring.
- The visible caption is `aria-live="off"`; the full reply is written once to a hidden status node.
- With `prefers-reduced-motion: reduce`, movement and loops stop; the waveform still reacts because it is feedback.
- The main buttons are 44px high.

## Hard don'ts

- No glow, gradient light or neon.
- No text below 13px.
- No `outline: none` without a visible replacement.
- No motion when a page redraws after an edit; only on navigation and arrival.
- No marketing motion on reading pages: no count-ups, no scroll-pinned sections, no decorative drawing.

## DOM contracts

Scripts and tests depend on these; change them together.

- Conversation (`assistant.html`): `#core #center #cText #cPrev #side #sText #panel #controls #startBtn #typeInput`, `body[data-state]`, `body[data-docked]`; in the header `#stopBtn #stateLabel #viewToggle #clock #taskLine`.
- Rail (`nav.js`): `nav.rail`, `a.item[data-layer]` (`talk`, `ink`, `tools`, `tasks`, `settings`) with `aria-current="page"`, `#railFold #railSettings #talkDot #setDot`.
- Practice (`session.html`): `#steps #progressBar #coach #sayline #scaffold #viz #stateLabel #micinfo #interim #onboarding #controls #begin #typing #textInput #sendText #hint #details #detailsBody` and `body[data-state]`.
- `button.amber` is an old class name for the button that needs you. It is ice today; the name stays because tests use it.

## 跨端品牌 (one brand, product and website)

The product and the website share the wordmark, fonts, main colour, colour meanings and the voice dial. They may differ in page background (the website is light with dark sections, the product is dark) and corner radius.

| Meaning | Used for | On dark | On the website's light background |
|---|---|---|---|
| Brand and working state (orange) | listening, thinking, speaking, links, focus, inferred marks, the full stop in the wordmark | `#e8734a` | filled button `#c94f24` with white text; small text `#b8451c` |
| Needs you (ice) | confirmations, permissions, questions, conflicts, failures and unconfirmed results | `#8fe3f0` | not used: the contrast is too low. The website shows it only inside dark product demos |

- **Wordmark**: lowercase `gohan.` with an orange full stop, beside the waveform mark.
- **Fonts**: Geist, Geist Mono and Noto Sans SC, self-hosted. No font is loaded from a third party.
- **The dial**: the product's SVG is the only source. Anywhere else it must be labelled as a demo.
