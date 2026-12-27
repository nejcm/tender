# GitHub

tender works GitHub issues in every repo of `repos` through the `gh` CLI (2.94.0 or later; issue types and blockers need GitHub.com or GHES 3.19+) and tracks status with labels. Issues live in the repo they are for, so a GitHub source needs no repo routing and is the intake target of a repo with no `tracker` block. The source keys are in [Config](../config.md#sources).

## The tender user and its login

1. Log `gh` in on the hub host (`gh auth status`) as the account tender acts as; [Deploying](../deploying.md#host-requirements) covers a bot account or `GH_TOKEN`. tender reads that login with `gh api user`: it claims tickets (`--add-assignee @me`), writes the comments and labels, and closes issues on merge.
2. Create the labels in each repo: the ready label (`agent`), `in-progress`, `in-review`, `ready-to-merge`, `needs-human` (or the names you set) and `tender`, which labels tender's PRs. Create `type:planned`, `type:bug` and `type:docs` too: they pick the [task type](../config.md#profile). `scripts/setup.sh --github` creates them all for the repos you pass it, leaving a type label that already exists as it is, or:

```bash
for l in agent in-progress in-review ready-to-merge needs-human tender; do gh label create "$l" --repo owner/repo --force; done
for l in type:planned type:bug type:docs; do gh label create "$l" --repo owner/repo; done   # fails, changing nothing, for a label that exists
```

A claim or move fails on a missing status label. On the host whose `tender.json` has the source, `tender runner doctor` warns of each ready, needs-human or status label a repo lacks and prints the command that creates it. Intake (`fileTicket`, `addLabels`) creates a label it needs that the repo lacks, without `--force`, so an existing label keeps its color; a follow-up ticket whose label cannot be created is filed without it.

An issue is handed to tender by the ready label, on an open issue without the needs-human label. It is someone else's while it has assignees and the tender login is not among them, and then it is not ready. For `hub link <name> github <login> <trust>`, pass the GitHub login: tender stores its numeric user id (`gh api users/<login>`), so a renamed login keeps no trust. A comment's author is the login, which only its user holds, so a repo's `feedbackAuthors` may name it.

## Ids and labels

- A ticket's local id is `gh-<n>`, its hub ref `github:<owner>/<name>#<n>`, and it shows as `#<n>`. A branch `gh-<n>` or `<n>-<slug>` names it.
- The PR body gets `Closes #<n>`.
- An issue type adds the label `type:<name>` (lowercased) unless the issue already has it.
- A `priority:urgent`, `priority:high`, `priority:medium` or `priority:low` label sets the ticket's priority.

## States

- Claim adds the in-progress label and assigns the tender login; In Review and Ready to merge swap labels. `done` closes the issue and removes the status labels it still has.
- A closed issue is done, unless it was closed as not planned or duplicate, which is canceled.
- Only a deleted issue (`HTTP 410`) reads as deleted, which ends its session. A `404` (an issue transferred out of reach, or one the login cannot see) never ends a session. A transferred issue is followed to its new repo for `closed`, but a webhook that reads it there changes nothing.
- Phases are sub-issues, created with GraphQL `createIssue` and `parentIssueId`, listed up to 100 (one in another repo is left out), moved by adding the in-progress label and closed when done.
- Blockers are the issue's `blockedBy` list; a truncated or malformed list throws, so the task stays blocked.
- `reopen` removes the ready label, then reopens the issue.

## Webhooks

Polling alone keeps the hub current, and keeps running with a webhook. Webhooks make the hub react within seconds:

1. Add a repo or organization webhook: payload URL `https://<hub host>/v1/hooks/github`, content type `application/json`, events Issues, Issue comments and Pull requests.
2. Put the same secret in the hub host's `.env` as `GITHUB_WEBHOOK_SECRET`. Without it every GitHub delivery is refused.

tender checks `X-Hub-Signature-256` (`sha256=` and the HMAC-SHA256 hex of the raw body) before parsing anything; a missing or wrong one is `401`. The delivery id is `X-GitHub-Delivery`, applied once per source. An `issues` or `issue_comment` delivery reads its issue fresh, so a late one cannot roll it back; a `created` comment is added. A `pull_request` delivery (`opened`, `reopened`, `edited`, `ready_for_review`, `converted_to_draft` or `closed`) reads that PR fresh. Repos outside `repos`, comments on PRs and other events change nothing. A delivery whose read fails is not recorded, so a redelivery of it is applied; the next poll catches it anyway. With no GitHub source the same route takes `pull_request` deliveries for the hub's PR feed. Details: [Hub API](../hub-api.md#webhooks).

## Rate limit

Every call goes through `gh`, so the login's own GitHub limits apply; tender does not wait out a `429`. A hub poll (every 20 s) costs, per repo: a lookup of its canonical name (cached 5 minutes, 1 minute after a failure), the issues listing since its place (PRs included, 100 a page), from the second poll on the issue comments since the same place, 100 a page, and one read per changed open or merged PR. The first poll lists open issues only and reads no comments. Each poll looks back a minute before its place, since a change can show up late. A repo whose read fails is logged once (`repo <owner/name>: changes skipped: …`) and keeps its place; the other repos go on. A webhook delivery costs one issue or PR read. Starting a ticket costs the blockers read, one label and assignee edit and the picked-up comment.

## Not supported

- A ticket assigned to the tender login without the ready label is not ready: the label hands it over.
- Comments tender wrote are prefixed `tender: ` and skipped when read back from the tender login.
