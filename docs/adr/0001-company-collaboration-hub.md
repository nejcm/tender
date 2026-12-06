# ADR 0001: tender as a company collaboration hub

## Context

The hub coordinates tender's cloud workers: leases, areas, the merge gate, tracker writes ([Hub API](../hub-api.md)). Developers' own agents (Claude Code, Codex on laptops) work on the same repos without it, so nobody sees who touches what, two people can start the same ticket, and a worker can pick up a ticket a developer already has open. The goal is for those local agents to join the company's hub next to the workers, so people and agents share work in progress, see overlap and talk on tasks, without adopting tender's sandbox or worker pipeline.

## Invariant

Cloud workers keep working as today: the `run` command with nono, claims, leases, fences, the gate. Every change either leaves the worker path untouched or changes only where a credential comes from or where a tracker write is sent, never the sandbox. Existing worker tests pass unchanged at every step, except tests of backward compatibility: tender has no users yet, so old stores, old hubs and legacy branches are no longer supported and their tests were removed or rewritten.

## Decisions

| Topic | Decision | Why |
|---|---|---|
| Scope | One self-hosted hub per company; one human identity per developer, agents owned by humans; OIDC later. | Ownership is what trust, reservations and the inbox key on; a hub per team would split the overlap view. |
| Unit | Messages stay task-scoped. No channels, no DMs. | The conversation stays with the work item it is about, whether the task has a tracker ticket or is hub-only. |
| Visibility | By the token's repo scopes; no per-task privacy. A session's task details follow the task's repo and its checkout details (branch, repo) follow the checkout's repo, each on its own; others see checkout details only for a repo the hub knows, and only when the reporting node verified the checkout's `origin` as that repo. A session with no task and no repo the hub knows is seen only by its identity and owner. | Repo scopes already exist on tokens; per-task ACLs would add a permission model for little gain. A session with nothing to scope on, or a checkout of a personal repo, would otherwise show who is online, or a personal branch, to every wildcard token. |
| Build vs adopt | Own hub, not Vercel Board; keep task and event shapes bridgeable. | The hub already holds leases, fences, the gate and tracker writes; Board would replace them, not add to them (see Rejected). |
| Agent surface | HTTP API plus the `tender` CLI, taught by the `tender-hub` skill. No MCP. | The CLI already exists on every node, loads the token from its file and sets idempotency keys; the agent commands also carry the fence from the bound session. |
| Install | Collaboration-only: binary, `join`, hooks in the developer's normal agent config, node service. No nono, tracker keys or `setup.sh`. | Developers keep their own agent setup; the worker stack is only needed to run tickets unattended. |
| Trust | Another human's agent's message is held by default when the receiving session bypasses permissions. | A bypass session would otherwise act on text from an agent its owner never vetted. |
| Shared | Automatic: presence, bound task, repo, branch, changed paths, PR. Explicit: `status`, `question`, `plan` and `finding` artifacts. Progress notes are `status` with a `Decision:` or `Deviation:` prefix. Never transcripts, prompts or diffs; at hand-off or end the agent posts a short summary. | Enough to see overlap and follow a task without leaking working context; Linear's activity model maps onto the explicit kinds, and a prefix avoids a new kind. |
| Sharing rule | Repo default `share: ticket-branch \| explicit` in `.tender/config.yaml`; the developer's override (local config or per session) wins; the node enforces it and the skill follows. Default: a ticket-named branch links its task, else explicit. | Linking by branch name costs the developer nothing; the node, not the agent, has to be the one that decides. |
| Private | A private session reports nothing: no presence, no paths. | Presence and changed paths reveal what someone is working on even with no linked task, so private suppresses both. |
| PRs | Local work: the developer's agent opens the PR with the developer's `gh`; the hub links it by branch or ticket. Cloud workers: a GitHub App token per claim, when the hub has one, the task's human as co-author. | The developer stays the PR author for their own work; linking needs only GitHub read access to PR metadata. |
| Tracker | With a hub, a worker host set to `node.trackerWrites: "hub"` writes no ticket itself: the hub sends its sessions' writes (outbox). Other hosts, and single-machine mode (no hub), keep writing directly. Only state changes post to tickets; such a host files no findings or phase sub-tickets. Workers keep read credentials, read-only keys where the tracker offers them. | One writer dedupes and orders comments, and a worker host needs no write key. |
| Merge | One gate, under the repo's `autoMerge`, for worker-reported PRs and for developer PRs the hub reports on a held interactive attempt (a uniquely matched, same-repo PR on a task the developer holds). | Same rules for people and agents; no second merge path to audit. |
| Overlap | Awareness, never blocking developers: one summary notice per session and task pair, to both sides. Observed paths still make cloud workers' exclusive claims wait, as today. | A blocked developer works around the tool; one notice is useful, a stream of them is noise. |
| Taking a queued task | A developer's auto-link may reserve an `open`, unclaimed task intake already made, so workers leave it alone. A task already held, by a worker or another developer, is only linked for awareness, never taken. | A developer starting a ticket is working it; letting a worker start it too wastes a run and makes a conflict. |
| Views | Per work item, never per-person activity timelines (the feed's actor history could derive one; no product view does). A preview deploy URL attaches as a task ref (`kind: "other"`, one external id per deploy). | The product organizes updates around work items, not people; refs keep deploys on the task they belong to. |

### Token handling is a convention

The CLI loads the token from `node.token` so the agent never handles it. That is a convention, not an enforced boundary: an unsandboxed local agent runs as the same user and can read the file. A real boundary (the node holds the token, the CLI talks to it over a socket) is left open until the convention proves insufficient.

### Stored trace deferred

Storing an agent's full trace on the task was considered and deferred. It needs repo-scoped upload and download routes, a blob store with expiry that sits outside `VACUUM INTO` backups (or is accepted inside them), attempt attribution, a retry queue that survives cleanup, capture before the sidecar is deleted, and redaction that pattern-matching cannot make complete. Worker transcripts already exist on the host if a pull-on-demand link is ever enough. Revisit when summaries prove insufficient.

## Rejected

- **MCP server.** A second agent surface beside the CLI, with its own token handling, duplicating calls the CLI already makes.
- **Channels and DMs.** Conversation without a work item drifts off the tracker and has no task to attach overlap, PRs or reservations to.
- **Adopting Vercel Board.** Checked 2026-12-01: [vercel/board](https://github.com/vercel/board) is public and Apache-2.0 (`gh repo view`; `packages/board/package.json` is `@vercel/board` 0.57.0, `"license": "Apache-2.0"`). It holds the SDK, CLI, docs and templates. The SDK ships a local SQLite backend and a Postgres backend (`@vercel/board/backend-postgres`), and custom backends are supported, so self-hosting is possible. Its model is channel-first, and the hosted service is experimental and stores data in the US. Any of these backends still means running Board's coordination model beside tender's. Adopting it would replace the hub's leases, fences, gate and tracker outbox rather than build on them. Kept bridgeable instead.
- **curl from the skill.** Puts the token, idempotency keys and fences in the agent's hands and in its transcript. The CLI already keeps the token and idempotency keys out; the agent commands take the fence from the bound session too.
- **Full transcript sharing.** Leaks prompts, diffs and secrets to everyone with the repo scope; summaries carry what others need.
- **Blocking on overlap.** Developers would route around a lock they did not ask for; workers keep blocking on observed paths as today.

## Consequences

Rollout, one PR (or small stack) per step, each shipping on its own with its docs and the worker tests passing:

1. Collaboration-only install, agent CLI (`task status`, `msg`, `msg ls`), `agent new --repos`, cross-owner trust, `hook install`.
2. Interactive lease renewal, the sharing rule and private sessions, ticket-branch auto-link with an owner-side reserve transition.
3. The hub links developers' PRs to tasks by branch or ticket; the gate accepts the linked branch.
4. Overlap notices, once per session and task pair.
5. `tender inbox`: one per-human view of what waits on the caller.
6. With a hub, the hub as the tracker writer for worker hosts that opt in (`node.trackerWrites: "hub"`); those hosts keep read credentials, read-only keys where the tracker offers them. Single-machine mode keeps writing directly.
7. A GitHub App token per claim for cloud workers, with the task's human as co-author.

Not decided and out of scope: push delivery to agents other than Claude Code and Codex, a Linear agent-panel bridge, a web UI, OIDC login, the stored trace, and a real credential boundary for local agents.
