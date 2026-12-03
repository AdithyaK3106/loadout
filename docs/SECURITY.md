# Security model

Loadout runs on your machine, as you. It makes no network calls except `loadout library sync` (downloads pinned archives from GitHub over HTTPS), the update check and `loadout ai update` (applied only after your yes) and the downstream MCP servers you activate.

## What it protects against

- **Third-party add-on content.** Library items are pinned to an exact upstream commit and a SHA-256 of the extracted content. The registry lock is checked again before every activation; a mismatch means the item is not activated. Items marked `community` do nothing until you add them with `loadout ai add --from`, which shows a review first.
- **Prompt injection through loadout's own messages.** Text that loadout adds to Claude's context comes from fixed templates and registry fields (names, one-line summaries), not from free text written by the scout or by add-ons. The scout's own reasons are never sent back to the model.
- **Unsafe file handling.** Links and copies go only into loadout-owned names (`lo-*`), never over a file you made, and are removed only if unchanged. Archives are read by an own reader that rejects links, absolute paths and `..`. Plugin migration refuses skill folders that contain links.
- **Secrets.** Values are read from stdin, stored in the OS keyring (or a 0600 file if there is none), never put on a command line or in an environment you did not ask for, never written to events or logs.
- **Hook calls.** The hooks carry a random token that is rotated on every install; calls without it are ignored.

## What it does not protect against

- A malicious add-on you chose to trust, or a malicious MCP server you activated: both run with your permissions. A write to an MCP server needs your yes in Claude Code's own dialog, once per server per session (headless runs: only servers you list in `headless.approve_write`), but a read-only tool can still return hostile text to the model.
- Someone who can already write to your `~/.claude` folder or your user account.
- A compromised release host, at first install: the install scripts check the SHA-256 listed next to the binary, which whoever controls the host can change. `loadout ai update` is stronger: it installs only what the ed25519-signed release manifest names, checked against the key built into your binary, and never moves to an older release unless you name it.
- Someone who holds the release signing key.

## Reporting a problem

Open a private security advisory on the GitHub repository, or contact the maintainer directly. Please do not post exploit details in a public issue.
