# Security policy

## Report a problem privately

Please don't open a public issue. Use GitHub's private form: on the repository's **Security** tab, choose **Report a vulnerability**, or open <https://github.com/gohan-labs/gohan/security/advisories/new>. Only you and the maintainers can see the report.

Please include:

- what an attacker could do, and what they need first;
- the steps to reproduce it, with made-up data;
- the commit you tested, and your macOS, Node.js and browser versions.

Never include real keys, mail, conversations or other people's data. If a key of yours may have leaked, revoke it with the provider first.

This is a small project, so we can't promise a response time. We will tell you when we have confirmed the problem and when a fix is available. Please give us a chance to fix it before you publish details. There is no bug bounty.

## Supported versions

There are no releases yet. Only the latest commit on `main` receives fixes.

## What counts

Examples we want to hear about:

- a website, or another device on the network, reaching Gohan's local server;
- text in a mail, web page or document making Gohan act without your confirmation;
- a key or token written to a log, sent to the wrong place or shown on a page;
- Claude Code or Codex reading files that Gohan is meant to keep from them.

The design and its known limits are described in [docs/security-model.md](docs/security-model.md). For example, Gohan does not protect its files from other programs that run as the same macOS user. Problems in a provider's own service should go to that provider.
