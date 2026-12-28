# ClickUp

tender works tickets from one Space of a ClickUp Workspace over its REST API v2. It is written from ClickUp's API reference, tested against a fake of it (`tests/clickup.test.ts`), and checked against a live Workspace on 2026-12-03 except for custom task ids, webhooks, comment paging and `linkPr`; the [live checklist](#live-checklist) says which facts were seen. The source keys are in [Config](../config.md#sources).

## The tender user and its token

1. Invite a dedicated ClickUp user for tender (for example `tender@<your domain>`) as a member of the Workspace, with access to the Space, so its comments, assignments and API calls are told apart from a person's.
2. Signed in as that user, create a personal API token (Settings → Apps → API Token, `pk_…`) and put it in `.env` as `CLICKUP_API_KEY`. It is sent as is in `Authorization`, with no `Bearer`. The launcher keeps it out of every session.
3. Optionally create the tags tender adds, `agent` and `needs-human` (or the names you set), in the Space: adding a tag the Space lacks creates it.

A task is handed to tender by the ready tag (`agent`) or by assigning it to the tender user. It names its repo with a `repo:owner/name` tag or a `repo: owner/name` line in its description. For `hub link <name> clickup <user> <trust>`, pass the ClickUp user's numeric id (`user.id` of `GET /user`, or a task's `assignees[].id`).

## Ticket ids

Custom Task IDs are optional, and a ClickApp only on ClickUp's Business plan and above. With them on (Workspace settings → ClickApps), set `prefix` on the source to the prefix of its tasks, e.g. `ENG` for `ENG-123`. Tickets then go by their custom id, which reads well in branch names and is what `tender node` recognises in a branch (`eng-123-fix-login`). Every list of the source must use that prefix: a task with another prefix, or none, is skipped. tender takes only custom ids of the form `[A-Z][A-Z0-9]*-<digits>` and at most 64 characters; ClickUp allows others (an `_` in the prefix, for one), which tender cannot name. Two sources may not share a prefix.

Without `prefix`, the default and the only choice below Business, tickets go by ClickUp's task id (e.g. `86abc123x`, 3 to 16 lowercase letters and digits): it works for tickets the hub and passes list, but a branch named after one is not recognised as a ticket, and only one such source is allowed, since its refs carry no prefix to tell sources apart.

A ticket's link is `https://app.clickup.com/t/<team>/<custom id>` with `prefix`, else `https://app.clickup.com/t/<task id>`.

## Statuses

