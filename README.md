<p align="center"><img src="assets/logo.svg" alt="tender" width="120"></p>

# tender — agent workflow

Move a GitHub issue or Linear ticket to **ready**, and `tender` starts a Claude Code or Codex session for it: in its own git clone, inside the [nono](https://github.com/nolabs-ai/nono) sandbox, in a tmux window you can attach to. The agent implements the ticket, runs the tests, pushes `agent/<ID>` and writes a PR file; `tender` opens the PR, labelled `tender`, and moves the ticket to **In Review**.

- **Watch and steer locally.** `tmux attach -t tender`, or open its clone in your editor. Codex sessions are interactive, so they also land in the ChatGPT/Codex app history. Claude sessions run without Remote Control: they hold an inference-only token (nono's phantom, or the setup-token without a sandbox), which cannot open Remote Control sessions.
- **Runs where you are.** Directly on your machine (sandboxed by nono), or on a VM (`sandbox: "none"`, the VM is the boundary). Same code, same config.
- **No moving parts to babysit.** A small Bun + TypeScript program, no database server, state is the tracker, the tmux windows and the session clones (with no tracker, the [local hub](docs/config.md#local-hub)'s `tender.db`: back that up). Polls instead of webhooks, so nothing listens on a port.
- **Your setup, read-only.** Agents use your `CLAUDE.md`, `AGENTS.md` and skills, but run from their own config dirs (a fresh `<ID>.claude` per Claude ticket and `<ID>.codex` per ticket) and cannot modify yours.

![tender watch: ticket list with phase progress bars, selected ticket detail and live transcript](docs/dashboard.png)

![tender watch tree view: a ticket as a card with its phases as child cards, status pills and progress bars](docs/tree.png)

## Quick start

```bash
bun install
scripts/setup.sh owner/repo   # config dirs, .env, tender.json for these repos (no tracker; --github for issues and their labels), nono if a repo needs it, login check, `tender doctor`
scripts/run.sh                # preflight (dry run), then poll in the foreground
```

Details in [docs/setup.md](docs/setup.md).

## Features

- **[Picking up work](docs/lifecycle.md):** GitHub issues, Linear, Jira, Plane or ClickUp tickets and a hub's tasks with no ticket, side by side (with no tracker, `tender task new` and a [local hub](docs/config.md#local-hub) inside `tender run`); ready = the `agent` label plus `host:<host>` (or unlabelled with `defaultHost`); waits on open blockers; routes to an allowlisted repo; most urgent first; `maxConcurrent` and `maxInReview` limits.
- **[Running agents](docs/sandbox.md):** Claude Code or Codex per repo, sandboxed by nono in a tmux window per ticket, with its own clone, `agent/<ID>` branch, config dir and [Claude login refresh](docs/auth.md#claude-auth); [task types](docs/config.md#profile) (shipped: `planned`, `bug`, `docs`, `default`) pick instructions and agent (`agent-model:` / `agent-effort:` labels override) and get [ports and services](docs/sandbox.md#ports-and-services).
- **[While it works](docs/lifecycle.md#phases):** phases mirrored to sub-tickets, [questions](docs/lifecycle.md#questions) posted and answers and comments delivered back (also after [restarts](docs/lifecycle.md#restarts)), out-of-scope [findings](docs/lifecycle.md#findings) filed as tickets, stalls parked with `needs-human`.
- **[After the PR](docs/lifecycle.md#pr-feedback):** In Review, then [Ready to merge](docs/lifecycle.md#ready-to-merge) once clean; review comments, failed checks and conflicts go back to the session for up to `feedback.maxRounds`; [auto-merge](docs/auto-merge.md) `off`, `all`, `shadow` or `intelligent` per path; done tickets end their session and delete the clone once nothing is unpushed; canceled or reassigned ones end it and keep the clone.
- **[Parked](docs/watching.md#parked):** a `needs-human` ticket shows `parked: <reason>` (stall, feedback rounds, handoff, unposted question, label) in `status` and `⏸ parked` in `watch` (`waiting` and `question` win over it), from `<ID>.parked`.
- **[Notify](docs/config.md#top-level):** a `notify` command in `tender.json` runs on each `park`, `question` and `ready-to-merge` event with the event as JSON on stdin (ntfy, `notify-send`, …).
- **[Watching](docs/watching.md):** `status [--json]`, `team [--json]` (the hub's sessions and claims in your repos), the `watch` dashboard, `tail <ID>`, `tmux attach -t tender`, and [`open <ID>` / `resume <ID>`](docs/hand-off.md) to take a session over and give it back.
- **[Trust signals](docs/stats.md):** `stats` gives merge, revert and shadow numbers per path with trust recommendations; `stats --by type` adds merged, reverted, feedback rounds, parks and hours per task type.
- **[Checks](docs/setup.md#first-run-checklist):** `doctor` probes the sandbox boundaries in a throwaway nono sandbox (PASS, FAIL or SKIP per checklist line), and `scripts/setup.sh` runs it; `check [path]` validates a repo's `.tender/` against your profile.
- **[PR sweep](docs/prs.md):** `prs` closes orphan `agent/<ID>` PRs weekly and reports conflicting, failing, stale and ready-but-unmerged ones.
- **[Intake](docs/intake.md):** repo scripts that print JSON lines become deduped, sanitized tickets, ready only once `autoLabel` trusts them, rechecked after Done; [recurring tickets](docs/intake.md#recurring-tickets) too.
- **[Hub and nodes](docs/config.md#hub-and-node):** `hub serve` coordinates several machines (leases, areas, merge gate, tracker writes); `hub backup` and `hub restore` copy and swap its store; `join`, `task`, `feed` and `asks` on each node ([Hub API](docs/hub-api.md), [Deploying a hub](docs/deploying.md), [factory](docs/using-factory.md)).

## How it works

Every poll (default 60 s), `tender` looks for ready tickets (the `agent` label plus `host:<host>`) in the repos you allowlist, and for each one:

1. clones the repo and makes a session clone on branch `agent/<ID>`;
2. starts the agent in a tmux window, sandboxed by nono, with a prompt built from the ticket and the repo's `.tender/` config;
3. mirrors the agent's phases, questions and findings to the tracker;
4. opens the PR from the agent's PR file and moves the ticket to In Review, feeds review comments, failed checks and conflicts back to the session (relaunching it in the same clone if it has ended), and optionally auto-merges.

## History: `tender.db`

`run`, `once` and `open` append an event (start, claim, review, ready-to-merge, merged, done, park, stall, feedback-round, gate, handoff, question; `intake` adds intake-filed, judge, recheck, guardrail; `prs` adds pr-closed) to `<workspaceRoot>/tender.db`, a SQLite file in WAL mode. With tracker sources it is history for later stats, never state: the tracker stays the truth. With no sources it is also the [local hub](docs/config.md#local-hub)'s store, the only copy of its tasks, attempts and messages: never delete it, and copy it with `hub backup` and `hub restore`. It sits outside every session clone and is never granted to the sandbox. A failed write is logged and skipped; `--dry-run` writes nothing. On a host with tracker sources and no hub it can be deleted while nothing runs (with its `-wal` and `-shm` files); the next event creates a fresh one, though deleting it also drops the hub's owners, agents and tokens made by `hub owner-token` and `agent new` ([CLI](docs/config.md#cli)). [Intake](docs/intake.md) also keeps its seen keys and last runs there; without them the next intake run searches the tracker for each key again before filing.

## Docs

- [Setup](docs/setup.md): requirements, tracker, config, first run, running as a service, first-run checklist
- [Agent logins](docs/auth.md): Claude and Codex authentication
- [How it works](docs/lifecycle.md): the full poll lifecycle, repo routing, phases, findings, questions, PR feedback, Ready to merge
- [Auto-merge](docs/auto-merge.md): modes, trust per path, critical paths, escape hatches
- [Hand-off](docs/hand-off.md): `open` / `resume` to take a session over
- [Watching sessions](docs/watching.md): `status`, `watch`, `tail`, live state
- [Config reference](docs/config.md): `tender.json` and `.tender/config.yaml`
- [Clones, sandbox and cleanup](docs/sandbox.md): isolation details
- [Factory](docs/factory.md): what only tender does, the session environment rungs, what is left to skills, and the research behind it
- [Intake](docs/intake.md): scripts that file tickets from signals
- [Using tender with the factory](docs/using-factory.md): the agents factory preset's external-runner settings, recurring tickets from its jobs, and its run-log analytics
- [PR sweep](docs/prs.md): `tender prs`, orphan agent PRs and the weekly report
- [Hub API](docs/hub-api.md): the coordination hub's HTTP routes, auth, idempotency, limits and feed
- [Deploying a hub](docs/deploying.md): running the hub on an always-on host, provider-agnostic: network, install, headless logins, backups, verification
- [Trust signals](docs/stats.md): `tender stats`, per-path merge, revert and shadow numbers and recommendations
- [Code layout](docs/code-layout.md)
- Design notes: [agent questions](docs/agent-questions.md)
- [ADR 0001: company collaboration hub](docs/adr/0001-company-collaboration-hub.md): developers' local agents on the hub, what is shared, what was rejected, and the rollout
- [ADR 0002: hub, runner and developer roles](docs/adr/0002-roles-split.md): pull dispatch, runner death, joining, agent logins, and the rollout

## Status

Early and used by one person. Linux only; macOS is untested. Auto-merge and the sandbox are guard rails, not guarantees: read [Auto-merge](docs/auto-merge.md) before enabling it, and protect `baseBranch` on GitHub. Bugs and ideas: open an issue.

## License

[MIT](LICENSE)
