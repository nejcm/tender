# Tracker plugins

A tracker plugin connects tender to a ticket tracker it has no built-in for. It is a TypeScript or JavaScript module that default-exports an `Adapter`; tender imports it in-process when a source names it.

The `tender-tracker` skill (`.agents/skills/tender-tracker/SKILL.md`) walks through writing, testing and validating one.

## Trust

A plugin runs inside tender with tender's full trust: it can read every token tender holds (the hub token, `gh`'s login, every tracker key) and run anything tender can. Install only code you would run as yourself. tender checks where the code comes from, not what it does:

- Plugins load only from `<dir>/trackers/`, where `<dir>` holds the `tender.json` given with `--config` or is the user config `~/.config/tender/tender.json`. The `tender.json` found in tender's own checkout never loads one, and one in any other working directory is [ignored](config.md#host-config), so running tender inside a repo imports no code from it; the hooks and services generated from the checkout's config carry `--no-plugins`. A bare `tender check` (no `--config`) loads no config, so no plugin either. `scripts/run.sh` uses the checkout's own `tender.json` without `--config`, so it loads no plugins: to use them, run `tender` directly with `--config`, or keep the config in `~/.config/tender/`.
- Only a tracker some source names as `tracker` is imported; other files in `trackers/` are never read.
- Before the import runs any of the plugin's code: the name must match `[a-z][a-z0-9-]{0,31}` (a hub ref system) and not be `pr`; the file's real path (symlinks resolved) must stay inside `trackers/` and be a regular file; every directory from `trackers/` down to it, and for a folder plugin every file and directory under its folder and under the folder its entry resolves to (`node_modules` included), must be owned by the user running tender and not group- or world-writable; and every directory above `trackers/`, along both the path given and its real path, and along every hop of any symlink chain in a folder plugin, must be owned by root or that user and not group- or world-writable, except a sticky one (such as `/tmp`) whose next component is owned by root or that user, as OpenSSH's `StrictModes` checks. So no other user can swap a checked path before the import. There is no opt-out; a shared install dir needs `chmod go-w`. In a user namespace that does not map root (a rootless container, a nono sandbox) root's directories show as uid 65534 and are refused too: run tender outside it, or map root in. Code a plugin imports from outside its own file or folder (a sibling file in `trackers/`, `../shared`, a `node_modules` further up) is not checked: keep a multi-file plugin in a folder.
- A plugin cannot take a built-in's name (`github`, `linear`, `jira`, `plane`, `clickup`, or `tender`, which names the hub's own tasks): a `trackers/github.ts` next to a source using `github` fails config load.

Any refusal, a bad export, a throw while the module loads or in `parse` or `make`, or a tracker `make` returns without a required member, fails config load with the file named.

## Layout

A source `{ "name": "local", "tracker": "files" }` loads the first of:

- `trackers/files.ts`
- `trackers/files.js`
- `trackers/files/index.ts`
- `trackers/files/index.js`

A folder plugin may bring its own `package.json` and `node_modules`; tender installs nothing. Both `.ts` and `.js` load in the compiled binary as well as from a checkout (checked on Bun 1.4.5).

Install a plugin on every host whose config names a source that uses it, the hub host included: the hub polls the source or takes its webhooks, routes hub refs to it and makes every tracker write for it. A hub without the plugin fails at config load. A host resolves only the trackers its own config loads: `tender task new --ticket <key>` checks the key against them, and the hub's registry decides what a proposed ticket names.

## The contract

Plugins import the types from `src/trackers/adapter.ts` by path from the tender install, e.g. `import type { Adapter } from "/opt/tender/src/trackers/adapter"`; type imports are erased at runtime, so the plugin needs no tender code. A types package and an exported contract suite come later. The export is checked at load: `apiVersion` is `1`, `system` equals the file name, `parse`, `make`, `ticket`, `ownsId` and `label` are functions, and `secretEnv` is an array of environment variable names.

`Adapter`:

