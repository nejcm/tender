# Code layout

- `tender.ts`: CLI entry (`run`, `status`, `watch`, `tail`, `open`, `resume`, `intake`, `prs`, `stats`, `check`, `hub serve`, `hub owner-token`, `hub link`, `agent new`, `join` (and the node-only `tender.json` it writes with `--hub`), `task`, `msg`, `feed`, `node`, `hook`, `service`, `asks`, `inbox`, `private`, `share`, `doctor`).
- `bunfig.toml`: pins `@opentui/core` to its glibc build, so `bun build --compile tender.ts --outfile dist/tender` resolves; `dist/` is ignored.

## `src/`

The poll, intake and the helpers every folder shares.

- `src/types.ts`: shared types (`Config`, `Repo`, `Source`, `Ticket`, `Tracker`, `Io`); `Tracker` is a required core plus optional capability groups (`PHASES`, `INTAKE`, `ownComments`, `createTicket`, `blockers`, `toReadyToMerge`, `linkPr`, the hub feed), which callers check before use: mostly with `can` in `src/util.ts` (logs the skip once per source and feature), elsewhere with `has` or a direct member test.
- `src/intake.ts`: `intake`: the script protocol, the sandboxed run in a fresh clone, dedupe, filing, a hub task per filed ticket through `propose`, open-ticket updates and recheck.
- `src/judge.ts`: the intake judge: ticket selection, the prompt, the sandboxed headless agent call (its argv, env and reply from the agent adapter), verdict validation, the comment and the labelling decision.
- `src/guardrail.ts`: guardrail proposals: merged agent PRs with feedback from events, the operator's comments from GitHub, the judge call with its own schema, the kind and prose-file guards and the filing.
- `src/prs.ts`: `prs`: open-PR listing, classes, the orphan check and close, the report and digest issue.
- `src/doctor.ts`: `doctor`: the read-only preflight (`preflight`: config warnings, the hub's status for a `node` host, each source's first `changes` read, the forge login, repo clones or lookups, agent logins), then the automatable first-run checklist probes, run in a throwaway `.doctor-XXXXXX/` sandbox per nono profile in use with a session's grants, their PASS, FAIL or SKIP verdicts, and the manual checks.
- `src/stats.ts`: `stats`: merged and reverted agent PRs per trust path from GitHub, shadow, judge and recheck agreement from events in the hub's store (`hub.db`, else `tender.db`), the recommendation thresholds and the table, and with `--by type` a table per task type.
- `src/db.ts`: `tender.db` (bun:sqlite, WAL): the schema, created whole in a new file, and the best-effort event recorder; for the hub, an open path with a long busy timeout, the `BEGIN IMMEDIATE` transaction helper and the throwing event append.
- `src/notify.ts`: `notify`: wraps the event recorder to run the configured command, without blocking, on `park`, `question` and `ready-to-merge`, with the event JSON on stdin, killed after 10 s; a failure is logged, never retried.
- `src/pass.ts`: one poll: cleanup, reconcile (the stall check: one resume prompt, then the park; In Review listing, hand-off and park marking, then the round), and `openPr`, which reads the agent's `pr.md` and adds the ticket footer (with the tracker's `closes` line) before the forge opens the PR; then a `claim-next` for the free slots, each grant started or given back, and `idle`, the long poll between passes.
- `src/util.ts`: logged/dry-run-aware command and file helpers, the pinned `.tender/run` reader, control-char stripping, the per-step error logger, `TENDER_DIR` (the checkout, also for a compiled `dist/tender`), finding the host executables tender runs (`hostExe`, `findExe`, `findBun`, `cached`).

## `src/hub/`

The coordination hub's core, plain functions over the db.

