# ADR 0002: hub, runner and developer roles

## Context

The `run` command today is both a tracker poller and a hub worker, with about 50 branches between direct mode and hub mode, and it assumes one long-lived host: sessions wait in tmux for review, the host holds the agent logins and a `gh` login, and a crash is noticed only when a lease lapses. The goal is three roles on one coordination layer:

- **Hub**: the SQLite store with tasks, leases, the gate, intake scheduling and every tracker read and write. Nothing is worked twice because every claim goes through it.
- **Runner**: the workhorse. One simple host, as today, or many servers, pods or containers taking tasks from the same hub.
- **Developer client**: the thin hub client from [ADR 0001](0001-company-collaboration-hub.md), on a developer's machine.

This supersedes ADR 0001's Tracker row (runners no longer read or write trackers) and its invariant that cloud workers keep working as today.

## Decisions

| Topic | Decision | Why |
|---|---|---|
| Hub mandatory | Direct (tracker-polling) runner mode is deleted; every runner is a hub client. Solo use runs the hub in-process, as the local hub does today, and the same box can later point at a remote hub by changing config. | One code path instead of two; the local hub already exists. |
| Trackers | Runners hold no tracker credentials and never read or write tickets. The hub is the only reader (intake, webhooks) and writer (outbox). Phases, findings and questions are hub artifacts and asks the hub mirrors to the tracker. `host:<host>` label routing becomes hub-side runner scopes (repos, kinds, labels). | One writer, no tracker keys on pods. |
| GitHub | Remote runners push and open PRs only with the per-claim, single-repo App token, refreshable only with the live fence. They still need a host `gh` login that can read their repos, for the base clone and its fetches, repo and PR lookups, `runner doctor` and cleanup, and that can add the `tender` label to a PR (amended after phase 7: a per-repo read token from the hub would remove it; not built). The local hub keeps the host `gh` login. | No shared push login on pods; a runner that lost its lease cannot push onto the requeued branch: it empties the claim's token file and refuses its own pushes at once, and a session it could not stop (a runner down longer than the lease) keeps a token at most until the token's hour ends, unless the hub revokes it at requeue (open). |
| Dispatch | Pull. `claim-next` takes `wait` (long poll up to 25 s, on the hub's existing waiters) and `max` (claim up to the runner's free slots). The hub never picks a runner: placement is the runner's scopes. | Works behind NAT and in any pod with outbound HTTPS only; a new task starts within about a second. |
| Runner death | Lease 5 min, renewed every 60 s, then 10 min of orphan grace before the hub requeues a `working` claim, one batched renew call per runner for all its claims. At startup a runner reports the tasks it holds and the hub requeues the rest at once, except intake runs, which wait out their lease and grace, counted from the lease alone so the restarted runner's calls never extend it, since a command a crashed run started may still be running. Claimed-but-not-started work has a start lease of 3.5 min (`START_LEASE`). Each attempt records a failure reason: infrastructure deaths (crash, lease lost) retry up to 3 times, agent faults once, then the task blocks and alerts its owner. Runners push work in progress at each phase end. | Restarts recover in seconds; hard crashes in 5 minutes and lose minutes of work, not the attempt; the write limit no longer caps claims per runner. |
| Hub outage | A claim stays renewable until the hub requeues it: a lapsed lease is renewed, and an orphan's own holder revives it. The hub's `requeue_ms` is the one deadline both sides keep, and the runner stops its session just before it. An intake run stops 5 min 5 s (its longest command) before it, and no command launches past that cutoff, so a command never outlives the claim; the cost is that a run whose hub comes back more than 9 min 55 s after its last renew is lost, though the grace lasts 15 min. What escapes the command's process group (`setsid`), or outlives a SIGKILLed runner outside the Linux service's cgroup, is not contained; the fence still refuses its writes. | A hub (or a suspended laptop) back within the grace keeps every session, and every intake run back within 9 min 55 s of its last renew; one back after it requeues claims whose sessions their runners already stopped. No lease extension at hub start is needed. |
| Review | A runner releases its claim while a PR waits for review. A feedback round is a new claim any runner may take at once (amended after phase 7a: the minute of soft affinity for the reporting runner was dropped, since every round starts in a new clone anyway); whichever runner takes it starts fresh from the pushed branch in a new clone (amended in phase 7a: no session survives the release, and a kept clone is never reused, since only what was pushed was reviewed), the PR and its comments, the task's messages and the attempt's run notes. | No session held alive for hours on a pod that may be gone. |
| Run notes | Before a PR report or `exited`, the runner stores the agent-written hand-off summary (`.tender/run/handoff.md`) on the hub as the task's one `notes` artifact, capped at 64 KiB of JSON; a resuming runner fetches the latest into `.tender/run/notes.md`, as data (amended in phase 7b: `history.md` is not stored, since every start rebuilds it from the hub's comments). | Context for a fallback runner without storing transcripts. |
| Intake | The hub schedules intake rules, dedupes, files tickets, rechecks and runs the `prs` sweep and `stats`. Running intake scripts and the judge is a task kind runners claim. | The hub host never runs repo code or an LLM. |
| Joining | A pool enrollment secret, scoped to repos, kinds and a maximum instance count, that a runner exchanges at startup for its own identity and token, listed in `team` and `status` and revocable alone. The token lives while the runner calls (idle expiry), and a full pool hands a slot on once its instance is silent past the stop deadline its runner last heard. Instances are keyed by pool, so a rotated pool's runners are new identities. Join codes stay for single hosts. | Single-use join codes do not fit autoscaled pods. |
| Session tokens | A remote hub's runner mints, per claim, a token of its identity bound to (task, attempt) for the session's CLI calls; it reaches an allowlist of routes and body keys on its own task (read it, messages, artifacts, its asks, child proposals of its task's kind, its feed), writes only under the attempt's live hold, dies with the attempt, is refused while the runner token that keeps the claim (the one that minted it or last renewed the claim) is not live, and never counts as the runner (heartbeat, pool slot, rate bucket, idempotency keys, following). Its questions go through the runner's question file, so the answer comes back into the session. A local hub's sessions keep the runner's files. | A session cannot act as its runner or on other tasks, and a local hub needs no network path into the sandbox. |
| Isolation | A runner may use nono or `sandbox: none`; with `none` it runs one session at a time (`runner.maxConcurrent: 1`, refused otherwise), so the container is the boundary for one session only. A host that runs both the hub and a runner must use nono. | Landlock may be missing in pods; `none` next to the hub would expose `hub.db` and the hub's keys. |
| Packaging | One repo and one compiled `tender` binary with role subcommands (`hub …`, and `runner …` for `run`, `open`, `resume`, `tail` and `doctor`; every other command, developer ones included, stays top-level) and a setup path per role. | Separate binaries only if size or dependencies (OpenTUI, nono) ever hurt the developer install. |
| Config | One `tender.json` with three strict sections, `hub`, `runner` and `dev`, each validated for its role; the few keys both hub and runner read (`host`, `workspaceRoot`, `reposRoot`, `defaults`, `repos`) stay top-level. A runner with no hub URL uses the in-process hub built from the `hub` section. | A key that means nothing for a role is an error that names it and its path, not silently ignored; one file keeps solo use to one config. |
| Layering | A boundary test enforces which modules each role may import. | Keeps the split from eroding. |
| Developer client | ADR 0001's scope, plus `watch` and `status` read from the hub, team-wide. A developer takes work with a ticket-named branch (auto-reserves) or `tender task claim <ticket>`, and finds it with an `--open` filter on `task ls`; runners skip reserved tasks. | No developer-as-runner mode; a developer who wants one runs a real runner joined with `--interactive`. |
| Hub availability | One instance on a local SQLite file; recovery is a restore from the last backup ([Deploying](../deploying.md#availability)). A remote database and quick restore on another host come later. | No deployment needs more yet. |

### Agent logins

Logins have to be easy to set up and keep working without being redone.

| Source | Redo | Use |
|---|---|---|
| `api-key` (Anthropic `ANTHROPIC_API_KEY` for Claude, OpenAI `OPENAI_API_KEY` for Codex) | never, until revoked | any agent, sandboxed with nono only |
| `token` (Claude `setup-token`) | once a year | Claude's default on every runner |
| `login` (today's host login and refresh) | when the login hits its time limit | Codex's default on a single host; for Claude, removed with its refresher |
| `hub` (the hub holds a ChatGPT login and refreshes it) | never while the hub refreshes at least every 8 days (not documented by OpenAI) | Codex on Plus or Pro across pods |

- Each runner has one auth setting per agent. Every source resolves on the runner host into what nono's proxy injects; the sandbox holds only a placeholder.
- A sandboxed Claude session on a `setup-token` behind nono's placeholder was tested on 2026-12-05 (`claude -p` and the interactive TUI), so Claude's host-login refresher is deleted. Without the `user:profile` scope Claude does not know the plan, so tender passes `--model` explicitly.
- An `auth <agent>` command runs the source's flow on that machine and stores the result; redoing auth is the same command. A pod runs `tender auth <agent>` as an explicit startup step before `tender runner run`: it reads the secret from env (`CLAUDE_CODE_OAUTH_TOKEN`, or with `api-key` `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`) and writes the credentials file; the runner never reads env.
- The hub never stores or brokers Claude subscription tokens: Anthropic forbids third-party tools that "collect, store, or intermediate" Claude.ai credentials. For Codex the hub is the one refresher, since ChatGPT refresh tokens rotate and a reused one is rejected, and serves each claim the login with its access token (about 10 days) and no refresh token (`POST /v1/tasks/:id/agent-token`, like `github-token`). Codex sessions still see that access token; closing that is untested.
- Runners report each agent's auth state (ok, expiry date, broken) with their heartbeat, shown in `tender status`. The owner gets an alert 14 days before a known expiry; a setup-token's expiry is its mint date plus a year, since the token cannot be inspected. A runner whose auth for an agent is broken stops claiming that agent's tasks and alerts once.
- Auth is one member of the agent contract (`src/agents/agent.ts`), replacing `check`, `login`, `seed`'s credential part and `hostSecrets`: the sources an agent supports, `resolve(source)` (nono routes plus the sandbox's placeholder env or files) and `health()` (ok, expiry). `api-key` is implemented once and shared, so a new agent (OpenCode, Antigravity) works with API keys from its first release; subscription logins are added per agent when needed. Each agent passes a shared conformance test.

Sources: <https://code.claude.com/docs/en/authentication>, <https://code.claude.com/docs/en/legal-and-compliance>, <https://learn.chatgpt.com/docs/auth/ci-cd-auth> and the Codex source (`codex-rs/login/src/auth/manager.rs`).

## Rejected

- **Push or WebSocket dispatch.** Needs inbound reachability or a held connection per runner, and a second way to claim; multica runs both and most of its extra machinery exists for that. A long poll gives the same latency.
- **Storing transcripts on the hub, for now.** Same reasons as ADR 0001's stored trace; run notes (the agent's hand-off summary) cover the fallback runner.
- **Separate repos or binaries per role.** Shared types, store and protocol would need versioning across repos for no gain while tender is in alpha.
- **Sharing one ChatGPT `auth.json` across pods.** The first refresh spends the token for every other copy; OpenAI's CI guide forbids it.
- **A hub broker for Claude subscription logins.** Against Anthropic's terms, and `setup-token` makes it unnecessary.
- **A developer client that pulls work like a runner.** Reservations already cover a developer taking a ticket.

## Consequences

Rollout, a stack of PRs, each shipping with its docs and tests:

1. Runners get work only from the hub: direct mode deleted, tracker access moved to the hub.
2. Leases and dispatch: `claim-next` with `wait` and `max`, the startup call, start lease, failure reasons, batched renewal, lease-bound GitHub token, and claims renewable until requeued, which covers a hub outage.
3. Pool enrollment and per-task session tokens.
4. Role commands and configs, with the boundary test.
5. Intake as a task kind.
6. Agent logins: the `auth` contract member, the `auth` command, health reporting; the hub-held Codex login last.
7. Releasing claims in review, run notes for the next runner.

Not decided: a remote database and hub failover, closing the Codex access token inside the sandbox, subscription logins for agents other than Claude and Codex, and whether a fleet of one person's pods on one subscription counts as "ordinary, individual usage".
