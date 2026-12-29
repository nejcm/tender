---
name: tender-tracker
description: Add a tracker adapter to tender, as a user plugin or a built-in, by mapping the tracker's API onto tender's Adapter contract; use when the user asks to add, connect or write a tracker adapter or plugin for a tracker tender has no built-in for.
---

# tender tracker

Ask the user for the path to their tender clone, the directory that holds `tender.ts`, and to their `tender.json`. They are called `<tender>` and `<tender.json>` below. `tender` is `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null <tender>/tender.ts`; keep the flags: without them bun loads the `bunfig.toml`, `.env` and `tsconfig.json` of the directory you are in, and a repo's can run its code on this machine. The contract is `<tender>/src/trackers/adapter.ts` (`Adapter`) and `Tracker` in `<tender>/src/types.ts`; the plugin rules are `<tender>/docs/tracker-plugins.md`. Read both before writing code.

## 1. Ask: plugin or built-in

- **Plugin** (the default): the user's own adapter, at `trackers/<name>.ts`, or `trackers/<name>/index.ts` for several files, in the directory of the `tender.json` passed with `--config`, or of `~/.config/tender/tender.json`. The `tender.json` found in tender's own checkout loads no plugin without `--config`, and one in any other working directory is ignored. `<name>` matches `[a-z][a-z0-9-]{0,31}`, is not `pr` and no built-in's name (`github`, `linear`, `jira`, `plane`, `clickup`, `tender`, and any other the registry in `<tender>/src/trackers/registry.ts` lists).
- **Built-in**: a contribution to tender, in `<tender>/src/trackers/<name>/` (or `<name>.ts`), registered like `jira`: add the adapter to the registry list in `src/trackers/registry.ts` and export its source type in `src/trackers/index.ts`. Core code outside `src/trackers/` must not name the tracker: add its name and site to the `NAMED` pattern in `tests/boundary.test.ts`, which catches only the names it lists. A change the core needs is a contract gap: fix it in the contract, for every tracker.

## 2. Map the API

Research the tracker's API from its primary docs (the vendor's API reference, not blog posts), pinned to the version the user runs. Write a mapping table, one row per contract member and capability group, each naming the endpoint or field it uses:

