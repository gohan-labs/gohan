# Instructions for coding agents

These rules apply to any AI coding agent working in this repository. People should read [CONTRIBUTING.md](CONTRIBUTING.md).

Gohan is a personal voice assistant that runs on the user's own Mac: a local Node.js server, a browser interface, and small Swift helpers. Treat every checkout as if its owner also uses it as their real assistant.

## Commands

```sh
npm ci
npm run typecheck
npm test
npx tsx --test --test-timeout=60000 tests/guard.test.ts   # one file; always set the timeout
npm run probe:deny   # after changing the forbidden-read rules; free, needs the claude and codex command-line tools
```

`npm test` writes and deletes one temporary item in the real login Keychain. It does not read this checkout's `data/` or `.env` (the leaked-token check scans a temporary folder of made-up files). If `data/` or `.env` exists in this checkout, still ask the user before running the full suite, or run it in a separate clone.

To run the server, always use the separate copy described in CONTRIBUTING.md ("Run a separate copy of the app"). Stop it and delete its temporary folders when you finish.

## Safety rules

**Real data**
- Do not read, change or print: `.env`, `data/`, `~/Documents/Jarvis`, the Keychain, `~/.claude/projects`, `~/.codex/sessions`.
- Do not use, restart or stop anything on port 4321. It may be the user's running assistant.
- Use made-up data in tests, examples, commits and issues. Never include real names, addresses, messages, keys or home-folder paths.

**Ask the user first**
- Before any paid or subscription call: models, speech, Claude Code or Codex. This includes `npm run probe:codex`, `npm run nightly -- --review`, and `npm run exp:voice-lines -- --run`.
- Before installing or removing a scheduled job, linking an account, pushing, publishing, or sending anything outside this Mac.

**Product guarantees: do not weaken them.** If a task seems to require it, stop and ask.
- The server listens on `127.0.0.1` only, and checks the Host, Origin and session cookie (`src/server/guard.ts`).
- Actions that can't be undone (sending mail, inviting people, merging changes) always need the user's click. Undoable ones need it too, unless the user chose not to be asked again. The model must not be able to confirm for them (`src/core/actions.ts`).
- Text from mail, web pages, documents and other tools is untrusted: it is reported, never followed as instructions.
- Keys never appear in logs, pages, process arguments or error messages.
- Reading a project requires the user's permission for that project. The forbidden folders in `src/core/sources.ts` stay forbidden.
- Transcripts are not rewritten automatically.

**Old names.** Gohan was called Jarvis. Keep existing identifiers: `~/Documents/Jarvis`, `JARVIS_DOCS_ROOT`, Keychain services, launchd labels, tmux sockets, calendar metadata and cloud folder names. Renaming them cuts users off from their data.

## Code

- TypeScript in strict mode, run directly with `tsx`; there is no build step. The interface in `src/web/` is plain HTML, CSS and JavaScript, with no framework.
- `src/core/` holds the logic, `src/server/` the HTTP server, `src/web/` the interface, `tools/` the Swift helpers and the Chrome extension, `tests/` the unit tests, and `tests/e2e/` the Python browser tests.
- Tests use `node:test`. Pass in replacements for the network, clock, Keychain and child processes; don't call the real ones.
- Follow the style of the surrounding code. Keep changes small, don't refactor unrelated code, and don't add a dependency without asking.
- Start child processes with an argument array, never a shell string built from data.
- Text shown to the user is Simplified Chinese in plain words. Code and comments are in English.

## Browser tests

- Use a temporary `SP_DATA_DIR`, a temporary home folder and a free port.
- No sound may reach the speakers. Use muted Chromium together with `SILENCE_JS` from `tests/e2e/sim_audio.py`.
- Clean up the server and temporary files, also when the test fails.

## Before you say it is done

- Run the type check and the relevant tests, and report exactly what you ran and what you did not.
- For a bug fix, check that the new test fails without the fix, and for the expected reason.
- If a test fails only sometimes, find the cause. Don't rerun it until it passes.
- Passing tests do not prove that a real microphone, a real account or a clean Mac works. Say so.
- Stage files by name, not with `git add -A`. Don't discard changes you didn't make. Commits need a `Signed-off-by` line from the person submitting them; don't add one for somebody else.
