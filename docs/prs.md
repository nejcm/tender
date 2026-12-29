# PR sweep

`tender prs` looks at every open PR in the allowlisted repos once a week. It closes orphan agent PRs and reports everything else; it never labels, comments on, merges, rebases or pushes to any other PR.

```bash
bun tender.ts prs [--dry-run]
```

`scripts/run.sh prs-service` installs the `tender-prs` timer (launchd on macOS) through oncue, which runs it every Monday at 09:00 (systemd runs a missed slot at the next boot or resume; launchd runs one missed during sleep on wake, but not one missed while powered off). Install it on one host: each run rewrites the digest, and a live session is only seen on the host that runs it. Like `intake`, it is a separate command with its own lock (`<workspaceRoot>/.prs.lock`) and never runs inside the poll.

## Listing

Per repo: `gh pr list --state open --limit 1000`. A repo with more open PRs is swept for its first 1000 only, and the report says so. A repo whose name GitHub resolves to another repo, or whose listing fails, is skipped and logged.

## Orphans: closed at once

A PR is an orphan when all of these hold:

- its head branch is `agent/<ID>`, tender's branch for ticket `<ID>`;
- it is from the same repo, not a fork;
- the ticket is done, canceled or deleted, read in this run. The source is the one named in `<ID>.source` when that sidecar is still there (a runner's worktree names `tender`; on a host that reads no hub tasks that falls back to the configured sources below); otherwise every GitHub source for `gh-<n>` ids, or every Linear source whose `team` is the id's prefix, and on a host that runs hub tasks, the hub's tasks when no configured source owns the id (a worker with `sources: []`). A hub task is read from the hub on a host that [runs hub tasks](config.md#sources): a worker host with its node token, or a host on its [local hub](config.md#local-hub) with the owner token. It is found by the PR it recorded (reported by an attempt or linked), `GET /v1/tasks/pr:<PR key>?presence=0`, ticketed or not, and counts only when it is in the PR's repo and the PR's branch is `agent/<the task's ticket id>` (`agent/T-<n>` for a task with no ticket): `canceled` or `failed` reads as canceled, and `done` as done for a ticketed task. After a lost or recreated hub store a new task can reuse an old number and with it the old task's `agent/T-<n>` PR (see the [known limit](config.md#cli)), so close leftover `agent/T-*` PRs first; a PR no task recorded (404), another repo's task, another branch or any other state leaves the PR open. These reads do not refresh the token's heartbeat or idle window, so a dead worker's tasks still requeue on time. With no token, one the hub refuses, a hub it cannot reach in 10 seconds or a gateway error (502, 503, 504), or a local hub store that cannot open, hub tasks' PRs are left open for that run, logged once, and the rest of the sweep goes on. A configured source is read from its tracker (the same `closed` check as cleanup). All of them must say done, canceled or deleted; an open state, no matching source or a tracker error leaves the PR open.

An orphan is still not closed while:

- the ticket is handed off (`<ID>.handoff`, see [Hand-off](hand-off.md#hand-off)), even once it is canceled;
- its session is stopped until its question is answered (`<ID>.waiting`);
- this host's tmux session has a window for it;
- the window listing failed and tmux did not answer that the server or session is missing (a timeout or any other error counts as a possible live window).

The ticket's state is read a second time right before the close; one no longer done, canceled or deleted is left open. Then, under the poll's lock (`<workspaceRoot>/.pass.lock`, shared with `run`, `open` and `resume`), the hand-off and tmux checks run again and the PR is closed, so a session can't start or be handed off in between. Only local tmux calls (5 s each) and the close and branch delete (20 s each) run under the lock, so one orphan holds it under 90 seconds, kill and drain included. A timed-out close counts as failed: the branch is kept and the next sweep tries again. A ticket reopened after that second read (including while waiting for the lock) can still lose its PR and branch: reopen the PR and restore the branch from its page on GitHub.

Closing posts one comment, `tender: closed, ticket <ID> is done` (or `canceled`, `deleted`), closes the PR, deletes the `agent/<ID>` branch through the GitHub API and appends a `pr-closed` event to `tender.db`. A failed branch delete is logged; the PR stays closed.

## Report

Every other PR, human or agent, is only reported, with one or more classes:

| class | when |
|---|---|
| `conflicting` | GitHub reports a merge conflict |
| `failing` | a check failed, errored, timed out or was canceled |
| `stale` | not a draft, no update in `staleDays` |
| `draft-stale` | a draft, no update in `staleDays` |
| `ready` | not a draft, GitHub's merge state is clean (checks, reviews and branch rules all pass) and the PR is older than `staleDays`: only a human merge is missing |

Agent PRs also show `ticket <ID> state unknown` when the tracker lookup failed, and orphans show what happened to them. PRs with nothing to report are left out. Titles are cut to 120 characters, their Markdown and HTML characters escaped and bare URLs, `www.` names and emails broken with zero-width spaces around `:` and `.` so GitHub does not autolink them, and `@mentions` broken so the digest pings no one.

The report is printed to stdout (the journal under the timer); a repo whose lookup or PR list failed, or whose name GitHub resolves to another repo, gets a line of its own, and when no repo's PRs could be read the command also exits 1. With `hub.prs.digestIssue` set, that issue's body is replaced with it on each run (cut at 30,000 characters).

`--dry-run` reads GitHub and the trackers (on a worker host the hub too; on a local hub it opens no store, so hub tasks' PRs are not checked, and a ticketed clone's PR is checked through the configured source that owns its id) but closes, deletes, records and rewrites nothing; the report says `would close` and the log lists each command it skipped.

## Config

```json
"hub": { "prs": { "staleDays": 14, "digestIssue": "acme/web#42" } }
```

See [Config reference](config.md#prs). Without `prs`, `tender prs` runs with the defaults and no digest.

Under nono the agent's GitHub API token is read-only, so it cannot comment on the PR. With `sandbox: "none"` it runs as the operator and can use the operator's `gh` login, so a PR comment it posts counts as the operator's and is fed back as a new round (bounded by the round limit); not replying on the PR is then a prompt rule, and feedback trust is advisory ([Without a sandbox](sandbox.md#without-a-sandbox)).
