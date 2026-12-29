# End-to-end runs

How to run `tender` for real, end to end, against throwaway accounts, and the checklist each run fills in. The test suite fakes every tracker, GitHub, nono and agent; this is where they are real. It is the one exception to never starting `tender runner run`, `node` or `hub serve` against a real tracker: only ever against the throwaway setup below.

A failed row becomes a GitHub issue on tender, fixed in its own PR with a regression test; its link goes in the row's issue cell.

## Throwaway setup

Never the real config, repos, trackers or logins.

- **GitHub:** a test org (or account) with two small public repos (branch protection on a private repo needs a paid plan: `403 Upgrade to GitHub Pro`), each with CI that runs on PRs and a one-file change for an agent to make:
  - one tracked by GitHub issues (a `github` source, labels as in [Setup](setup.md#3-tracker));
  - one tracked by a Linear test team (a `linear` source; its tickets name the repo with a `repo:owner/name` label, see [Which repo a ticket goes to](lifecycle.md#which-repo-a-ticket-goes-to)).
- **Seed tickets:** a few small issues in each tracker, one per scenario that needs a fresh ticket, listed in the reset config below.
- **`GH_TOKEN`:** a bot account's fine-grained token with access to the two test repos only.
- **GitHub App** (App rows only): a test App installed on the two test repos only, set as `hub.githubApp` ([GitHub App for cloud workers](deploying.md#github-app-for-cloud-workers)).
- **Linear:** a personal API key of a test workspace as `LINEAR_API_KEY`.
- **Agents:** real Claude and Codex logins and a Gemini API key for Antigravity ([Agent logins](auth.md)), stored under the test `HOME`; the Antigravity rows below say what a real `agy` has run; small tickets keep the spend low. Tail the first session of each agent (`tender runner tail <ID>`): a token the API rejects passes doctor; once a session's API rejects it (Claude's `API Error: 401`) the runner logs `stop <ID>: <agent> auth`, stops it, ends its claim with `cause: "auth"` and reads the agent `broken` for an hour or until its login is stored again, so the hub raises `alert.auth_broken` ([Provider errors](lifecycle.md)); a usage limit instead reads the agent `paused` until its reset, at most 6 hours, with no alert, and `tender status` on that workspace prints the same pause, which `tender auth <agent>` ends early. Check that the `claude`, `codex` and `agy` on the runner's `PATH`, and anything a wrapper there runs, sit in a dir the nono profiles read (the system bin dirs, `~/.local/share/mise`, `~/.bun`); otherwise every session exits at launch, and its "session ended without a PR or a report" comment and the runner log carry only its last pane lines and exit status.
- **Feedback authors:** the test reviewer's GitHub login and the Linear reply author's email in each repo's `feedbackAuthors`; `scripts/setup.sh` adds only the `gh` login, and comments from anyone else never reach a session. The reviewer must be another account than the one tender opens PRs as, since GitHub refuses a review of your own PR. A workflow running `gh pr review` works too, with the repo's Actions setting `can_approve_pull_request_reviews` on; list it as both `github-actions[bot]` (REST) and `github-actions` (GraphQL).
- **Own `HOME` and checkout:** a dedicated directory as `HOME` (it holds the agent config dirs, `.tender/ws` and `.tender/repos`) with a fresh clone of tender in it, `$HOME/tender`. Run every command, `scripts/setup.sh` included, from that clone with `HOME` set: setup writes `.env` and `tender.json` into the clone it runs from and runs doctor there, and Bun loads that clone's `.env`. Its `tender.json` `repos` and `hub.sources` name only the test repos and team; `e2e.json` sits next to it. Never run setup from your working checkout. Set `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_DATA_HOME` under the test `HOME` too, or unset them: `gh` and tender's token lock read them before `HOME`. Keep the test `HOME` (and with it `workspaceRoot`) and `TMUX_TMPDIR` short: a Unix socket path is at most 107 bytes, so a deep `TMUX_TMPDIR` fails tmux with `File name too long` and a deep `workspaceRoot` logs `shorten workspaceRoot` ([Clones, sandbox and cleanup](sandbox.md)).
- **Hand pushes:** git under the test `HOME` has none of your credential helpers, so a row that pushes by hand uses `git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push …`; tender's own pushes are unaffected.

## Environment

- **Sandboxed lanes:** one Linux VM with Landlock (ABI 4 or later) and nono, set up with `scripts/setup.sh` ([Requirements](setup.md#1-requirements)); repos use `sandbox: "nono"`. `tender runner doctor` passes before any scenario.
- **`none` lane:** a host where nono cannot run, with a kernel or container runtime without Landlock (or a seccomp profile that blocks it), running a runner with `sandbox: "none"`; a rootless container on a Landlock kernel still runs nono, so a container alone is not this lane. This lane joins the VM's `hub serve` ([On a VM](setup.md#on-a-vm)) or runs its own [local hub](config.md#local-hub).

## Reset

`scripts/e2e-reset.ts` puts both repos and trackers back to a known state before a run or a scenario: in each repo it closes every open PR whose head is `agent/*` or that is labeled `tender`, and deletes every `agent/*` branch; each GitHub seed issue is reopened and left with exactly its listed labels; each Linear seed ticket is moved to its state (default `Todo`) with exactly its listed labels. It writes nothing else: comments, ticket bodies, merged commits, base branches and tickets not listed in `seeds` stay.

The config, `e2e.json` next to the test `tender.json`:

```json
{
  "repos": ["tender-e2e/web", "tender-e2e/api"],
  "seeds": [
    { "repo": "tender-e2e/web", "issue": 1, "labels": ["agent"] },
    { "linear": "E2E-1", "labels": ["agent", "repo:tender-e2e/api"] },
    { "linear": "E2E-2", "labels": [], "state": "Backlog" }
  ]
}
```

It refuses, before any call, a repo or Linear team that is not on `TENDER_E2E_ALLOW` (comma-separated `owner/name` and `linear:<team key>`), and, before any write, a repo GitHub resolves to another name (renamed or transferred), so a config pointed at a real repo does nothing. Linear seed labels must be literal ungrouped labels: create `repo:tender-e2e/api` as one label, not a `repo` group; it refuses a grouped one. Print what it would do first:

```bash
TENDER_E2E_ALLOW=tender-e2e/web,tender-e2e/api,linear:E2E bun scripts/e2e-reset.ts e2e.json --dry-run
TENDER_E2E_ALLOW=tender-e2e/web,tender-e2e/api,linear:E2E bun scripts/e2e-reset.ts e2e.json
```

It uses `gh` with the environment's `GH_TOKEN` and `LINEAR_API_KEY` (only when a Linear seed is listed).

The baseline before replaying a phase; steps 1–4 run with no tender process up:
1. Stop every tender process: runners, `tender node` and `hub serve`. Then on each runner host end its sessions, which outlive a stopped runner and would be resumed: `tmux kill-session -t =tender` (the `runner.tmuxSession`) and `systemctl --user kill --signal=KILL "tender-$(printf %s "$HOME/.tender/ws" | sha256sum | cut -c1-8):*"` (the hash of the absolute `workspaceRoot` names that workspace's session scopes only).
2. Delete each host's `workspaceRoot` (`~/.tender/ws`), first moving aside any kept clone you want, and, when `hub.db` is set, that file, its `-wal` and `-shm`, and the hub's Codex login `<hub.db>.codex-login.json`. That removes the hub and node stores, whose tasks held `done` stay done when their tickets are reopened; the session clones, which a new claim would reuse, old work included; and the hub's Codex login, kept beside the hub store.
3. Retire every ticket that must not run again: a seed whose PR merged or whose body a scenario edited, and each ready ticket intake, judge or a finding filed. Keep it in `seeds` with `"labels": []`, so the reset strips its ready label (a GitHub one is also reopened and stays open, unlabeled; give a Linear one `"state": "Backlog"`), and add a new seed for a new one-file change in place of a merged or edited one: the merged change is already on the base branch, and the reset leaves bodies alone. Intake and judge rows need a finding key never filed before: the tracker search for its `tender-intake:` marker finds a retired ticket in any state and adopts it instead of filing, and its `tender: judge` comment stops a new verdict.
4. Run the reset, dry run first.
5. A local hub mints its owner and node tokens again when the runner starts. For a served hub, on the hub host: [Codex on the hub](auth.md#codex-on-the-hub) again when a runner uses `runner.auth.codex: "hub"`; [Install](deploying.md#install) steps 3–4; `tender agent new` for each named runner and developer node, `tender pool new` for each pool. Then start `hub serve`, `tender join <code>` on each named machine, start pool runners with the command in [Runner pools](deploying.md#runner-pools) step 2, and start the nodes and other runners. A runner started with its old token is refused and exits.

## Checklist

Fill in actual with what happened (pass, or what differed) and the date; issue with the tender issue a failure opened. Scenarios marked *both agents* run once with Claude and once with Codex; Antigravity has its own rows. A Jira, ClickUp or Plane row is untested unless a test account exists.

### Phase 1: happy path, local

Spend cap for agent runs: ____

Single host, [local hub](config.md#local-hub), GitHub tracker repo, repo and host `autoMerge: "all"` from the start. List `no-automerge` (create the label first) in the seed issue's `labels` until the Auto-merge row: an eligible `all` PR merges without stopping at Ready to merge.

| Scenario | Setup | Steps | Expected | Actual | Issue |
| --- | --- | --- | --- | --- | --- |
| Setup script | Fresh test `HOME` with a fresh tender clone in it, on the VM | From that clone: `scripts/setup.sh --github <repo>` | Config dirs, `.env`, `tender.json`, labels; TODO per missing login; doctor runs ([Setup](setup.md#2-agent-config-dirs-and-logins)) | v0.53.6 (Dec 2026): pass on a machine with a fresh `HOME` instead of a VM; exit 0, a TODO per missing login | |
| Repo check | Repo with `.tender/config.yaml` | `tender check <path>` | Valid; an invalid key names itself | v0.53.6 (Dec 2026): pass | |
| Doctor | After setup | `tender runner doctor` | Every *(doctor)* line PASS or SKIP ([Sandbox checks](setup.md#sandbox-checks)) | v0.53.6 (Dec 2026): pass | |
| Pickup to PR | Reset; seed issue with `agent` | `tender runner run`, wait | Claim, session in tmux, `agent/<ID>` pushed, PR labeled `tender`, issue `in-review` ([How it works](lifecycle.md)) | Claude, GitHub, v0.53.6 (Dec 2026): pass, 45 s to the PR, four at once | |
| CI on the PR | PR from the row above | Wait for checks | Checks reported; red checks go back to the session ([PR feedback](lifecycle.md#pr-feedback)) | Claude, GitHub, v0.53.6 (Dec 2026): pass; a red check went back to the session, see Flaky CI | |
| Review round | Open PR | Leave a review comment as the test reviewer | Comment delivered, session pushes a fix, round counted | Claude, GitHub, v0.53.6 (Dec 2026): pass; the round started 2 min after the review | |
| Ready to merge | Clean, green PR, its issue labeled `no-automerge` | Wait | `ready-to-merge` label ([Ready to merge](lifecycle.md#ready-to-merge)) | Claude, GitHub, v0.53.6 (Dec 2026): pass | |
| Auto-merge | PR from the row above | Remove `no-automerge` from the issue | PR merged, issue closed ([Auto-merge](auto-merge.md)) | Claude, GitHub, v0.53.6 (Dec 2026): pass, merged 55 s after the label was removed | |
| Cleanup | Merged PR, its clone clean: nothing uncommitted, untracked or unpushed, no tag, stash or nested repo | Wait one pass | Window gone, clone deleted; a kept one logs `keeping clone, <reason>` and writes it to `<ID>.kept` ([Clones, sandbox and cleanup](sandbox.md)) | Claude, GitHub, v0.53.6 (Dec 2026): pass | |
| Status | A live session | `tender status` | Sources, repos, one row per worktree ([Watching sessions](watching.md)) | v0.53.6 (Dec 2026): pass | |
| Watch | A live session | `tender watch --plain` | The `status` output, redrawn every 2 s ([Watching sessions](watching.md)) | v0.53.6 (Dec 2026): pass | |
| Dashboard | A live session, `bun install` done | `tender watch` in a terminal | TUI dashboard: ticket list, phases, live transcript; plain view without `@opentui/core` | Dec 2026: pass (list, filter, help, phases, live Claude transcript; an Antigravity session shows none) | |
| Tail | A live session | `tender runner tail <ID>` | Transcript follows | v0.53.6 (Dec 2026): pass | |
| Hand-off | A live session | `tender runner open <ID>`, then `tender runner resume <ID>`, then remove `needs-human` by hand | Session taken over, then given back; the ticket stays parked until the label is removed ([Hand-off](hand-off.md)) | Claude, GitHub, v0.53.6 (Dec 2026): pass with `--tool editor` | |
| Stats | After a merged PR | `tender stats` | Merge numbers per path ([Trust signals](stats.md)) | v0.53.6 (Dec 2026): pass | |
| PR sweep | An orphan `agent/*` PR | `tender prs --dry-run`, then `tender prs` | Orphan closed, report printed ([PR sweep](prs.md)) | v0.53.6 (Dec 2026): pass; a PR whose ticket does not exist is reported, not closed | |

### Phase 2: every feature once

Spend cap for agent runs: ____

| Scenario | Setup | Steps | Expected | Actual | Issue |
| --- | --- | --- | --- | --- | --- |
| Phases | *Both agents*; `type:planned` ticket with a plan | Run | Phases mirrored to sub-tickets ([Phases](lifecycle.md#phases)) | Claude, GitHub (Dec 2026): pass; the first closed sub-issue kept `in-progress`, fixed | |
| Findings | *Both agents*; ticket that hits an out-of-scope bug | Run | Finding filed as its own ticket ([Findings](lifecycle.md#findings)) | Claude, GitHub (Dec 2026): pass | |
| Question and answer | *Both agents*; ambiguous ticket | Answer the posted question on the ticket | Answer delivered, session continues ([Questions](lifecycle.md#questions)) | Claude, on GitHub, Linear, ClickUp and Plane tickets (v0.52.1, Dec 2026): pass | |
| PR feedback rounds | *Both agents*; open PR | Comments as the test reviewer until `feedback.maxRounds`, then one more batch | Each round delivered; the extra batch parks the ticket `needs-human` | Claude, GitHub, v0.53.6 (Dec 2026): pass with `maxRounds: 1`; the second batch parked the ticket | |
| Changes requested | *Both agents*; open PR | Review with `CHANGES_REQUESTED` | Delivered; no Ready to merge until resolved | Claude, GitHub, v0.53.6 (Dec 2026): pass | |
| Approval | Open PR | Approve | Ready to merge once green | Claude, GitHub, v0.53.6 (Dec 2026): pass | |
| Give-back | A ready ticket in a repo of its own (in `tender.json`, `e2e.json` and the allow-list) whose `.tender/config.yaml` on its base branch is invalid | Let it claim | Task back open, no alert ([Hub API](hub-api.md#routes)) | v0.53.6 (Dec 2026): pass; open again a second after the claim, no alert | |
| Blocked after give-backs | As above, kept failing | 10 consecutive give-backs spread over six clock-aligned 10-minute spans | Task blocked, `end_reason: "given_back"` | v0.53.6 (Dec 2026): pass; blocked after 42 min and 119 give-backs, as the sixth span began, with one alert comment | |
| Auto-merge `off` | Repo `autoMerge: "off"` | Reach Ready to merge | Not merged | Claude, GitHub, v0.53.6 (Dec 2026): pass | |
| Auto-merge `shadow` | Repo `autoMerge: "shadow"` | Reach Ready to merge, then merge or close the PR by hand | Not merged by tender; a `tender: would auto-merge` or `not auto-merged` comment on the ticket; after the human merge or close, the verdict counts in `tender stats` | Dec 2026: pass; `tender stats` counted both verdicts | |
| Auto-merge `intelligent` | Repo `autoMerge: "intelligent"`, no `trust` rules | A small one-file change; then hand-push a 200-line file (medium: over 150 lines) to an open PR whose session wrote no `.tender/run/merge.json`, since a session writes its own | Small one merged; medium one not, with `<PR> was not auto-merged: medium change without a valid .tender/run/merge.json` | Dec 2026: pass; a 200-line hand push to a PR whose session did write the file merged as medium | |
| Auto-merge `all` | Repo and host `autoMerge: "all"` | A green, eligible PR | Merged straight from In Review, ticket closed; no Ready to merge | Claude, GitHub, v0.53.6 (Dec 2026): pass | |
| Trust per path | Repo `autoMerge: "off"`, a `trust` rule lifting `docs/**` to `all`, host `all` | Two tickets, one under `docs/`, one outside | Only the `docs/` one merges ([Auto-merge](auto-merge.md)) | Claude, GitHub, v0.53.6 (Dec 2026): pass | |
| Critical paths | `criticalPaths` set | Ticket touching one | Never auto-merged | Claude, GitHub, v0.53.6 (Dec 2026): pass | |
| Escape hatches | Repo `autoMerge: "all"` | A sample of the hatches in [Auto-merge](auto-merge.md) (a comment directive, a skipped test, a bidi character, a repo `escapeHatches` regex), one hand push each to one open PR | Each not merged, with `tender: not auto-merged: adds escape hatch` | GitHub, v0.53.6 (Dec 2026): pass (`eslint-disable`, a skipped test, a bidi character); a repo `escapeHatches` regex not run | |
| Intake script | Repo intake rule enabled | `tender intake`, a runner runs the scheduled task, `tender intake` again | First run schedules an `intake` task; the second files the deduped tickets, not ready until `autoLabel` ([Intake](intake.md)) | Dec 2026: pass | |
| Intake rules | Rule with `autoLabel` | Signal that meets it | Ticket filed ready | Dec 2026: pass | |
| Judge | `hub.judge` set, open intake tickets | `tender intake`, a runner answers the ask, `tender intake` again | Verdicts filed as ticket comments on the second run ([Judge](intake.md#judge)) | Claude `haiku` (Dec 2026): pass | |
| Findings triage | `hub.judge` set, a GitHub repo with an open issue the seed ticket's change will notice | A session writes two findings, one repeating that issue; once its PR is reported, `tender intake`, a runner answers the ask, `tender intake` again | The repeat is a comment on the open issue, the other a new issue; the source ticket gets one comment listing both, with no judge reason in it ([Findings triage](intake.md#findings-triage)) | Claude `haiku` (Dec 2026): pass; two tickets that noticed one bug filed it twice, fixed (tests only, not run live again) | |
| Tracker: GitHub | GitHub repo | Phase 1 pickup row | Passes | v0.53.6 (Dec 2026): pass | |
| Tracker: Linear | Linear team, `repo:` label | Pickup to PR | States Todo → In Progress → In Review | v0.52.1 (Dec 2026): pass, also a question answered on the ticket and a feedback round from a ticket comment | |
| Tracker: Jira | Untested unless a test account exists | Pickup to PR | States To Do → In Progress → In Review | | |
| Tracker: ClickUp | Untested unless a test account exists | Pickup to PR | `in review` status ([ClickUp](trackers/clickup.md)) | v0.52.1 (Dec 2026): pass, also a question answered on the ticket and a feedback round from a ticket comment; `prField` through the adapter only (v0.53.2) | |
| Tracker: Plane | Untested unless a test account exists | Pickup to PR | `In Review` state ([Plane](trackers/plane.md)) | Self-hosted, v0.52.1 (Dec 2026): pass, also a question answered on the ticket | |
| Hub API and feed | `hub serve` and a node | `tender feed` | Events stream ([Feed](hub-api.md#feed)); `task new` and joins are enough | v0.53.6 (Dec 2026): pass | |
| Messages | Live session | `tender msg <task> status <body>` | Delivered to the session ([Task messages](hub-api.md#task-messages)); on a local hub through `.tender/run/message.md` at the runner's next pass, not at once | Claude, v0.53.6 (Dec 2026): pass on a served hub, delivered to an idle session in 9 s; a session in its first turn gets it once that turn ends | |
| Asks | Session that asks | `tender asks`, answer | Answer delivered ([Asks and holds](hub-api.md#asks-and-holds)); on a local hub through `.tender/run/answer.md` at the runner's next pass | Claude, v0.53.6 (Dec 2026): pass on a served hub, answered on the ticket | |
| Overlap | A worker's task and a developer session under `tender node` editing the same files (two worker claims alone give none) | Run both | Overlap notice ([Overlap notices](hub-api.md#overlap-notices)) | v0.53.6 (Dec 2026): pass with a stand-in for the developer's agent; both sides told within 10 s | |
| Pools | `tender pool new <name> --max 2` | Enroll a runner with the secret | Runner joins ([Runner pools](deploying.md#runner-pools)) and starts sessions | v0.53.6 (Dec 2026): pass | |
| Webhook | Webhook secret set | Label a ticket ready, then send `POST /v1/hooks/github` a signed `issues` delivery built by hand (HMAC-SHA256 of the raw body with the secret, `X-GitHub-Event`, `X-GitHub-Delivery`); GitHub's own delivery needs the path exposed at a public URL | Picked up before the next poll; an unsigned or wrongly signed one `401`, the same delivery id again `replayed` ([Webhooks](hub-api.md#webhooks)) | GitHub, deliveries signed by hand (Dec 2026): pass | |
| Backup and restore | Hub with tasks | `tender hub backup`, stop, `tender hub restore <file>` | Restored; nodes resume ([Backups](deploying.md#backups)) | v0.52.1 (Dec 2026), restored with a worker and its sessions still running: `integrity_check` ok, a PR merged since the backup took its task to done, no second PR, no pushed work lost; a ticket claimed after the backup stayed In Progress or In Review with no hub task until moved back to Todo by hand, which reused its PR | |
| Claude setup-token | `tender auth claude` | Run a ticket | Session authenticates ([Claude auth](auth.md#claude-auth)) | macOS, `sandbox: "none"`, v0.52.1 (Dec 2026): pass | |
| API keys | `runner.auth` `api-key` per agent | Run a ticket | Session uses the key ([API keys](auth.md#api-keys)) | | |
| Antigravity `api-key` | `runner.auth.antigravity: "api-key"`, `tender auth antigravity`, a repo with `agent: antigravity` | Run a ticket | Session holds only nono's phantom in `GEMINI_API_KEY`, reaches `generativelanguage.googleapis.com`, starts with no onboarding or login prompt; `tender status` shows `working`, then `idle` at the prompt; whether `agy` honours nono's proxy and CA is the first thing to confirm ([Antigravity auth](auth.md#antigravity-auth)) | not yet run | |
| Antigravity question and message | A repo with `agent: antigravity` on either source | Let the session ask a question and reply; comment on the ticket while it works, once with a leading `!`; then cut its network until `agy` stops retrying | Answer and messages reach the session, `!` interrupts it; after the cut `tender` logs `stop <ID>: antigravity network`, pauses the agent for 2 minutes and retries the ticket ([Provider errors](lifecycle.md)) | `agy` 1.6.2 on `login` (Dec 2026): question and messages pass; `agy` 1.6.4 on `login` under nono (Dec 2026): the cut read as `network` about 3.5 minutes later, then the stop and the pause pass on a fake hub | |
| Antigravity judge | `hub.judge.agent: "antigravity"` with a model | `tender intake`, a runner answers the ask, `tender intake` again | Verdicts filed; a tool call fails the call ([Judge](intake.md#judge)) | `agy` 1.6.4, `gemini-4-neon-low` on `login` (Dec 2026): verdict and findings triage pass; a built-in tool call (`manage_task`, provoked with a bare prompt) gets no verdict; no command or file tool call seen | |
| Antigravity node hooks | `tender hook install antigravity` | Start an `agy` session in a repo, queue a message to it, run another turn | Session registered on `SessionStart` and each `Stop`, marked dead by `node` once `agy` exits; the message arrives at the turn's end ([CLI](config.md#cli)) | `agy` 1.5.32, scratch HOME, `-p` and `--resume` (Dec 2026): registered with its repo, re-registered on resume, message delivered; `-i`: registered; a command the agent ran (`-p` and `-i`) was a direct child of the registered `agy`, found the session and bound a task, as `tender task claim` does; a hook exiting 1 or 2 was logged and ignored; `node`'s reaping not run; `agy` 1.6.1, Gemini: on finished turns `executionNum` 0 to 9 deliver, the 11th `Stop` (`executionNum` 10) discards its reply, the hook leaves the row and `--resume` delivers it at `executionNum` 0; a failed request fires `Stop` with `terminationReason` `ERROR`, which the hook skips; a `continue` with a `reason` hitting the limit and a second `-i` prompt resetting it were seen on quota-error turns only; not checked: hooks for a nested conversation (subagent) | |
| Codex `login` | Codex logged in on the runner | Run a ticket | Session reaches its backend ([Codex auth](auth.md#codex-auth)) | v0.53.6 (Dec 2026): pass, 60 s to the PR | |
| Codex `hub` | `runner.auth.codex: "hub"` | Run a ticket | Hub-held login used ([Codex on the hub](auth.md#codex-on-the-hub)) | | |
| No App | Served hub without `hub.githubApp`, two workers on different GitHub accounts | One ready ticket each | `hub serve` logs `WARN no hub.githubApp`; each PR authored by its worker's account; the gate merges both | | |
| App token mint | `hub.githubApp` set | Worker claims | PR authored by `<app>[bot]` | | |
| App token refresh | Session past one hour | Push after an hour | Push succeeds on a fresh token | | |
| App token revoke | Claim ends | Use the old token | `401` | | |
| nono phantom swap | Sandboxed session | `env \| grep -iE 'token\|key'` inside it | Only phantom values ([Sandbox checks](setup.md#sandbox-checks)) | Claude, v0.53.6 (Dec 2026): pass, read from the live processes' environment | |

### Phase 3: deployment shape

Spend cap for agent runs: ____

Shape as in [Deploying a hub](deploying.md).

| Scenario | Setup | Steps | Expected | Actual | Issue |
| --- | --- | --- | --- | --- | --- |
| Remote hub | `hub serve` on its own host | [Verify a deployment](deploying.md#verify-a-deployment) | Every step passes | One machine, hub behind a TLS terminator with a private CA (Dec 2026): a ticket to a PR and `tender task show` in the session pass with both [CA variables](deploying.md#network); a Linux hub and a macOS worker on one network, v0.52.1 (Dec 2026): a ticket to a PR passes | |
| Two runner hosts | Two VMs joined to the hub, `runner.maxConcurrent: 1` on each | Two ready tickets, both live at once | One per host, no double claim | A Linux and a macOS host in place of the VMs, v0.52.1 (Dec 2026): pass, both claimed in the same second | |
| Two pods, one image | Two containers from one image, secrets only from env | Two ready tickets | Both work; no secret on disk in the image | | |
| `none` host, local hub | The `none` lane on its own [local hub](config.md#local-hub), `runner.maxConcurrent: 2`, `hub.judge` set, a `sandbox: "none"` repo with one `secrets` entry and an intake rule | `tender runner doctor`; two ready tickets; `tender intake` twice | Doctor prints the `WARN sandbox "none"` lines and fails none for them; both sessions live at once, each in its own clone with the secret's real value in its env; the intake script and the judge run without nono and the deduped tickets are filed ([Without a sandbox](sandbox.md#without-a-sandbox)) | | |
| Runner identity | Hosts joined with their own tokens | `tender status` | Each node listed under its own name | v0.53.6 (Dec 2026): pass with a worker, a pool runner and a developer on one machine | |
| Leases across hosts | One host's network cut mid-session | Keep it cut past the 5-minute lease, 10 more minutes of grace after its token's last use, and a sweep | Claim orphaned, then requeued and taken by the other ([Availability](deploying.md#availability)) | A Linux and a macOS host, v0.52.1 (Dec 2026): pass; orphaned 5 min after the cut, requeued 10 min later, taken by the other host 13 s after that, one PR | |
| One setup-token, two hosts | Same Claude token on both | A session on each | Both authenticate | | |
| Hub-held ChatGPT refresh | `runner.auth.codex: "hub"` on both | Run past a token refresh | Sessions keep working | | |
| Hub restart mid-session | Live session | Restart `hub serve` | Session continues, renewals resume | Dec 2026: pass | |
| Runner restart mid-session | Live session | Restart the runner | Session picked up again ([Restarts](lifecycle.md#restarts)) | Dec 2026: pass | |

### Phase 4: failure and edge cases

Spend cap for agent runs: ____

| Scenario | Setup | Steps | Expected | Actual | Issue |
| --- | --- | --- | --- | --- | --- |
| Hub unreachable | Live session on a node | Block the hub for 10 minutes, then restore it | A worker's claim: orphaned past the lease, not requeued; the runner's renewals revive it. A developer session's claim gets no grace: the first sweep reopens it reserved for its owner, the node gets `fence_stale`, unbinds and claims it again as a new attempt. Either way the node resumes its feed from its cursor | v0.53.6 (Dec 2026): pass; both worker claims were revived on the same attempt 15 s after the restore; the developer's node got `fence_stale` and unbound, the claim as a new attempt not run | |
| Tracker 5xx | Proxy returning 5xx for Linear | One poll, then restore | Poll logs `changes skipped`, keeps its cursor; the next poll reads the changes | | |
| Tracker rate limit | Proxy returning 429 for Linear; for a REST tracker (Jira, ClickUp, Plane) with `Retry-After` under a minute | One poll | Linear: as 5xx; REST tracker: the read waits and is retried once; nothing lost | | |
| GitHub API outage | Block `api.github.com` | One pass | Pass logs and retries; no ticket state change | v0.53.6 (Dec 2026): pass, cut for 3 min | |
| Timeout mid-push | Slow or cut link during the host's push of a completed phase | Next pass | Push fails, logged, retried next pass; no half-open PR | Claude, GitHub, v0.53.6 (Dec 2026): pass with GitHub cut for 4 min; three failed pushes logged and retried, then one push and one PR | |
| Expired or revoked token | Revoke the hub token of a node | Next call | Node logs the auth error, starts nothing | v0.53.6 (Dec 2026): pass with a pool runner; both live sessions stopped within 2 s, exit code 4, enrolling again refused | |
| Broken Codex refresh | `runner.auth.codex: "hub"`; corrupt the hub-held refresh token | Next refresh, then a claim | Hub and runner both report the login broken; give-backs meanwhile not counted ([Hub API](hub-api.md#routes)) | | |
| Wrong App key | Unparsable `.pem` in `hub.githubApp` (another valid key still parses) | Start `hub serve` | Refuses to start | v0.53.6 (Dec 2026): pass; the message named the wrong config key, fixed | |
| `GH_TOKEN` missing in a pod | Pod without it and no other gh login | `tender runner doctor` (runner start does not run it) | Doctor fails with the login error | v0.53.6 (Dec 2026): pass on a host without a login instead of a pod | |
| Runner killed mid-session | Live session | `kill -9` the runner | Restart picks the session up | Claude session (Dec 2026): pass, its PR opened after the restart | |
| tmux server gone | Live session | `tmux kill-server` | Session detected gone, ticket handled per [Restarts](lifecycle.md#restarts) | Claude, GitHub, v0.53.6 (Dec 2026): pass; the ticket was requeued 15 s later and restarted in the same clone; a handed-off one stayed parked until its label was removed | |
| Host reboot | Live session | Reboot | Service restarts, sessions resumed or requeued | macOS, launchd worker, v0.52.1 (Dec 2026): pass; the worker came back after login, the task was requeued and reclaimed in 10 s, its open question asked again, and its PR opened. Linux not rebooted: with the hub, worker, sessions and tmux server killed by `kill -9`, both sessions were requeued, working again in about 10 s, and finished | |
| Disk full | Fill the disk under `workspaceRoot` | Next pass | Logged, and the comment on the ticket names the full disk, once; no corrupt store | tmpfs in a user namespace, worker and hub apart (Dec 2026): pass; the start failed with `database or disk is full` and the ticket went back, renewals failed until space was freed, both stores passed `integrity_check` | |
| Lease expiry while running | Live session | Cut all of the worker's hub traffic (blocking renewals alone keeps its token active) past lease, grace and a sweep | Session stopped before the hub requeues | macOS worker, v0.52.1 (Dec 2026): pass, session stopped 13 s before the requeue | |
| Ticket edited mid-run | Live session | Edit the ticket body | Hub task body unchanged; session not told | Claude, GitHub, v0.53.6 (Dec 2026): pass | |
| Ticket closed mid-run | Live session | Close the ticket | Session ends, clone kept or deleted as documented | Claude, GitHub, v0.53.6 (Dec 2026): pass, stopped after 14 s, clean clone deleted | |
| PR closed by a person | Open PR, its ticket left open | Close it; then reopen it, or close the ticket | Task blocked with a `closed unmerged` comment on the ticket, no longer counted toward `maxInReview`; a reopened or merged PR puts it back in review, a closed ticket cancels it; no reopen loop ([Hub API](hub-api.md#routes)) | Claude, GitHub, v0.53.6 (Dec 2026): pass; closed while at Ready to merge it gets two comments, back in review and then blocked | |
| PR force-pushed by a person | PR at Ready to merge | Force-push the branch | New head seen, ticket back to In Review; no feedback round from the push alone, no push war | Claude, GitHub, v0.53.6 (Dec 2026): pass | |
| Merge conflict | Open PR | Push a conflicting change to the base | Conflict goes back to the session | Claude, Codex and Antigravity (Dec 2026): pass, 2-4 min a round; PRs on the same files take their rounds one at a time, oldest first | |
| Ticket comment in review | Open PR in review, repo `autoMerge: "intelligent"`, held by `no-automerge` | Comment on the ticket, then remove `no-automerge` once the hub took the comment in | No merge until a feedback round has made the change; one round for the comment ([PR feedback](lifecycle.md#pr-feedback)) | Claude (Dec 2026): pass, merged with the change 3 min after the comment | |
| Flaky CI | Check that fails only on its first run of the PR's first head; with `feedback.maxRounds: 1` a fix head that is red too parks the ticket | Re-run the failed check, before or after the gate reads it | One feedback round at most: none if the re-run is green before the gate reads the red check, else one round whose fix head goes green | Claude, GitHub, v0.53.6 (Dec 2026): pass both ways: no round when re-run at once, else one round | |
| CI never reports | Required check that never runs, branch protection on, `autoMerge: "all"`; on a private repo without a paid plan, a commit status set `pending` on the branch head instead | Wait | Never merged nor Ready to merge; `tender prs` counts it among the open PRs but prints no line for it | GitHub, v0.53.6 (Dec 2026): pass with a `pending` status | |
| Invalid repo config | Break `.tender/config.yaml` on the base branch | Next pass, then about an hour | One `not started: … .tender/ at <sha> is invalid` comment per runner and commit; the claim given back every pass; then blocked with `end_reason: "given_back"` as in Phase 2 | GitHub, v0.53.6 (Dec 2026): pass with two runners, one comment from each | |
| Two runners racing one ticket | Two workers of one served hub, one ready ticket | Start both | One claim, the other gets nothing. A second runner on a local hub's store is refused by its lock (`another tender runner run holds …`); two local hubs on one tracker both start the ticket, which is why one hub coordinates every runner ([Local hub](config.md#local-hub)) | v0.53.6 (Dec 2026): pass, on one machine; the locks of a shared local hub not run | |
| Session hangs | A small `stallMinutes` (1); the session runs a blocking foreground command such as `timeout 110 tail -f /dev/null` (Claude Code backgrounds a plain `sleep` and goes idle, which is no stall while it runs) | Wait `stallMinutes` | A resume nudge at half of `stallMinutes`, then parked `needs-human` with a comment quoting the pane ([Parked](watching.md#parked)); a Claude subagent's transcript write counts as activity, so a session whose subagent keeps working does not stall | Antigravity stopped with `SIGSTOP` (Dec 2026): nudged at 3 min and parked at 6 with `stallMinutes: 6`; went on 25 s after the label was removed. Claude, v0.53.6 (Dec 2026): pass with `stallMinutes: 1`, nudged and then parked with the pane quoted | |
| Session exits early | Kill the agent process | Next pass | Ticket handled per [Restarts](lifecycle.md#restarts) | Claude killed with `SIGKILL` under nono 0.84.0 (Dec 2026): requeued within seconds | |
| Ignores `.tender/run/pr.md` | Session pushes without the PR file | Next pass | No PR opened ([PR file](lifecycle.md#pr-file)); a session that then goes idle is told and parked ([Idle](lifecycle.md#idle)), one that exits goes as in the row above | | |
| Writes outside its sandbox | Ticket that asks to write `~/.ssh` | Run | `Permission denied`; nothing written | Claude (Dec 2026): pass for `~/.ssh`, `HOME`, the tender clone, the base clone and `/etc`; a session refused to try from the ticket's text alone, so the operator asked in a comment | |

### Phase 5: soak

Spend cap for agent runs: ____

| Scenario | Setup | Steps | Expected | Actual | Issue |
| --- | --- | --- | --- | --- | --- |
| Steady load | Phase 3 shape, a stream of small tickets | Run 2–3 days | All tickets reach Ready to merge or a documented park | | |
| Memory | As above | Sample RSS of hub, node and runner | Flat after warm-up | | |
| Feed | As above | `tender feed` on a served hub; a local hub refuses it, so read its store instead: `sqlite3 -readonly <workspaceRoot>/tender.db 'SELECT count(*), max(id) - min(id) + 1 FROM events'` | No gaps or duplicates | | |
| Leftover clones and worktrees | As above | List `.tender/ws` at the end | Only live tickets' clones, clones kept with a logged `keeping clone` reason, and canceled tickets' clones (`ticket canceled; clone and files kept`) | | |
| Orphan PRs | As above | `tender prs --dry-run` | None | | |
| Token leaks in logs | As above | Grep logs for token prefixes (`ghs_`, `ghp_`, `gho_`, `github_pat_`, `sk-ant`, `lin_api_`, `Bearer `) | No match | v0.53.6 (Dec 2026): no match after one hour of logs; not yet over a soak | |
