# Plane

tender works tickets from one project of a self-hosted Plane (community edition) over its REST API v1. It is tested against **Plane v1.5.1**; another release may answer a route tender uses with `404 Page not found`, which tender reports as `no such route on this instance` rather than reading the work item as deleted. Use v1.5.0 or later wherever who wrote a ticket or a comment matters ([`runner.accept.from`](../config.md#runner), linked users): tender trusts the author Plane names, which Plane sets itself since that release and an API client could set before it. Plane Cloud is not supported. The source keys are in [Config](../config.md#sources).

## The tender user and its token

1. Create a dedicated Plane user for tender (for example `tender@<your domain>`), so its comments, assignments and API calls are told apart from a person's.
2. Add it to the workspace and to the project as a member. As a project admin, create the labels tender adds, `agent` and `needs-human` (or the names you set): only an admin may create a label, so a park whose label is missing fails with `plane <project>: no label "needs-human"; a project admin must create it` and changes nothing.
3. Signed in as that user, create an API token (Workspace settings → API tokens) and put it in `.env` as `PLANE_API_KEY`. The launcher keeps it out of every session.
4. Optionally give each tender host its own token of the same user: Plane's rate limit is per token (see below).

A work item is handed to tender by the ready label (`agent`) or by assigning it to the tender user. It names its repo with a `repo:owner/name` label or a `repo: owner/name` line in its description. For `hub link <name> plane <user> <trust>`, pass the Plane user's id (a UUID, shown in the API as `id` on `users/me/` or a work item's `assignees`). A comment someone other than its author last edited before the hub reads it is left out.

## States

The project needs a state for each of `todo`, `inProgress` and `inReview` (by name, case-insensitive), and each name in `done`. Plane's defaults are Backlog, Todo, In Progress, Done and Cancelled, so add **In Review** (and a Ready to merge state if you set `readyToMerge`). A state in the completed group is done; one in the cancelled group is canceled. A missing state fails the first call that needs it with `plane <project>: no state "In Review"`.

Follow-up tickets tender files for review findings land in the project's default state, usually Backlog, for a person to move to Todo.

## Webhooks

Polling alone keeps the hub current. Webhooks make it react within seconds:

1. In Plane: Workspace settings → Webhooks → Add webhook. URL `https://<hub host>/v1/hooks/plane`; choose individual events and select work items and work item comments.
2. Copy the secret Plane shows into the hub host's `.env` as `PLANE_WEBHOOK_SECRET`. Without it every Plane delivery is refused.
3. A self-hosted Plane refuses webhook targets that resolve to a private address. For a hub on your own network, list it in the Plane api service's `WEBHOOK_ALLOWED_IPS` (IPs or CIDR ranges) or `WEBHOOK_ALLOWED_HOSTS` (hostnames).

tender checks `X-Plane-Signature`, an HMAC-SHA256 hex digest of the raw body, before parsing anything. Plane retries a delivery only when the connection fails or times out (not on an error status), after a backoff of up to about ten minutes, at most five times, and then deactivates the webhook. Each attempt carries a new `X-Plane-Delivery`, so the hub keeps a comment once by its comment id, not its delivery.

Plane gives each webhook its own secret and tender takes one `PLANE_WEBHOOK_SECRET`, so one webhook (one workspace) can be signed; projects in other workspaces rely on polling. A new signed delivery costs one work-item read per Plane source, plus one `users/me/` read when the tender user is not cached and one project lookup on a fresh tracker; a replayed delivery id costs none.

## Rate limit

Plane allows 60 requests a minute per API token by default (`API_KEY_RATE_LIMIT`, `60/minute`, on the api service). tender's measured use (`plane.test.ts`, one project):

| | requests |
|---|---|
| starting a ticket | about 6 (blockers, comments, claim, comment) |
| a hub poll, every 20 s | listing pages + changed items × comment pages, plus 1 project lookup on the hub tracker's first poll only: 4 on a later poll with three items changed in the last minute |

The hub's first poll lists every work item, closed ones too, so a closure is not lost while there is no cursor; an empty project still gets one. A poll lists work items newest change first until it passes its cursor less a minute, since a changed item can become visible some seconds after a newer one. From the second poll on, it reads the comments of every item it lists that is new or changed, 100 per page; the first poll reads none. It reads back to 6 minutes before the cursor (the minute an item may be listed late plus 5 minutes), because Plane bumps an item's `updated_at` for a new comment from its Celery activity job, which can run minutes late; the hub keeps each comment once. A changed item costs at least one comment page. The cursor also names each item stamped within that minute and the exact stamp it was read at, so a quiet poll skips them: after a bulk edit of 20 items, the first poll costs 21 requests and each quiet poll after it costs 1. An item that changes again, or that shows up late in the window, is read. The cursor moves only when the whole poll succeeds. A poll fails, hands the hub nothing and repeats in full when any read fails or a work item's comment count changes between its first and last comment page. When the project's item count changes between its first and last listing page, the poll hands the hub what it read but keeps its cursor, so the next poll repeats it; both guards are there because a removed row shifts Plane's offset pages. Measured in `plane.test.ts`, 9,001 changed items with one comment each, one of them with 701, cost 1 + 10 + 9,000 + 8 = 9,019 requests in one poll (the 1 is the project lookup). At the default limit such a poll gets `429` and repeats; the hub logs `raise API_KEY_RATE_LIMIT` with it. Webhook deliveries cost on top, see [Webhooks](#webhooks). A first poll that sees no items (an archived project, or a guest token that sees none) stores a 1970 cursor, so once items become visible one poll reads them all with their whole comment history, about items per 1,000 + one comment page per item. A quiet poll still re-lists every item stamped within a minute of the newest change: 20,001 items with one stamp cost 21 listing pages a poll, 63 a minute. One host and a hub on one token stay under 60 with a few starts a minute. With several hosts, many changes a minute, or projects over a few thousand work items, raise the limit, for example `API_KEY_RATE_LIMIT=300/minute` in Plane's `plane.env`, or give each host its own token. A read that gets `429` waits for `Retry-After` and retries once; a write that gets `429` fails and is retried by the next pass.

## Not supported

- Every host sharing a hub, the hub and each worker, must point a given Plane project key at the same instance, workspace and project: a hub ref is only `plane:<KEY>-<n>` and config load checks only its own file, so a worker whose `ENG` is in another workspace would claim the hub's `plane:ENG-1` task and work its own `ENG-1`.
- Two sources with one project key, even in different workspaces: hub refs are `plane:<KEY>-<n>` with no workspace, so config load refuses them. Sources on different Plane instances are refused too.
- Phases: Plane work items get no phase sub-issues (tender logs `no phase mirroring` for the source).
- Repo routing by project: a work item must name its repo; `.tender/config.yaml` takes no `tracker.plane` block.
- A work item that answers 404 never ends a session: Plane answers it alike for a deleted, archived, triage or draft item, one in an archived project, and one the token cannot see. Its session keeps running and its PR stays open until a person ends them.
- A deleted work item's hub task stays open: Plane's delete webhook carries only the item's id, which reads 404. Cancel the task by hand (`tender task cancel`).
- Intake does not file into Plane: `.tender/config.yaml` takes no `tracker.plane` block, so intake files into a repo's own tracker.
- Intake (triage) and draft work items are invisible to the API and to tender.
- Comments are sent as simple HTML: paragraphs, line breaks and code blocks; other Markdown is sent as text.
- Moving a workflow state into the completed or cancelled group does not restamp its work items, so the poll misses those closures. After regrouping a state, cancel the affected hub tasks by hand (`tender task cancel`) or touch each item. A claimed ticket's closure is still caught by the pass's fresh `closed` read.
- A row shifted across Plane's offset pages can be missed when the item count does not show it: when items are both created and removed while a poll lists them, or when one is removed within a single page request, between Plane's count and its slice. That row's change reaches the hub only when the item changes again. A claimed ticket's closure is still caught by the pass, which reads each running ticket fresh with `closed`.
- A comment whose `updated_at` bump comes over 5 minutes late, or a work item that becomes visible over a minute behind a newer one, is missed the same way.
- Plane Cloud and Plane's commercial editions are untested.

## Live checklist

Checked against a local v1.5.1 started from the `docker-compose.yml` and `variables.env` of Plane's v1.5.1 release:

- [x] The web URL of a work item is `<baseUrl>/<workspace>/browse/<PROJECT>-<n>/` (the route in the v1.5.1 web bundle; an archived item's link is under `/projects/<id>/archives/issues/<id>` instead).
- [x] `X-Plane-Signature` is the HMAC-SHA256 hex of the raw body bytes, and the body is Python's `json.dumps` (`", "` and `": "` separators), so re-serialised JSON does not verify.
- [x] A comment webhook has `event: "issue_comment"`, `action: "created"`, `data.issue` (the work item id), `data.actor` and `data.created_by` (the author's user id) and `activity.actor.display_name`.
- [x] A delivery that cannot connect is retried later under a new `X-Plane-Delivery`.
- [x] An archived work item answers `404 {"error": "The requested resource does not exist."}` by id and by key, and drops out of the listing.
- [x] A comment and a new relation bump the work item's `updated_at`, so the poll finds new comments through the listing.
- [x] File, find by marker, claim, comment, link a PR once, move to review, park, read back, reopen and list changes, as the tender user.

To repeat it: start the stack at a pinned `APP_RELEASE`, create the tender user, a person and a project with an In Review state, then run `TENDER_LIVE=plane PLANE_URL=http://localhost:<port> PLANE_WORKSPACE=<slug> PLANE_PROJECT=<KEY> PLANE_API_KEY=<token> bun test tests/plane.test.ts`, and check the webhook items above with a receiver on the stack's network.