The Space needs a status for each of `todo`, `inProgress` and `inReview` (by name, case-insensitive), `readyToMerge` if set, and each name in `done`. A new Space has `to do`, `in progress` and `complete`, so add `in review`. A list may override the statuses of its folder or the Space, so tender checks the effective statuses of every list it covers: each in `lists`, or without `lists` every list of the Space, folders included. It checks once per tracker, at the first pass call or hub poll that needs them, and fails naming the list: `clickup list 901234567: no status "in review"`; a hub poll that fails the check is skipped and logged. It costs one request per list in `lists`; without `lists`, three (the Space's folders with their lists' statuses, its folderless lists, the Space's statuses) plus one per folderless list that overrides them.

A task whose status is of ClickUp's `done` or `closed` type is done, except one whose status is named in `canceled`, which is canceled whatever its type. ClickUp has no canceled type of its own, so list yours there, e.g. `"canceled": ["canceled", "won't do"]`.

Follow-up tickets tender files for review findings go to the list of the ticket they follow up, in its default status.

Phases are subtasks in the parent's list: created with `parent`, listed with the workspace task search's `parent` filter, and moved by status (`inProgress`, then the first of `done`).

## Webhooks

Polling alone keeps the hub current, and stays on with a webhook: ClickUp drops an event after its retries run out and does not resend it, and a single `401` or `410` answer suspends the webhook. Webhooks make the hub react within seconds:

1. Create a webhook with `POST /api/v2/team/<team>/webhook` (ClickUp has no settings page for them), endpoint `https://<hub host>/v1/hooks/clickup`, events `taskCreated`, `taskUpdated`, `taskDeleted`, `taskStatusUpdated`, `taskAssigneeUpdated`, `taskTagUpdated` and `taskCommentPosted`, and `space_id` set to the source's Space.
2. Put the `secret` from its answer in the hub host's `.env` as `CLICKUP_WEBHOOK_SECRET`. Without it every ClickUp delivery is refused.
3. Check the webhook's `health` now and then (`GET /api/v2/team/<team>/webhook`): a suspended one must be set active again with `PUT /api/v2/webhook/<id>`.

tender checks `X-Signature`, an HMAC-SHA256 hex digest of the raw body, before parsing anything. ClickUp sends no delivery id, so the hub dedupes by `<webhook_id>_<history item id>`, or `<webhook_id>_deleted_<task id>` for `taskDeleted`, which has no history item. A retry carries the same history item, so it is applied once; the same change sent again as a generic `taskUpdated` is too. A comment is kept once by its comment id whatever the delivery. A task is read fresh, so a late delivery cannot roll it back; a task in another Space or list, or one that answers 404, changes nothing. One `CLICKUP_WEBHOOK_SECRET` signs one webhook, so the source's Space; a new delivery costs one task read per ClickUp source, plus one `GET /user` while the tender user is not cached.

## Rate limit

ClickUp allows 100 requests a minute per token on the Free Forever, Unlimited and Business plans (1,000 on Business Plus, 10,000 on Enterprise). tender's measured use (`clickup.test.ts`, one Space, a pass a minute):

| | requests |
|---|---|
| starting a ticket | blockers, claim and comment, plus each covered list's statuses on the tracker's first move (see [Statuses](#statuses)) |
| a hub poll, every 20 s | listing pages + changed tasks × comment pages: 1 when nothing changed, 4 with three tasks changed in the last minute; the first poll also reads the statuses and the tender user |

The hub's first poll lists every task, closed ones too, so a closure is not lost while there is no cursor, and reads no comments; an empty Space still gets a cursor (`0`). A later poll lists the tasks updated since a minute before its cursor (`date_updated_gt`), ordered by creation so an edit during the poll does not move a task across pages, and reads the comments of each task it lists that is new or changed, 25 a page, back to a minute before the cursor. The cursor names each task stamped within that minute and the stamp it was read at, so a quiet poll skips them: after a bulk edit of 20 tasks the first poll costs 21 requests and each quiet poll after it 1. The cursor moves only when the whole poll succeeds; a poll that fails, a `429` included, hands the hub nothing and repeats, and the hub logs `the poll needs more requests than ClickUp allows a minute`. A read that gets `429` waits until `X-RateLimit-Reset` (at most a minute) and retries once; a write that gets `429` fails, and the pass retries a failed status move or claim next time; a `429` on a best-effort status comment (picked up, in review, ready to merge) is logged and that comment is lost. One host and a hub on one token stay under 100 with a few starts a minute. With several hosts or many changes a minute, give each host its own token of the tender user.

## Not supported

- Comments are plain text: ClickUp's `comment_text` takes no Markdown, so tender drops emphasis and heading marks and writes links as `text (url)`, keeping fenced code as is; a tender marker line that this would form is broken.
- Every host sharing a hub must point a given prefix at the same Workspace and Space: a hub ref is only `clickup:<KEY>-<n>`.
- Only ClickUp's explicit deleted answer (`404` `Task not found, deleted`) reads a task as deleted, which ends its session. Any other `404`, or the `401` ClickUp gives for an id it does not know, may be a task the token cannot see, so it never ends a session; that session keeps running until a person ends it. A deleted task's hub task stays open, since a deleted task leaves the listing and its webhook reads 404; cancel it by hand (`tender task cancel`).
- A read or write through a hub ref refuses a task outside the source's Space and `lists` (`not in space …; left alone`), so a key cannot reach a task the source does not cover, except that an open blocker elsewhere is still named by its id; a comment read or a write reads the task first when this process has not seen it yet. A hub task whose ticket moves out of them waits with `blockers unknown`.
- A task deleted or moved out of the Space while a poll pages through the listing can shift a row past it; that row's change reaches the hub when the task changes again. A claimed ticket's closure is still caught by the pass's fresh `closed` read.
- `linkPr` needs a URL custom field (Website in ClickUp's UI) whose id is `prField`; it holds one URL, so a later PR replaces the first. Without the field the PR is only in the comment tender posts when the task moves to `inReview`.
- Repo routing by list: a task must name its repo.
- Intake does not file into ClickUp: `.tender/config.yaml` takes no `tracker.clickup` block, so intake files into a repo's own tracker.
- OAuth apps; only a personal token of a dedicated user.

## Live checklist

Checked on 2026-12-03 against a Free Forever Workspace with Custom Task IDs off, by one-off scripts that worked only in a list they created and then deleted.

- [x] `GET /task/<id>` for a deleted task answers `404` `{"err":"Task not found, deleted","ECODE":"ITEM_013"}` (read as deleted). An id that never existed answers `401` `OAUTH_027` "Team not authorized" (read as unknown, kept).
- [x] `GET /space/<id>/folder` carries each folder's lists with their effective `statuses`; `GET /space/<id>/list` (folderless lists) carries none, only `override_statuses`; `GET /list/<id>` gives a list's effective statuses, a folder's list included.
- [x] `dependencies[]` on `GET /task/<id>` holds `{task_id: X, depends_on: Y, type: 1, …}` on both X and Y after `POST /task/X/dependency {depends_on: Y}`, so X waits on Y. `type` is ignored; only `1` was seen.
- [x] `markdown_content` on `POST /list/<id>/task` stores Markdown (so does `markdown_description`); ClickUp derives `description` from it and ignores one sent alongside. The Markdown reads back re-serialized: lists as `*   item`, punctuation such as `_`, `*` and `<` backslash-escaped, which tender undoes when it reads a body.
- [x] A task's link is `https://app.clickup.com/t/<task id>` (its `url`).
- [ ] With Custom Task IDs: `https://app.clickup.com/t/<team>/<custom id>` opens the task and `GET /task/<custom id>?custom_task_ids=true&team_id=<team>` reads it (the ClickApp was off in the test Workspace).
- [x] A comment, a tag change and an assignment bump `date_updated`; `date_updated_gt` lists only tasks changed after it.
- [x] A comment reads back with `id`, `comment_text`, `user` (`id` numeric, `username`) and `date` (ms, a string).
- [ ] `GET /task/<id>/comment` pages hold 25 comments until the last, and `start` + `start_id` continue from the oldest (not tried: it needs 26 comments).
- [x] A task in the workspace task search carries `space.id` and `list.id`; the `parent` filter lists a task's subtasks; the answer has `tasks` and `last_page`.
- [x] Adding a tag the Space lacks creates it; removing a tag the task lacks answers `200`.
- [x] `X-RateLimit-Reset` is a Unix time in seconds (`X-RateLimit-Limit: 100` on Free Forever).
- [ ] `X-Signature` is the HMAC-SHA256 hex of the raw body bytes; a `taskCommentPosted` delivery's `history_items[0]` carries `id`, `field: "comment"` and `comment`, a retry the same history item id (not tried: receiving a delivery needs a public URL).
- [ ] How many times ClickUp retries a failed delivery, and that `401`/`410` suspends the webhook (not tried, as above).
- [x] File, find by marker, list ready, claim, comment, read comments and own comments, park, phases (create, list, close), blockers, reopen, done, `closed` of a deleted task, and the hub poll (first, changed and quiet), as the token's user, through the adapter. `linkPr` was tried later, see below.

Checked again in December 2026 on tender v0.52.1, with a hub, workers and Claude sessions:

- [x] A task from pickup to a PR and `in review`, a question answered from a task comment, a feedback round from a task comment, and a merged PR that took the hub task to done. `prField` was not set.
- [x] `linkPr` on v0.53.2 with a Website custom field as `prField`: the PR shows in the field, the same URL again changes nothing, another PR's URL replaces it.

To run the smoke test: `TENDER_LIVE=clickup CLICKUP_TEAM=<id> CLICKUP_SPACE=<id> CLICKUP_PREFIX=<KEY> CLICKUP_API_KEY=<token> bun test tests/clickup.test.ts`.
