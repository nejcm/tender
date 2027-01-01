<p align="center"><img src="assets/tender-icon.png" alt="tender" width="200"></p>

# tender — agent workflow

Label a ticket ready (or create a local task) and `tender` starts a sandboxed Claude Code, Codex or Antigravity session in its own git clone and tmux window, opens a `tender`-labeled PR, and routes review comments, failing checks and merge conflicts back to the session.

> [!NOTE]
> **Early software**, used by one person. Linux primary ([macOS](docs/setup.md#1-requirements) is partial: unsandboxed Claude only). GitHub Issues and Linear are the primary trackers; [Plane](docs/trackers/plane.md) and [ClickUp](docs/trackers/clickup.md) have been tested live, while [Jira](docs/trackers/jira.md) and the [GitHub App](docs/deploying.md#github-app-for-cloud-workers) have not yet run against the real service. Licensed under [MITNC-1.0](LICENSE) (excludes Anthropic).

![tender watch: ticket list with phase progress bars, selected ticket detail and live transcript](docs/dashboard.png)

## Quick start

**Prerequisites (Linux):** [`bun`](https://bun.sh) (>= 1.3.14, CI runs 1.4.4), `git` >= 2.49, [`gh`](https://cli.github.com) >= 2.94 (logged in), `tmux`, [`nono`](https://github.com/nolabs-ai/nono) >= 0.83 (installed by setup when a repo uses sandboxing), and at least one agent CLI (`claude`, `codex` or `agy`) — full list in [docs/setup.md](docs/setup.md#1-requirements).

```bash
git clone https://github.com/nejcm/tender && cd tender
bun install
scripts/setup.sh owner/repo   # config dirs, .env, tender.json (no tracker; --github for issues and labels), nono, login check, `tender runner doctor`
bun tender.ts task new owner/repo "Fix the typo in the README"   # without a tracker; with one, label a ticket instead
scripts/run.sh                # preflight (tender runner doctor), then poll in the foreground
```

Until its first PR opens, `run` prints progress as each step completes:

```text
First task: T-1 Fix the typo in the README
  ok  claimed
  ok  session started     tender runner tail T-1
  ..  PR opened
```

In the docs and in messages, `tender` stands for `bun tender.ts` in this clone.

With a tracker, label a ticket `type:planned` and its session posts a plan and asks for your approval before writing code. Reply on the ticket to approve or ask for changes; [First run](docs/setup.md#5-first-run) explains whose replies count and how to answer from the terminal. Full setup details are in [docs/setup.md](docs/setup.md).

> [!WARNING]
> This runs a [local hub](docs/config.md#local-hub), which coordinates only this machine. Before a second machine works the same tracker, run `tender hub serve` on one host and point every other at it with `runner.hub`, as [Scaling out](docs/deploying.md#scaling-out) describes; two local hubs on one tracker each start the same ticket.

> [!IMPORTANT]
> **Subscription sign-ins are subject to your provider's terms.** tender runs the official Claude Code, Codex or Antigravity CLI with the login you provide; your provider's terms for that plan still apply and can change. A subscription login is for one person: do not point a shared runner, pool, or multi-human hub at it, and do not copy one Claude `setup-token` across hosts or cloud pods. For shared or ephemeral runners use [API keys](docs/auth.md#api-keys), and see [Terms of service](docs/auth.md#terms-of-service) before choosing a source.

## Why tender?

Inspired by [Vercel Board](https://github.com/vercel/board) and [multica](https://github.com/multica-ai/multica), tender takes a local-first, minimal-ops approach:

- **No server or web UI to babysit.** A single Bun + TypeScript program with no database server and no inbound webhooks — state stays in your tracker, tmux windows, session clones, and one SQLite store (`tender.db` or `hub.db`).
- **Watch, steer, and hand off locally.** Attach directly with `tmux attach -t tender`, inspect the `watch` TUI, or take a session over and hand it back with [`runner open` / `runner resume`](docs/hand-off.md). Codex sessions stay interactive in your app history; Claude sessions run with an inference-only token (no Remote Control).
- **Sandboxed with your setup read-only.** Agents inherit your `CLAUDE.md`, `AGENTS.md` and allowlisted skills from fresh per-ticket config dirs (`<ID>.claude`, `<ID>.codex`, `<ID>.antigravity`) inside the [nono](https://github.com/nolabs-ai/nono) Linux sandbox (or `sandbox: "none"` on a VM; sessions then read what your user can).
- **Closed PR feedback loop.** Review comments, failed checks and merge conflicts automatically reopen the ticket for a fresh feedback round, up to `feedback.maxRounds`, with optional path-based [auto-merge](docs/auto-merge.md).

## Key capabilities

- **[Trackers and local tasks](docs/lifecycle.md):** works GitHub Issues, Linear, Plane, ClickUp, Jira (untested live) and local `tender task new` tasks side by side; respects blockers, repo allowlists, priority, `maxConcurrent`, `maxInReview` and `startWindow`.
- **[Sandboxed runs and task types](docs/sandbox.md):** Claude Code, Codex or Antigravity per repo, with shipped profiles (`planned`, `bug`, `docs`, `default`), `agent-model:` / `agent-effort:` / `skill:` labels, isolated ports/services, and `runner doctor` sandbox boundary probes.
- **[Phases, questions, findings and alerts](docs/lifecycle.md#phases):** mirrors phases to sub-tickets, routes [questions](docs/lifecycle.md#questions) and answers back across restarts, files out-of-scope [findings](docs/lifecycle.md#findings), parks stalls with `needs-human`, and triggers `runner.notify` commands (`notify-send`, `osascript`, `ntfy`).
- **[Watching, trust signals and PR hygiene](docs/watching.md):** `status`, `team`, `watch` TUI, `runner tail`, [`stats`](docs/stats.md) (merge/revert/shadow trust numbers by path, task type or agent), and weekly [`prs`](docs/prs.md) orphan sweeps.
- **[Signal-driven intake](docs/intake.md):** repo scripts emitting JSON lines become deduped, sanitized tickets (and recurring tickets), auto-labeled only once trusted.
- **[Single host to multi-host hub](docs/config.md#hub):** starts as an in-process [local hub](docs/config.md#local-hub) inside `tender runner run`; scales out to `hub serve` with `node`, autoscaled runner [`pool new`](docs/deploying.md#runner-pools), and `hub backup` / `hub restore`.

![tender watch, one ticket maximised: a card for the ticket with its phases as child cards, status pills and progress bars, above its fields and the live transcript](docs/tree.png)

## How it works

The hub (`hub serve`, or a [local hub](docs/config.md#local-hub) inside `tender runner run` when no `runner.hub` is configured) polls trackers every 20 s and creates a task per ready ticket (`readyLabel`, default `agent`, or assignment to the tracker user on Jira, Plane and ClickUp; see [`sources`](docs/config.md#sources)). Every `runner.pollIntervalMs` (default 60 s), a runner claims open tasks in its allowlisted repos up to its free slots (and long-polls between passes), and for each:

1. clones the repo and creates a session clone on branch `agent/<ID>`;
2. starts the agent in a tmux window, sandboxed by nono, with a prompt built from the ticket and the repo's `.tender/` config;
3. mirrors the agent's phases (for types that opt in), questions and findings to the tracker;
4. opens the PR from the agent's PR file and moves the ticket to In Review, ending the claim; review comments, failed checks and conflicts reopen the ticket as a feedback round in a fresh clone of the pushed branch, and the hub optionally auto-merges.

Beside the task prompt, tender adds its own workflow instructions plus progress, hand-off and report files (and an optional independent review step).

Events, hub state and intake tracking live in a SQLite WAL store (`hub.db` if set, else `<workspaceRoot>/tender.db`). Never delete a live hub's store — back it up with `hub backup` and `hub restore`. See [History: `tender.db`](docs/config.md#history-tenderdb) for details.

## Docs

- [Setup](docs/setup.md): requirements, tracker, config, first run, running as a service, first-run checklist
- [Agent logins](docs/auth.md): Claude, Codex and Antigravity authentication
- [How it works](docs/lifecycle.md): the full poll lifecycle, repo routing, phases, findings, questions, PR feedback, Ready to merge
- [Auto-merge](docs/auto-merge.md): modes, trust per path, critical paths, escape hatches
- [Hand-off](docs/hand-off.md): `open` / `resume` to take a session over
- [Watching sessions](docs/watching.md): `status`, `watch`, `tail`, live state
- [Config reference](docs/config.md): `tender.json`, `.tender/config.yaml` and [`tender.db`](docs/config.md#history-tenderdb)
- Trackers: [GitHub](docs/trackers/github.md), [Linear](docs/trackers/linear.md), [Jira](docs/trackers/jira.md), [Plane](docs/trackers/plane.md), [ClickUp](docs/trackers/clickup.md): setup, webhooks, rate limits; [tracker plugins](docs/tracker-plugins.md) for any other
- [Clones, sandbox and cleanup](docs/sandbox.md): isolation details
- [Factory](docs/factory.md): what only tender does, the session environment rungs, what is left to skills, and the research behind it
- [Intake](docs/intake.md): scripts that file tickets from signals
- [Using tender with the factory](docs/using-factory.md): the agents factory preset's external-runner settings, recurring tickets from its jobs, and its run-log analytics
- [PR sweep](docs/prs.md): `tender prs`, orphan agent PRs and the weekly report
- [Hub API](docs/hub-api.md): the coordination hub's HTTP routes, auth, idempotency, limits and feed
- [Deploying a hub](docs/deploying.md): running the hub on an always-on host, provider-agnostic: network, install, headless logins, backups, verification
- [Trust signals](docs/stats.md): `tender stats`, per-path merge, revert and shadow numbers and recommendations
- [End-to-end runs](docs/e2e.md): the throwaway setup, the reset script and the live scenario checklist
- [Code layout](docs/code-layout.md)
- Design notes: [agent questions](docs/agent-questions.md)
- [ADRs](docs/adr/): why tender is shaped as it is, and what was rejected: [one hub](docs/adr/0001-one-hub.md), [dispatch and leases](docs/adr/0003-dispatch-and-leases.md), [runner identity](docs/adr/0004-runner-identity.md), [review rounds](docs/adr/0005-review-rounds.md), [agent logins](docs/adr/0006-agent-logins.md), [collaboration](docs/adr/0007-collaboration.md), [one binary, one config](docs/adr/0009-one-binary-one-config.md), [store migrations](docs/adr/0010-store-migrations.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## Status

Auto-merge and the sandbox are guard rails, not guarantees: read [Auto-merge](docs/auto-merge.md) before enabling it, and protect `baseBranch` on GitHub. Bugs and ideas: open an issue.

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)

The exclusion covers Anthropic, its affiliates, and people or systems acting for them. Anyone else may use tender under the licence, also with Claude Code or another tool of their choice, as long as it is not for Anthropic's purposes.