| member | required | |
|---|---|---|
| `apiVersion` | yes | `1` |
| `system` | yes | the tracker name sources give as `tracker`, and the hub ref system |
| `parse(raw, at, check)` | yes | the source's own keys from its `tender.json` entry, as written (`null` included: the plugin decides what an explicit `null` means); report errors through `check(ok, message)` |
| `make(s, ctx)` | yes | builds the source's `Tracker`; `ctx` has `io` (`run`, `fetch`, `dry`, `log`), `repos`, `bases` and `repoTargets()`. It also runs at config load, and wherever tender checks whether a source's tracker has `listRecent` (hub start, and the preflight of `runner run` and `runner doctor`), with an inert `io` that refuses commands and network, so it must not call them, nor throw for a missing secret |
| `ticket(s, externalId)` | yes | the ticket a hub ref names, when it is one of `s`'s; with its `url` when the source and id give it, else `""`: the hub stores it on a ticket ref proposed by key |
| `ownsId(id, s?)` | yes | whether a local id or bare key has this tracker's shape; with `s`, whether it is one of `s`'s. Used for `--ticket`, branch names and recovery of older worktrees |
| `label(t)` | yes | how a ticket is shown, e.g. `ENG-1` |
| `secretEnv` | yes | environment names it reads secrets from, webhook secrets included. They join the reserved intake secrets, are unset in every session launcher, the tmux server and `open --exec`, and are probed by `tender runner doctor` |
| `parseRepo(raw, at, check)` | no | parses a repo's `.tender/config.yaml` `tracker.<system>` block; a repo with one files its intake tickets here |
| `files(s, target)` | no | whether a repo's parsed `tracker.<system>` block files into `s` |
| `repoNative` | no | tickets live in the repo itself; the hub still reads PRs through its own `github.prs` watch unless a GitHub source is configured |
| `fromUrl(s, url, repo)` | no | the ticket behind a URL this tracker returned, for intake and findings |
| `issuePath` | no | a RegExp matching the path of any ticket URL on the tracker's origin: how a stored link is checked |
| `site(s)` | no | the site a source is on, when the tracker has several |
| `keyPrefix(s)` | no | the key prefix of every ref the source owns, e.g. its project key; config load rejects two sources of one system with the same one, since refs carry no workspace |
| `ownLabels(s)` | no | lifecycle labels beyond the ready and needs-human ones, which intake must not set |
| `missingLabels(s, io, repo, labels)` | no | for a tracker whose claims and moves fail on a label the repo lacks: one line per missing label of `labels` (the source's ready, needs-human and `ownLabels`), with its fix. `tender runner doctor` prints each as a `WARN`; it must only read, and a throw fails the source's check |
| `escape(text)` | no | neutralizes text this tracker would turn into a mention or link, applied only to text sent there |
| `closes(t)` | no | the PR body line that closes `t` on merge |
| `stableAuthor` | no | `true` when a comment's `author` is a handle only its user holds (a login, an email), so a repo's `feedbackAuthors` may name it; unset, the hub trusts a ticket comment only through a [`hub link`](config.md#cli) mapping, and logs at start when the source has none |
| `staysReady` | no | `true` when a claimed or in-review ticket still lists as ready (readiness is a label the claim keeps, not a status), so a restored hub takes it again on its own; unset, `hub restore` lists it as one to [move back to Todo](deploying.md#backups) |
| `user` | no | `normalize(id)` and an optional `lookup(io, login)`, for `hub link` and trust; without it the tracker cannot be `hub link`ed |

`Tracker` (`src/types.ts`) has a required core: `describe`, `closed`, `claim`, `toReview`, `done`, `park`, `parked`, `comment`, `comments`, `view`. Phases and intake require every member of their group, and tender checks each single capability independently.

- phases: `createPhase`, `listPhases`, `setPhase`. The hub also calls them to mirror a holder's `phases` artifact, with the parent ticket rebuilt from its ref by the adapter's `ticket()`, as for `blockers` below; `createTicket` likewise gets such a ticket as `from` when it files a `finding` artifact, and the finding's type label as a fifth argument when it has one; set it on the new ticket if the tracker can, or ignore it. Both get a `go` callback from the hub, which a plugin may ignore: for a plugin's tracker the hub counts the create as maybe sent from the moment it calls `createPhase` or `createTicket`, so after a lost answer, or a failure in the plugin's own reads, it looks for the ticket by its marker and never creates it again; when that lookup misses, the write ends `unconfirmed` and the owner is alerted. The built-ins call `go` right before their create request, so only a failure after it counts that way for them. Return a nonempty ref or URL.
- intake: `fileTicket`, `findMarker`, `reopen`, `addLabels` (with `fromUrl` on the adapter, and, unless `repoNative`, `parseRepo` and a repo `tracker.<system>` block). `fileTicket` gets a fifth argument, `go`, from intake; call it once labels and reads succeed, right before the create request, and send nothing when it throws. As for `createPhase` and `createTicket`, a plugin may ignore `go`: intake marks a plugin's create as `filing` from the call on, so a failed or ambiguous create is searched by marker rather than sent twice.
- judge: `ownComments` and `addLabels` (with `fromUrl` on the adapter, and, unless `repoNative`, `parseRepo` and a repo `tracker.<system>` block). `ownComments` (tender's own account's comments, matched by an id that a rename keeps) also decides whether a write whose answer was lost landed; it must throw when it cannot tell the account. Without it a comment by anyone that carries the marker counts
- singles: `createTicket`, `blockers`, `toReadyToMerge`, `linkPr`, `removeLabels`, `markerTickets` (every ticket in any state with the marker on a line of its body, with `own` when tender's tracker user wrote it, throwing when the search was cut off and may hide tender's own, so a stranger's match alone does not settle a cut-off search; every built-in has it, and GitHub's searches a full page of 100 again for tender's own alone; intake adopts an existing or unresolved marker only when `markerTickets` confirms a single own-author match — without it, `findMarker` still stops a second create, quarantining fresh hits and keeping sent rows unresolved), `listRecent` (open issues and those closed in the last 30 days in the ticket's repo, at most 150, without the ticket itself or pull requests; only the GitHub built-in has it; with `hub.judge` set, a tracker that has it holds a task's findings for the judge to compare with these issues before filing). The hub calls `linkPr` once per task and PR, when the PR is reported, again after a failed try and again when an older PR's link lands after it, so linking the same URL twice must leave one link; without it the PR is only in the comment `toReview` posts. The hub calls `removeLabels` with the state labels (the adapter's `ownLabels`, never the needs-human label) a closed ticket it once claimed still has, after reading it fresh with `view`; it must remove those and touch no other label or the ticket's state. The hub calls `blockers` for claimable tasks' tickets, at most 5 per tracker per poll round, with a ticket rebuilt from its ref by the adapter's `ticket()`, so it must read the tracker rather than a cache, resolve within 15 s to a list of open blockers' ids (strings), and throw when it cannot tell; a rejection, a later answer, or any other answer holds the task as blocked.
- hub feed: `changes`, or `webhook` with `verifyWebhook`. A tracker whose `webhook` and `verifyWebhook` are not both functions or both absent, or whose `changes` is set but not a function, fails config load; so does one missing a core member. `hub serve` checks the tracker it builds, with live I/O, the same way before it starts. `hub serve` refuses to start with a source whose tracker has neither `changes` nor `webhook`, since the hub would never make a task for its tickets. A [local hub](config.md#local-hub) (a runner with no `runner.hub`, or `task`, `asks`, `msg` and `why` on a host with no hub URL) has no listener, so it also refuses a source with only `webhook`. When a whole read fails, `changes` throws, or logs it and returns the cursor it was given with no tickets and `failed: true` (optional); the hub's [health check](deploying.md#monitoring) counts any other answer as a good poll. A source with `changes` is polled every 20 s; one with `webhook` takes `POST /v1/hooks/<system>`; one with both does both. PRs reach the hub through the forge, never a plugin: a `pr` member, or `prs` in what `changes` or `webhook` returns, from a plugin written for an older contract is ignored.

Rules the core relies on: a comment `changes` or `webhook` returns has `altered: true` when someone other than its author last edited it, and the hub leaves it out (leave it unset when the API does not say); the members of the tracker `make` returns are own or inherited properties when it returns (the core wraps it to [redact](sandbox.md#redaction) its writes; a member added later, or one a `Proxy` makes up, is not seen); `make` builds the tracker and calls nothing on `ctx.io`, `event` included (a local hub makes its trackers before its store is open, so an event from `make` is dropped); `park`, `toReview` and `toReadyToMerge` await `go` immediately before their write, after their own reads, and send nothing when it throws or rejects (the hub reads the PR in `toReview`'s `go`, so one that is not awaited moves a ticket whose PR closed); a listed `id` matches `[A-Za-z0-9][A-Za-z0-9-]{0,63}`; a ticket's optional `authorId`, on what `changes` and `webhook` list and on what `view` returns, is the immutable tracker user id of who created it, in the form `hub link` stores for that tracker (the adapter's `user.normalize`; an adapter with no `user` cannot be `hub link`ed, so its authors stay nobody's), read on every path that reads the ticket, never who added a label or last edited it; the hub stores it as the task's author (`author_tracker`, `author_id`) the first time it sees one, and a plugin that leaves it out works as before, its tickets having no author; `closed` returns `"deleted"` for a ticket that no longer exists and `undefined` while it is open; `changes` and `webhook` set `completed: true` on a closed ticket `closed` answers `"done"` for, which lets the runner delete its clone (one left out is kept as canceled).

## Example

[`docs/examples/trackers/files.ts`](examples/trackers/files.ts) is a file-backed tracker with no network: ticket `file-<n>` is `<n>.json` in the directory `FILES_TRACKER_DIR` names, with `title`, `body`, `repo`, `status` (`todo`, `in-progress`, `in-review`, `done`, `canceled`) and `labels`. Its `changes` reports a file by its modification time, and a file that cannot be read or parsed fails the call rather than counting as deleted. To run it:

```sh
mkdir -p ~/.config/tender/trackers ~/tickets
cp docs/examples/trackers/files.ts ~/.config/tender/trackers/
chmod go-w ~/.config/tender/trackers ~/.config/tender/trackers/files.ts
echo '{"title":"Fix the footer","body":"","repo":"acme/web","status":"todo","labels":["agent"]}' > ~/tickets/1.json
# with a hub.sources entry { "name": "local", "tracker": "files" } and no runner.hub in ~/.config/tender/tender.json: the local hub polls its changes
FILES_TRACKER_DIR=~/tickets bun tender.ts runner run --config ~/.config/tender/tender.json
bun tender.ts task ls --config ~/.config/tender/tender.json   # one task for file-1
```

No command reads a plugin's `changes` without running a hub; `tender runner doctor` reads it once from no cursor, as the hub's first poll does, and fails the source when that read throws or returns no cursor, or, for a runner with no `runner.hub`, when it has only `webhook` (a hub-only host passes it: `hub serve` listens for it). Routing tickets to machines is not the tracker's job: the hub honours each runner token's [scopes](hub-api.md#requests) (repos, kinds, labels) and a ticket's `runner:<name>` labels ([routing](hub-api.md#routing)), which a plugin passes through in `labels` like any other; a `host:` label is still an ordinary label. A ticket's `labels` must be a list of strings: the hub logs any other value and leaves the ticket's labels unread, as if the plugin had sent none. To check the feed without a run, add the plugin to `tests/tracker-contract.test.ts` as the `files` example is; its `changes` case lists the feed and checks the refs the hub routes back.

The tests copy it next to a `--config` file and run it through the shared tracker and adapter contract suites (`tests/tracker-contract.test.ts`) and a pass from ready to in review (`tests/plugins.test.ts`).
