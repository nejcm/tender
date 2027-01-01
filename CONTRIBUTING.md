# Contributing to tender

## Setup

Requires [Bun](https://bun.sh) (CI runs 1.4.4) and `tmux` on Linux (`macOS` is partial; see [docs/setup.md](docs/setup.md#1-requirements)). From a fresh clone:

```bash
bun install --frozen-lockfile
bun run typecheck
bun run test
```

## Checks

- Typecheck: `bun run typecheck`
- Single test file while working: `bun test <path>` (for example `bun test tests/docs-sync.test.ts`)
- Full test suite (4 processes, matching CI): `bun run test`

Tests fake network calls through `io.fetch` and use `tests/preload.ts` to stay off your local tmux server. Never start `tender runner run`, `tender node`, or `tender hub serve` against a live tracker or hub while developing a change.

## Conventions

- Put tests for new modules in `tests/<area>-<name>.test.ts` and shared fakes in `tests/helpers.ts`.
- Keep docs and `.agents/skills/` updated with behavior changes; `tests/docs-sync.test.ts` verifies config keys, documented commands/flags, relative links, and `.claude/skills/` symlinks.
- Pull request titles must use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) (`feat`, `fix`, `refactor`, `perf`, `docs`, `test`, `chore`, with `!` for breaking changes), checked by CI.
- See [AGENTS.md](AGENTS.md) and [docs/code-layout.md](docs/code-layout.md) for codebase structure and rules.

## Reporting bugs and security issues

Open a GitHub issue for bugs and ideas. For security vulnerabilities, report privately via [SECURITY.md](SECURITY.md).