- `src/hub/api.ts`: the HTTP API as one `fetch` handler: bearer auth, action and repo scopes per route, `Idempotency-Key` replay, per-identity write and open-claim limits, 429/503 with `Retry-After`, and the long poll with per-caller wakeups; the schema is `docs/hub-api.md`.
- `src/hub/auth.ts`: identities, hashed tokens with idle and absolute expiry and the refusal codes (invalid, revoked, replaced), single-use join codes with the one-live-session rule and interactive (reserved-claims) tokens, tracker-user trust, and the local bootstrap behind `hub owner-token`, `hub link` and `agent new`.
- `src/hub/tasks.ts`: tasks with integer ids shown as `T-<n>`, `propose` with dedupe by external ref then dedupe key and a word-overlap duplicate check on titles in overlapping areas, foreign-id refs and lookup, claim with lease and fence (reserved tasks for their owner's interactive tokens only), `reserve` (an open, unclaimed task for the caller's human) and its declared area, paced per repo by agent PRs in review and a stagger between a planner's children, `claimNext`, renew, report, release, proof of exit (the stop ack on a canceled task), cancel, reopen, node heartbeats, `alert` (one owner alert per cause), and the lease sweeper that reopens an expired session claim (reserved for its owner), orphans other expired claims and requeues them once (a second orphaning blocks the task and alerts the owner), `extendLapsed`, which at hub start gives each claim, lapsed while the hub was down or not, a whole lease from start.
- `src/hub/areas.ts`: work areas: glob overlap, the active exclusive areas a claim conflicts with, and their release, which opens the tasks blocked on them; nodes' observed areas (their sessions' changed paths), which lapse unless reported again; the gate's check of a PR's changed files against them, and the session clone's pre-push hook that gives the same answer.
- `src/hub/messages.ts`: task messages and artifacts: the hub's trust tag from the caller's identity, the hop limit on reply chains, duplicate drop by payload hash, the hourly per-thread limit, mentions of the holder or owner only, a finding's routing to dependent tasks, and the holder's typed artifacts under its fence, whose `finding` and `phases` kinds are mirrored to the tracker through the outbox.
- `src/hub/asks.ts`: asks: a holder's question to its owner, which blocks the task `awaiting_human` with its claim kept until answered, and a node's held message from a cloud agent; only the human an ask is for answers or releases it, by token or by a tracker comment from someone mapped to them or, on a tracker whose comment author is stable (GitHub, Linear), in the repo's `feedbackAuthors`.
- `src/hub/presence.ts`: presence: a node's reported sessions (working or idle, with task, branch and repo), replaced on each report, read as stale and then offline once the reports stop; the caller sees its own and its owned identities' sessions, plus others' online ones in its repos the hub knows.
- `src/hub/feed.ts`: the event feed: the page of events a caller may see after a cursor, refusal of cursors the db never gave out, ack and read positions.
- `src/hub/outbox.ts`: tracker writes: the holder's `POST /v1/tasks/:id/tracker`, the queue keyed by idempotency key, the hub marker on its own comments, and the sender with backoff, the marker check before a retry, `sync_failed` with the owner alert, `mirror`, which queues a finding artifact as a filed ticket and a phases artifact as sub-ticket writes, forward only, and `notifyOwners`, which queues each owner alert as a ticket comment with the owner's `hub.mention`, or for a task with no ticket a comment on the PR the alert was bound to (`thread`, set by `alert` in `tasks.ts`), sent with the host's `io` only while `foreignPr` says it is the task's own.
- `src/hub/intake.ts`: tracker poll intake: the stored cursor per source, one task per ready ticket, tasks that follow their ticket (closed cancels, reassigned blocks, no longer ready blocks an unclaimed intake task, reopened or handed back reopens), human comments added to the task with the author's trust decided once there (its `hub link` mapping, else `allowlisted` for a stable author in `feedbackAuthors`), never the hub's own, and `linkPr`/`settle`, which record each PR (taken only from a watch marked `forge`, so never from a plugin) and recompute a branch's links from current state: refs to its one matched task (by a holding session's branch or the ticket the branch names), a session claim moved to the branch's eligible PR, and a session review blocked while its PR cannot merge.
- `src/hub/webhook.ts`: `POST /v1/hooks/:system`: the signature check before the body is parsed, one application per delivery id, and the changes applied as a poll applies them.
- `src/hub/gate.ts`: the gate, the only writer of `done` and the only place tender merges: auto-merge and the hub's round over tasks in review (`hub serve`'s or a local hub's) that merges a reported PR the merge decision passes, moves `in_review → verifying → done`, closes the ticket (a task without one is judged on its `agent/T-<n>` branch), and bounces a refused one with its reason, ignoring checks its base branch fails too and keeping a verdict across a rebase with the same patch-id; it bounces a PR that leaves its declared area or enters another task's, and links two PRs that change a path in common so the newer merges after the older; it closes a planner once every child is done.
- `src/hub/planner.ts`: planner tasks (kind `plan`): a planner attempt's report proposes its children with their `needs` and one `plan` artifact instead of a PR, and the planners whose children are all done, for the gate to close.
- `src/hub/runs.ts`: the run log: runner events (forwarded by nodes through `POST /v1/events`, or the hub's own) kept where `stats` reads them, and `GET /v1/runs`, one JSON line per finished attempt.
- `src/hub/backup.ts`: `hub backup` (`VACUUM INTO <store>.bak` while the hub writes) and `hub restore`, which checks the backup, swaps it in and appends `hub.restored` past an id gap, so a node cursor past the backup is refused, never reused, and a task id is not given out twice while the replaced store is readable.
- `src/hub/status.ts`: what `status` and `watch` show from the hub (`GET /v1/status`): the caller's nodes, active areas, open asks, the outbox depth and current overlaps, and the opt-in inbox page of what waits on the caller's human.
- `src/hub/overlap.ts`: overlap notices: which sides (developer sessions, worker tasks) of a repo meet on their current observed paths and declared areas, each session told once per other task and top-level directory (`task.overlap`, an event on that session's or worker's node), and listed for `status`.
- `src/hub/serve.ts`: `hub serve`: `Bun.serve` around the API with a long-poll idle timeout and a body cap; `loops`, the timers for the lease sweeper, the outbox, the gate and the tracker poll, shared with the local hub.
- `src/local.ts`: the local hub of a host with repos and no node: its store, its sources' `watches` and `refRouter` (as `hub serve` wires them), owner and node token files (the node token re-minted once dead), the in-process `fetch` route to the API, and `start` (the hub's `loops`, and with a node token the feed follow into `node.db`; its stop ends both) for `tender run`.