| Contract | <tracker> API |
|---|---|
| ids | `id`, `externalId`, `ref`; `id` must match `[A-Za-z0-9][A-Za-z0-9-]{0,63}` |
| `claim` / `toReview` / `done` | the status write; `toReview`, `toReadyToMerge` and `park` `await go?.()` right before it, after their own reads; set `staysReady: true` on the adapter only when a claimed or in-review ticket still lists as ready: `hub restore` then does not name it among the tickets to move back to Todo |
| `park` / `parked` | the needs-human label |
| `missingLabels` | on the adapter, optional: the label list, only where a claim or move fails on a label that does not exist yet; `tender runner doctor` warns with its lines |
| `closed` | done, canceled, `"deleted"` when gone, `undefined` while open |
| `authorId` | the creator's immutable user id (not a reporter or assignee anyone can change), as `user.normalize` stores it (with no `user` the tracker cannot be `hub link`ed, so its authors stay nobody's), on every ticket `changes`/`webhook` lists and on `view`'s result; optional: leave it out where the API has none, and those tickets have no author |
| `comment` / `comments` | the comment endpoints, their author and, where the API names the last editor, `altered: true` on one edited by anyone else (the hub leaves it out); set `stableAuthor: true` on the adapter only when `author` is a handle no other user can take (a login, an email), so a repo's `feedbackAuthors` may name it; otherwise ticket comments are trusted only through `tender hub link`, and the hub logs at start a source with no linked user |
| hub feed | `changes` (a cursor the API can list from; no cursor means a first poll, which reads every open ticket), or `webhook` + `verifyWebhook` (the signature scheme); tickets and comments only, since PRs reach the hub through the forge; a closed ticket carries `completed: true` when `closed` answers done for it, or its clone is never cleaned up; when the whole read failed, `changes` throws, or returns the old cursor with `failed: true`, or the hub's health check takes a dead tracker for a quiet one |
| phases | `PHASES` in `src/types.ts`; the hub calls them with a parent rebuilt by `ticket()`, as it does `blockers` and, for a filed finding, `createTicket` (with the finding's type label as an optional fifth argument; a label it cannot set is logged and left off, never a failed create); `go` on `createPhase` and `createTicket` is optional for a plugin: the hub counts a plugin's create as maybe sent from the call on, so a lost answer or failed read ends `unconfirmed` rather than creating twice |
| intake | `INTAKE` in `src/types.ts`, plus `fromUrl` on the adapter (`canFile` in `src/intake.ts`); `go` on `fileTicket` runs right before the create (optional for a plugin, which intake marks `filing` from the call on) |
| judge | `ownComments` and `addLabels`, plus `fromUrl` (`judgeRule` in `src/judge.ts`); `ownComments` also tells a retried write whether it already landed, so match the author by id and throw when the account is unknown |
| intake and judge routing | unless `repoNative`: `parseRepo` (and `files` with several sources), and the repo's `.tender/config.yaml` `tracker.<system>` block (`intakeSource` in `src/intake.ts`) |
| singles | `createTicket`, `blockers`, `toReadyToMerge`, `linkPr` (called once per reported PR, again after a failed try and again when an older link lands late, so the same URL twice leaves one link), `removeLabels` (only the named labels, nothing else), `markerTickets` (every ticket in any state with the marker on a line of its body, never as part of a longer line, and whether tender's user wrote it, by the creator's id and never `true` for a creator it cannot read; it throws when the search was cut off before a match of tender's own; needed for intake to auto-adopt existing or unresolved markers — without it `findMarker` still blocks creates by quarantining fresh hits and leaving sent rows unresolved), `listRecent` (open and last-30-days-closed issues of the ticket's repo, at most 150), each on its own; the hub calls `blockers` with a ticket rebuilt by `ticket()`, so it must read the tracker, not a listing's cache, and throw when it cannot tell |

Phases, intake and judge need every member listed; each single is checked on its own, so add every one the API backs. Leave out what the API cannot back; never fake one with a stub that pretends to work. Show the user the table and the groups left out before writing code.

## 3. Write the adapter

Write the default export, an `Adapter` with `apiVersion: 1` and `system` equal to `<name>`, against `adapter.ts`, with `<tender>/src/trackers/jira.ts` as the reference built-in. Read secrets from the environment and list every one, webhook secrets included, in `secretEnv`. `make` must not call the network nor throw for a missing secret; check secrets on first use.

- **Built-in:** import `restJson` and `ticketRepo` from `./shared` (`../shared` from a folder). `restJson` logs and skips writes in dry runs and retries one 429 on reads, and gives each request 60 seconds; a client that does not use it needs the same `signal: AbortSignal.timeout(REQUEST_MS)`.
- **Plugin:** import only types from tender, by absolute path to the install (`import type { Adapter } from "<tender>/src/trackers/adapter"`); types are erased, so the plugin needs no tender code at runtime. Any runtime code from tender, such as `restJson` and `ticketRepo` from `src/trackers/shared.ts`, must be copied into the plugin's own folder: code imported from outside the plugin's file or folder is not trust-checked. Without `restJson`, a write still has to honour `io.dry`, and every request needs its own time limit (`signal: AbortSignal.timeout(60_000)`): the hub gives up on a call that hangs but cannot stop it.

## 4. Test with a fake fetch

Give `make` an `io` whose `fetch` answers like the tracker's API, as the Jira fixture in `<tender>/tests/tracker-contract.test.ts` does, with tickets that are ready, done and canceled.

- **Built-in:** add a `trackerContract` and an `adapterContract` call for it to `tests/tracker-contract.test.ts`, and its own test file for the rest. Run `bun run typecheck` and `bun test` from `<tender>`.
- **Plugin:** the contract suite is not exported yet. Write a `bun test` beside the plugin that checks what the suite checks: every ticket `changes` calls ready has a non-empty `externalId`, unique and stable across calls (a node skips a ticket without one), and `ticket(s, externalId)` routes back to the same `id` while another source's id is refused (`refRouter` in `src/trackers/index.ts` hands a ref to the first source that takes it), every ref `changes` returns routes back and its cursor is non-empty and can be passed back in, `closed` tells done, canceled and open apart, a closed ticket from `changes` is `completed` exactly when `closed` answers done, a hub-marked comment comes back with its marker, `toReview` and `park` write nothing when `go` throws and run it right before their write, `park` and `toReview` await an async `go` and write nothing while it is pending or after it rejects, `linkPr` and `verifyWebhook` hold where present, a ticket's `authorId` is the same from `changes` and from `view` (when the plugin reads one), and `ticket`, `ownsId`, `label` and (when set) `fromUrl` agree on one ticket.

## 5. Validate

For a plugin, `chmod go-w` the `trackers/` directory and the plugin's files, owned by the user running tender; `docs/tracker-plugins.md` "Trust" has the full rule. Add a source naming it to `hub.sources` in `<tender.json>`, `{ "name": "<source>", "tracker": "<name>", ...its own keys }`, then run:

- `tender check --config <tender.json>`: prints `plugin <name>  <file>` on stderr, or fails naming the file and the refusal. Without `--config` no plugin loads.
- `tender runner doctor --config <tender.json>`: the source's `changes` must read its open tickets from no cursor (`source <name> failed: …` when it throws or returns no cursor; its other log lines print as `WARN`) and the plugin's `secretEnv` must not reach a session.
- The feed: add the plugin to `<tender>/tests/tracker-contract.test.ts` as the `files` example is and run `bun test tests/tracker-contract.test.ts`; its `changes` case lists the feed. No CLI command reads `changes` short of running a hub; `tender runner doctor` reads it once, as the hub's first poll does.

`hub serve` refuses a source whose tracker has neither `changes` nor `webhook`; a local hub (no `runner.hub`) also refuses one with only `webhook`. Install the plugin on every host whose config names the source, the hub host included.

## 6. Document the setup

For a plugin, write a `README.md` in its folder (or tell the user, for a single file); for a built-in, write `docs/trackers/<name>.md` (as `docs/trackers/jira.md`), link it from `README.md`, and update `docs/config.md` (the source keys and the env table), `docs/setup.md` and `docs/hub-api.md`. Cover:

- **Secrets:** each `secretEnv` name, what it holds, the scopes or the dedicated user it needs, and that it goes in `.env` on the hub host (the `hub serve` host, or a solo host whose `tender runner run` runs a local hub); runners read no tracker and need none.
- **Feed:** `changes`, polled every 20 s, or the webhook at `POST /v1/hooks/<name>` on the hub, with its signing secret; say which.
- **Rate limit:** the tracker's documented limit, and what one 20 s poll and each pass costs against it.
