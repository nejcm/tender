# Hub HTTP API

The schema of the coordination hub's HTTP API (`src/hub/api.ts`). Bodies and answers are JSON. Times are epoch milliseconds, except an event's `at`, which is an ISO 8601 string. A task id is `T-<n>`. In a path, a task can also be named by a foreign id `<system>:<external id>` (URL-encoded, e.g. `github%3Aacme%2Fweb%2312`).

## Requests

- **Auth:** `Authorization: Bearer <token>` on every route except `GET /v1/health`, `POST /v1/join` and the [webhooks](#webhooks), which carry the tracker's signature instead. A missing, unknown or expired token is `401 token_invalid`, a revoked one (or one whose identity is disabled) `401 token_revoked`, and a session token replaced by a forced join `401 token_replaced`. Each use restarts the token's idle window.
- **Scopes:** a token holds `{"repos": [...], "actions": [...]}`, where `"*"` grants all. A route needs its action, and a route on a task (or a proposal) needs the task's repo; otherwise `403 scope_denied`. Lists and the feed leave out what the token's repos do not cover. Actions: `feed:read`, `tasks:read`, `tasks:propose`, `tasks:link`, `tasks:claim`, `tasks:cancel`, `tasks:tracker`. An interactive agent's token (`tender agent new --interactive`) also holds `"claim": "reserved"`: it claims only tasks reserved for its owner.
- **Idempotency:** every `POST` except `/v1/join` and the webhooks needs `Idempotency-Key: <1-200 printable characters>`, or it is `400 idempotency_key_required`. Keys are per identity and kept for 24 hours. The same key with the same method, path and body bytes replays the first answer, status included, without running again. The same key with anything else is `409 idempotency_conflict`. A `429` or `5xx` answer is not stored, so a retry under the same key runs again. `/v1/join` is exempt: its answer holds a session token the db must not keep, and a join code works once anyway.
- **Limits, per identity:** 120 writes a minute (a replay does not count), and 8 open claims (`claimed` or `working`). Over either: `429 rate_limited` with `Retry-After` in seconds (the rest of the minute, or 60 for claims). A busy store is `503 busy` with `Retry-After: 1`.
- **Errors:** `{"error": "<code>", "message": "<text>"}` with the HTTP status. Codes: `bad_request`, `bad_outcome`, `bad_task`, `cursor_unknown`, `idempotency_key_required` (400); `token_invalid`, `token_revoked`, `token_replaced`, `join_code_invalid`, `signature_invalid` (401); `scope_denied`, `forbidden` (403); `not_found` (404); `idempotency_conflict`, `fence_stale`, `pr_changed`, `not_claimable`, `needs_open`, `reserved`, `not_reserved`, `ref_taken`, `task_closed`, `session_live`, `no_tracker` (409); `rate_limited` (429); `internal` (500); `busy` (503).

## Routes

| Route | Action | Body | Answer |
|---|---|---|---|
| `GET /v1/health` | none | | `{ok: true}` |
| `POST /v1/join` | none (the code) | `{code}` | `{token, agent_id}` |
| `GET /v1/feed` | `feed:read` | query `after`, `wait` | `{events: Event[], next}` |
| `POST /v1/ack` | `feed:read` | `{event_id}` | `{ok: true}` |
| `POST /v1/tasks/propose` | `tasks:propose` | `{repo, title, body?, kind?, dedupe_key?, refs?: Ref[], needs?: ["T-<n>"], for?: "me"}` | `{task, result: "created" \| "existing"}` |
| `GET /v1/tasks` | `tasks:read` | query `state`, `repo`, `for=me` | `{tasks: Task[]}` (first 500 by id) |
| `GET /v1/tasks/:id` | `tasks:read` | | `{task, refs: [{system, kind, external_id, url, role, linked_at}]}` |
| `POST /v1/tasks/:id/refs` | `tasks:link` | `Ref` | `{ok: true}` |
| `POST /v1/tasks/:id/claim` | `tasks:claim` | `{}` | `{task, attempt_id, fence}` |
| `POST /v1/tasks/:id/renew` | `tasks:claim` | `{attempt_id, fence}` | `{lease_expires_at}` |
| `POST /v1/tasks/:id/report` | `tasks:claim` | `{attempt_id, fence, outcome: "working" \| "in_review" \| "failed", pr?, merge?}` | `{ok: true}` |
| `POST /v1/tasks/:id/release` | `tasks:claim` | `{attempt_id, fence, reason}` | `{ok: true}` |
| `POST /v1/tasks/:id/exited` | `tasks:claim` | `{attempt_id, fence}` | `{ok: true}` |
| `POST /v1/tasks/:id/cancel` | `tasks:cancel` (a human) | `{}` | `{ok: true}` |
| `POST /v1/tasks/:id/reopen` | `tasks:cancel` (a human) | `{}` | `{ok: true}`; `409 not_blocked` unless the task is `blocked` |
| `POST /v1/hooks/:system` | none (the signature) | the tracker's webhook body | `{result: "applied", changed}` \| `{result: "replayed"}` |
| `POST /v1/tasks/:id/tracker` | `tasks:tracker` | `{attempt_id, fence, op: "comment", body}` \| `{..., op: "park"}` \| `{..., op: "to_review", note}` \| `{..., op: "link_pr", url}` | `{outbox_id}` |

- `Ref`: `{system, external_id, kind?: "ticket" | "error" | "pr" | "other", url?}`; `system` is lowercase letters, digits, `_` or `-`.
- `Task`: the `tasks` row (`src/db.ts`) with `id` as `T-<n>` and `repo` as the repo slug.
- `Event`: `{id, at, kind, actor_id, subject_type: "task" | "identity", subject_id, payload}`.
- `propose` returns the task an exact ref links, else the repo's task with that `dedupe_key`, else creates one. A ref hit in the same repo with no `dedupe_key` takes the proposal's.
- `for: "me"` reserves a new task for the caller's human (itself, or an agent's owner); `for=me` lists only those. A reserved task is claimed only by that human or by that human's interactive agents, others get `409 reserved`; an interactive token's claim of an unreserved task is `409 not_reserved`. Reserving applies to a created task only, not to an existing one `propose` returns.
- A write with a stale `attempt_id` or `fence`, or after the lease ended, is `409 fence_stale`; the session must stop.
- `pr` must be an https URL. `merge` is the attempt's `.tender/run/merge.json` as sent with its `in_review` report (at most 4 KiB), for the gate; it is the agent's claim, read as untrusted. While the task is `in_review` or `verifying`, the reporting attempt (same `attempt_id`, `fence` and identity) may report `in_review` again to replace `merge`, which a node does whenever the file changes; it moves no state, and a different `pr` is refused with `409 pr_changed`.
- Only the gate sets `verifying` or `done`; no route does. `hub serve` runs it on start and every `pollIntervalMs`, over each task in `in_review` or `verifying` with a PR in its latest `in_review` report (not a ref added through `/refs`): the [auto-merge](auto-merge.md) decision on that PR, with CI, the ticket's labels and the repo's `autoMerge`. The PR must be the ticket's own `agent/<ID>` branch in the task's repo, and a merged one must have merged after the reporting attempt started; any other is logged and left alone. A task whose GitHub ticket is in another repo is skipped. A merge moves the task `in_review → verifying` (`task.verifying`) and, once the PR is merged and the ticket closed, `done` (`task.done`); a PR merged by hand moves through `verifying` to `done` the same way. A task that left those states meanwhile (canceled) is not merged or closed. A parked ticket, or a repo with no merge mode or whose `.tender/` fails to load, is only closed once its PR is merged by hand; a failed load leaves a `verifying` task there. A closed ticket is the gate's too: `done` once its PR is merged (its own merge closes the ticket through `Closes #N`), else `canceled` (`task.canceled` with `by: "tracker"`). A refusal keeps the task in review and appends `task.bounced` `{pr, reason}` once per head and reason, which the session gets as a `gate` message. A head pushed by a rebase that leaves the PR's `git patch-id --stable` (of the base...head diff from GitHub) unchanged keeps the verdicts of the head before it, so the same reason is not commented or bounced again; a changed patch-id decides afresh. A failed check whose name (check run or status context) also failed on the base branch's head is base noise: it is judged as passed, a branch-protection `BLOCKED` with it is set aside, and a PR held back only by base noise gets one `not auto-merged: base noise: <checks> also failed on <base>` comment, no bounce and no merge, until the base passes that check; a `verifying` task that the next round refuses or finds parked goes back to `in_review` with one `task.bounced`, while pending checks keep it `verifying`. A step is taken only while the judged attempt is still the task's.
- `exited` is the holder's proof that the attempt's session is gone: the task is requeued at once, even after its lease expired (`orphaned`). Without it, an orphaned task is requeued 10 minutes (2 leases) after its lease expired.
- A task is requeued once (`task.requeued`, `cause: "session_dead"` or `"no_heartbeat"`). Its second orphaning blocks it instead (`task.blocked` with `cause: "orphaned_twice"`) and alerts the last holder's owner (`alert.orphaned_twice`). `reopen` makes it `open` again and resets the count.