## `src/node/`

The hub's clients on other machines.

- `src/node/cli.ts`: `join`, `task`, `msg` (`say`, and `thread` for `msg ls`) and `feed` (`--task` for one task), with the token-refusal exit codes: calls to the hub at `node.hub` with the token from `node.token`, and the saved session token.
- `src/node/client.ts`: `node`: `node.db` with its own schema and the feed cursor, and the feed client that delivers in order, saves and acks after delivery, and reconnects with backoff and a dead-connection timeout, and `forward`, the `Io.event` of a host with `node`, which sends each event to the hub with the task it holds.
- `src/node/deliver.ts`: the last hop from a feed event to a session: the `<hub-message>` envelope, the delivery policy (mid-turn, turn boundary, held), and each agent adapter's native deliverer, with the hook pull as fallback, and a task message queued for a held worker ticket's next prompt.
- `src/node/worker.ts`: worker mode of `run`: `next`, the `claim-next` call (resent with the same key and body after a lost answer), `giveBack` (retried until the hub answers, proof of exit when it refuses the release) and `passOver` (a grant not started is skipped until the next pass), and the grant held in `node.db` before its ticket starts, the 60-second renew and its local lease deadline, proof of exit and the PR report (one the hub took while its answer was lost is found again), the stop of a session whose claim the hub refused or that went a lease unrenewed, the pickup of requeued tasks, and each held ticket's queued task messages.
- `src/node/observe.ts`: observed areas: each live registered session's and held worker clone's changed paths (a worker clone read under the `tender-check` nono profile), with the session's ref and task, sent to the hub every minute by `tender node`.
- `src/node/link.ts`: `tend`, run by the node every minute: renews each session's claim, releases it when the session ends, goes private or leaves the ticket's branch, and links a shared session's ticket-named branch to its task (create, reserve, claim, or link only), its requests keyed so a lost answer replays; `bindClaim` binds a `task claim` made inside a session, releasing its previous claim; `repoShare` reads a repo's `share`.
- `src/node/registry.ts`: `hook`: the session registry and inbox in `node.db`; Claude Code and Codex hooks register a session (CLI, id, native address, cwd, repo, mode, process), SessionEnd removes it (or marks it dead while it holds a claim), `task claim` run inside one binds its task and claim to it, `tender private`/`share` set its sharing rule and `taskOf` reads it back for `task status` and `msg`, `hook install` merges the node hooks into the developer's own Claude Code or Codex config, the node marks one dead once its process is gone, and Stop and UserPromptSubmit pull the inbox, each message once; the sessions' presence sent to the hub; a worker ticket's queued task messages.

