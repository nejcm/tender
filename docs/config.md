# Config reference

Every setting tender reads, with its type, allowed values and default:

- [Host config](#host-config) (`tender.json`): this machine, which repos it may work on, which trackers it polls.
- [Repo config](#repo-config) (`.tender/config.yaml`): how the agent works on one repo; committed to that repo.
- [Profile](#profile) (`types.yaml` and instruction files): the task types and what the agent is told for each; on the host.
- [Environment](#environment) and [CLI](#cli).

Unknown keys are errors in both files.

## Host config

`tender.json`, read from the working directory or `--config <path>`. Relative paths resolve against the file's directory, and `~` is your home. A full example is [`tender.example.json`](../tender.example.json).

One file holds up to three role sections, each strict: [`hub`](#hub) makes this machine a hub, [`runner`](#runner) runs sessions, and [`dev`](#dev) is a developer's client of a hub. A key outside its section's shape is an error that names it with its path, and says where it belongs (`runner.sources: not a runner key; it belongs in hub`). For the keys tender and its built-in trackers define, a default applies only to an omitted key: an explicit `null`, or a value of the wrong type, is an error, also in `defaults` when every repo overrides it. A [plugin](tracker-plugins.md) tracker's own source keys reach its `parse` as written, `null` included. A config needs at least one section. A single host (solo use) has `hub` and `runner`: a runner with no `runner.hub` URL works the in-process [local hub](#local-hub), built from the `hub` section.

```json
{
  "host": "laptop",
  "defaults": { "sandbox": "nono", "autoMerge": "off" },
  "repos": ["acme/web", { "name": "acme/api", "autoMerge": "intelligent", "feedbackAuthors": ["octocat"] }],
  "hub": {
    "sources": [
      { "name": "gh", "tracker": "github" },
      { "name": "eng", "tracker": "linear", "team": "ENG", "readyToMerge": "Ready to merge" }
    ],
    "intake": { "enabled": ["acme/web:sentry-web"] }
  },
  "runner": { "maxConcurrent": 2 }
}
```

### Top level

The top level holds only the keys more than one role reads today.

| key | type | default | |
|---|---|---|---|
| `host` | string `[A-Za-z0-9._-]` | required | this machine's name, in every role's events and notifications; its runner takes any hub task its token's [scopes](hub-api.md#requests) cover; `host:` is an ordinary label. On a local hub it also names the run's agent, so it starts with a letter or digit and is at most 64 characters |
| `workspaceRoot` | path | `~/.tender/ws` | the runner's session clones (`<owner>/<name>/<ID>`), prompts, launchers, sidecars and `node.db`; the hub's default store (`tender.db`) and intake state |
| `reposRoot` | path | `~/.tender/repos` | `tender`-managed clones (`<owner>/<name>`), cloned when `run` starts; the hub's gate and intake read `.tender/` from them too |
| `defaults` | object | `{}` | per-repo settings applied to every entry in `repos` (no `path`), see [`repos` and `defaults`](#repos-and-defaults) |
| `repos` | non-empty array | required with `hub` or `runner` | the allowlist; tickets for any other repo are skipped. The hub (intake, gate) and the runner (clones, caps) both read it, so a single host lists each repo once. A `dev`-only config may leave it out |
| `hub` | object | none | makes this machine a hub, see [`hub`](#hub) |
| `runner` | object | none | lets this machine run sessions (`run`, `open`, `resume`), see [`runner`](#runner) |
| `dev` | object | none | a developer's client of a hub, see [`dev`](#dev) |
| `mcpServers` | object | `{}` | this host's MCP servers, which a repo's `mcp` picks by name, see [`mcpServers`](#mcpservers) |

### `repos` and `defaults`

A `repos` entry is `"owner/name"` or `{ "name": "owner/name", …settings }`. Each setting below can sit in `defaults` or on the entry; the entry wins, and for lists it replaces the `defaults` list instead of extending it. Names are unique ignoring case.

| key | type | default | |
|---|---|---|---|
| `path` | path (entry only) | `<reposRoot>/<owner>/<name>` | an existing `tender`-only clone; never your working clone, nor inside any repo's `<workspaceRoot>/<owner>/<name>` (symlinks resolved), where cleanup deletes `<ID>.*`, nor inside `<workspaceRoot>/.intake`, where a runner's sweep removes crashed intake attempts |
| `baseBranch` | branch name | the remote's default branch | where `.tender/` is read and PRs target |
| `sandbox` | `nono` \| `none` | required in the entry or `defaults` | see [Sandbox](sandbox.md); `none` needs `runner.hub` (a remote hub), no `hub` section, since a [local hub](#local-hub)'s or a served hub's store and tokens would sit on this host, where an unsandboxed session could read them, and `runner.maxConcurrent: 1`, since the container is the boundary for one session only |
| `maxConcurrent` | positive integer | unlimited | sessions for this repo, within `runner.maxConcurrent`; feedback rounds count |
| `maxInReview` | positive integer | unlimited | no new starts in the repo while it has this many In Review plus Ready to merge tickets plus claims this host still holds; on the hub host, also no [claims](hub-api.md#routes) of the repo's unreserved tasks while it has this many agent PRs in review or on their way (claims held for a PR), across all nodes, not counting developers' session claims |
| `autoMerge` | `off` \| `shadow` \| `intelligent` \| `all` | `off` | the ceiling for the repo's own `autoMerge` and `trust` rules, see [Auto-merge](auto-merge.md#auto-merge) |
| `criticalPaths` | array of globs | `[]` | a floor of paths never auto-merged, added to the built-in and the repo's own |
| `feedbackAuthors` | array of strings | `[]` | GitHub logins / Linear emails (case-insensitive) whose PR reviews and comments go back to the session, see [PR feedback](lifecycle.md#pr-feedback). On a GitHub or Linear source, whose comment author is a handle only its user holds, the hub also takes their ticket comments in as `allowlisted`: such a reply answers an agent question, another reaches the session before the PR, and a restarted session gets them as history, see [Questions](lifecycle.md#questions), [Operator messages](lifecycle.md#operator-messages) and [Restarts](lifecycle.md#restarts). Jira, Plane and ClickUp author names are user-editable, so there it does not apply to ticket comments: map those users with [`hub link`](#cli), which counts on every tracker. When empty, `tender runner doctor` (and so the `scripts/run.sh` preflight) and `check --config` print one warning line per repo; it never fails them |
| `stallMinutes` | positive integer | `30` | a session `working` with no transcript write (its subagents' included) for this long is parked, see [Stalled](lifecycle.md) and [Long autonomous runs](#long-autonomous-runs) |
| `feedback` | `{ "maxRounds": 1-10 }` | `{ "maxRounds": 3 }` | PR feedback rounds before the ticket is parked; the repo's `feedback.maxRounds` overrides it whatever `autoMerge` is, see [PR feedback](lifecycle.md#pr-feedback) |
| `commitAuthor` | `host` \| `agent` | `host` | who session commits name as author: `host`, this host's git identity as author and committer; `agent`, tender's agent identity with the agent and model as author, the host's as committer, plus a `Co-authored-by` trailer for the task's linked human. See [Sandbox](sandbox.md) "Commit author" |
| `network` | `"curated"` \| `"open"` \| `"closed"` \| array of hosts | `"curated"` | where sessions may connect under nono: `"closed"`, only the forge's and agent CLIs' hosts (`github.com`, `api.github.com`, `chatgpt.com`, `auth.openai.com`) plus the agents' provider, hub and credential-route hosts, the repo's MCP servers' `domains` and `url` hosts and its `agentClis` hosts; `"curated"`, the closed list plus tender's package registries and docs/code hosts ([list](sandbox.md#network)), `GET` and `HEAD` only; `"open"`, any host but the deny list in `src/config/network.ts`; a non-empty array of lowercase hosts, added to the curated list, `GET` and `HEAD` only over `https://` (plain `http://` is not checked, so list hosts that serve HTTPS alone; a host a session must write to comes through `secrets` or `mcpServers.<name>.domains`): `"docs.example.com"`, `"*.example.com"` (subdomains; no other `*` in that host) or `"jenkins.*.example.com"` (`*` as one whole label after the first). Keep a private repo or one whose tickets come from untrusted reporters off `"open"`, see [Sandbox](sandbox.md#network). Intake, the judge, the WIP push and cleanup checks keep their own fixed lists. A type has no network key, since a ticket label picks it: a repo that takes `type:research` tickets must list its sources' hosts here or set `"open"` |
| `secrets` | object of env var name to `{ "file", "url", "header"?, "format"? }` | `{}` | API keys for the repo's sessions, each only as a nono phantom: the session sees a placeholder in the env var, and nono's proxy puts the `file`'s value into the `header` (default `Authorization`) of every request to `url`'s host (`https://` only), formatted by `format` (`{}` stands for the key; default `Bearer {}` for `Authorization`, else `{}`), whether or not the request carries the header. `file` is a regular file of mode 600 (`chmod 600`; `~` expands), checked at load; each start refuses it if any group, other or special mode bit is set, holding one key of `A-Za-z0-9._~+/=-`. Every repo's secret files are denied in every session profile, so keep them outside any path a session can read (its clone, the templates, `~/.bun`, `~/.local/share/mise`, an MCP server's `read` or `allow`): nono refuses to start a session whose grant covers one. A host with any `sandbox: "none"` repo refuses `secrets` on every repo, since that session runs as the same user with no deny. The name must not be reserved: agent, tracker, `GITHUB_`, `TENDER_`, `NONO_`, `LC_` and `GIT_CONFIG_` names, those prefixes bare (`LC`, `NONO`, …), the fixed names an [intake rule's](#intake-rules) `secrets` refuses, and `<NAME>_BASE_URL` when `<NAME>` is also one of the repo's secrets (after `defaults` merge in), since nono sets that variable to the local URL of `<NAME>`'s route. The host joins the closed list. Needs `sandbox: "nono"`. E.g. `{ "FIRECRAWL_API_KEY": { "file": "~/.config/tender/firecrawl-key", "url": "https://api.firecrawl.dev" } }`, see [API keys](auth.md#keys-for-tools-and-mcp-servers) |
| `mcp` | array of names | `[]` | the [`mcpServers`](#mcpservers) entries the repo's sessions get: Claude through `<ID>.mcp.json` and `--strict-mcp-config`, Codex as `[mcp_servers.<name>]` tables in its session `config.toml`; Antigravity gets none yet (its start logs the names it skipped). A `${VAR}` in an entry must be a plain `${NAME}` naming one of the repo's `secrets` (checked on each repo entry after `defaults` merge in, so `defaults` may pick a server whose key each repo sets), and an `env` key that is a `secrets` name must be such a reference |
| `agentClis` | array of `"claude"`, `"codex"`, `"cursor-agent"`, `"opencode"`, `"agy"` | `[]` | Ignored with `sandbox: "none"`. Under nono, listing `"claude"` or `"codex"` adds no permissions. Both already use tender's per-ticket config and whatever credentials the runner can supply. Only `"cursor-agent"`, `"opencode"` and `"agy"` grant writable access to the CLI's existing config and login dirs, including your real login, and allow any method on its API hosts ([list](sandbox.md#network)). The `"agy"` helper grants your writable `~/.gemini`, which can hold its refresh token, unlike `agent: antigravity`; on Antigravity's `login` source it grants none and runs on a per-session copy of tender's login, which the session can read ([auth](auth.md#antigravity-auth)), and runs the repo's sessions in a network namespace of their own so it can listen on loopback, which leaves its task types without `needs.ports` ([sandbox](sandbox.md#network)). Override inherited grants with `[]` for untrusted repos. `agent` is refused because it can name another vendor's CLI. See [Sandbox](sandbox.md). |
| `profile` | path | tender's `profile/` | this repo's [profile](#profile), validated at startup; `defaults.profile` is also the one `check --config` uses for a clone not in `repos`. A `dev`-only config without one reads none |

### `hub`

Makes this machine a hub: `tender hub serve` serves it, or with a [`runner`](#runner) that names no hub URL, `tender runner run` runs it in-process as a [local hub](#local-hub). A host with a `hub` section must run its sessions under nono.

| key | type | default | |
|---|---|---|---|
| `hub.listen` | `"host:port"`, `[ipv6]:port` | `"127.0.0.1:7420"` | where `tender hub serve` listens; plain HTTP, so keep it on loopback or a private network such as a tailnet |
| `hub.db` | path | `<workspaceRoot>/tender.db` | the hub's store; `hub serve`, `hub owner-token`, `hub backup`, `hub restore`, `agent new`, `pool` and `stats` use it, and it holds what `tender.db` would: this host's events and intake's state (`tender.db` is then not read, so set it before the first run); never inside `<workspaceRoot>/.intake`, symlinks resolved, and neither is the default `<workspaceRoot>/tender.db`, with or without a `hub` section; a store path through a symlink whose target is missing is refused (create the target or use a real path) |
| `hub.gateSeconds` | integer 5-3600 | `60` | how often the merge gate runs, in `hub serve` and in a runner's [local hub](#local-hub) alike |
| `hub.limits.hopLimit` | integer 1-100 | `4` | the most replies a chain of [task messages](hub-api.md#task-messages) may hold |
| `hub.limits.staggerSeconds` | integer 1-3600 | none | the least time between the starts of a planner's unreserved children |
| `hub.mention` | object of registered trackers (`github`, `linear`, `jira`, `plane`, `clickup`) to a string of 1-200 characters on one line | none | how an [owner alert](hub-api.md#owner-alerts) comment mentions you on that tracker, e.g. `{"github": "@nejcm", "jira": "[~accountid:<id>]"}`; a Linear mention is your profile URL; unset, the comment mentions no one |
| `hub.githubApp` | `{id, key: "file:<path>"}` | none | a GitHub App, installed on the repos, that worker sessions push and open PRs as: `id` is its app id, `key` the file holding its PEM private key, which `hub serve` and a local `runner run`, `open` or `resume` read at start and never log or return (`status`, `watch`, `task`, `asks`, `msg` and `why` on a local hub mint nothing, so they never read it). Per claim the hub mints a one-hour token for that repo alone (`contents` and `pull_requests` write, nothing else), see [Clones, sandbox and cleanup](sandbox.md). Unset, `hub serve` refuses a worker's claim of a task in a GitHub repo with `409 not_configured`, writing nothing, so the worker logs `not claimed: hub: not_configured …` once each pass and starts no session; only a [local hub](#local-hub) run keeps the host's `gh` login |
| `hub.sources` | array | `[]` | the trackers the hub polls, see [`sources`](#sources); a runner reads none of them and works only its hub's tasks |
| `hub.intake` | object | none | which [intake](intake.md) rules the hub schedules, see [`intake`](#intake) |
| `hub.judge` | object | none | turns on the [judge](intake.md#judge) for intake tickets and, opt-in, [guardrails](intake.md#guardrails); needs `hub.intake`, see [`judge`](#judge). The hub asks; a runner runs the agent with its configured auth source |
| `hub.prs` | object | `{ "staleDays": 14 }` | the [PR sweep](prs.md), see [`prs`](#prs) |

#### Local hub

> [!WARNING]
> **Two machines on one tracker must share one hub.** Run `tender hub serve` on one host and set `runner.hub` (with the token `tender join` saves) on every other, as [Install](deploying.md#install) sets up a worker. Two local hubs on one tracker (a laptop and a server both running `run` with no `runner.hub`) each claim and start the same ready ticket, with two sessions, clones and pickup comments: each local hub has its own SQLite store, and a store cannot be shared as a file between machines, since SQLite locking is unreliable on network filesystems.

A runner with no `runner.hub` runs hub tasks on a hub of its own, built from the `hub` section: `tender runner run` opens the hub store in-process (no port), runs its lease sweeper, outbox and merge gate, follows its feed and works its tasks, ticketed or not, as a node of it. With `hub.sources`, the local hub polls them as `hub serve` does (one task per ready ticket, a Linear one also routed by the project a repo claims, see [Which repo a ticket goes to](lifecycle.md#which-repo-a-ticket-goes-to)), sends the tracker writes from its outbox and gates ticketed PRs; `tender runner run`'s pass never reads or writes a tracker: it works the ticketed tasks as hub tasks too, its tracker writes going through the hub's outbox. The hub's loops run inside `tender runner run`, so its process needs the tracker secrets; sessions, the tmux server and `open --exec` still get none. Add work with `tender task new <owner/repo> <title>`; `task`, `asks`, `msg`, `why`, `prs`, `status` and `watch` reach the same store with the local owner token. Its files, in `workspaceRoot`: the store (`tender.db`, or `hub.db`), `owner.token` and `node.token` (mode 600, minted on first use and again once dead; `run`, `open` and `resume` use `node.token`, the others only the owner token), and `node.db`. A source whose tracker has only a webhook is refused, since the local hub has no listener: run `hub serve` for it and set `runner.hub`. A host that runs `hub serve` with no hub URL in `runner` or `dev` is a local hub too: `task`, `asks`, `msg`, `why`, `prs`, `status` and `watch` open its store in-process beside the running hub and mint `owner.token`, and a write made that way reaches nodes on their next feed poll. With a webhook-only source they cannot (`task`, `asks`, `msg` and `why` refuse it; `prs` skips hub tasks; `status` and `watch` show the worktrees alone, releasing `<store>.admin.lock`), so use them through a second `tender.json` whose `dev.hub` and `dev.token` point at the served hub with an owner token from `hub owner-token`, keeping `repos` and the `hub` section for `prs`; owner tokens are for these admin commands. `run` with a runner that names no hub URL is refused while `hub serve` holds the store. To work that hub's tasks, set up a worker as in [Install](deploying.md#install), with the agent token `tender join` saves in `runner.token` and `repos` (it reads no tracker). `run` accepts an owner token too, but then claims as the human and skips the hub's runner-only check that a ticket's blockers are done. `tender runner doctor` opens no hub, so it writes none of these. While `run` lives it holds `<store>.lock` as well as `.lock`, so a second `run`, `hub serve` and `hub restore` on the same store are refused. On a host with no `runner` section, the store that `task`, `asks`, `msg`, `why`, `prs`, `status` and `watch` open refuses a runner's claim of a GitHub task with `not_configured` when `hub.githubApp` is unset, as `hub serve` does, and `why` reports it; on a host with a `runner` section it does not, even while that host also runs `hub serve`.

```json
{ "host": "laptop", "defaults": { "sandbox": "nono" }, "repos": ["acme/web"], "hub": {}, "runner": {} }
```

### `sources`

Sources are read only by the hub (`hub serve`, or a [local hub](#local-hub)). A host with `repos` runs one source, the built-in `tender` one, listed first in `status`: its hub's tasks, ticketed or not, that are open, not paused or parked, not reserved, not of kind `plan`, not blocked, with every task they need closed, and in a repo of `repos`; a ticketed task goes by its ticket's id. The runner never lists them: the hub grants them through [`claim-next`](hub-api.md#routes) by priority, those without one last, then in the hub's order, and a `429` ends the pass's pulls, so lease renewals keep their share of the hub's write rate. A task's `kind` is its label, so a [type](#profile) with `match.labels: [<kind>]` selects it; a kind that reads as a workflow label (the needs-human label, `agent-model:…`, `agent-effort:…`) is left off. A task with no ticket has its needs-human label as its pause flag: a park pauses the task on the hub (a merge already sent refuses it, logged once), `tender task unpark <task>` clears it, and a comment for one is only logged. Every write is the hub's lease, report and gate. `tender` is reserved: no source may take it as `name` or `tracker`.

Keys every source has:

| key | type | default | |
|---|---|---|---|
| `name` | string `[a-z0-9-]`, ≤ 32, unique | required | |
| `tracker` | a registered tracker: `github` \| `linear` \| `jira` \| `plane` \| `clickup`, or a [plugin](tracker-plugins.md) | required | an unknown one is refused, naming the built-in ones. With `--config` or the user config, a name no built-in takes loads the plugin `trackers/<tracker>.ts` (or `.js`, or `<tracker>/index.ts|js`) beside that `tender.json`; a `tender.json` found in the working directory never loads one, nor does `--no-plugins` |
| `readyLabel` | string | `agent` | the label that hands a ticket to tender |
| `needsHumanLabel` | string | `needs-human` | the park label, see [Parked](lifecycle.md) |

A GitHub source polls every repo in `repos` and tracks status with labels. A ticket is done when the issue is closed, unless it was closed as not planned or duplicate, which counts as canceled.

| key | default |
|---|---|
| `inProgressLabel` | `in-progress` |
| `inReviewLabel` | `in-review` |
| `readyToMergeLabel` | `ready-to-merge` |

A Linear source polls one team and tracks status with workflow states. The hub and any other host that reads the source (intake, `prs`) must use `LINEAR_API_KEY`s of one Linear workspace: refs carry only the team key, and nothing checks across hosts. Runners need none.

| key | type | default | |
|---|---|---|---|
| `team` | team key `[A-Z0-9]+` | required | e.g. `ENG` |
| `todo` | state name | `Todo` | |
| `inProgress` | state name | `In Progress` | |
| `inReview` | state name | `In Review` | |
| `readyToMerge` | state name | unset | unset keeps tickets In Review, see [Ready to merge](lifecycle.md#ready-to-merge) |
| `done` | non-empty array of state names | `["Done"]` | a Canceled- or Duplicate-type state counts as canceled even if listed here |

A Jira source polls one project of a Jira Cloud site and tracks status with workflow statuses, which it reaches through the workflow's transitions. A ticket is handed to tender by the ready label or by assigning it to the `JIRA_EMAIL` user. It names its repo the way a Linear ticket does: a `repo:owner/name` label or a `repo: owner/name` line in its description. A status listed in `done` is done; any other status in Jira's Done category counts as canceled. All Jira sources must be on one `site`: hub refs carry no site yet, so a config with two is refused.

| key | type | default | |
|---|---|---|---|
| `site` | `https://<host>` | required | e.g. `https://acme.atlassian.net` |
| `project` | project key `[A-Z][A-Z0-9]+` | required | e.g. `ENG`; a key with `_` is rejected |
| `todo` | status name | `To Do` | |
| `inProgress` | status name | `In Progress` | |
| `inReview` | status name | `In Review` | |
| `readyToMerge` | status name | unset | unset keeps tickets In Review |
| `done` | non-empty array of status names | `["Done"]` | |
| `issueType` | issue type name | `Task` | the type of tickets tender files; phases use the project's subtask type |

A Plane source polls one project of a self-hosted Plane (community edition, API v1, tested against v1.5.1) and tracks status with the project's states. A work item is handed to tender by the ready label or by assigning it to the `PLANE_API_KEY` user, and names its repo like a Linear ticket. A state in the completed group is done, one in the cancelled group canceled; a work item that answers 404 (deleted, archived or out of reach alike) is unknown, never deleted, so its session and PR stay until a person ends them. Plane has no sub-issue phases. All Plane sources must share one `baseUrl`, and no two may name the same `project` key, even in different workspaces. The hub and every worker must map each key to the same instance, workspace and project, since refs carry only the key and nothing checks across hosts; one `PLANE_WEBHOOK_SECRET` signs one webhook, and a new delivery costs one read per Plane source, plus lookups while caches are cold. Setup, webhooks and the rate limit: [Plane](trackers/plane.md).

| key | type | default | |
|---|---|---|---|
| `baseUrl` | `https://<host>[:port]` or `http://localhost[:port]`, no path | required | the Plane web address, e.g. `https://plane.acme.com` |
| `workspace` | workspace slug `[A-Za-z0-9_-]+` | required | from the URL, e.g. `acme` in `https://plane.acme.com/acme/` |
| `project` | project identifier `[A-Z][A-Z0-9]*` | required | e.g. `ENG`, the prefix of `ENG-12` |
| `todo` | state name | `Todo` | |
| `inProgress` | state name | `In Progress` | |
| `inReview` | state name | `In Review` | not a Plane default state: add it to the project |
| `readyToMerge` | state name | unset | unset keeps tickets In Review |
| `done` | non-empty array of state names | `["Done"]` | |

A ClickUp source polls one Space of a ClickUp Workspace (API v2) and tracks status with its statuses; it was checked against a live Workspace except for custom task ids, webhooks, comment paging and `linkPr`, see [the live checklist](trackers/clickup.md#live-checklist). A task is handed to tender by the ready tag or by assigning it to the `CLICKUP_API_KEY` user, and names its repo like a Linear ticket. A `done` or `closed` type status is done, one named in `canceled` canceled; ClickUp's explicit deleted answer is deleted, any other 404 or a 401 unknown. Writes through a hub ref are refused for a task outside the Space and `lists`. Phases are subtasks in the parent's list. All ClickUp sources must differ in `prefix`, and at most one may go without; the hub and every worker must map each prefix to the same Space. Setup, webhooks and the rate limit: [ClickUp](trackers/clickup.md).

| key | type | default | |
|---|---|---|---|
| `team` | Workspace id, a string of digits | required | e.g. `"9012345"`, from `https://app.clickup.com/9012345/…` |
| `space` | Space id, a string of digits | required | the Space whose tasks tender works |
| `lists` | non-empty array of List ids | unset | narrows the Space to these lists; their statuses are checked too |
| `prefix` | custom task id prefix `[A-Z][A-Z0-9]*` | unset | e.g. `ENG`: tickets go by custom id `ENG-12` (at most 64 characters; Custom Task IDs need ClickUp Business or above); unset, by task id |
| `todo` | status name | `to do` | |
| `inProgress` | status name | `in progress` | |
| `inReview` | status name | `in review` | not a ClickUp default status: add it |
| `readyToMerge` | status name | unset | unset keeps tickets In Review |
| `done` | non-empty array of status names | `["complete"]` | |
| `canceled` | array of status names | unset | statuses that mean canceled; any other `done` or `closed` type status is done |
| `prField` | custom field id | unset | a URL field tender sets to the PR; unset, the PR is posted as a comment |

A key the source's tracker doesn't use (e.g. `team` on a GitHub source) is rejected at startup.

### `intake`

| key | type | default | |
|---|---|---|---|
| `hub.intake.enabled` | array of `"owner/name:rule"` | required with `hub.intake` | only these repo rules are [scheduled](intake.md#runs); the repo must be in `repos` |

### `judge`

| key | type | default | |
|---|---|---|---|
| `hub.judge.agent` | `"claude"` \| `"codex"` \| `"antigravity"` | required with `hub.judge` | the CLI that scores shadow intake tickets, see [Judge](intake.md#judge) |
| `hub.judge.model` | string | required with `hub.judge` | the model name passed to `--model` / `-m`; no default |
| `hub.judge.maxPerRun` | integer 1–100 | `10` | agent calls per `tender intake` run, across all rules and guardrails, asks a runner has not answered yet included |
| `hub.judge.guardrails` | boolean | `false` | also proposes one [guardrail](intake.md#guardrails) ticket per merged agent PR that had feedback |

The hub runs no agent: a runner whose repos all use a sandbox claims each call as a task and runs `agent` with the runner's own [auth source](auth.md) for it, as for its sessions, as it runs intake scripts with the rule `secrets` from its own `.env`.

### `prs`

| key | type | default | |
|---|---|---|---|
| `hub.prs.staleDays` | integer 1–365 | `14` | a PR with no update for this many days is `stale` (`draft-stale` for a draft); a clean PR older than this is `ready` |
| `hub.prs.digestIssue` | `"owner/name#<n>"` | none | a GitHub issue, in a repo in `repos`, whose body `tender prs` replaces with its report on each run |

### `runner`

Lets this machine run sessions: `run`, `open` and `resume` refuse a config without it. With `runner.hub` and `runner.token` it is a node of that hub, and the developer commands on this host use the same link; without them it works the [local hub](#local-hub), which needs a `hub` section.

| key | type | default | |
|---|---|---|---|
| `runner.hub` | `"http(s)://host:port"` | none: the local hub | the hub's URL, no path; set with `runner.token` |
| `runner.token` | `"file:<path>"` | required with `runner.hub` | the file holding this machine's hub token: `tender join` writes it (mode 600), or save an owner token there; with it, every command but `intake` sends its events (start, stalls, parks, handoffs) to the hub's [run log](hub-api.md#run-log) instead of `tender.db` (the token needs `events:write`) |
| `runner.pollIntervalMs` | integer ≥ 5000 | `60000` | time between passes; between them the runner long-polls the hub's `claim-next` while it has a free slot. On a [local hub](#local-hub) the hub polls the trackers every 20 s; the merge gate keeps `hub.gateSeconds` |
| `runner.tmuxSession` | string `[a-z0-9-]`, ≤ 32 | `tender` | tmux session that holds the agent windows |
| `runner.maxConcurrent` | positive integer | `2` | running sessions in total (a remote hub still allows a runner 8 [open claims](hub-api.md#requests), so slots past 8 stay idle there); feedback rounds count, and so does an intake script or judge call the runner runs for the hub, counted by `runner run` and `runner resume` alike until the hub records its answer. Must be `1` when a repo uses `sandbox: "none"`, and such a runner takes no intake work, nor does one with a [`hub`](auth.md#codex-on-the-hub) auth source |
| `runner.maxInReview` | positive integer | unlimited | no new starts while this host has this many In Review plus Ready to merge tickets plus claims it still holds |
| `runner.auth` | object keyed by `claude`, `codex` or `antigravity` | `token` for Claude, `login` for Codex, `api-key` for Antigravity | selects Claude's `token` or `api-key`, Codex's `login`, `hub` or `api-key`, or Antigravity's `api-key` or `login` ([Antigravity auth](auth.md#antigravity-auth)), for sessions and judge calls on this runner. An API key on a `sandbox: "none"` repo reaches its sessions as the real key; doctor and `runner run` warn. Codex's `hub` needs `runner.hub`, and serves task sessions only, not judge calls ([Codex on the hub](auth.md#codex-on-the-hub)). `tender auth <agent>` stores the selected source's credential, `tender auth --env [<agent>]` every agent's (Antigravity's only when `runner.auth` names it, or `hub.judge.agent` does on a host with a `runner`; so too its `tender status` line and setup TODO) or that one's from env alone (for pods, [Agent logins on a headless host](deploying.md#agent-logins-on-a-headless-host)); on a host with a `hub` section and no `runner`, `tender auth codex` stores the login the hub holds. See [Agent logins](auth.md#api-keys). |
| `runner.notify` | non-empty array of strings | none | a command's argv (never run through a shell) that tender starts for each `park`, `question` and `ready-to-merge` event on this host, with `{kind, host, repo, ticket, at, data}` as JSON on stdin (`data`: the event's own, e.g. `{why}` for a park, `{round}` for a question, its post time in ms, never its text). Detached, not awaited, its process group killed after 10 s (so a hung command can delay tender's exit by up to 10 s), by pidfd on Linux 6.9 and newer, so a group whose leader already exited is never confused with another that took its id; elsewhere by `kill(-pgid)`, which a group id reused within those 10 s could misdirect; a failure is logged once and not retried. It runs in the runner's cgroup, so a restart of the Linux service kills one still running, and that event is never sent. ntfy: `["curl", "-s", "-d", "@-", "https://ntfy.sh/<topic>"]`; desktop: `["sh", "-c", "notify-send tender \"$(jq -r '[.kind, .repo, .ticket] \| join(\" \")')\""]`. A single host's own hub notifies too for its gate's `ready-to-merge` and its feedback-rounds `park`; a remote hub's events (the gate's `merged` and `gate`, its alerts, its Ready to merge moves and parks, and asks it handles) do not notify yet |

A worker of a remote hub, which reads no tracker:

```json
{ "host": "box", "defaults": { "sandbox": "nono" }, "repos": ["acme/web"], "runner": { "hub": "http://hub.tailnet:7420", "token": "file:node.token" } }
```

### `dev`

A developer's client of a hub: `join`, `task`, `asks`, `msg`, `why`, `inbox`, `team`, `feed`, `node`, `private` and `share` call it, and `status` and `watch` show it. On a host with a `runner` section these use the runner's hub, so `dev.hub` and `dev.token` are refused there. With no hub URL in `runner` or `dev`, `task`, `asks`, `msg`, `why`, `status` and `watch` open the host's [local hub](#local-hub) in-process with its owner token, and `join`, `inbox`, `team`, `feed`, `node`, `private` and `share` refuse. The session [hooks](#cli) are local: they read and write `node.db` and need no hub URL.

| key | type | default | |
|---|---|---|---|
| `dev.hub` | `"http(s)://host:port"` | required without `runner` or `hub` | the hub's URL, no path; set with `dev.token` |
| `dev.token` | `"file:<path>"` | required with `dev.hub` | the file holding this machine's hub token, as `runner.token` |
| `dev.share` | object of `"owner/repo"` to `"ticket-branch"` \| `"explicit"` | none | this machine's [sharing rule](#sharing-a-session) for that repo, over the repo's own `share`; needs a hub URL |
| `dev.sshAliases` | array of strings `[A-Za-z0-9._-]` | none | SSH host aliases (`Host` entries in your `~/.ssh/config`) that stand for the code host, e.g. `["github-work"]`: an `origin` of `git@github-work:acme/web` or `ssh://git@github-work/acme/web` then names `acme/web` for the [node hooks](#cli), `node` and `check --config`. Only an exact alias over SSH counts; the remote itself is left as is |

A dev-only config, a developer's machine that joins the hub without running workers, has `host` and `dev` and may leave `repos` out (or empty); `tender join <code> --hub <url>` writes one when no `tender.json` exists. `intake` and `prs` refuse it, since they need repos, and `run`, `open` and `resume`, since it has no runner. See [Joining as a developer](deploying.md#joining-as-a-developer).

```json
{ "host": "laptop", "dev": { "hub": "http://hub.tailnet:7420", "token": "file:node.token" } }
```

### `mcpServers`

MCP servers are defined once per host and opted in per repo with [`mcp`](#repos-and-defaults). Nothing is imported from `~/.claude.json` or `~/.codex/config.toml`. Each entry is Claude's server shape, a local command or a remote URL, plus where it may reach and read in the sandbox:

| key | type | |
|---|---|---|
| `mcpServers.<name>.command` | string | the stdio server's executable; the launcher adds `--read-file` for the first executable found on the runner's absolute `PATH` entries or for the absolute command path. Prefer an installed, pinned binary: `npx`/`bunx` also need their cache, `allow: ["~/.npm"]` or `["~/.bun/install/cache"]` |
| `mcpServers.<name>.args` | array of strings | its arguments |
| `mcpServers.<name>.env` | object of strings | its environment; a key goes in under its own name as `"FIRECRAWL_API_KEY": "${FIRECRAWL_API_KEY}"`, naming one of the repo's `secrets` (plain `${NAME}`, no default), so the server gets the phantom, never the key |
| `mcpServers.<name>.url` | `https://` URL | a remote (HTTP) server instead of `command`; its host joins the closed list. Leave its auth header out and give its key as a `secrets` entry on that host: nono adds the header to every request there |
| `mcpServers.<name>.headers` | object of strings | headers for `url`; a reference only as a whole value (`"${NAME}"`) or as `"Authorization": "Bearer ${NAME}"` |
| `mcpServers.<name>.domains` | array of hosts | hosts the server reaches with any method, added to any [`network`](#repos-and-defaults) but `"open"` (same host rules) |
| `mcpServers.<name>.read` | array of paths | extra read-only grants (`--read`) in the sandbox; `~` expands |
| `mcpServers.<name>.allow` | array of paths | extra read-write grants (`--allow`) |

Names are 1-64 letters, digits, `_` or `-`; a `url` must name a concrete host (no `*`). When its repo's `mcp` is non-empty, a session's Claude gets `--mcp-config <ID>.mcp.json --strict-mcp-config`, so only these servers load: not the repo's own `.mcp.json`, which a PR could plant, nor your user config. The file (mode 600) holds only the Claude fields above, so a `${VAR}` stays a reference. A Codex session gets the same servers appended to its `config.toml` copy, a reference becoming a variable name Codex reads (`env_vars`, `bearer_token_env_var`, `env_http_headers`); Codex expands nothing, so a `${NAME}` anywhere else (`command`, `args`, another env key, part of a header) is refused at load. The template's own `[mcp_servers]` stay too; the clone's own `.codex/config.toml` servers are turned off and cannot change these ([Sandbox](sandbox.md)). Pin server versions in `command` or `args`: a server's tool descriptions steer the agent, and an update can change them.

```json
"mcpServers": { "firecrawl": { "command": "firecrawl-mcp", "env": { "FIRECRAWL_API_KEY": "${FIRECRAWL_API_KEY}" } } },
"defaults": { "sandbox": "nono", "secrets": { "FIRECRAWL_API_KEY": { "file": "~/.config/tender/firecrawl-key", "url": "https://api.firecrawl.dev" } }, "mcp": ["firecrawl"] }
```

### Long autonomous runs

A ticket that runs many phases in one PR, with subagents and cross-model reviews, can park early on the defaults when one step stays quiet that long. A stall is quiet transcript time while the session's state is `working`: since the newest write to its transcript or one of its subagents' transcripts, or since its launch. At half of `stallMinutes` the session gets one resume prompt; at `stallMinutes` the ticket is parked with `needs-human` and one comment, and the session keeps running and holds its slot; removing the label resumes the rest ([Stalled](lifecycle.md#lifecycle)).

- A foreground tool call writes nothing to the transcript until it returns, so set `stallMinutes` above the longest single review or test run.
- Run cross-model reviews in the background where the agent supports it, so the session goes on writing, or goes idle, which never stalls.
- Concurrent sessions of one repo share its base clone's objects read-only (`git clone --shared`), and `tender` fetches the base clone under the pass lock, so `maxConcurrent` 2 on one repo is safe.

```json
"runner": { "maxConcurrent": 2 },
"defaults": { "sandbox": "nono", "stallMinutes": 90, "feedback": { "maxRounds": 5 }, "maxInReview": 3 }
```

Set them in `defaults` or on one repo entry; a repo's `.tender/config.yaml` may set `feedback.maxRounds` too. The defaults stay at `stallMinutes` 30 and `feedback.maxRounds` 3, so a person hears of a hung short ticket sooner; parking never frees its slot.

## Repo config

`.tender/config.yaml`: how the agent works on a repo lives in the repo itself:

```
.tender/
  config.yaml        # optional
  intake/            # intake scripts, if any
  run/               # the agent's scratch dir, git-ignored by its own .gitignore
```

```yaml
agent: { name: claude, model: sonnet, effort: high }
autoMerge: intelligent
criticalPaths: ["src/billing/**"]
testPaths: ["spec/**"]
trust:
  - { paths: ["docs/**", "**/*.md"], autoMerge: all }
  - { paths: ["supabase/migrations/**"], autoMerge: off }
escapeHatches: ["pragma: no cover"]
types:
  - name: bug
    match: { labels: ["type:bug", "regression"] }
    instructions: instructions/bug.md
    agent: { name: codex, effort: xhigh }
feedback: { maxRounds: 5 }
tracker:
  linear:
    project: Web app
    team: ENG
scopes:
  api: ["src/api/**", "docs/api.md"]
  web: ["web/**"]
intake:
  - name: sentry-web
    run: .tender/intake/sentry.ts
    args: [--org, acme, --project, web]
    secrets: [SENTRY_TOKEN]
    network: [sentry.io]
    labels: [sentry]
```

| key | type | default | |
|---|---|---|---|
| `agent` | `claude` \| `codex` \| `antigravity` or `{ name, model, effort }` | `claude` | which agent CLI the session runs (`antigravity` runs Google's `agy` with its own sidecar `HOME` and XDG config and data dirs, not your `~/.gemini` or `~/.config/antigravity`); `model` is a model name (`[A-Za-z0-9._:[]/-]`, ≤ 100 chars), `effort` is `low`, `medium`, `high`, `xhigh` or `max` for Claude (`--model`, `--effort`), `minimal`, `low`, `medium`, `high` or `xhigh` for Codex (`-m`, `-c model_reasoning_effort`) and `low`, `medium`, `high` or `xhigh` for Antigravity (`--model`, `--effort`); unset, the CLI's own default, except that Claude always gets a model (`opus` when unset; see [Claude auth](auth.md#claude-auth)); quote a model with brackets: `model: "opus[1m]"`; a ticket's `agent-model:` and `agent-effort:` labels override it, see `types[].agent` |
| `feedback.maxRounds` | integer 1–10 | the host's `feedback.maxRounds` | PR feedback rounds before the ticket is parked |
| `autoMerge` | `off` \| `shadow` \| `intelligent` \| `all` | the host's | the repo's request; the effective mode is the lower of it and the host's `autoMerge` (`off < shadow < intelligent < all`) |
| `criticalPaths` | list of globs | `[]` | added to the built-in critical paths, `.tender/**` and the host's `criticalPaths`, see [Auto-merge](auto-merge.md#auto-merge) |
| `testPaths` | list of globs | `[]` | added to the built-in test paths |
| `trust` | list of `{ paths: [glob, …], autoMerge }` | `[]` | a changed file takes the mode of the first rule matching it, else `autoMerge`; capped by the host's `autoMerge` |
| `escapeHatches` | list of regexes, ≤ 20, each ≤ 200 chars | `[]` | added lines matching one hold a merge back, on top of the built-in ones |
| `types` | list of types, ≤ 50 | `[]` | added to the profile's types, or replacing the one of the same name; `instructions` paths name files in the host's profile, see [Profile](#profile) |
| `tracker.linear.project` | Linear project name | none | the project whose tickets come here when they name no repo themselves, see [Which repo a ticket goes to](lifecycle.md#which-repo-a-ticket-goes-to). On a local hub, a claim added or fixed after a ready ticket was skipped for naming no repo, and past the poll's one-minute overlap, takes effect only once that ticket is updated (any change); `hub serve` routes Linear tickets by label or description line only |
| `tracker.linear.team` | team key `[A-Z0-9]+` | none | only checked: a ticket routed here from another team's source is logged once |
| `intake` | list of rules, ≤ 20 | `[]` | see below |
| `share` | `ticket-branch` \| `explicit` | `ticket-branch` | how a developer's session in this repo shares, see [Sharing a session](#sharing-a-session); a developer's `dev.share` or `tender share`/`private` wins |
| `scopes` | mapping of area names (`[a-z][a-z0-9-]`, ≤ 32 chars) to non-empty lists of globs | `{}` | named work areas a hub claim may declare instead of globs, see [Hub API](hub-api.md#routes) |

### Intake rules

Each entry of `intake` is one rule. A rule runs only when `tender.json` lists it in `hub.intake.enabled`. Durations are `<n>m`, `<n>h` or `<n>d`, with `n` from 1 to 9999.

| key | type | default | |
|---|---|---|---|
| `name` | string `[a-z0-9-]`, ≤ 32, unique in the repo | required | enabled as `owner/name:<name>` |
| `run` | path inside the repo | required | the executable script, e.g. `.tender/intake/sentry.ts` |
| `args` | list of strings, ≤ 20, each ≤ 200 chars, no control characters | `[]` | passed to `run` as argv on collect and `--recheck`, never through a shell |
| `every` | duration | `1h` | minimum time between collects, rounded to the 15-minute timer |
| `maxPerRun` | integer 1–20 | `3` | new tickets filed per collect |
| `secrets` | list of env var names `[A-Z][A-Z0-9_]*` | `[]` | read from the host's environment (`.env`) and passed to the script; tender's own (`GH_*`, and every registered tracker's `<SYSTEM>_*` and secret names: `GITHUB_*`, `LINEAR_*`, `JIRA_*`, `PLANE_*`, `CLICKUP_*`; `TENDER_*`, `NONO_*`, `LC_*`, `CLAUDE_*`, `ANTHROPIC_*`, `OPENAI_*`, `CODEX_*`, `GEMINI_*`, `GOOGLE_GEMINI_*`, `ANTIGRAVITY_*`, `AGY_*`, `PATH`, `HOME`, `LANG`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, and the names a session profile passes through: `USER`, `LOGNAME`, `SHELL`, `TERM`, `COLORTERM`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `NPM_CONFIG_CACHE`, `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`; the names a session profile sets, `GIT_CONFIG_*`; and the names nono 0.81.0 sets for its proxy, CA bundles and browser helper: `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `NODE_USE_ENV_PROXY`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `AWS_CA_BUNDLE`, `GIT_SSL_CAINFO` and `BROWSER`) are refused, and the error names each one |
| `network` | list of lowercase host names | `[]` | the only hosts the script may reach; empty means no network |
| `loopback` | boolean | `false` | run the script in its own network namespace whose loopback it may use, for tunneling non-HTTP clients like Postgres through the `network` proxy, see [Sandbox](intake.md#sandbox) |
| `private` | boolean | `false` | file only for a private GitHub repo, whatever the tracker (the fix PR lands there): a public repo fails the run, see [Filing](intake.md#filing) |
| `labels` | list of label names, ≤ 5, each ≤ 50 chars, no commas | `[]` | added to every ticket the rule files, shadow or not; the source's own labels (ready, needs-human, status) are refused at run time, see [Labels](intake.md#labels) |
| `autoLabel` | list of `{ fact: value, min<Fact>: number }` | `[]` | a ticket gets the ready label when every condition of any rule holds (`min<Fact>` is `facts.<fact> >= n`, other keys are equality); no match files a shadow ticket; a finding whose `categories` fact lists `SECURITY` never matches, and a rule naming `SECURITY` there is rejected |
| `recheck` | boolean | `true` | after the ticket is Done, ask the script whether the problem is gone; reopen once if not |
| `recheckAfter` | duration | `24h` | how long after Done the recheck runs |
| `judge` | `{ minWorth, minFixable }`, both numbers 0–1 | none | lets the [judge](intake.md#judge) add the ready label when both scores reach these floors, size is not `l` and there is no `SECURITY` fact; without it the judge only scores and comments |

The script's flags (e.g. the Sentry script's `--org`, `--min-events`, `--no-fixes`, the Postgres scripts' `--min-mean-ms`) are listed with each [example script](intake.md#example-scripts). The output protocol is in [Script protocol](intake.md#script-protocol).

### How the repo config is read

`tender` reads `.tender/` only from `origin/<base>` in its own clone (`git ls-tree` and `git cat-file` on that commit, fetched before each start and once per poll before merge decisions or Linear project routing), never from a session clone, which the agent can write. A repo's config changes only when a commit to the base branch changes it; it is cached per base commit. One exception: when that commit has no `config.yaml`, `tender` reads a personal one from its own checkout at the repo's `path` and re-reads it when it changes; it is outside the base commit, so no PR can change it. A missing file means no personal config; one that cannot be read or does not validate makes the repo's config invalid, which holds merges and Ready to merge. A checkout still holding a file from before the base commit deleted it keeps using that file until it is removed. Only `config.yaml` is read. Each file must be a regular file of at most 64 KiB, and unknown keys are errors. If it is invalid, that repo starts no tickets: `tender` logs the errors once per base commit and posts one `tender: not started` comment per base commit on the next ticket that names that repo and would have started (recorded in `<workspaceRoot>/.invalid-config/<owner>/<name>`). Meanwhile Linear tickets that rely on their project wait, with no comment. `.tender` itself must be a directory, not a symlink. Run `bun tender.ts check [path]` (default `.`) before committing: it validates `<path>/.tender/` from the working tree against tender's own profile, or with `--config tender.json` (which first lists the loaded [tracker plugins](tracker-plugins.md) on stderr, `plugin <name>  <file>`) against the profile of the repo whose name matches `<path>`'s `origin` remote (else `defaults.profile`, else tender's own), prints the repo's settings with defaults filled in (the host's `autoMerge` ceiling and `criticalPaths` from `tender.json` still apply on top) and its tracker target (`tracker`, `null` if none), and exits non-zero if it is invalid or a declared `needs` cannot run on this host (Landlock ABI below 4, no `docker compose`, a compose file missing from the working tree, or a type that needs ports in an isolated nono session when `--config` matches the repo).

## Profile

A profile is a directory with `types.yaml` and the instruction files it names. Types are yours to define: add as many as you need (up to 50), each with its own label, instruction file, and optionally its own agent and `needs`, so a label is how a ticket picks its workflow and the skills it loads. tender ships a starting profile in [`profile/`](../profile) with four types: `planned` (label `type:planned`: plan the work as phases, post the plan as a [question](lifecycle.md#questions) and stop; a reply asking for changes revises the plan, a question gets an answer and the plan again, any other reply approves it, and canceling the ticket rejects it; answers need `feedbackAuthors`, and a session waiting for approval holds a `maxConcurrent` slot), `bug` (label `type:bug`: reproduce the bug with a failing test first, fix the root cause, keep the test), `docs` (label `type:docs`: change docs only, add no tests, check every changed command, snippet and link) and `default` (clarify, plan and implement, test, verify, review by a model of another family, commit). Point `profile` in `tender.json` at your own to change what agents are told; an instruction file can name any skill the session's agent has (committed in the repo, or installed in `~/.claude/skills` or the template config dirs).

```yaml
types:
  - name: bug
    match: { labels: ["type:bug"] }
    instructions: instructions/bug.md
    agent: { name: codex, effort: high }
  - name: migration
    match: { labels: ["type:migration", "db"] }
    instructions: instructions/migration.md
  - name: default
    instructions: instructions/default.md
```

| key | type | default | |
|---|---|---|---|
| `types` | list of types, ≤ 50 | required | matched in file order; the first with a label the ticket has is the ticket's type |
| `types[].name` | `[a-z0-9][a-z0-9-]{0,31}`, unique | required | shown in the dashboard and tree |
| `types[].match.labels` | list of 1–20 labels | required, except on `default` | labels match case-insensitively; a GitHub issue type adds the label `type:<name>` (lowercased) unless the ticket already has it, and a Linear label group `Type` gives `Type:<name>` |
| `types[].instructions` | relative path to a `.md` file | required | resolved inside the profile, symlinks included; `..` or a path that leaves it is rejected |
| `types[].agent` | like the repo's `agent` | the repo's `agent` | replaces the repo's `agent` whole, so a provider switch never keeps the repo's model or effort. A ticket label `agent-model:<name>` or `agent-effort:<level>` (prefix case-insensitive; a Linear label group `Agent-model` gives `Agent-model:<name>`; bare `model:` and `effort:` labels do nothing) then overrides that agent's model or effort for the ticket's sessions (the repo's `agent` when the type has none), validated like `agent` with the effort value case-insensitive; labels are read when the session starts, so a label changed later takes effect only at the next fresh start; more than one of either, or an invalid value, leaves the agent unchanged and posts one `tender:` comment per start. A model of the other provider is passed as is, so its CLI fails |
| `types[].output` | `pr` | `pr` | every type must end in a PR: the lifecycle after a session (In Review, feedback, merge) assumes one, so a type whose work only posts a comment or changes nothing does not fit yet |
| `types[].ends` | `tasks` | none | a planner type, which ends in child tasks on the hub instead of a PR (see the planner in [Routes](hub-api.md#routes)); not with `output`. Validated only so far: sessions do not report plans yet, so such a type still runs as a PR type |
| `types[].mirrorPhases` | `true` or `false` | `false` | the runner sends the session's `.tender/run/phases.json` to the hub, which mirrors it as sub-tickets when the tracker has them (see [Phases](lifecycle.md#phases)); the shipped `planned` sets it. Without it the runner sends nothing; `tender watch` still shows the phases and the WIP push runs either way |
| `types[].needs` | `{ ports: 1-10, compose?: <path in the repo> }` | none | TCP ports the session may listen on and connect to, as `TENDER_PORT_0`…, and a Compose file `tender` starts for it from the base commit; nono grants a port on every host, so the session (which holds `GH_TOKEN`) can reach that port anywhere; under nono, an `antigravity` session or any session with `agy` in the repo's effective `agentClis` fails to start with ports, see [Ports and services](sandbox.md#ports-and-services) |

The last type must be `default`, with no `match`: it takes every ticket no other type matches. A repo's own `types` replace a profile type of the same name in place, whole (a repo `planned` without `mirrorPhases` has its phases file no longer sent to the hub), and add new ones just before `default`; their `instructions` still name files in the host's profile, so a repo cannot point the agent at a file of its own. A type never changes a merge decision: those stay per repo. `tender` reads `types.yaml` at startup (restart it after editing, or after fixing an instruction file a repo's `types` names) and each instruction file when a ticket starts, refusing the start if the file was replaced by a symlink or moved under one since; it records the chosen type, file and `mirrorPhases` in `<ID>.type` for `tender watch` and the phases sync, which reads a missing key or file as `false`.

### Prompt

A session's prompt is tender's `prompts/header.md` (the ticket and the rules that always hold), then the type's instruction file, then tender's `prompts/protocol.md` (push, merge file, PR file, and the phases, findings, question, message, feedback and merge files; every type is asked to record its steps as phases, progress for the operator, unless its instruction file says when to write them or which to record; a feedback round records `feedback` and, if the type has a review, `review`, and does not redo the type's clarify, plan or approval steps). The header and protocol are fixed, so every prompt keeps tender's required guidance; that is not an enforcement boundary, see [Auto-merge](auto-merge.md). A ticket body over 24,000 characters is cut, with a note to read the full ticket at its URL; a prompt over 120 KiB stops the start before the ticket's clone, session or claim (the repo's base clone and fetch, needed to read `.tender/`, come first).

### Prompt placeholders

`{{id}} {{title}} {{body}} {{url}} {{branch}} {{base}} {{verify}} {{repo}} {{owner}}`, in tender's prompt files and instruction files alike. The whole prompt is rendered once, so placeholders in ticket text stay literal. `{{verify}}` is "the project's checks (find how they run: README, CI config, package or build files)"; `{{owner}}` is the owner part of `{{repo}}`. Tender's protocol also has `{{mirror}}` and `{{filing}}`, filled only there (they stay literal in instruction files): its sentences on whether phases are mirrored to sub-tickets and findings filed as tickets, which depend on what the source's tracker supports and, for phases, on the type's `mirrorPhases`.

## Environment

| variable | where | |
|---|---|---|
| `LINEAR_API_KEY` | `.env` in tender's working directory | required with a Linear source, see [Auth](auth.md) |
| `JIRA_EMAIL`, `JIRA_API_TOKEN` | `.env` in tender's working directory | required with a Jira source: the bot user's email and an [API token](https://id.atlassian.com/manage-profile/security/api-tokens) |
| `PLANE_API_KEY` | `.env` in tender's working directory | required with a Plane source: an API token of the tender user, see [Plane](trackers/plane.md) |
| `CLICKUP_API_KEY` | `.env` in tender's working directory | required with a ClickUp source: a personal API token of the tender user, see [ClickUp](trackers/clickup.md) |
| `GITHUB_WEBHOOK_SECRET`, `LINEAR_WEBHOOK_SECRET`, `PLANE_WEBHOOK_SECRET`, `CLICKUP_WEBHOOK_SECRET` | `.env` on the hub host | the webhook signing secrets the trackers check; without one, every webhook from that tracker is refused, so [webhooks](hub-api.md#webhooks) are off until it is set |
| intake `secrets` (e.g. `SENTRY_TOKEN`, `PG_INTAKE_URL`) | `.env` | passed only to the rules that declare them |

The tracker keys and webhook secrets above (every registered tracker's `secretEnv`) never reach a session, sandboxed or not: the launcher unsets them, tender starts its tmux server and `codex queue` without them, `open --exec` drops them, intake refuses them as `secrets`, and `tender runner doctor` fails when a sandboxed session can see one.

GitHub uses `gh`'s own login; see [Auth](auth.md).

## CLI

```
bun tender.ts <command> [--config tender.json] [--no-plugins]
  runner run
  runner tail <ID | owner/repo/ID> [-n 20] [--no-follow]
  runner open <ID | owner/repo/ID> [--tool claude|codex|antigravity|t3|opencode|cursor-agent|vscode|zed|editor] [--exec]
  runner resume <ID | owner/repo/ID>
  runner doctor
  auth claude | codex | antigravity | auth codex --device-auth | auth --env [claude | codex | antigravity]
  auth claude --expires <YYYY-MM-DD>
  status [--json]
  watch [--interval 2] [--plain]
  intake [owner/repo:rule | rule] [--dry-run]
  prs [--dry-run]
  stats [--days 90] [--by type] [--json]
  check [path] [--config tender.json]
  hub serve | owner-token <name> | link <name> <tracker> <user> owner|allowlisted|other | backup | restore <file>
  agent new <name> [--owner <name>] [--force] [--interactive] [--repos <owner/repo,…>] [--kinds <kind,…>] [--labels <label,…>]
  pool new <name> --max <n> [--owner <name>] [--repos <owner/repo,…>] [--kinds <kind,…>] [--labels <label,…>]
  pool ls
  pool revoke <name> [<instance>]
  join (<code> | --pool) [--hub <url>]
  task new <owner/repo> <title> [--body <text> | --body-file <path>] [--ticket <n|KEY-n|T-n>] [--ref <system:id>] [--for me] [--areas <name,…>] [--paths <glob,…>]
  task ls [--state <state>] [--repo <owner/repo>] [--for me] [--open]
  task show | cancel | reopen | park | unpark <T-12 | system:id>
  task claim <T-12 | system:id> [--areas <name,…>] [--paths <glob,…>]
  task renew <task> --attempt <n> --fence <n>
  task report <task> working|in_review|failed --attempt <n> --fence <n> [--pr <url>]
  task status [<task>] <text>
  msg [<task>] question|finding|handoff|status <body> [--reply-to <message id>] [--mention holder,owner]
  msg ls [<task>]
  feed [--after <event id>] [--task <T-12 | system:id>] [--no-follow]
  asks [answer <id> <answer> | release <id>]
  inbox [--after <n>]
  team [--json]
  why <T-12 | system:id> [--json]
  node
  private | share
  hook claude | codex | antigravity [--print]
  hook install claude | codex | antigravity
  service run | intake | prs | hub | node | backup [--print]
```

| flag | | |
|---|---|---|
| `--config` | every command, path | host config, default `./tender.json`, else `~/.config/tender/tender.json`; `check` reads it only when given, for the repo's profile |
| `--no-plugins` | every command | load no [tracker plugin](tracker-plugins.md) for this config. `hook --print`/`install`, `service` and `scripts/service.ts` add it to the command they generate when the config was found in the working directory, so that command keeps the config's no-plugin rule |
| `--dry-run` | `intake`, `prs` | log what would happen; files, comments and writes nothing to trackers or `tender.db` |
| `--json` | `status`, `stats`, `team`, `why` | machine-readable output |
| `--interval` | `watch`, seconds ≥ 1 | refresh interval, default `2` |
| `--plain` | `watch` | plain text instead of the TUI |
| `-n` | `runner tail`, 1–10000 | lines of history, default `20` |
| `--no-follow` | `runner tail`, `feed` | print and exit |
| `--tool` | `runner open` | where to open the session, see [Hand-off](hand-off.md) |
| `--exec` | `runner open` | run the command instead of printing it |
| `--days` | `stats`, 1–3650 | how many days back to look, default `90`, see [Trust signals](stats.md) |
| `--by` | `stats`, `type` | add a repo × [task type](stats.md) table |
| `--owner` | `agent new`, `pool new` | the human who owns the agent or the pool's instances; needed once the hub has more than one |
| `--force` | `agent new` | the join code replaces the agent's live session instead of being refused |
| `--interactive` | `agent new` | the session token claims only tasks reserved for the agent's owner (a laptop's node) |
| `--max` | `pool new`, integer ≥ 1 | the most live instances the [pool](hub-api.md#runner-pools) enrolls at once |
| `--repos` | `agent new`, `pool new`, comma-separated | limit the session token to these repos (default all); its actions stay the same |
| `--kinds`, `--labels` | `agent new`, `pool new`, comma-separated | the session token claims only tasks of one of these kinds, carrying one of these labels (any case); default any. Routes work to a machine, e.g. `--labels gpu` |
| `--hub` | `join` | the hub's URL; with no `tender.json` at `--config`, join writes a dev-only one there, with the token in `node.token` beside it |
| `--pool` | `join` | enroll with the [pool](hub-api.md#runner-pools) secret in `TENDER_POOL_SECRET`, or on stdin when unset, instead of a join code |
| `--reply-to`, `--mention` | `msg` | the message id this answers; `holder`, `owner` or both, comma-separated, to mention |
| `--for me` | `task new`, `task ls` | reserve the new task for your human (yourself, or the token's owner); list only tasks reserved so |
| `--body`, `--body-file`, `--ref` | `task new` | the task's text, given inline or read from a file (not both; a file it cannot read fails the command); a foreign id such as `github:acme/web#12` that links it, and that `propose` dedupes on; a ref only links, and the hub writes nothing to it |
| `--ticket` | `task new` | the task's tracker ticket: GitHub issue `<n>` (or `#<n>`) of the task's repo, or a key of a registered tracker (a Linear, Jira, Plane or ClickUp key, or one a [plugin](tracker-plugins.md) this config loads takes, checked once the config is loaded; a key two configured trackers take goes to the one listed first in the hub's `sources`), sent as `propose`'s `ticket` as a [ticket branch](#sharing-a-session) does; the gate comments on and closes it once the task's PR merges. A ticket the hub has no task or tracker source for is `404 ticket_unknown` |
| `--areas`, `--paths` | `task new`, `task claim`, comma-separated | the [area](hub-api.md#routes) to declare: names from the repo's `.tender/` `scopes`, and globs |
| `--state`, `--repo` | `task ls` | filter by state or repo; `--state open` also lists requeued `orphaned` tasks, which are claimable |
| `--open` | `task ls` | only tasks nobody has taken: open or requeued, not reserved and not paused |
| `--attempt`, `--fence` | `task renew`, `task report`, positive integers | the claim to act on, as `task claim` printed them |
| `--pr` | `task report` | a PR URL to link to the task |
| `--after` | `feed`, event id ≥ 0; `inbox`, offset ≥ 0 | `feed`: resume after this event; default the caller's read position. `inbox`: the page from this offset, default `0` |
| `--task` | `feed` | print only this task's events |
| `--print` | `hook`, `service` | print what to install instead of running the hook or installing the service |

`hub owner-token <name>`, `agent new <name>` and `pool` run on the hub host and write the hub's store (`hub.db`, default `<workspaceRoot>/tender.db`) directly. They, `hub serve`, `hub link`, `hub backup`, `hub restore` and `tender service hub` or `service backup` need a `hub` section and refuse a config without one (`<command> needs a "hub" section`) before opening any lock or store. The first creates the human `<name>` if missing and prints a new owner token (idle expiry 90 days, absolute 365). The second creates the agent under its owner if missing and prints a join code that works once, within one hour, for a session token (idle expiry 1 day, absolute 30). While the agent has a live session, a join is refused unless the code was made with `--force`, which revokes that session. `pool new <name> --max <n>` prints a [pool](hub-api.md#runner-pools) secret that enrolls up to `<n>` live runners, each as its own agent; `pool ls` prints each pool (name, live/max, owner, scopes) with its live instances, and `pool revoke <name> [<instance>]` revokes one instance, or the secret and every instance. `join --pool` enrolls this machine under its `host` with the pool secret from `TENDER_POOL_SECRET` (or stdin when unset; a secret as an argument is refused) and saves the instance token as `join <code>` saves a session token; enrolling again replaces it. A join is refused while a `tender runner run` holds the same token's lock. Any `join` argument starting `tdp_` (or with a `=tdp_` value), and an issued pool secret anywhere in another command, is refused before it could be echoed; an unknown flag's error, and the one for a `--flag=value` spelling (pass `--flag value`, or a bare `--flag`), names the flag without its value. Only hashes of tokens, codes and secrets are stored.

`hub link <name> <tracker> <user> <trust>` maps a tracker user (a GitHub login, stored as its numeric user id looked up with `gh api users/<login>` so a renamed login keeps no trust; a Linear email, stored as that user's immutable id looked up with `LINEAR_API_KEY`; a Jira accountId, stored lowercased; a Plane user id (a UUID), stored lowercased; or a ClickUp user id (a number); checked against the trackers registered once the config is loaded) to the human `<name>`, created if missing, with the trust its ticket comments carry in the hub: `owner`, `allowlisted` or `other`. An unmapped user is `other`. Linking the same user again replaces the trust. On a [local hub](#local-hub) the human is named `owner`: link to it for a ticket reply to answer a question. At start the hub logs each Jira, Plane or ClickUp source (any whose comment authors only a link can trust) with no linked user: `<source>: no <tracker> user is linked (tender hub link): …`. See [Tracker intake](hub-api.md#tracker-intake).

`hub serve` runs the [hub API](hub-api.md) on `hub.listen` until stopped (on SIGTERM or SIGINT it stops accepting connections, answers parked `feed` and `claim-next` long polls as on their timeout, gives requests in flight up to 5 seconds to finish, starts no further watch poll, blocker read, PR recheck, outbox row or gate task and waits for the one already running, and for an agent login refresh, then closes the store and exits 0; a second signal closes the store and exits 1 at once), and every 10 seconds orphans claims whose lease expired, queues new [owner alerts](hub-api.md#owner-alerts) as ticket comments (for a task with no ticket, as a comment on its PR with the host's `gh` login) and sends queued [tracker writes](hub-api.md#tracker-writes) through the `hub.sources` in `tender.json`; on start and every 20 seconds it polls the GitHub, Linear, Jira, Plane and ClickUp sources, and any [plugin](tracker-plugins.md) source with `changes`, for [new and changed tickets](hub-api.md#tracker-intake). It refuses to start with a source whose tracker has neither `changes` nor a webhook, as `run`, `open`, `resume`, `task`, `asks`, `msg` and `why` on a [local hub](#local-hub) do; a local hub, which has no listener, also refuses one with only a webhook. A GitHub repo whose lookup or issues listing fails is logged on the first failure only, then not again until one succeeds. `join`, `task`, `msg`, `feed`, `asks`, `inbox`, `team`, `why` and `node` call the hub at `runner.hub` or `dev.hub` with the token in its `token`. `join <code>` trades a code from `agent new` for a session token and saves it there; with `--hub <url>` and no `tender.json` it writes a dev-only one, with the token in `node.token` beside it, and trades the code (it refuses, spending nothing, when that `node.token` or config exists), and with a `tender.json` whose hub URL differs it refuses. A join refuses a `node.token` that is a symlink, and refuses, spending nothing, when the token's directory is not writable, and holds a kernel lock on `$XDG_STATE_HOME/tender/.token-<hash>.lock` (`~/.local/state/tender` when that is unset or relative; named by the token's real path, so every path to it, through any config or workspace, shares one lock, and a token on a read-only mount such as a Kubernetes Secret still gets one) from before the code is traded until the token and any new config are saved (each mode 600, through a temp file renamed into place), so a second join meanwhile is refused unspent; `tender runner run` holds the same lock while it lives (on a symlinked `node.token`, its target's), so a join cannot swap the token under it. The lock dies with its process, so a killed join or run leaves nothing to remove. A config is written only after the token is saved, so a refused code leaves nothing. A save that fails after the code is spent prints the token, or the config text, with how to save it by hand. `task status [<task>] <text>` posts a `status` [task message](hub-api.md#task-messages) and `msg [<task>] <kind> <body>` one of any kind; `msg ls [<task>]` prints the task's messages oldest first, one `[<id>] <kind> from <who> (<trust>)[ re <id>]: <body>` each, the body as a JSON string so a newline or control character in it stays on its line, by scanning `feed --task <task> --after 0 --no-follow`. Without `<task>`, these three use the task `task claim` bound to the session they run in (see `hook`), and refuse when there is none. `task` prints the hub's JSON answer (`task ls`: one tab-separated line per task); a refused call prints `hub: <code>: <message>` and exits 1, or, when the hub refused the token, 3 (`token_invalid`: unknown or expired), 4 (`token_revoked`) or 6 (`token_replaced`: a forced join took the agent's session). `task park` and `task unpark` [pause](hub-api.md#pause) a task with no ticket and clear that, and `task ls` marks a paused task `<state> paused`. `task cancel`, `task reopen`, `task park` and `task unpark` need a human's token; refused for an agent's, the message says how to run them with an owner token, minted on the hub host, through a second `tender.json`. `feed` prints each event the token may see as one JSON line; it long-polls for more until stopped, or with `--no-follow` exits once caught up. While following, a poll that fails (the hub stopped or restarted, or answered 5xx, 408 or 429) is logged to stderr (`feed: <error>; retrying in <n>s`) and retried from the same cursor with `node`'s backoff (1 s, doubling to 60 s), so no event is printed twice or skipped (a page cut off mid-answer counts as failed); a refusal retrying cannot fix (a 4xx other than 408 or 429: a dead token, `cursor_unknown`) ends it. `feed --task T-12` prints only that task's events, one line each, for a watcher such as Claude Code's Monitor tool; any failure ends it. `asks` lists the open [asks](hub-api.md#asks-and-holds) for you or from you, one tab-separated line each (`id`, `kind`, `task`, `from`, the question on one line, its terminal escape sequences, control and bidi characters removed, cut at 200 characters); `asks answer <id> <answer>` answers a question and `asks release <id>` delivers a held message, both only with the token of the human the ask is for (`403 forbidden` otherwise). `inbox` prints one page of what waits on the token's human, in its repos (the [inbox](hub-api.md#inbox)): open asks and holds for them, blocked tasks reserved for them, tasks in review with a PR they reserved or hold, their sessions' current overlaps and the last week's mentions by task, a line each, then `more: tender inbox --after <n>` when there is another page. Nothing is marked read; a hold kept in `node.db` is not listed.

The store (`hub.db`, else `tender.db`) and `node.db` are created whole at first use. Each records its kind (SQLite `application_id`) and schema (`user_version`). A store of another kind or schema (the store is at schema 20, `node.db` at 5) is refused on open, by `hub backup` and `hub restore`, so delete it with its `-wal` and `-shm` and it is created again.

Known limit: task numbers can repeat when a hub store is lost, or deleted and created again (numbering restarts at `T-1`), and after a restore over a missing or unreadable store (numbering continues after the backup's newest task). A hub task's branch is `agent/T-<n>`, so a new `T-<n>` can pick up a leftover `agent/T-<n>` branch, PR or session clone of the old task with that number: a worker adopts its open PR, and `tender prs` may close it once the new task is canceled or failed. Before creating tasks on such a store, close every leftover `agent/T-*` PR in the hub's repos numbered past the store's newest task and delete those branches (and the workers' `<workspaceRoot>/<owner>/<repo>/T-*` clones). Restoring a readable backup with `hub restore` over the old store, while that store can still be read, avoids this: new tasks are numbered past both.

`hub serve` holds a kernel lock on `<store>.lock` while it lives, so a second `hub serve` or a `hub restore` on the same store exits with an error. `hub backup` writes a consistent copy of the store to `<store>.bak` with SQLite's `VACUUM INTO` while the hub keeps serving; it never writes the store and leaves no `-wal` or `-shm` beside a closed one it may write (a read-only store file, such as mode 400, keeps them), and it writes the copy in a private `.backup-*` directory beside `<store>.bak` first and dry-runs restore on it (its checks and `hub.restored` marker, rolled back), so the last good copy stays until a new one is complete and restorable. A new store (with its `-wal` and `-shm`), `node.db`, each backup and a restored store are mode 600. Copy that file off the host. `hub restore <file>` needs the hub, and this host's `runner run`, `intake`, `prs`, `runner open` and `runner resume`, stopped (it refuses while one holds its lock; a session's hooks hold none, so stop sessions with `run`). `intake` also holds `<store>.intake.lock` alone, so two `tender intake` runs on one store, from any workspace, never overlap. `hub owner-token`, `agent new`, `pool`, `hub link`, `intake` and, on a [local hub](#local-hub), `task`, `asks`, `msg`, `why`, `prs`, `status`, `watch` (for as long as it runs), `runner open` and `runner resume` share `<store>.admin.lock`, which restore takes alone, so a restore refuses while one runs and they refuse while it runs: in a private `.restore-*` directory beside the store, it checks a copy of the backup (`PRAGMA integrity_check`, and that it is a tender store at this version's schema), appends a `hub.restored` event one billion ids past the newest of the backup's id, the replaced store's (read-only; a missing or unreadable store counts as none) and the current time in milliseconds, recording the replaced store's newest task id so new tasks are numbered past it, then replaces the store with it and removes the old store's `-wal` and `-shm`. A missing or unreadable store gives no task floor, so task numbers can repeat (see the known limit above). Everything written after the backup is lost. Restore does not guard against a second `workspaceRoot` that shares the store, since the `runner run`, `intake`, `prs`, `runner open` and `runner resume` locks live in each root: stop that root's writers by hand. A node whose cursor is in the backup resumes from it; one that saw an event after the backup gets `cursor_unknown`, since those ids are never given out again: it logs it, deletes its cursor (`feed_cursor` in `<workspaceRoot>/node.db`) and resumes from its token's read position in the backup. When the hub's newest event id is past one billion and past the dropped cursor, which only a restore makes it, the node keeps that cursor in `feed_replayed` and passes over the backup's events up to it without delivering them again, also after a restart; a hub replaced by a fresh store gets every event delivered. Restoring the same backup again lands past the first restore's ids, also onto a lost store, so no event id is given out twice while the clock does not go back.

Interactive mode (a laptop): mint the laptop's join code with `agent new <name> --interactive` and `join` it there. That token claims only tasks reserved for the agent's owner, except that its `task claim` of an unreserved `open` or requeued task reserves it for the owner in the same step (only if the claim is granted); `run`, or a claim without `session` or `reserve`, gets `409 not_reserved` for an unreserved one. A human's token claims an unreserved task without reserving it, unless the claim sends `reserve: true`. Reserve one ahead with `task new <repo> <title> --for me` and find yours with `task ls --for me`. A reserved task is claimed only by its human or that human's interactive agents, so workers leave it alone (`409 reserved`). `propose` returning an existing task (for example one intake already made from the ticket) does not reserve it; `POST /v1/tasks/:id/reserve` reserves an open, unclaimed one, and a claim with `reserve: true` reserves it only if the claim is granted, as the node's [ticket-branch link](#sharing-a-session) does.

With `runner.hub`, `run` is a worker: it starts a hub task only once [`claim-next`](hub-api.md#routes) grants it to this machine (the token needs `tasks:claim` and `tasks:read`), and the claim is kept in `<workspaceRoot>/node.db`. A pass acts only on tickets this machine holds a claim for, and reads the hub task of every in-progress ticket first (`GET /v1/tasks/:id`): one whose attempt the hub no longer counts as this machine's is stopped before it looks for, opens or syncs a PR, unless its lease only lapsed (orphaned, not yet requeued) while its session still runs (a window, a start or a hand-off), which a renew there and then keeps; a dead session's orphan is not renewed, so its PR report or proof of exit follows, or it lapses. Once the PR is reported the claim ends and the session is stopped; the hub's gate owns the PR from there, and a feedback round is a new claim (taken by another machine, the reporting one's ended claim is dropped as lost, with no proof of exit). A report the hub took whose answer was lost (or not recorded before tender stopped) is found by the next pass or renew: the task is `in_review` on this attempt, so the claim ends and the session is stopped the same way. A task another machine holds is never granted; a grant that fails to start is given back (see [How it works](lifecycle.md)), and a `claim-next` whose answer was lost (no answer, or a 5xx or a proxy's error page) is sent again with the same idempotency key and body on the next pull, so the hub replays its grants; a 401, 404 or 429 keeps it to send again, and any other answer drops it. A replayed grant is renewed at once (a lapsed lease too, until the hub requeues it), and one the hub has since requeued or canceled is given back with proof of exit, so it is claimable at once. At its first renew tick, before the first pass, the worker sends [`startup`](hub-api.md#routes) with every claim `node.db` holds (retried by each tick and pull until the hub answers, one call at a time, and no pull is sent before it lands), and the hub frees its other claims at once, so a grant lost across a restart, or a session that died with it, waits for no lease. So never run two workers on one token: each one's `startup` frees the other's claims (claims taken under another token of the identity keep their deadline). A start opens the session's window only right after the hub confirms that its attempt still holds the task (`GET /v1/tasks/:id?attempt_id=&fence=`, `holds` and `launch_ok`: that attempt and fence hold the task with at least 60 seconds of its lease left; a lease with less, or one that lapsed or was orphaned while its deadline here is not near, is renewed and checked once more, and an answer that took 60 seconds (by the monotonic or the wall clock, so a suspend counts) is not trusted and the claim is released), with no other hub call of the node in between: a claim the hub no longer counts then (canceled meanwhile, or lost while a slow fetch or clone ran) starts nothing, stops as below, and removes a clone made for that start. Before each pass and every 60 seconds the worker renews each claim whose window lives, that is handed off, or whose session is still starting; a session whose window is gone is left to expire. The renew runs on a timer of its own, apart from the tick's upkeep (App token and agent login refreshes, give-backs, stops), and only the node's fenced hub writes queue with it: a slow refresh, or a pass's hub reads (comments, notes, answers, the in-progress check), never holds a renew up. Once the window opens the worker reports `working` (sent again by each renew whose answer still says `claimed`, so also after a restart, and not while the task waits for its owner's answer), which ends the 3.5-minute start lease a claim begins with; a claim never started within it is requeued by the hub. Every grant of a `claim-next` batch is renewed by the tick from the answer until it is started or given back, and a give-back that got no answer is sent again by the tick and the next pull. A repo whose forge lookup fails (cached 5 minutes when it succeeds, 1 minute when it fails; each lookup waits at most 20 seconds) is left out of the pull, so a forge outage claims nothing to give back. A session whose claim went unrenewed, because the hub is unreachable or the token is refused, is stopped before the hub may requeue it: each renew and `working` answer says when (`requeue_ms`: the lapse of a start lease, 2 leases past the lease once `working`), measured from when the call was sent and kept in `node.db` across restarts and on the monotonic clock while it runs (taken when the call was sent, or from `node.db` at the first tick after a restart) (due once either clock says so, so a wall clock stepped back or a suspend never extends it), and a timer stops the session 10 seconds before then (`STOP_MS`), whatever the tick is doing, empties its `<ID>.ghtoken` and deletes its `<ID>.hubtoken`, so it never runs beside the hub's next holder; its proof of exit waits its turn behind the node's other hub writes, so it never races the claim's PR report or start, and is sent even when a renew answered meanwhile, if the timer found the session's window and stopped it; a claim with no window (a hand-off, a start) is kept when that renew lands, and a window a start or resume is opening is left to its own turn, unless tmux failed to list its windows. A start or resume opens no window once its stop deadline here is near (it renews once and checks again), and its `working` report after the window opens waits no later than that deadline (1 second at least), so the stop's turn is never held past it. The timer is armed by a lease answer or a renew, never when a worker is built, so `open` arms none and `resume` only the claim it resumes, and a restarted worker first renews (before its startup call): the hub's answer keeps a claim the hub has not requeued (an orphaned one is revived), and one it cannot reach is stopped once its kept deadline is near, or at its first failed renew with none kept. The tick renews every claim and pending grant in one [`POST /v1/renew`](hub-api.md#routes), one write toward the rate limit; each claim's answer is handled alone, so one refused claim stops only its session, while a failed or timed-out request counts as a failed renew for every claim in it. Claims already due go in a second request of their own, sent at the same time and aborted after 5 seconds, so a slow hub never renews a claim after its session was stopped; the other claims wait the full 30-second call. Proof of exit for a stopped one also waits at most 5 seconds. A replayed batch of grants is renewed in one request too. The token file is read on every hub call. A pass that finds the window gone reports proof of exit (`exited`), which requeues the task at once, then posts the usual ended notice. An in-progress ticket that is not parked and whose hub task waits for a node (requeued after a dead session or a dead node, or reopened by hand) starts again like a ready one, on whichever worker claims it first, in a fresh or existing clone with the restart note. A task is requeued up to 3 times for infra ends (a dead session, a lost lease, a start never made), once for an agent fault (a `failed` report, a stalled session) and 5 times for a provider end (a usage or rate limit, a network failure), and a session stopped by a model the provider refused is blocked at once (see [the hub API](hub-api.md)); past that it is blocked (`cause: "retries_exhausted"`) and alerts the owner, and only `task reopen <T-12>` resets the counts; closing the ticket and moving it back to ready gives it one more claim, whose requeue blocks it again; a PR is reported as `in_review`, with the session's `.tender/run/merge.json`, before the ticket moves to In Review. A worker never merges or closes a ticket: the hub's [gate](hub-api.md#routes) merges the PR, closes the ticket and sets `done`, so the hub host needs `gh` and the tracker credentials; the gate also reads PR feedback and opens rounds. When the hub refuses a renew or report (`fence_stale`, `forbidden`, `not_found`: the lease expired and the task went to someone else, or it was canceled; a refused report, release or token first renews the claim and is sent once more), the session is stopped (clone and files kept), then, once tmux listed its windows, proof of exit is sent so a task still on that attempt is requeued at once (a canceled one records it as the stop's ack, `task.stopped`), and no tracker write of that attempt goes out. So `task cancel` stops a working session within one renew (60 seconds). Hub calls from the pass and the renew timer run one at a time, so a renew never races a report. To route tickets to a worker, scope its token: `agent new --labels gpu` makes it claim only tasks labeled `gpu`. The ticket's id stays the session key and branch (`agent/<ID>`). Each session of a remote hub gets a [session token](hub-api.md#session-tokens) for its own claim in `<ID>.hubtoken`, so its `tender task`, `msg`, `asks`, `ask` and `artifact` reach the hub directly ([sandbox](sandbox.md#hub-session-token)); a local hub's sessions use the run files. Workers use the hub's tracker account (the same `gh` login, `LINEAR_API_KEY`): a start assigns the ticket to that account, and the hub reads any other assignee as `taken`, which blocks the task and stops the session. Switching a host to node mode does not adopt its running sessions: drain them first (let them reach review or stop them), since a session started without a claim is never renewed.

`node` runs this machine's node until stopped, one per `workspaceRoot` (it holds `.node.lock`). It follows the feed from the cursor in `<workspaceRoot>/node.db`, else from the token's read position, prints each event as one JSON line, and delivers the messages it carries (see below). Only after an event is delivered does it save the cursor and ack it, so a restart resumes where it stopped and an event that could not be delivered is retried, not skipped. A refused connection, a 5xx, a 408/429, or a hub silent for 35 seconds is retried with backoff from 1 second doubling to 60; any other refusal, such as a bad token or an unknown cursor, prints `hub: <code>: <message>` and exits 1. On start and every minute it also sends the hub the changed paths of each live registered session that is not [private](#sharing-a-session) and each held worker clone ([`POST /v1/scopes/observed`](hub-api.md#routes), the token needs `scopes:observe`), so a claim elsewhere does not take an area you are editing: uncommitted and untracked files (`git status`) and, for a session, commits on its branch since `origin/HEAD`. Both are read without tracker or agent credentials or `secrets` names in git's env: a session's checkout with plain git (hooks and fsmonitor off), as are its branch and origin when the node links it to a task; a worker clone, whose `.git` the session controls, under the `tender-check` nono profile on `nono` lanes, as cleanup reads it, and on every lane with lazy fetch and every git transport off (`GIT_NO_LAZY_FETCH=1`, an empty `GIT_ALLOW_PROTOCOL`). Over 100 paths a session reports its top-level directories, then the whole repo. Each session's report names it and its bound or linked task (a clone's, its task and attempt), so the hub can tell it about [overlaps](hub-api.md#overlap-notices) with other tasks; a session whose task or checkout changed while it was read is sent with neither, its paths still counting against claims. A failed read skips that session and is logged; a failed send is logged and retried a minute later. With them it sends the [presence](hub-api.md#routes) of the live registered sessions that are not private (`POST /v1/presence`, the token needs `presence:write`): `working` mid-turn, else `idle`. When it reads a session's branch it also reads its `origin` again: one now naming another repo on the code host replaces the session's repo, and a repo the origin still names is sent `verified`, which other owners need to see the session's repo and branch. Every minute it also keeps each session's claim and links its branch, as [Sharing a session](#sharing-a-session) describes.

`hook claude`, `hook codex` and `hook antigravity` are the session hooks of this machine's node, run by Claude Code, Codex or Antigravity (`agy`) with the hook's JSON on stdin; they read and write `<workspaceRoot>/node.db` directly, so the node need not be running. Every hook call registers the session (its id from `session_id`, or `conversationId`, and its event from `hook_event_name`, or `hookEventName`): its CLI, session id, native address (Claude and Antigravity: none; Codex: the session id), cwd, repo (`owner/name` from the `origin` remote of its cwd, none when that remote is not a network URL or scp-style address on the code host or one of [`dev.sshAliases`](#dev), so a same-named repo elsewhere or a scheme-less `github.com/acme/web`, which git reads as a local path, is no repo), its last-read branch forgotten when its cwd or repo changes, permission mode, and the CLI's process (the first non-shell ancestor of the hook, with its start time, from `/proc`, or from `ps` where there is none, such as macOS). `SessionEnd` removes it (a session that holds a claim is marked dead instead, so the node releases the claim), and `node`, on start and every minute, marks dead a session whose process is gone without one. On `Stop` and `UserPromptSubmit` the hook takes the session's pending inbox messages, oldest first and up to 10,000 characters (always at least one), and prints them as `additionalContext` (Codex `Stop`: as `{"decision":"block","reason":…}`, its continuation prompt; Antigravity `Stop`: as `{"decision":"continue","reason":…}`, which `agy` injects as a system message and runs on), so each is handed over once; nothing pending prints nothing. A failure prints `tender hook: <message>` and exits 1, which neither Claude Code nor Codex treats as blocking; `agy` logs a hook's non-zero exit (`session start hook "jsonhook__<name>_SessionStart_0_0" failed: … exit status 1`), ignores what it printed (seen with non-JSON output) and runs on, its other named hooks included; a timeout was seen to be ignored too, whether it is logged was not checked. Antigravity has no `SessionEnd` or `UserPromptSubmit` hook, so tender installs `SessionStart` and `Stop`: a session registers when it starts, again at each turn's end (`agy` fires no `SessionStart` on `--resume`), pulls its inbox at each turn's end, is marked dead by `node` once its `agy` process is gone, and its presence stays `idle`. Checked with `agy` 1.5.32 (Dec 2026): `~/.gemini/config/hooks.json` holds named hooks, each mapping events to a flat list of handlers; `SessionStart` fires once in `-p` and `-i` but not on `--resume`; `Stop` fires at the end of every turn and nothing fires at exit; the payload is camelCase (`conversationId`, `hookEventName`, `cwd`, `workspacePaths`, `transcriptPath`, …); `timeout` is in seconds; `agy` parses the hook's stdout strictly, and takes empty output as nothing to do; while one named hook's `Stop` answers `continue`, a later named hook's `Stop` does not run (one order tried), so a continuing hook ahead of `tender` skips its registration and inbox pull for that turn, and tender's own `continue` skips the hooks after it; a command the agent runs is a direct child of the `agy` process its hooks registered, in `-p` and `-i` alike (Linux), which is the lookup `tender task claim`, `tender msg` and `tender private` use to find the session. Not checked: whether `agy` fires `SessionStart` or `Stop` for a nested conversation, which would register as a session of its own on the same process (the hook keys on `conversationId`, not `rootConversationId`). `Stop` ignores `terminationReason`, `error` and `fullyIdle`, so a turn the user interrupted or that ended in an error still takes a pending message. After `agy --resume` the session is unregistered until its first turn ends, so a claim made in that turn is not bound to it and no message is queued for it; a session registered with no readable process (`/proc` and `ps` both failing) is never marked dead, as `agy` has no `SessionEnd`. `--print` prints what to install, with this bun, `tender.ts` and `--config` as absolute paths (the binary's own path when compiled): for Claude Code a `hooks` object for your `settings.json` (`SessionStart`, `SessionEnd`, `UserPromptSubmit`, `Stop`); for Codex the command for the same four events; for Antigravity a `tender` named hook with `SessionStart` and `Stop`, each with a 10-second `timeout`. `hook install claude` merges that object into `$CLAUDE_CONFIG_DIR/settings.json` (default `~/.claude/settings.json`), adding the hook to each event that lacks this exact command in a group without a `matcher`, replacing a group of only tender's node hooks from another binary or config path, and leaving every other setting and hook as is; `hook install codex` merges the same object, the same way, into `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`), which Codex reads alongside any hooks in its `config.toml`, so that file is never edited (Codex warns at startup when one layer has hooks in both; move yours to `hooks.json` to silence it); `hook install antigravity` sets the `tender` named hook in `~/.gemini/config/hooks.json`, replacing an older one whose every handler runs a tender node hook and leaving your other named hooks as is. All three are idempotent (`ok` when nothing changed, `write` otherwise), create a missing file, and replace the file (a symlink's target) atomically with its mode kept. They refuse (`skip <file>: <reason>`, exit 1) a file that is not a JSON object or, for Claude Code and Codex, whose `hooks` or an event in it has the wrong shape, or, for Antigravity, whose `tender` key holds anything but tender's own node hook. Codex runs a new or changed hook only once you trust it: after each install that writes, open `/hooks` in Codex and trust tender's four hooks. Sandboxed (`nono`) sessions cannot reach `node.db`, so the node hooks are for your own sessions, not tender's worker sessions, which keep their `.tender/run/inbox` hook.

Delivery to a session. The feed's messages are [task messages](hub-api.md#task-messages) (`task.message`, with the `from`, `trust` and `kind` the hub set), tracker comments (`task.tracker_comment`, trust `owner` → `owner`, `allowlisted` → `allowlisted-human`, else `external`, kind `tracker`), the gate's refusals (`task.bounced`, from `gate`, trust `external`, kind `gate`, body `not merged: <reason> (<PR>)`) and [overlap notices](hub-api.md#overlap-notices) (`task.overlap`, from the identities that reported the other side, trust `local-agent` for your own, else `cloud-agent`, kind `overlap`, body `<other task> (<its humans>) overlaps your changes on <n> files: <dirs>`, or `in <dirs>` when only directories meet), which go only to the shared session or worker ticket they name; each goes to every live registered session that holds that task (`sessions.task`: the task last claimed by a `tender task claim` run inside that session, or linked from its branch (see [Sharing a session](#sharing-a-session)), matched by the session's CLI process as the hooks record it), and a task message also to each one holding a task in its `to` (a finding's dependent tasks). A task message or gate refusal for a task this machine's worker holds (or, for a message, one in its `to`) is also queued in `node.db` (`ticket_inbox`) for that ticket's session, which gets it in its next prompt through `.tender/run/message.md` (see [Lifecycle](lifecycle.md)), with no hold. In review there is no session: it waits at the hub and comes with the next feedback round's grant to whichever runner claims it, which then skips the feed events up to that grant's `through`. Each waits there once per hub event: a runner that claims the round again skips the events still pending for the ticket and queues again those a session already took. Known gap: a message posted after the grant whose feed event this node handles before the claim is recorded is not queued for that round; a later round's backlog delivers it. The session sees `<hub-message from="…" trust="…" task="T-12" kind="…">…</hub-message>`; `&`, `<`, `>` and `"` in the fields, and `&`, `<` and `>` in the body, are escaped, so no text can close or rewrite the tag. The hooks mark a session busy on `UserPromptSubmit` and idle on `Stop` and `SessionStart`. Policy (the first two items apply to a CLI with a native hop, Codex):
- `kind` `status` or `system` from the owner, or any message for the session's own task, goes now: natively into a busy turn, or as a wake of an idle session.
- Anything else goes natively only to an idle session; a busy one gets it through its inbox at the turn boundary (the `Stop` hook pull).
- A `cloud-agent` message to a session in `bypassPermissions` mode, or one whose mode no hook has reported, is not delivered: it is held on the hub as an [ask](hub-api.md#asks-and-holds) of kind `hold` for the token's owner, listed by `tender asks` and delivered only once that owner runs `tender asks release <id>` (to a session no longer registered, it is logged and dropped). A hub that refuses the hold (a token without `asks:write`) leaves it in `node.db` (`held`), where `tender asks` and `tender inbox` do not list it.
- A native hop that fails is logged and the message goes to the inbox, so the hook pull always gets it.
- A Claude session has no native hop: every message it is not held from waits in its inbox for the next `UserPromptSubmit` or `Stop` pull. A `Stop` pull continues the turn, so a busy session gets it at the turn boundary; an idle Claude session is not woken.

### Sharing a session

A developer's session (registered by the node hooks) shares by one rule: `tender share` or `tender private` run inside it, else the repo's entry in this machine's `dev.share`, else the repo's `.tender/config.yaml` `share` as checked out in the session's working tree (unset or no file: `ticket-branch`; unreadable or invalid: `explicit`).

- `ticket-branch`: when the session's branch names a ticket (`gh-<n>` or `<n>-<slug>` for GitHub issue `<n>` in the session's repo; `<key>-<n>`, any case, in the branch or after a `/`, for a Linear, Jira, Plane or ClickUp key; `T-<n>` names hub task `T-<n>` itself, with no tracker; see `branchTicket` in `src/trackers/index.ts`; a key is tried as every registered tracker whose id shape takes it, on the hub in the order of its `sources` (then any other registered tracker), and a host resolves only the trackers its own config loads, so the hub's decides what a proposed `ticket` names), the node proposes that ticket's task for your human (`POST /v1/tasks/propose` with `ticket`, `for: "me"`, the title the branch name and `paths` the session's changed paths), once per branch it sees, and then: a new task is claimed and bound to the session; a new task that is a [possible duplicate](hub-api.md#routes) is not claimed, and the session gets one inbox notice naming the lookalike tasks and their owners; an existing `open`, unclaimed task is claimed and reserved for you in one step (`POST /v1/tasks/:id/claim` with `reserve: true`; a refused claim reserves nothing), unless it is paused; an existing requeued (`orphaned`) task is claimed too, and reserved for you when the node's token is interactive (a human's token claims it unreserved); a task held by anyone else, reserved for another owner, or in any other state is only linked: the session is bound to it for its messages but holds no claim, and the task gets one `status` message saying so (mentioning its holder, if any). A ticket the hub has no task or tracker source for (`404 ticket_unknown`) links nothing and is logged once.
- `explicit`: the session reports presence (with its repo and branch) and changed paths but takes no task by itself; claim one with `tender task claim`.
- `private` (only `tender private`): the session reports nothing (no presence, no changed paths) and holds no task.

A claim bound to a session (by the link, or by `tender task claim` run inside it) is renewed every minute while the session lives, so it outlasts the 5-minute lease; the node renews all its sessions' claims in one request. It is released (`POST /v1/tasks/:id/release`; the task keeps its reservation) when the session ends or its process is gone, when it goes private, or, for a linked claim, when its branch stops naming that ticket (a detached HEAD, as in a rebase, changes nothing). A renew or release the hub refuses with `fence_stale`, `forbidden` or `not_found` (the lease ran out, or the task was canceled or taken) only unbinds the session and forgets its branch, so the next minute links it again: a lease that ran out while the laptop slept leaves the task `open` and still reserved for you (the node claims with `session: true`, and the hub reopens a lapsed session claim rather than orphaning it; a worker's lapses as before), and the session claims it again; a closed task is not linked again. Any other failure is retried a minute later, and the link's requests reuse their idempotency keys until the answer is recorded, so a lost answer is replayed, not repeated. A `tender task claim` run inside a session releases the claim that session held before; a claimed task that the session's branch's ticket names is released, as a linked one is, when the branch leaves that ticket. A session's own task relinked after its claim ended (in review) gets no notice. Coming back to a ticket's branch links it again. The node's presence report carries each session's bound or linked task. The link-only notice is skipped when another session on this machine holds the task. `tender private` and `tender share` act on the session they run in, found by its CLI process as `task claim` finds it, and refuse outside a registered session.

When a shared session's changed paths meet another session's on another task, or a worker's task's area or clone, or the declared area of a worker's or another session's claim, that session gets one `overlap` notice per other task (the task, its humans, the shared file count and top 3 directories), again only when a new top-level directory joins it; it never blocks. The other side is told too; a worker hears only that a session overlaps. A session without a task gets its own, and binding it to a task later tells neither side again. A private session gets none. Another human's notice is held in a bypass session as their agents' messages are. `tender status` lists the current ones.

A PR the developer opens (`gh pr create`, not a draft) from the branch of a session holding the task moves that claim to review with no tender command: the hub [links it](hub-api.md#pr-linking), and with the repo's `autoMerge` on, the gate squash-merges it, deletes the developer's branch and closes the ticket. A PR whose branch only names the ticket is linked to the task as a ref.

Native hop, unverified against a live CLI: Codex gets `codex queue --thread <session id> --message <text>`, with `--resume` for an idle session. Claude has none: Claude Code's messaging socket accepts messages only from the session's own process tree, which the node is outside. Antigravity has no native address either, so its messages wait for its `Stop` hook. Checked live (`agy` 1.5.32, Dec 2026, one `-p` run): a `Stop` hook answering `{"decision":"continue"}` with no `reason` got 10 empty turns, then an 11th `Stop` whose `continue` was ignored. tender answers `continue` only with a `reason`; not checked: whether that counts toward the same limit, and whether the count starts again at the next prompt. If it counts, a batch taken by a `Stop` past the limit is lost, as the hook has already removed it from the inbox.
