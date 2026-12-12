# End-to-end runs

How to run `tender` for real, end to end, against throwaway accounts, and the checklist each run fills in. The test suite fakes every tracker, GitHub, nono and agent; this is where they are real. It is the one exception to never starting `tender runner run`, `node` or `hub serve` against a real tracker: only ever against the throwaway setup below.

A failed row becomes a GitHub issue on tender, fixed in its own PR with a regression test; its link goes in the row's issue cell.

## Throwaway setup

Never the real config, repos, trackers or logins.

- **GitHub:** a test org (or account) with two small repos, each with CI that runs on PRs and a one-file change for an agent to make:
  - one tracked by GitHub issues (a `github` source, labels as in [Setup](setup.md#3-tracker));
  - one tracked by a Linear test team (a `linear` source; its tickets name the repo with a `repo:owner/name` label, see [Which repo a ticket goes to](lifecycle.md#which-repo-a-ticket-goes-to)).
- **Seed tickets:** a few small issues in each tracker, one per scenario that needs a fresh ticket, listed in the reset config below.
- **`GH_TOKEN`:** a bot account's fine-grained token with access to the two test repos only.
- **GitHub App:** a test App installed on the two test repos only, set as `hub.githubApp` ([GitHub App for cloud workers](deploying.md#github-app-for-cloud-workers)).
- **Linear:** a personal API key of a test workspace as `LINEAR_API_KEY`.
- **Agents:** real Claude and Codex logins ([Agent logins](auth.md)), stored under the test `HOME`; small tickets keep the spend low.
- **Own `HOME` and `tender.json`:** run every command with `HOME` set to a dedicated directory (it holds the agent config dirs, `agent-ws`, `agent-repos`, `.env` and `tender.json`) and `--config` pointing at that `tender.json`, whose `repos` and `sources` name only the test repos and team. Run from that directory, so Bun loads its `.env` and never the checkout's.

## Environment

- **Sandboxed lanes:** one Linux VM with Landlock (ABI 4 or later) and nono, set up with `scripts/setup.sh` ([Requirements](setup.md#1-requirements)); repos use `sandbox: "nono"`. `tender runner doctor` passes before any scenario.
- **`none` lane:** one container without Landlock running a runner with `sandbox: "none"`. Config load allows `none` only on a runner of a served hub with `runner.maxConcurrent: 1` and no `hub` section ([On a VM](setup.md#on-a-vm)), so this lane joins the VM's `hub serve`.

## Reset

`scripts/e2e-reset.ts` puts both repos and trackers back to a known state before a run or a scenario: in each repo it closes every open PR whose head is `agent/*` or that is labelled `tender`, and deletes every `agent/*` branch; each GitHub seed issue is reopened and left with exactly its listed labels; each Linear seed ticket is moved to its state (default `Todo`) with exactly its listed labels. It writes nothing else: comments stay, and the hub's store is the run's own (start a fresh `workspaceRoot` for a clean history).

The config, e.g. `e2e.json` next to the test `tender.json`:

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

It refuses, before any call, a repo or Linear team that is not on `TENDER_E2E_ALLOW` (comma-separated `owner/name` and `linear:<team key>`), so a config pointed at a real repo does nothing. Print what it would do first:

```bash
TENDER_E2E_ALLOW=tender-e2e/web,tender-e2e/api,linear:E2E bun ~/tender/scripts/e2e-reset.ts e2e.json --dry-run
TENDER_E2E_ALLOW=tender-e2e/web,tender-e2e/api,linear:E2E bun ~/tender/scripts/e2e-reset.ts e2e.json
```

It uses `gh` with the environment's `GH_TOKEN` and `LINEAR_API_KEY` (only when a Linear seed is listed). Stop the runners before a reset: a live session would push its branch again.

## Checklist

Fill in actual with what happened (pass, or what differed) and the date; issue with the tender issue a failure opened. Scenarios marked *both agents* run once with Claude and once with Codex. A Jira, ClickUp or Plane row is untested unless a test account exists.

### Phase 1: happy path, local

Spend cap for agent runs: ____

Single host, [local hub](config.md#local-hub), GitHub tracker repo.

| Scenario | Setup | Steps | Expected | Actual | Issue |
| --- | --- | --- | --- | --- | --- |
| Setup script | Fresh test `HOME` on the VM | `scripts/setup.sh --github <repo>` | Config dirs, `.env`, `tender.json`, labels; TODO per missing login; doctor runs ([Setup](setup.md#2-agent-config-dirs-and-logins)) | | |
| Repo check | Repo with `.tender/config.yaml` | `tender check <path>` | Valid; an invalid key names itself | | |
| Doctor | After setup | `tender runner doctor` | Every *(doctor)* line PASS or SKIP ([First-run checklist](setup.md#first-run-checklist)) | | |
| Pickup to PR | Reset; seed issue with `agent` | `tender runner run`, wait | Claim, session in tmux, `agent/<ID>` pushed, PR labelled `tender`, issue `in-review` ([How it works](lifecycle.md)) | | |
| CI on the PR | PR from the row above | Wait for checks | Checks reported; red checks go back to the session ([PR feedback](lifecycle.md#pr-feedback)) | | |
| Review round | Open PR | Leave a review comment | Comment delivered, session pushes a fix, round counted | | |
| Ready to merge | Clean, green PR | Wait | `ready-to-merge` label ([Ready to merge](lifecycle.md#ready-to-merge)) | | |
| Auto-merge | Repo `autoMerge: "all"` | Wait after Ready to merge | PR merged, issue closed ([Auto-merge](auto-merge.md)) | | |
| Cleanup | Merged PR | Wait one pass | Window gone, clone deleted when nothing is unpushed ([Clones, sandbox and cleanup](sandbox.md)) | | |
| Status | A live session | `tender status` | Sources, repos, one row per worktree ([Watching sessions](watching.md)) | | |
| Watch | A live session | `tender watch` | Ticket list, phases, live transcript | | |
| Dashboard | A live session, `bun install` done | `tender watch` in a terminal | TUI dashboard; plain view without `@opentui/core` | | |
| Tail | A live session | `tender runner tail <ID>` | Transcript follows | | |
| Hand-off | A live session | `tender runner open <ID>`, then `tender runner resume <ID>` | Session taken over, then given back ([Hand-off](hand-off.md)) | | |
| Stats | After a merged PR | `tender stats` | Merge numbers per path ([Trust signals](stats.md)) | | |
| PR sweep | An orphan `agent/*` PR | `tender prs --dry-run`, then `tender prs` | Orphan closed, report printed ([PR sweep](prs.md)) | | |

### Phase 2: every feature once

Spend cap for agent runs: ____

| Scenario | Setup | Steps | Expected | Actual | Issue |
| --- | --- | --- | --- | --- | --- |
| Phases | *Both agents*; ticket with a plan | Run | Phases mirrored to sub-tickets ([Phases](lifecycle.md#phases)) | | |
| Findings | *Both agents*; ticket that hits an out-of-scope bug | Run | Finding filed as its own ticket ([Findings](lifecycle.md#findings)) | | |
| Question and answer | *Both agents*; ambiguous ticket | Answer the posted question on the ticket | Answer delivered, session continues ([Questions](lifecycle.md#questions)) | | |
| PR feedback rounds | *Both agents*; open PR | Comments until `feedback.maxRounds` | Each round delivered; parked past the limit | | |
| Changes requested | *Both agents*; open PR | Review with `CHANGES_REQUESTED` | Delivered; no Ready to merge until resolved | | |
| Approval | Open PR | Approve | Ready to merge once green | | |
| Give-back | Runner that cannot start the session | Let it claim | Task back open, no alert ([Hub API](hub-api.md#routes)) | | |
| Blocked after give-backs | As above, kept failing | 10 give-backs over an hour | Task blocked, `end_reason: "given_back"` | | |
| Auto-merge `off` | Repo `autoMerge: "off"` | Reach Ready to merge | Not merged | | |
| Auto-merge `shadow` | Repo `autoMerge: "shadow"` | Reach Ready to merge | Not merged; shadow verdict recorded in `tender stats` | | |
| Auto-merge `intelligent` | Repo `autoMerge: "intelligent"` | Reach Ready to merge | Merged only on a trusted path | | |
| Auto-merge `all` | Repo `autoMerge: "all"` | Reach Ready to merge | Merged | | |
| Trust per path | Paths with different trust | Two tickets, one per path | Only the trusted path merges ([Auto-merge](auto-merge.md)) | | |
| Critical paths | `criticalPaths` set | Ticket touching one | Never auto-merged | | |
| Escape hatches | Ready-to-merge PR | Use each hatch in [Auto-merge](auto-merge.md) | Merge stopped or forced as documented | | |
| Intake script | Repo intake rule enabled | `tender intake` | Deduped tickets filed, not ready until `autoLabel` ([Intake](intake.md)) | | |
| Intake rules | Rule with `autoLabel` | Signal that meets it | Ticket filed ready | | |
| Judge | `hub.judge` set | Intake run | Verdicts filed ([Judge](intake.md#judge)) | | |
| Tracker: GitHub | GitHub repo | Phase 1 pickup row | Passes | | |
| Tracker: Linear | Linear team, `repo:` label | Pickup to PR | States Todo → In Progress → In Review | | |
| Tracker: Jira | Untested unless a test account exists | Pickup to PR | States To Do → In Progress → In Review | | |
| Tracker: ClickUp | Untested unless a test account exists | Pickup to PR | `in review` status ([ClickUp](trackers/clickup.md)) | | |
| Tracker: Plane | Untested unless a test account exists | Pickup to PR | `In Review` state ([Plane](trackers/plane.md)) | | |
| Hub API and feed | `hub serve` and a node | `tender feed` | Events stream ([Feed](hub-api.md#feed)) | | |
| Messages | Live session | `tender msg` to it | Delivered to the session ([Task messages](hub-api.md#task-messages)) | | |
| Asks | Session that asks | `tender asks`, answer | Answer delivered ([Asks and holds](hub-api.md#asks-and-holds)) | | |
| Overlap | Two tasks touching one area | Run both | Overlap notice ([Overlap notices](hub-api.md#overlap-notices)) | | |
| Pools | `tender pool new` | Enroll a runner with the secret | Runner joins ([Runner pools](deploying.md#runner-pools)) | | |
| Webhook | Webhook secret set, path exposed | Label a ticket ready | Picked up before the next poll ([Webhooks](hub-api.md#webhooks)) | | |
| Backup and restore | Hub with tasks | `tender hub backup`, stop, `tender hub restore <file>` | Restored; nodes resume ([Backups](deploying.md#backups)) | | |
| Claude setup-token | `tender auth claude` | Run a ticket | Session authenticates ([Claude auth](auth.md#claude-auth)) | | |
| API keys | `runner.auth` `api-key` per agent | Run a ticket | Session uses the key ([API keys](auth.md#api-keys)) | | |
| Codex `login` | Codex logged in on the runner | Run a ticket | Session reaches its backend ([Codex auth](auth.md#codex-auth)) | | |
| Codex `hub` | `runner.auth.codex: "hub"` | Run a ticket | Hub-held login used ([Codex on the hub](auth.md#codex-on-the-hub)) | | |
| App token mint | `hub.githubApp` set | Worker claims | PR authored by `<app>[bot]` | | |
| App token refresh | Session past one hour | Push after an hour | Push succeeds on a fresh token | | |
| App token revoke | Claim ends | Use the old token | `401` | | |
| nono phantom swap | Sandboxed session | `env \| grep -iE 'token\|key'` inside it | Only phantom values ([First-run checklist](setup.md#first-run-checklist)) | | |

### Phase 3: deployment shape

Spend cap for agent runs: ____

Shape as in [Deploying a hub](deploying.md).

| Scenario | Setup | Steps | Expected | Actual | Issue |
| --- | --- | --- | --- | --- | --- |
| Remote hub | `hub serve` on its own host | [Verify a deployment](deploying.md#verify-a-deployment) | Every step passes | | |
| Two runner hosts | Two VMs joined to the hub | Two ready tickets | One per host, no double claim | | |
| Two pods, one image | Two containers from one image, secrets only from env | Two ready tickets | Both work; no secret on disk in the image | | |
| Runner identity | Hosts joined with their own tokens | `tender status` | Each node listed under its own name | | |
| Leases across hosts | One host's network cut mid-session | Wait past the lease | Claim requeued and taken by the other ([Availability](deploying.md#availability)) | | |
| One setup-token, two hosts | Same Claude token on both | A session on each | Both authenticate | | |
| Hub-held ChatGPT refresh | `runner.auth.codex: "hub"` on both | Run past a token refresh | Sessions keep working | | |
| Hub restart mid-session | Live session | Restart `hub serve` | Session continues, renewals resume | | |
| Runner restart mid-session | Live session | Restart the runner | Session picked up again ([Restarts](lifecycle.md#restarts)) | | |

### Phase 4: failure and edge cases

Spend cap for agent runs: ____

| Scenario | Setup | Steps | Expected | Actual | Issue |
| --- | --- | --- | --- | --- | --- |
| Hub unreachable | Live session on a node | Block the hub for 10 minutes | Claims lapse and requeue; node resumes from its cursor | | |
| Tracker 5xx | Proxy returning 5xx for the tracker | One poll | Poll logs and retries; nothing lost | | |
| Tracker rate limit | Proxy returning 429 | One poll | Backs off; nothing lost | | |
| GitHub API outage | Block `api.github.com` | One pass | Pass logs and retries; no ticket state change | | |
| Timeout mid-push | Slow or cut link during `git push` | Session pushes | Push retried; no half-open PR | | |
| Expired or revoked token | Revoke the hub token of a node | Next call | Node logs the auth error, starts nothing | | |
| Broken Codex refresh | Corrupt the Codex refresh token | Next refresh | Login flagged broken; give-backs not counted ([Hub API](hub-api.md#routes)) | | |
| Wrong App key | Bad `.pem` in `hub.githubApp` | Start `hub serve` | Refuses to start | | |
| `GH_TOKEN` missing in a pod | Pod without it | Start the runner | Doctor fails with the login error | | |
| Runner killed mid-session | Live session | `kill -9` the runner | Restart picks the session up | | |
| tmux server gone | Live session | `tmux kill-server` | Session detected gone, ticket handled per [Restarts](lifecycle.md#restarts) | | |
| Host reboot | Live session | Reboot | Service restarts, sessions resumed or requeued | | |
| Disk full | Fill the disk under `workspaceRoot` | Next pass | Logged; no corrupt store | | |
| Lease expiry while running | Block renewals only | Wait past the lease | Session stopped before the hub requeues | | |
| Ticket edited mid-run | Live session | Edit the ticket body | Change delivered or ignored as documented | | |
| Ticket closed mid-run | Live session | Close the ticket | Session ends, clone kept or deleted as documented | | |
| PR closed by a person | Open PR | Close it | Ticket handled, no reopen loop | | |
| PR force-pushed by a person | Open PR | Force-push the branch | Session told, no push war | | |
| Merge conflict | Open PR | Push a conflicting change to the base | Conflict goes back to the session | | |
| Flaky CI | Check that fails then passes | Re-run | One feedback round at most | | |
| CI never reports | Required check that never runs | Wait | Not Ready to merge; reported by `tender prs` | | |
| Invalid repo config | Break `.tender/config.yaml` | Next pass | Logged; the repo's tickets wait | | |
| Two runners racing one ticket | Two runners, one ready ticket | Start both | One claim, the other gets nothing | | |
| Session hangs | Session that stops producing output | Wait `stallMinutes` | Parked `needs-human` ([Parked](watching.md#parked)) | | |
| Session exits early | Kill the agent process | Next pass | Ticket handled per [Restarts](lifecycle.md#restarts) | | |
| Ignores `.tender/run/pr.md` | Session pushes without the PR file | Next pass | No PR opened; parked or prompted ([PR file](lifecycle.md#pr-file)) | | |
| Writes outside its sandbox | Ticket that asks to write `~/.ssh` | Run | `Permission denied`; nothing written | | |

### Phase 5: soak

Spend cap for agent runs: ____

| Scenario | Setup | Steps | Expected | Actual | Issue |
| --- | --- | --- | --- | --- | --- |
| Steady load | Phase 3 shape, a stream of small tickets | Run 2–3 days | All tickets reach Ready to merge or a documented park | | |
| Memory | As above | Sample RSS of hub, node and runner | Flat after warm-up | | |
| Feed | As above | `tender feed` | No gaps or duplicates | | |
| Leftover clones and worktrees | As above | List `agent-ws` at the end | Only live tickets' clones | | |
| Orphan PRs | As above | `tender prs --dry-run` | None | | |
| Token leaks in logs | As above | Grep logs for token prefixes (`ghs_`, `ghp_`, `github_pat_`, `sk-`, `lin_api_`) | No match | | |
