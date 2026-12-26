# Agent Instructions

tender starts sandboxed Claude Code, Codex or Antigravity sessions for ready tracker tickets and coordinates agents through a hub. Bun + TypeScript, no build step. Docs index: [README.md](README.md#docs).

- Alpha: until the first deployed hub, changes need no backwards compatibility (stores, hub API, node protocol, config); break and simplify freely.
- Fresh clone: run `bun install --frozen-lockfile` before the first `bun run typecheck` or `bun test` (a session clone starts without `node_modules`).
- Full suite: `bun run test`, four processes as in CI; `bun test <file>` for one file. While working, run only the affected test files.
- Never start `tender runner run`, `node` or `hub serve` against a real tracker or hub to try a change; tests fake both.
- Open design or product questions: if `.plans/research/` exists (local only), check how board, cookout and multica handle it first.
- Live checks for a change: [.agents/skills/verify-tender](.agents/skills/verify-tender/SKILL.md).
- A new module gets its own `tests/<area>-<name>.test.ts`; shared fakes go in `tests/helpers.ts`.
- Tests fake network calls through `io.fetch`; `tests/preload.ts` keeps them off the developer's tmux server.
- A change to behaviour updates the docs and `.agents/skills/` that describe it in the same change; tests check only keys, routes, commands, flags and links.
- Commits follow Conventional Commits (`feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`); CI checks only the PR title. The PR title becomes the commit subject on `main` and sets the version: `feat` minor, `!` breaking, else patch.
