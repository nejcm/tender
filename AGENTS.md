# Agent Instructions

tender starts sandboxed Claude Code or Codex sessions for ready tracker tickets and coordinates agents through a hub. Bun + TypeScript, no build step. Overview: [README.md](README.md).

## Commands

- `bun run typecheck` and `bun test`: what CI runs; both must pass.
- `bun test tests/<module>.test.ts`: one module's tests.
- Never start `tender run`, `node` or `hub serve` against a real tracker or hub to try a change.

## Rules

- Core code never names a tracker or a code host: tracker code lives in `src/trackers/`, code-host calls (`gh`, GitHub URLs) in `src/forges/`. `tests/boundary.test.ts` enforces it.
- One test file per module in `tests/`; shared fakes in `tests/helpers.ts`. Tests fake network calls through `io.fetch`; `tests/preload.ts` keeps them off the developer's tmux server.
- A change that adds or alters a feature, command, flag, config key, API route or contract updates, in the same change, the docs below and every skill in `.agents/skills/` that describes it. `.claude/skills/` holds symlinks to them; add one for a new skill.
- Commits follow Conventional Commits (`feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`).

## Docs

| Doc | Covers |
|---|---|
| [code-layout.md](docs/code-layout.md) | where each module lives and which test covers it; start here |
| [config.md](docs/config.md) | every `tender.json` and `.tender/` key |
| [setup.md](docs/setup.md) | install, configure, run |
| [lifecycle.md](docs/lifecycle.md) | a poll, from a ready ticket to a merged PR |
| [sandbox.md](docs/sandbox.md) | clones, the nono sandbox, cleanup |
| [auth.md](docs/auth.md) | agent logins |
| [auto-merge.md](docs/auto-merge.md) | when tender merges a PR |
| [hand-off.md](docs/hand-off.md) | `open` / `resume`: moving a ticket's work to a human |
| [agent-questions.md](docs/agent-questions.md) | an agent asking on its ticket |
| [hub-api.md](docs/hub-api.md) | the hub's HTTP API, scopes, errors |
| [deploying.md](docs/deploying.md) | running a hub on an always-on host |
| [intake.md](docs/intake.md) | intake rules that file tickets from signals |
| [tracker-plugins.md](docs/tracker-plugins.md) | the tracker `Adapter` contract and plugins; [trackers/](docs/trackers) per tracker |
| [prs.md](docs/prs.md) | the weekly PR sweep |
| [stats.md](docs/stats.md) | `tender stats` trust signals |
| [watching.md](docs/watching.md) | `status` / `watch` dashboard |
| [factory.md](docs/factory.md), [using-factory.md](docs/using-factory.md) | tender with skill-driven repos |
| [adr/](docs/adr) | architecture decisions |
| [model/](docs/model) | TLA+ model of hub tasks |

## Skills

`.agents/skills/`: `tender-setup` (onboard a repo), `tender-maintain` (repair a repo's config), `tender-hub` (work through a hub), `tender-tracker` (add a tracker adapter).
