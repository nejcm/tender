# Jira

tender works tickets from one project of a Jira Cloud site over its REST API v2 (`<site>/rest/api/2/`) and tracks status with the project's workflow statuses, which it reaches through the workflow's transitions. The source keys are in [Config](../config.md#sources).

Not yet run against a real Jira site: only tests with faked answers cover it, so watch your first ticket.

## The tender user and its token

1. Make a dedicated Jira user for tender with access to the project, so its comments, assignments and API calls are told apart from a person's.
2. Create an [API token](https://id.atlassian.com/manage-profile/security/api-tokens) for it and put its email and the token in `.env` as `JIRA_EMAIL` and `JIRA_API_TOKEN` (sent as Basic auth). The launcher keeps both out of every session.

Labels need no setup in Jira. A label cannot contain a space: a follow-up ticket's type label with one is logged and left off.

A ticket is handed to tender in the `todo` status by the ready label (`agent`) or by assigning it to the tender user, without the needs-human label and not assigned to someone else. It names its repo with a `repo:owner/name` label or a `repo: owner/name` line in its description, matched to an allowlisted repo; there is no routing by project. For `hub link <name> jira <accountId> <trust>`, pass the user's accountId (from their profile URL); it is stored lowercased. Jira author names are user-editable, so `feedbackAuthors` never applies to ticket comments: map those users with `hub link`. A comment someone other than its author last edited before the hub reads it is left out. At start the hub logs a Jira source with no linked user.

## Statuses

The workflow needs the statuses `todo`, `inProgress`, `inReview`, `readyToMerge` if set, and `done[0]` (by name, case-insensitive), with a transition into each from the status tender moves it from: To Do → In Progress (claim), In Progress → In Review, In Review → Ready to merge and back, → Done, and to To Do for `reopen`. A missing transition fails the move with `jira ENG-1: no transition to "In Review"`. A move to the status the ticket is already in sends nothing.

- A status in Jira's Done category is done when named in `done`, else canceled.
- A ticket that answers `404` is never read as deleted: Jira answers alike for a deleted ticket and one out of reach, so its session keeps running until a person ends it.
- Claim assigns the tender user, then moves the ticket. `reopen` removes the ready label, unassigns it, then moves it to `todo`.
- Phases are sub-tasks of the project's subtask issue type, listed with JQL `parent = <key>`, moved to `inProgress`, then `done[0]`. A project with no subtask type fails `jira project ENG: no subtask issue type`.
- Blockers are the ticket's inward `Blocks` links; an unreadable one throws, so the task stays blocked.
- `linkPr` adds a remote link titled `Pull request` with the PR URL as its global id, so linking again updates it.
- Follow-up tickets tender files for review findings are of `issueType` in the project, with the finding's type label; a create screen that refuses labels is retried once without it.
- Text tender sends to Jira has every account mention (`[~accountid:…]`) broken with a zero-width space, so an agent's text pings no one.
- A ticket's Jira priority Highest is 1, High 2, Medium 3, Low and Lowest 4.

## Ids

A ticket's id is its issue key, e.g. `ENG-12`, its hub ref `jira:ENG-12`, and a branch `eng-12-<slug>` names it. Its link is `<site>/browse/ENG-12`. A project key with `_` is refused at config load, since ticket ids allow none.

## Webhooks

Not supported: a Jira source has no webhook, so `POST /v1/hooks/jira` answers `404`. The hub polls it every 20 s.

## Rate limit

A hub poll (every 20 s) searches the project with JQL (`POST search/jql`), 100 a page and at most 10 pages, for tickets updated since its cursor less 5 minutes (`updated >= -<n>m`, relative to the hub's clock, so the look-back also covers clock skew), oldest change first. From the second poll on it reads the comments of each listed ticket, newest first and 100 a page, back to 5 minutes before the cursor, since a new comment bumps its ticket's `updated`. The first poll lists the tickets not in the Done category and reads no comments. A listing past 10 pages resumes from its last ticket next poll (`jira ENG: 1000 changed issues listed, the rest next poll`). A poll that fails logs `jira ENG: changes skipped: …`, hands the hub nothing and keeps its cursor. A read that gets `429` waits for `Retry-After` (or `X-RateLimit-Reset`, at most a minute) and retries once; a write that gets `429` fails. Starting a ticket costs the blockers read, a `myself` read while the tender user is not cached, the assignment, the transitions read, the transition and the picked-up comment.

## Not supported

- Jira Server and Data Center are untested; only Jira Cloud.
- All Jira sources must be on one `site`: hub refs carry no site, so a config with two is refused.
- Intake does not file into Jira: `.tender/config.yaml` takes no `tracker.jira` block, so intake files into a repo's own tracker.
- A read of a ticket's comments past 20 pages of 100 fails rather than returning part of them. A hub poll has no such limit: it reads only the comments since its cursor.
