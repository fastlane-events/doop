https://github.com/doop-design/doop

# doop

## Shared Fastlane instructions

Before working in this repository, read `/Users/dimitri/Code/faslane/AGENTS.md`
when present. This is the shared guidance for Dimitri's local Fastlane workspace;
it lives outside this Git root and is not automatically loaded by every agent.
If it is absent in another checkout, follow this repository's instructions.
`AGENTS.md` is authoritative here; `CLAUDE.md` is a relative symlink to it.

## Working agreements

- Only branch, commit, push or open a PR when Dimitri asks.
- Other agents share these checkouts. Never use `git stash`, `git checkout .`,
  `git reset --hard` or `git clean` to discard work.
- Product ticket work belongs in a dedicated worktree or stack, not the main checkout.
- Ask before running commands on the live box or Mac mini (`ssh fastlane-hz*`, `mini`).

Before editing, read `.context/INDEX.md` and its root references:
`.context/TECHSTACK.md`, `.context/DESIGN.md`, `.context/RELEASE.md` and
`.context/CODESTYLE.md`. Read linked specs/plans relevant to the task.
These are explicit read instructions for both assistants, not implicit imports.

Doop is the open-source alternative to Paper.design: a multiplayer design canvas for humans and AI
agents. Every design lives on a shareable Canvas (`/c/<id>`) holding Frames - artboards that
render real HTML in sandboxed iframes. People edit in the browser; AI agents edit through the
built-in MCP server, streaming designs in live. Everyone sees cursors, presence, frame edits, agent
status, and an activity feed in realtime over one WebSocket room per canvas.

## Tech stack

TypeScript/React/Express/Postgres (drizzle), realtime over `ws`, MCP server for agent access, Tauri
desktop shell. Full details in `.context/TECHSTACK.md`, which `.context/INDEX.md` links.

Always use the `clean-code:typescript` skill when writing or reviewing TypeScript code in this
repo.

## First-time setup after clone

```bash
bun install
bun run dev   # zero-config: embedded Postgres (pglite), server + web concurrently
```

Or self-host via Docker: `docker compose up` (real Postgres, port 4400).

Node must match `.node-version`; the test suite refuses to start on another major. The app is at
http://localhost:4300 (API on 4400), and `.claude/launch.json` names it `dev` for the preview
tools. A second copy, such as another worktree, takes other ports: `PORT=4401 VITE_PORT=4301 bun run dev`.

## Project layout

```
src/               - React frontend (Vite entry: index.html)
src/components/ui/ - shadcn-generated UI primitives
src/pages/         - route-level pages
src/hooks/         - React hooks
src/lib/           - client-side utilities
server/            - Express backend, WebSocket room, MCP server, better-auth
server/db/         - drizzle-orm schema (schema.ts, auth-schema.ts) and migrations
shared/            - types/utilities shared between server and client
desktop/           - Tauri desktop app wrapper
desktop/src-tauri/ - Rust side of the desktop app (system webview: Windows, Linux)
desktop/src-tauri-chromium/ - the same Rust sources on Chromium (CEF): the macOS app
scripts/           - repo maintenance scripts
tests/             - vitest test suite
```

## Language

TypeScript. Always use the `clean-code:typescript` skill when writing or reviewing TypeScript
code. Formatter and lint rules are captured in `.context/CODESTYLE.md`, which `.context/INDEX.md`
links.
