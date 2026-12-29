<p align="center"><img src="assets/tender-icon.png" alt="tender" width="200"></p>

# tender — agent workflow

Move a GitHub, Linear, Jira, Plane or ClickUp ticket to **ready**, and `tender` starts a Claude Code, Codex or Antigravity session for it: in its own git clone, inside the [nono](https://github.com/nolabs-ai/nono) sandbox, in a tmux window you can attach to. The agent implements the ticket, runs the tests, pushes `agent/<ID>` and writes a PR file; `tender` opens the PR, labeled `tender`, and moves the ticket to **In Review**. A single host runs a [local hub](docs/config.md#local-hub) inside `tender runner run`; several hosts each run a `node` of one served hub.

- **Watch and steer locally.** `tmux attach -t tender`, or open its clone in your editor. Codex sessions are interactive, so they also land in the ChatGPT/Codex app history. Claude sessions run without Remote Control: they hold an inference-only token (nono's phantom, or the setup-token without a sandbox), which cannot open Remote Control sessions.
- **Runs where you are.** Directly on your machine (sandboxed by nono), or unsandboxed (`sandbox: "none"`, on a VM or your own machine; sessions then read what your user can, a local hub's store included). Same code, same config.
- **No moving parts to babysit.** A small Bun + TypeScript program, no database server, state is the tracker, the tmux windows and the session clones (on a host whose runner names no hub URL in `runner.hub`, the [local hub](docs/config.md#local-hub)'s store, `hub.db` if set, else `tender.db`: back that up). Polls instead of webhooks, so nothing listens on a port.
- **Your setup, read-only.** Agents use your `CLAUDE.md`, `AGENTS.md` and skills, but run from their own config dirs (a fresh `<ID>.claude` per Claude ticket, `<ID>.codex` per ticket and `<ID>.antigravity` per Antigravity ticket) and cannot modify yours.

![tender watch: ticket list with phase progress bars, selected ticket detail and live transcript](docs/dashboard.png)

![tender watch, one ticket maximised: a card for the ticket with its phases as child cards, status pills and progress bars, above its fields and the live transcript](docs/tree.png)

## Quick start

On Linux with `bun`, `git`, `gh` (logged in), `tmux` and an agent CLI ([versions and the rest](docs/setup.md#1-requirements)):

```bash
git clone https://github.com/nejcm/tender && cd tender
bun install
scripts/setup.sh owner/repo   # config dirs, .env, tender.json for these repos (no tracker; --github for issues and their labels), nono if a repo needs it, login check, `tender runner doctor`
bun tender.ts task new owner/repo "Fix the typo in the README"   # without a tracker; with one, label a ticket instead
scripts/run.sh                # preflight (tender runner doctor), then poll in the foreground
```

In the docs and in messages, `tender` stands for `bun tender.ts` in this clone.

With a tracker, label a ticket `type:planned` and its session posts a plan and asks for your approval before it writes code.
Reply on the ticket to approve the plan or ask for changes; [First run](docs/setup.md#5-first-run) says whose replies count and how to answer from the terminal.

Details in [docs/setup.md](docs/setup.md).

> [!WARNING]
> This runs a [local hub](docs/config.md#local-hub), which coordinates only this machine. Before a second machine works the same tracker, run `tender hub serve` on one host and point every other at it with `runner.hub`, as [Scaling out](docs/deploying.md#scaling-out) describes; two local hubs on one tracker each start the same ticket.

> [!IMPORTANT]
> **Subscription sign-ins are subject to your provider's terms.** tender runs the official Claude Code, Codex or Antigravity CLI with the login you provide; your provider's terms for that plan still apply and can change. A subscription login is for one person: do not point a shared runner, pool, or multi-human hub at it, and do not copy one Claude `setup-token` across hosts or cloud pods. For shared or ephemeral runners use [API keys](docs/auth.md#api-keys), and see [Terms of service](docs/auth.md#terms-of-service) before choosing a source.

## Features

- **[Picking up work](docs/lifecycle.md):** a runner works only its hub's tasks: GitHub issues, Linear, Jira, Plane or ClickUp tickets the hub takes in from its `sources`, and tasks with no ticket such as `tender task new`'s, side by side; on a runner with no `runner.hub`, a [local hub](docs/config.md#local-hub) inside `tender runner run` does the intake, so a solo host works ticketed tasks too. A tracker ticket is ready with the source's `readyLabel` (default `agent`; Jira, Plane and ClickUp also take one assigned to the tracker user); a task waits on its ticket's open blockers; routes to an allowlisted repo; most urgent first; `maxConcurrent` and `maxInReview` limits, and an optional `startWindow` of hours in which new sessions start.
- **[Running agents](docs/sandbox.md):** Claude Code, Codex or Antigravity per repo, sandboxed by nono in a tmux window per ticket, with its own clone, `agent/<ID>` branch, config dir and [Claude token](docs/auth.md#claude-auth); [task types](docs/config.md#profile) (shipped: `planned`, `bug`, `docs`, `default`) pick instructions and agent (`agent-model:` / `agent-effort:` labels override; `skill:` labels request host-allowlisted skills) and get [ports and services](docs/sandbox.md#ports-and-services).
- **[While it works](docs/lifecycle.md#phases):** phases mirrored to sub-tickets for types that opt in, [questions](docs/lifecycle.md#questions) posted and answers and comments delivered back (also after [restarts](docs/lifecycle.md#restarts)), out-of-scope [findings](docs/lifecycle.md#findings) filed as tickets, stalls parked with `needs-human`.
- **[After the PR](docs/lifecycle.md#pr-feedback):** In Review, then [Ready to merge](docs/lifecycle.md#ready-to-merge) once clean; review comments, failed checks and conflicts go back to the session for up to `feedback.maxRounds`; [auto-merge](docs/auto-merge.md) `off`, `all`, `shadow` or `intelligent` per path; done tickets end their session and delete the clone once nothing is unpushed; ones closed as not planned or reassigned end it and keep the clone.
- **[Parked](docs/watching.md#parked):** a `needs-human` ticket shows `parked: <reason>` (stall, handoff, unposted question, label) in `status` and `■ parked` in `watch` (`waiting` and `question` win over it), from `<ID>.parked`.
- **[Notify](docs/config.md#runner):** a `runner.notify` command in `tender.json` runs on each `park`, `question`, `ready-to-merge` and `agent-paused` event (`runner.notifyOn` picks the kinds and can add `merged`) with the event as JSON on stdin and a ready-to-show message (ntfy, `notify-send`, `osascript`; `tender runner notify-test` tries it).
- **[Watching](docs/watching.md):** `status [--all] [--json]`, `team [--json]` (the hub's sessions and claims in your repos), the `watch` dashboard, `runner tail <ID>`, `tmux attach -t tender`, and [`runner open <ID>` / `runner resume <ID>`](docs/hand-off.md) to take a session over and give it back.
- **[Trust signals](docs/stats.md):** `stats` gives merge, revert and shadow numbers per path with trust recommendations; `stats --by type` adds merged, reverted, feedback rounds, parks, hours and per-phase wall time per task type; `stats --by agent` adds the same counts, without phases, per agent and model.
- **[Checks](docs/setup.md#sandbox-checks):** `runner doctor` probes the sandbox boundaries in a throwaway nono sandbox (PASS, FAIL or SKIP per checklist line), and `scripts/setup.sh` runs it; `check [path]` validates a repo's `.tender/` against your profile.
- **[PR sweep](docs/prs.md):** `prs` closes orphan `agent/<ID>` PRs weekly and reports conflicting, failing, stale and ready-but-unmerged ones.
- **[Intake](docs/intake.md):** repo scripts that print JSON lines become deduped, sanitized tickets, ready only once `autoLabel` trusts them, rechecked after Done; [recurring tickets](docs/intake.md#recurring-tickets) too.
- **[Hub and nodes](docs/config.md#hub):** `hub serve` coordinates several machines (leases, areas, merge gate, tracker writes); `hub backup` and `hub restore` copy and swap its store; `pool new` mints a secret autoscaled runners [enroll](docs/deploying.md#runner-pools) with; `join`, `task`, `feed` and `asks` on each node ([Hub API](docs/hub-api.md), [Deploying a hub](docs/deploying.md), [factory](docs/using-factory.md)).

## How it works

The hub, `hub serve` or a [local hub](docs/config.md#local-hub) inside `tender runner run` on a host whose runner names no hub URL, polls the trackers every 20 s and makes a task per ready ticket (the source's `readyLabel`, default `agent`, or on Jira, Plane and ClickUp assignment to the tracker user; see [`sources`](docs/config.md#sources)); `host:` is an ordinary label, and a runner takes only tasks its token's [runner scopes](docs/hub-api.md#requests) cover (repos, kinds, labels) and that no `runner:<name>` label [routes](docs/hub-api.md#routing) to another runner. Every `runner.pollIntervalMs` (default 60 s) `tender`'s pass claims the hub's open tasks in the repos you allowlist, up to its free slots (and long-polls for more between passes), and for each:

1. clones the repo and makes a session clone on branch `agent/<ID>`;
2. starts the agent in a tmux window, sandboxed by nono, with a prompt built from the ticket and the repo's `.tender/` config;
3. mirrors the agent's phases (for types that opt in), questions and findings to the tracker;
4. opens the PR from the agent's PR file and moves the ticket to In Review, ends the claim; review comments, failed checks and conflicts reopen the ticket as a feedback round (any runner, always in a fresh clone of the pushed branch), and the hub optionally auto-merges.

On an average task, tender's own prompt instructions and progress, hand-off and report files add roughly 4–8% to the agent's token use (not counting the independent review its instructions ask for).

## History: `tender.db`

`run` and `open` record an event (start, claim, phase, review, ready-to-merge, merged, done, park, stall, feedback-round, gate, handoff, question, agent-paused; `intake` adds intake-filed, judge, recheck, guardrail; `prs` adds pr-closed; `run` also sends [warning](docs/hub-api.md#run-log) when a run file it wrote does not read back). A runner sends its events to its hub (on a [local hub](docs/config.md#local-hub), the store below); `intake` writes its own to the configured store, `hub.db` if set, else `<workspaceRoot>/tender.db`, a SQLite file in WAL mode. A file a hub uses, the [local hub](docs/config.md#local-hub)'s store or `hub serve`'s (whether or not the same config has a `runner` section), is the only copy of that hub's tasks, attempts, messages, owners, agents and tokens: never delete it, and copy it with `hub backup` and `hub restore`. `hub owner-token`, `agent new` and `intake` write credentials and hub tasks to that configured store even before any hub runs, so delete a file (with its `-wal` and `-shm` files, while nothing runs) only when you know it holds disposable history alone; the next event creates a fresh one. It sits outside every session clone and is never granted to the sandbox. A failed write is logged and skipped; `--dry-run` writes nothing. [Intake](docs/intake.md) also keeps its seen keys and last runs there; without them the next intake run searches the tracker for each key again before filing.

## Docs

- [Setup](docs/setup.md): requirements, tracker, config, first run, running as a service, first-run checklist
- [Agent logins](docs/auth.md): Claude, Codex and Antigravity authentication
- [How it works](docs/lifecycle.md): the full poll lifecycle, repo routing, phases, findings, questions, PR feedback, Ready to merge
- [Auto-merge](docs/auto-merge.md): modes, trust per path, critical paths, escape hatches
- [Hand-off](docs/hand-off.md): `open` / `resume` to take a session over
- [Watching sessions](docs/watching.md): `status`, `watch`, `tail`, live state
- [Config reference](docs/config.md): `tender.json` and `.tender/config.yaml`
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

## Status

Early and used by one person. Linux only; [macOS](docs/setup.md#1-requirements) is partial: Claude sessions without the sandbox ran on one Mac; Codex, Antigravity and nono are untested there. [Jira](docs/trackers/jira.md) and the [GitHub App](docs/deploying.md#github-app-for-cloud-workers) have not run against the real service yet. Auto-merge and the sandbox are guard rails, not guarantees: read [Auto-merge](docs/auto-merge.md) before enabling it, and protect `baseBranch` on GitHub. Bugs and ideas: open an issue.

tender was inspired by [Vercel Board](https://github.com/vercel/board) and [multica](https://github.com/multica-ai/multica).

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)

The exclusion covers Anthropic, its affiliates, and people or systems acting for them. Anyone else may use tender under the licence, also with Claude Code or another tool of their choice, as long as it is not for Anthropic's purposes.