## Tracker writes

- `POST /v1/tasks/:id/tracker` is the holder's only way to write to its task's tracker ticket: the first `ticket` ref of the task, `origin` first. A task with none is `409 no_tracker`. `body` and `note` are 1-60,000 characters; `url` is `https://`.
- The write is queued in `outbox` and sent by the hub every 10 s, also after a restart. `comment` posts `body`; `park` adds the needs-human label; `to_review` moves the ticket to In Review with `note`; `link_pr` links the PR in the tracker's own field (Linear: an attachment; Jira: a remote link), else posts it as a comment.
- Every comment the hub posts ends with the line `tender-hub: T-<n> <key>`, unique per write; the same text in the sender's body is broken. Before a retry the hub looks for that line, so a write that landed while its answer was lost is not posted twice.
- A failed try waits 30 s, doubling to at most 1 hour, and is retried until it is sent. The 5th failure appends `task.sync_failed` to the task and `alert.sync_failed` to the owner of the identity that queued it, once each. Events: `task.tracker_queued`, `task.tracker_sent`.
- The hub sends only to a GitHub repo in `repos` that is the task's repo, or to a Linear team or Jira project in `sources`.

## Tracker intake

- `hub serve` polls each source whose tracker lists changes (GitHub, Linear and Jira) on start and every 20 s, from a cursor kept in `tracker_cursors`, so a restart picks up where it stopped. The first poll lists open issues only; later ones list issues updated, and comments created, since the cursor, a minute back. A Linear source lists its own team. A Jira source lists its own project; JQL takes the window in minutes back from the hub's clock, so it looks 5 minutes back, and it reads the comments of each issue the window lists (a new comment bumps its issue's `updated`).
- A ready ticket with no task gets one. Ready is: open (Linear: in the `todo` state), with the ready label, without the needs-human label, and unassigned or assigned to tender's login (Linear: the `LINEAR_API_KEY` user). A Jira ticket is ready in the `todo` status with the ready label or assigned to the `JIRA_EMAIL` user, without the needs-human label and not assigned to anyone else. A Linear or Jira ticket names its repo with a `repo:` label or description line, which must match a repo in `repos`; one that names none is logged and skipped (routing by a repo's `tracker.linear.project` needs that repo's clone, which the hub does not have). It gets one through `propose`, with a `ticket` ref in the `origin` role, made by the source's `adapter` identity.
- A ticket with a task leads it; the hub never overrides it:
  - Closed: the task is `canceled`, unless it is already `done`, `failed` or `canceled`, or in `in_review` or `verifying`, which the gate resolves.
  - Assigned to someone else: an `open`, `claimed`, `working` or `orphaned` task is `blocked` and its claim ends, so the holder's next write is `409 fence_stale`.
  - Ready again: a task the tracker canceled or blocked, and nothing else since, is `open` again. A human's cancel, the gate's `done` and every other state stay as they are.
