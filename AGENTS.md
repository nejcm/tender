# Agent Instructions

tender starts sandboxed Claude Code or Codex sessions for ready tracker tickets and coordinates agents through a hub. Bun + TypeScript, no build step. Docs index: [README.md](README.md#docs); module map: [docs/code-layout.md](docs/code-layout.md).

- Never start `tender run`, `node` or `hub serve` against a real tracker or hub to try a change; tests fake both.
- A new module gets its own `tests/<area>-<name>.test.ts`; shared fakes go in `tests/helpers.ts`.
- A change to behaviour updates the docs and `.agents/skills/` that describe it in the same change; tests check only keys, routes, commands, flags and links.