## `src/config/`

Host and repo configuration.

- `src/config/config.ts`: `tender.json` parsing and the repo allowlist.
- `src/config/repo-config.ts`: a repo's `.tender/` read from its base branch, validated, cached per commit and combined with the host settings.
- `src/config/profile.ts`: a profile's `types.yaml` and instruction paths, validated and confined to the profile, the repo-over-profile type merge and a ticket's type.

## `src/trackers/`

Ticket trackers.

- `src/trackers/`: tracker adapters (`github.ts`, `linear.ts`, `jira.ts`: Jira Cloud over REST v2, polled only, `plane/`: self-hosted Plane over API v1, `clickup/`: ClickUp over API v2) with their webhook signature checks, each tracker's change listing since a cursor and its webhook parsing (the named issue read fresh; GitHub also hands the PRs in its issues listing, and its `pull_request` deliveries, to the GitHub forge's PR feed, under the source's cursor), each tracker's adapter (`githubAdapter`, `linearAdapter`, `jiraAdapter`, `planeAdapter`, `clickupAdapter`: id and URL shapes, labels, user lookup for `hub link`, mention escaping of text sent to that tracker, issue URL paths, repo `tracker.<system>` parsing, secret names), `tender.ts`: the built-in `tender` source (`tenderAdapter` reserves `tender` and `T-<n>`; `hubTicket` names a hub task as a ticket, `tenderTracker` lists the hub's in-progress and in-review tasks in the runner's repos, ticketed or not, and queues their ticket writes on the hub), `adapter.ts`: the `Adapter` contract plugins implement ([tracker-plugins.md](tracker-plugins.md)), `plugins.ts`: `loadPlugins`, which imports the plugins a config's sources name from `trackers/` beside a `--config` or user `tender.json`, after the owner, mode and path checks over the whole path (ancestors, `trackers/`, a folder plugin's whole tree), and validates their export and the tracker their `make` returns, `shared.ts`: `ticketRepo`, `plainText` (Markdown flattened for plain-text comments) and `restJson` (dry-run-aware JSON REST; a read retries one 429, a write never does), and `index.ts`: the adapter registry (`adapter`, `adapters`, `register`, `secretEnv`), `makeTracker`, `refRouter`, which maps a hub ref to a configured tracker and its ticket (never a PR: the outbox posts a task's PR alerts itself), `watches`, the sources the hub feeds from (refusing one with neither `changes` nor `webhook`), a GitHub source's marked as carrying the forge's PRs, else the forge's own PR feed `<forge>.prs`, and `branchTicket`/`ticketRefs`, which read a ticket from a branch name and list its candidate refs through each adapter's `ownsId`. Core code asks the registry; `tests/boundary.test.ts` fails on a tracker name outside `src/trackers/` and `src/forges/`.

## `src/forges/`

The code host.

- `src/forges/forge.ts`: the `Forge` interface core calls (optional members a forge may omit: `queueNoDelete`, `revertOf`, `repoToken`), `BadPr`, and the PR data every forge returns: `Pr` (state, draft and fork flags, base and head, mergeability, merge state, review, checks, labels, size, files, reviews and comments as `talk`), `PrFile` and `Check` (`success`, `neutral`, `pending` or `failed`, with its CI run), and the hub's PR intake: `PrFeed` (`changes` since a cursor, a fresh `pr` read, `webhook` with `verifyWebhook`) and `SeenPr`.
- `src/forges/index.ts`: `forgeOf(repo)`, GitHub until a second forge exists, `baseBranch`, the configured base or the forge's default branch, `foreignPr`, the gate's check that a reported PR is the ticket's own, and `prThread`, a PR as a comment thread for a task with no ticket.
- `src/forges/github/index.ts`: `githubForge`, every `gh` call: canonical-repo and default-branch lookup, PR lookup and opening (the `tender` label), the PR view and its fields, files, compare diff and patch-id, base-branch check failures, the squash merge, PR listings for the sweep, stats and intake, close, PR comment, branch delete, the digest issue edit, repo visibility, line comments, failed CI logs, the clone, the PR lookup line, `GH_CONFIG_DIR` and tool list sessions and the service get. `pollIssues` is the per-repo issues listing since a cursor, with its overlap, first-poll stamp and `changes skipped` log; a GitHub source's poll shares it. `prFeed` is the hub's PR intake: `rows` reads each changed open or merged PR among those rows fresh and takes an unmerged closed one from its row, and `pull_request` webhooks are signed with `GITHUB_WEBHOOK_SECRET`.
- `src/forges/github/pr.ts`: GitHub's PR JSON as `Pr`: `MERGEABLE`/`CONFLICTING`/anything else as `yes`/`no`/`unknown`, `mergeStateStatus` as `clean`/`blocked`/`dirty`/`other`, only `CHANGES_REQUESTED` and `REVIEW_REQUIRED` of `reviewDecision`, a state other than `OPEN`/`MERGED`/`CLOSED` as `unknown`, a null or missing rollup or label list as unread (the gate then refuses; `[]` is zero checks), a CheckRun's status and conclusion or a StatusContext's state as a `Check` (`SKIPPED` and `NEUTRAL` neutral, `EXPECTED` pending), and REST or GraphQL files as `PrFile`.
- `src/forges/github/app.ts`: the hub's GitHub App: signs its JWT from the configured key and mints a claim's one-hour, single-repo token (`contents` and `pull_requests` write) for `POST /v1/tasks/:id/github-token`.

Core code reaches the code host through `forgeOf(repo)`; `tests/boundary.test.ts` fails on a `gh` call, `github.com` or `api.github` URL, or `GH_TOKEN`/`GH_CONFIG_DIR` outside `src/forges/` and `src/trackers/github.ts`, on a GitHub PR field name (`statusCheckRollup`, `reviewDecision`, `headRefOid`, …) outside `src/forges/`, and on any import of `src/trackers/` from `src/forges/`.

Adding a forge:

- `src/forges/<name>/` implementing every non-optional `Forge` member, its PR reads mapped to `Pr`, `PrFile` and `Check`.
- A `repos[].forge` config key, or the host inferred from the clone's origin, and `forgeOf` choosing by it.
- `prompts/protocol.md` and `prompts/header.md` text, worded for GitHub today, as `{{forge…}}` variables.
- A nono profile per agent (`nono/tender-*.json`) with the forge's API host, git credential helper and token env.
- The CLI checks and login in `scripts/setup.sh` and `scripts/run.sh`.
- `repoToken` only if the hub should mint per-claim tokens for it; it takes a `GithubApp` today, so the hub's App config needs a forge-neutral shape first.
- Route the calls that use `forgeOf()` with no repo, which all get GitHub today:
  - by the session's repo: the launcher's `RESTART`, `CONTINUE` and `RELAUNCH` prompt fragments (built once at module load, `src/session/launcher.ts`) and the sandbox env line (`sessionEnv` in `launcher`);
  - by the URL's host, for calls that have only a PR URL: `prKey` in `src/hub/tasks.ts` (`prOwner`, `addRef`, `report`), `sameRepo` in the gate's `foreign` and `parsePr`/`prKey` in its merge-marker `reconcile` (`src/hub/gate.ts`), and `isPrUrl` in `src/ui/dash.ts` and `src/ui/status.ts`;
  - by the remote's host: `remoteRepo` in `originRepo` (`src/config/config.ts`), which names a session's repo and `check`'s profile, and in `tend` (`src/node/link.ts`), which verifies it; `sshAliases` from `tender.json` is passed through as the hosts that stand for this one;
  - over every configured repo's forge: the service's tool list (`tools`, `src/service.ts`) and doctor's sandbox probe text (`sandboxProbe`, `src/doctor.ts`).
- `prFeed`: the hub's PR intake for its repos, the watch `<name>.prs` on the route `/v1/hooks/<name>`; PRs a worker reports itself (`/v1/tasks/:id/report`) skip it. `watches` adds it only when no GitHub source carries the PRs, so a second forge also needs `watches` to add its feed beside a GitHub source.

## `src/agents/`

The agent CLIs tender runs, Claude Code and Codex.

- `src/agents/agent.ts`: the `Agent` interface (launch env and command, config dirs and transcript files, live state, valid efforts, start checks, login and seed, transcript events and resume, per-pass refresh, the person's own config dir, node hooks and deliverer, the judge call, doctor probes and manual checks, host login refresh), the session's TMPDIR, the node hooks settings, the transcript file walker and the tail event text helpers.
- `src/agents/index.ts`: the registry (`AGENTS`, `AGENT_NAMES`, `AgentName`, `DEFAULT_AGENT`), the host secrets a nono box unsets and the env prefixes reserved for the agents, the session's recorded agent config, valid model names and the agent label.
- `src/agents/claude/index.ts`: the Claude adapter (launch env and command with quoted model and effort flags), its config dirs, live state from its session records (read as untrusted files), the inbox hook and waiter, the per-start config dir seed, the judge call, its node hooks and the cross-session socket deliverer, its doctor probes and the host login refresh it runs for nono repos.
- `src/agents/claude/auth.ts`: the host Claude login: finding the host `claude`, reading and checking the login, the refresher that keeps it fresh, nono's capture command.
- `src/agents/codex/index.ts`: the Codex adapter, its `CODEX_HOME`, live state from the hook state file, the judge call, its node hooks, the `codex queue` deliverer and its network probe.
- `src/agents/codex/login.ts`: the Codex login copy sessions get (refreshed on the host, its account record and in-place refresh of a running session's copy, once per pass), the state hooks warning and the per-start `CODEX_HOME` seed.

Core code reaches the CLIs through these; `tests/boundary.test.ts` fails on a CLI name outside `src/agents/`, `src/guardrail.ts` and `src/review/merge.ts` (those two name instruction files a repo may hold).

Adding an agent:

1. `src/agents/<name>/` with the adapter implementing `Agent`; the CLI binary must be named `<name>`.
2. Its entry in `AGENTS` and `AGENT_NAMES` in `src/agents/index.ts`.
3. `nono/tender-<name>.json`, the sandbox profile its sessions and `doctor` load by name.
4. Its template home in `scripts/setup.sh`, and `<name>` in its agent loop.

## `src/session/`

Agent sessions: launch, live state, questions and feedback.

- `src/session/question.ts`: agent questions: `.tender/run/question.md` posted to the ticket, the hub's answer pasted back into the session, other ticket comments the hub trusts (`owner`, `allowlisted`) and a worker ticket's hub task messages delivered as messages before the PR, and a restarted ticket's comment history.
- `src/session/feedback.ts`: PR reviews, comments, failed checks and conflicts fed back into an idle In Review session.
- `src/session/parked.ts`: the `<ID>.parked` marker: its read, clear and reason guess from the park sidecars, and one poll's guards (no rewrite after a clear, a fresh label read for an unlisted marked ticket).
- `src/session/launcher.ts`: base clone, session clone (with a hub claim's pre-push hook), prompt and launcher script, tmux window, stop and resume.
- `src/session/needs.ts`: `needs`: the Landlock probe, port allocation and grants, and Compose up and down from the base commit.
- `src/session/handoff.ts`: `open`: ticket lookup, transcript copy into your own store, the command per tool.
- `src/session/state.ts`: live state types and precedence.

## `src/review/`

What a session leaves in `.tender/run/` and the merge decision.

- `src/review/phases.ts`: `.tender/run/phases.json` validation, sent to the hub as a `phases` artifact (the hub's `mirror` makes the sub-tickets).
- `src/review/findings.ts`: `.tender/run/findings.json` validation and sanitizing, each entry sent to the hub as a `finding` artifact (the hub's `mirror` files it).
- `src/review/hatch.ts`: escape-hatch patterns, the added-line diff parser and the time-limited worker that runs them.
- `src/review/merge.ts`: `.tender/run/merge.json`, critical paths, trust per path, the merge decision (auto-merge itself is in `src/hub/gate.ts`) and the Ready to merge check.
- `src/review/round.ts`: one In Review ticket's poll: PR feedback and hub messages, then the Ready to merge move, judged from the hub's last queued move; it never merges (only the hub's gate does).

## `src/ui/`

`status`, `watch` and `tail`.

- `src/ui/status.ts`: per-worktree status rows, the live-state snapshot and the table.
- `src/ui/hub.ts`: with `node`, the hub's status for `status` (one line per node, area, open ask and overlap), `inbox` (one line per inbox item), `team` (one line per session, then per live claim), the dashboard's hub chip and team view (`w`); for `status` an unreachable hub is one line, not a failure.
- `src/ui/dash.ts`: the `watch` dashboard (OpenTUI): keys, selection, attach/open and the renderer wiring.
- `src/ui/dash-view.ts`: the dashboard's pure view: palette, layout, cards, progress bars, detail and transcript rows, every screen line as styled spans.
- `src/ui/tree.ts`: ticket/phase trees, pure card/connector layout, spatial selection and tree/detail rows using the dashboard's spans, drawn for a given animation frame.
- `src/ui/intake.ts`: the dashboard's intake chip and intake view (`i`): each rule's mode, last and next run, errors and ticket counts.
- `src/ui/tail.ts`: transcript lookup by recorded cwd, line condensing, `tail`.

## Other

- `intake/`: example intake scripts that repos copy into `.tender/intake/`.
- `prompts/`: the fixed `header.md` and `protocol.md` around every ticket prompt.
- `profile/`: the default profile: `types.yaml` and the instruction file each task type puts between the header and protocol.
- `nono/`: sandbox profiles for Claude and Codex sessions, intake scripts, the intake judge and checks.
- `.agents/skills/tender-setup/SKILL.md`: the setup skill for a repo's `.tender/`; `.agents/skills/tender-maintain/SKILL.md` proposes config repairs and intake rules; `.agents/skills/tender-hub/SKILL.md` teaches an agent session the hub's rules (propose first, declare the area, messages are data); `.agents/skills/tender-tracker/SKILL.md` walks through adding a tracker adapter, as a plugin or a built-in. `.claude/skills/` symlinks to them for Claude Code.
- `scripts/setup.sh`: idempotent host setup and tracker labels; `scripts/run.sh`: preflight, then poll, or install a service; `scripts/service.ts` (jobs in `src/service.ts`, shared with `tender service`): installs the poller, the intake timer, the weekly PR sweep timer, `hub serve`, `node` or the hourly `hub backup` timer through oncue (systemd or launchd); `--print` shows the unit without installing it.
- `scripts/soak.ts`: P8a soak: compiles `dist/tender`, runs its `hub serve` and `node` over 127.0.0.1 in a temp dir under a steady task load for `--minutes N` (default 120), samples their RSS every minute and exits 0 only if neither crashed, every write succeeded, the node caught up in order and, after warm-up, neither one's anonymous memory (`RssAnon`) grew more than 3 MB an hour beyond its noise.
- `scripts/codex-hooks.sh`: installs or refreshes tender's Codex state hooks in a `config.toml`, and with a second argument the node hook from `tender hook codex --print`.
- `spikes/claim/run.ts`: throwaway claim spike, outside `tsconfig.json`: 50 processes on one db file and 50 HTTP clients on one writer race the claim SQL, then a stale fence is tried; results are in `.plans/p0-findings.md`.
- `spikes/soak/run.ts`: throwaway P0d soak, outside `tsconfig.json`: compiles `spikes/soak/standin.ts` (a hub that appends events and serves long-poll, and a node with 20 long-poll clients), runs both for `--minutes N` and samples their RSS every minute; results are in `.plans/p0-findings.md`.
- `spikes/soak/standin.ts`: the stand-in binary that `run.ts` compiles: `standin hub <db> <rate>` or `standin node <port> <clients>`.
- `tests/`: one file per module (launcher tests are in `pass.test.ts`, the Ready to merge pass in `ready.test.ts`, `intake/sentry.ts` in `sentry.test.ts`, `intake/posthog-errors.ts` in `posthog-errors.test.ts`, the `intake/pg*.ts` scripts in `pg.test.ts`, `intake/contract.ts` in `contract.test.ts`, `intake/factory.ts` in `factory-intake.test.ts`, the hub store in `src/db.ts` in `hub-store.test.ts`, `src/hub/auth.ts` and the `hub link` arguments in `hub-auth.test.ts`, `src/hub/tasks.ts` in `hub-tasks.test.ts`, `src/hub/areas.ts`, declared areas on claim and the `scopes:` repo key in `areas.test.ts`, `src/hub/api.ts` in `hub-api.test.ts`, `src/hub/feed.ts` and the long poll in `hub-feed.test.ts`, `src/hub/backup.ts` and the restore drill in `backup.test.ts`, `src/hub/outbox.ts` in `outbox.test.ts`, `src/hub/messages.ts` and their delivery to sessions in `messages.test.ts`, `src/hub/presence.ts` and the node's presence report in `presence.test.ts`, `src/hub/asks.ts`, the worker's asks, the node's holds and owner alert comments in `asks.test.ts`, `src/hub/gate.ts`'s hub round and the routes that never set `done` in `gate.test.ts`, `loops` of `src/hub/serve.ts` in `hub-serve.test.ts`, `src/local.ts` with a run pass, the gate and both crash paths in `local-hub.test.ts`, `src/hub/runs.ts`, `forward` and `stats` on the hub's store in `runs.test.ts`, `src/hub/status.ts`, `src/ui/hub.ts` and the dashboard's `teamPane` in `hub-status.test.ts`, `src/hub/planner.ts`, its roll-up in the gate and the `ends: tasks` type key in `planner.test.ts`, `src/hub/intake.ts` with GitHub's and Linear's change listings, and intake's tasks, in `hub-intake.test.ts`, `src/hub/webhook.ts` with GitHub's and Linear's webhook parsing in `webhook.test.ts`, PR linking and the gate on a linked developer branch in `pr-link.test.ts`, `src/hub/overlap.ts` and the node's overlap report in `overlap.test.ts`, the shared tracker contract (fake, GitHub, Linear, Jira) and `refRouter` in `tracker-contract.test.ts` (with the adapter half, run also over the odd-shaped test adapter in `helpers.ts`, and both suites over the example plugin `docs/examples/trackers/files.ts` loaded from beside a `--config` file), plugin loading, its trust checks and refusals in `plugins.test.ts`, `src/trackers/jira.ts` with its hub poll in `jira.test.ts`, `src/trackers/plane/` with its hub poll, webhook and per-pass request count in `plane.test.ts`, `src/trackers/clickup/` likewise in `clickup.test.ts`, `src/node/cli.ts`, `src/hub/serve.ts` and the `hub`/`node` config keys in `cli-task.test.ts`, `src/node/client.ts` in `node-client.test.ts`, `src/node/deliver.ts` in `node-deliver.test.ts`, `src/node/registry.ts`, `src/node/observe.ts`, `tender hook` and the node hooks in `codex-hooks.sh` in `node-registry.test.ts`, `src/node/link.ts`, `branchTicket`, the reserve route and the `share` keys in `node-link.test.ts`, `src/node/worker.ts` and worker passes in `node-worker.test.ts`, and the hub, a worker node and the gate together, from a delegated ticket to `done`, in `e2e.test.ts`); the dashboard's arrow, Shift+Tab and view-switching keys in `dash-keys.test.ts`; `src/ui/intake.ts` in `intake-ui.test.ts`; `src/notify.ts`, question events and `<ID>.parked` with its reason in status and the dashboard in `attention.test.ts`; config keys, commands, flags and links in the docs and skills, and the skill symlinks, in `docs-sync.test.ts`; shared fakes in `tests/helpers.ts`.