- Each new comment on a ticket with a task is added once as `task.tracker_comment` `{comment_id, author, trust, body, created_at}`. A comment with the hub's marker line is the hub's own and is never added.
- `trust` is the author's entry in `external_identities` (set with [`hub link`](config.md#cli)), looked up by the tracker's immutable user id, never the login: `owner`, `allowlisted`, or `other` for anyone unmapped. The hub sets it; nothing in the comment or the webhook body (such as GitHub's `author_association`) changes it. Only `owner` and `allowlisted` comments may count as instructions or answers; an `other` comment is data, and the hub acts on none.
- Events, with `by: "tracker"`: `task.canceled`, `task.blocked`, `task.reopened`.
- [Intake](intake.md) rules still file tickets and propose a task for each, made by the source's `adapter` identity, with `dedupe_key` `<owner>/<name>:<rule>:<key>` and the ticket as `origin` ref. A ticket filed with the ready label gets an `open` task; any other starts `blocked` (`task.blocked`, `seen: "open"`) and opens, as above, when the tracker shows it ready.

## Webhooks

- `POST /v1/hooks/github` takes GitHub's `issues` and `issue_comment` webhooks (content type `application/json`) for the repos in `repos`. They are off by default: without `GITHUB_WEBHOOK_SECRET` on the hub host every delivery is refused, and the poll alone keeps the hub current. The poll keeps running when they are on.
- A missing or wrong `X-Hub-Signature-256` is `401 signature_invalid`, checked before the body is parsed; nothing is written. A `:system` with no webhook support is `404 not_found`; a signed body that is not JSON, or a missing `X-GitHub-Delivery`, is `400 bad_request`.
- A signed delivery names one issue. The hub reads that issue fresh from GitHub and applies it exactly as a poll would, for every GitHub source; a source's reads and applies, polls included, run one at a time, so a delivery that arrives late cannot roll a task back. A read that answers with another issue (GitHub follows a transferred issue to its new repo) changes nothing. A `created` comment in an `issue_comment` delivery is added as a poll adds it. Pull request comments, other events and repos outside `repos` change nothing.
- `POST /v1/hooks/linear` takes Linear's `Issue` and `Comment` webhooks for the teams in `sources`, signed in `Linear-Signature` with `LINEAR_WEBHOOK_SECRET`, with the delivery id in `Linear-Delivery`. It works as above: the named issue (a comment's `issueId`) is read fresh, an issue now in another team changes nothing, a deleted one changes nothing, and a `create` comment is added. Linear's `webhookTimestamp` is not checked; a replayed body only re-reads the issue.
- Each delivery id is applied once per source and recorded as `hook.delivered` on the source's adapter identity; a replayed delivery answers `{result: "replayed"}` without reading the tracker or writing anything.

## Feed

- `after` is the last event id the client has, or `0` for the start. Without it the feed starts at the caller's read position (its last ack, else `0`). An id this hub never gave out, including one past the newest event, is `400 cursor_unknown`, never a replay from the start.
- An answer holds up to 100 events, oldest first. Pass `next` back as `after`; it can move past events the caller may not see, and an empty page with `next` equal to `after` means the client is up to date.
- `wait` (0-30 seconds, default 0) holds an empty answer open until an event the caller may see arrives, or the time runs out. Only callers that may see a new event are woken.
- A caller sees task events for repos its token covers, and identity events about itself or an agent it owns.
- `POST /v1/ack` stores the read position; it only moves forward and appends no event.
