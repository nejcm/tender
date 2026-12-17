# Linear

tender works tickets from one Linear team over Linear's GraphQL API (`https://api.linear.app/graphql`) and tracks status with the team's workflow states. The source keys are in [Config](../config.md#sources).

## The tender user and its key

1. Use a dedicated Linear user for tender, a member of the team, so its comments, assignments and API calls are told apart from a person's.
2. Signed in as that user, create a personal API key and put it in `.env` as `LINEAR_API_KEY`. It is sent as is in `Authorization`, with no `Bearer`. The launcher keeps it out of every session. The hub and any other host that reads the source (intake, `prs`) must use keys of one Linear workspace: refs carry only the team key. Runners need none.
3. Create the labels `agent` and `needs-human` (or the names you set) in the team or the workspace, outside any label group: tender does not create them, and a park whose label is missing fails with `linear label "needs-human" not found in team ENG or the workspace` (`… is inside a label group; use an ungrouped label` for a grouped one).

A ticket is handed to tender by the ready label while it is in the `todo` state, without the needs-human label and not assigned to someone else; assigning it to the tender user alone does not hand it over. Claim assigns it to the tender user. For `hub link <name> linear <email> <trust>`, pass the user's email: tender looks up and stores that user's immutable id with `LINEAR_API_KEY`. A comment's author is the email, which only its user holds, so a repo's `feedbackAuthors` may name it.

## Which repo a ticket goes to

A ticket names its repo with a `repo:owner/name` label or a `repo: owner/name` line in its description. A label inside a label group reads as `<group>:<name>`, so a `repo` group holding `owner/name` labels works too. Without either, on a [local hub](../config.md#local-hub) only, its project picks the repo whose `.tender/config.yaml` has `tracker: { linear: { project: "<name>" } }` (`team` optional, checked against the source). The full rules: [Which repo a ticket goes to](../lifecycle.md#which-repo-a-ticket-goes-to).

A repo with a `tracker.linear` block files its intake tickets into the Linear source of that `team` (any, when unset), in the named project, in the `todo` state.

## States

The team needs a state for each of `todo`, `inProgress` and `inReview`, `readyToMerge` if set, and `done[0]`, by exact name: add **In Review** if the team has none (and a Ready to merge state if you set `readyToMerge`). A missing one fails the first call that needs it with `linear state "In Review" not found in team ENG`. tender reads the team's states once per tracker.

- A state of type `canceled` or `duplicate` is canceled; a state named in `done` is done.
- A trashed ticket is deleted, which ends its session. One that answers `Entity not found` (removed, or out of the key's reach) never ends a session.
- Phases are sub-issues (`parentId`), created in the `todo` state, listed up to 100, and moved to `inProgress`, then `done[0]`.
- Blockers are the ticket's `blocks` relations, in any team, read by state type; more than 50, or an unreadable one, throws, so the task stays blocked.
- `linkPr` adds an attachment titled `Pull request`; Linear keys attachments by issue and URL, so linking again updates the first.
- Follow-up tickets tender files for review findings go to the team in the `todo` state, with the finding's type label when the team has it.

## Ids

A ticket's id is its identifier, e.g. `ENG-12`, its hub ref `linear:ENG-12`, and a branch `eng-12-<slug>` names it. Its link is `https://linear.app/<workspace>/issue/ENG-12/<slug>`. Linear priority 1 to 4 is the ticket's priority; any other value is none.

Text tender sends to Linear has every word that resolves to `linear.app` replaced with `[linear[.]app link removed]`, since Linear turns its profile URLs into mentions.

## Webhooks

Polling alone keeps the hub current, and keeps running with a webhook. Webhooks make the hub react within seconds:

1. In Linear's settings, create a webhook with URL `https://<hub host>/v1/hooks/linear` for issue and comment events of the source's team.
2. Put the webhook's signing secret in the hub host's `.env` as `LINEAR_WEBHOOK_SECRET`. Without it every Linear delivery is refused.

tender checks `Linear-Signature`, an HMAC-SHA256 hex digest of the raw body, before parsing anything; a missing or wrong one is `401`. The delivery id is `Linear-Delivery`, applied once per source. `webhookTimestamp` is not checked: a replayed body only reads the ticket again. An `Issue` delivery, or a `Comment` one through its `issueId`, reads the ticket fresh, so a late delivery cannot roll it back; a `create` comment is added. A ticket now in another team changes nothing. A deleted ticket changes nothing and the delivery answers `200`, since Linear disables a webhook that keeps failing. A delivery whose read fails is not recorded, so a redelivery of it is applied. A new delivery costs one ticket read, plus one `viewer` read while the tender user is not cached.

## Rate limit

tender does not wait out a rate-limited answer from Linear: the call fails. A hub poll (every 20 s) lists the team's tickets changed since a minute before its cursor, archived ones included, 100 a page and at most 10 pages, and from the second poll on the team's comments created since then, likewise. The first poll lists open tickets only and reads no comments. A listing past 10 pages resumes from its last ticket on the next poll; past 10 pages of comments the older ones are skipped and logged (`linear ENG: over 1000 new comments, the older ones skipped`). A poll that fails logs `linear ENG: changes skipped: …`, hands the hub nothing and keeps its cursor. Starting a ticket costs the states read on the tracker's first move, a `viewer` read while not cached, the blockers read, the claim and the picked-up comment.

## Not supported

- `hub serve` routes a ticket by its label or description line only; project claims need a local hub.
- A ticket's comments past 20 pages of 100 fail the read rather than return part of them.
