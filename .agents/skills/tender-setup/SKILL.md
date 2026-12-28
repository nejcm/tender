---
name: tender-setup
description: Set up a repo for tender. Checks that CI gates its PRs, writes .tender/config.yaml and type overrides, validates them with tender check, offers create-verification when installed, and prints the tender.json repos entry. Use when the user asks to set up, onboard or configure a repo for tender.
---

# tender setup

Work in the root of the repo being set up. Write only under `.tender/`; the `create-verification` hand-off in step 6 writes its own files. Never edit `tender.json`, `.env` or anything outside this repo. Ask the user for the path to their tender clone, the directory that holds `tender.ts`, and to their `tender.json`. They are called `<tender>` and `<tender.json>` below. `tender` is `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null <tender>/tender.ts`; keep the flags: without them bun loads the `bunfig.toml`, `.env` and `tsconfig.json` of the directory you are in, and a repo's can run its code on this machine.

tender reads `.tender/` only from `origin/<base branch>`, so nothing takes effect until it is committed and pushed there. The keys and their validation live in tender's `src/config/repo-config.ts`; `docs/config.md` documents them under "Repo config".

## 1. Check CI

tender runs no tests itself: CI gates every merge, and a medium or large change auto-merges only with at least one CI status check on the PR. Find what runs on pull requests (`.github/workflows/*.yml` with a `pull_request` trigger, or the repo's other CI config) and tell the user which checks gate a PR. If none does, say that medium and large changes will never auto-merge until CI reports a check.

## 2. Ask the user

- **Agent:** `claude` (the default), `codex` or `antigravity` (Google's `agy`, on a Gemini API key or the runner's Antigravity login), optionally with a model and effort: `agent: { name: claude, model: sonnet, effort: high }`. Quote a model with brackets: `model: "opus[1m]"`. Effort is `low`, `medium`, `high`, `xhigh` or `max` for Claude, `minimal`, `low`, `medium`, `high` or `xhigh` for Codex, `low`, `medium`, `high` or `xhigh` for Antigravity. Antigravity is newer: of its provider errors tender detects only a lost connection, so a refused API key, a login revoked mid-session or a used-up quota holds a runner slot until a person looks. Runner credentials are configured in `runner.auth` in `<tender.json>`. See tender's `docs/auth.md`.
- **Tracker:** offer **no tracker: hub tasks only** as the default, where work is added with `tender task new <owner/repo> <title>` and `tender runner run` works it on a local hub; or GitHub issues, which go to their own repo; or a Linear project: its name and optionally its team key (for example `ENG`); or a Plane project on a self-hosted Plane, whose work items name their repo with a `repo: owner/name` line or a `repo:owner/name` label (its source goes in `tender.json`, see tender's `docs/trackers/plane.md`); or a ClickUp Space, whose tasks name their repo the same way (see `docs/trackers/clickup.md`).
- **Auto-merge:** suggest `shadow`, which posts what it would merge and never merges, or `off`. Use `intelligent` or `all` only if the user asks for it. The host's `autoMerge` for this repo in `tender.json` (default `off`) is a ceiling, and the lower of the two applies (`off < shadow < intelligent < all`).

## 3. Find type overrides

Without `types`, tender uses the host profile's types (`defaults.profile` in `<tender.json>`, else tender's own `<tender>/profile/` with `planned`, `bug`, `docs` and `default`). Read the profile's `types.yaml` and propose an override, under the same name, only where the repo gives evidence for one:

- **Labels:** `gh label list` shows the repo marks bugs or docs with a label the profile type does not match (`bug`, `documentation`): replace that type with `match.labels` holding the repo's label and the profile's own.
- **Ports and services:** the app serves something a session has to start to check its work (a dev server, an API), or needs a database it brings up with a Compose file: give `default` and `bug` `needs: { ports: <n> }`, and `compose: <file>` when there is one, so the session gets `TENDER_PORT_0…` and tender starts the services. Add every repo path the Compose file mounts, builds or reads (`build` contexts, bind mounts, `env_file`, `configs`, `secrets`) to `criticalPaths`: the services start only when a critical path covers each one, and none may be a symlink or outside the repo. Under nono, keep types needing ports on `claude` or `codex` and exclude `agy` from the repo's `agentClis`, overriding inherited values if needed. With a matching origin, `check --config` flags this conflict. `runner doctor` probes isolated and ordinary profiles separately.
- **Agent:** the user wants one type on another agent or effort.

Show each to the user and write only those they keep.

## 4. Write `.tender/config.yaml`

Write only the keys that differ from the defaults. An unknown key fails the check. Write the `tracker:` block only for a Linear project; with no tracker, GitHub issues, Plane or ClickUp leave it out.

```yaml
agent: claude
autoMerge: shadow
tracker:
  linear:
    project: Web app   # Linear project name; matched case-insensitively
    team: ENG          # optional; a team key, [A-Z0-9]+
```

Add these keys only if the user asks for them:

- `criticalPaths`: up to 100 globs of at most 256 characters each and 4096 together (the same limits hold for `testPaths` and for all `trust` rules together), added to the built-in critical paths and the host's `criticalPaths`. A critical path is never auto-merged, in any mode.
- `testPaths`: globs added to the built-in test paths. Under `intelligent`, a PR that deletes, renames or removes lines from an existing test file is not merged.
- `trust`: a list of `{ paths: [glob, …], autoMerge: <mode> }`. The first rule that matches a file decides its mode, and the host ceiling still caps it.
- `escapeHatches`: up to 20 regexes of at most 200 characters each, for added lines that block a merge.
- `intake`: rules that file tickets from errors, database advisors and the like. Leave them out here; once the repo is set up, the `tender-maintain` skill suggests the ones it qualifies for.

tender's prompt header and closing protocol are fixed (the header's no-attribution rule follows the host's `attribution` option); the type's instruction file goes between them. The type overrides from step 3 go under `types`: a repo adds a type or replaces the profile's type of the same name, whole, so copy its `instructions`, `match` and `mirrorPhases` (the shipped `planned` sets it; without it the runner does not send the session's phases file to the hub for sub-tickets); `instructions` names a `.md` file in the host's profile, never one in the repo, and the type's `agent` replaces the repo's whole `agent`, model and effort included. If an instruction file names a skill, the session's agent must have it: committed in the repo (`.claude/skills/` for Claude, `.agents/skills/` for Codex) or installed for the user. Use block style, since a comma ends plain text inside `{ … }`:

```yaml
types:
  - name: bug
    match:
      labels: ["type:bug"]
    instructions: instructions/bug.md
    agent: { name: codex, effort: xhigh }
  - name: docs
    match:
      labels: ["documentation"]
    instructions: instructions/docs.md
    agent: { name: antigravity, effort: high }
  - name: default
    instructions: instructions/default.md
    needs: { ports: 1 }
```

The placeholders are `{{id}} {{title}} {{body}} {{url}} {{branch}} {{base}} {{verify}} {{repo}} {{owner}}`.

## 5. Validate

Run `tender check . --config <tender.json>` from the root of the repo being set up, so `types` are checked against the host's profile. tender installs no `tender` command. With an `origin` on an SSH host alias (`git@github-work:owner/name`), the check finds this repo's entry only when `<tender.json>` lists the alias in `dev.sshAliases`; tell the user to add it there, never edit it yourself.

The check prints the settings with defaults filled in, or lists every problem and exits non-zero. Fix the problems and run it again until it passes. The check does not apply the host ceiling or the host's `criticalPaths`.

## 6. Hand off

If the repo has no verification skill (`.agents/skills/verify-*/` or `.claude/skills/*verif*/`) and a surface to drive (a web app, an API, a CLI), say that sessions would use one. If the `create-verification` skill is available to you (in your skills list, or under `~/.claude/skills/`, `~/.agents/skills/` or this repo's `.agents/skills/`), offer to hand off to it; it is optional, and tender works without it.

Get `owner/name` from `git remote get-url origin`, and print the entry for the user to add to `repos` in `tender.json`:

- `"owner/name"`, which takes the host's `defaults`; or
- `{ "name": "owner/name", "autoMerge": "<mode>" }`, with the mode chosen in step 2, to set this repo's ceiling to that mode.

Sessions reach GitHub and their providers, plus, read-only, the main package registries and a curated set of docs and code hosts (`network: "curated"`, the default), none of which lets an attacker read back what a session sends. If its sessions need other docs sites or sources, add the hosts to the entry, such as `"network": ["docs.example.com"]`; a Go repo needs `["proxy.golang.org", "sum.golang.org"]`, which fetch an unknown module from the host its path names, so an attacker's server sees the path: say so. Listed hosts, like the curated ones, take only `GET` and `HEAD` over `https://` (plain `http://` is not checked, so list only HTTPS hosts), and a host the sessions must write to comes through the entry's `secrets` or an MCP server's `domains`. `"network": "open"` reaches any host but a short deny list, so a prompt-injected session could send the repo's code anywhere: only offer it for a public repo whose tickets come from trusted reporters, and say so. `"closed"` drops the curated hosts. Only the nono sandbox enforces `network`: with `"sandbox": "none"` the session reaches any host the runner's user can, and can read that user's files, tender's hub store and tokens included (`docs/sandbox.md`, "Without a sandbox").

If the repo's sessions need an MCP server or a tool's API key, define the server once in the host's top-level `mcpServers` and add `"mcp": ["<name>"]` to the entry, and each key as `"secrets": { "<ENV_VAR>": { "file": "~/…", "url": "https://<api host>" } }` (a mode 600 file outside the repo and any path a session reads; under nono the session sees only a phantom, under `sandbox: "none"` the real key, and any `sandbox: "none"` session on the host can read the file). Never put a key itself in `tender.json` or a server's `env`; reference it there as `"${<ENV_VAR>}"`. See `docs/config.md` (`mcpServers`).

Under nono, tender gives sessions per-ticket config and available credentials for `claude` and `codex`. A Claude session's Bash tool restores its phantom from `NONO_PROXY_TOKEN` when present. Other CLIs control their own shell environments. Listing them in `agentClis` adds no permissions or login. Check that the runner's own `PATH` includes the dispatcher and the CLI it runs, outside session-writable dirs, and that the first `codex` on it is current: an older one lacks newer models even on the same login. A sandboxed session's prompt tells it to run a helper `codex` with `-s danger-full-access`, as Codex's own sandbox cannot start inside nono; tender does not enforce it. With `sandbox: "none"`, tender ignores `agentClis`. Before adding `cursor-agent`, `opencode` or `agy` to `agentClis`, explain which login the entire session can read. `cursor-agent` and `opencode` grant the user's writable login dirs. With Antigravity's `api-key` source, listing `agy` grants writable `~/.gemini`, including hooks that can run outside nono. With `runner.auth.antigravity: "login"`, it grants no `~/.gemini`. A helper runs on a per-session copy of tender's refresh token when healthy. A primary Antigravity session keeps its own single copy. Check `tender runner doctor` for each repo's helper login and ensure the runner's absolute `PATH` includes a trusted `agy` at launch. Keep `:` out of `workspaceRoot` and keep shared grants outside `~/.gemini` and every repo's session tree on `login`. Listing `agy` isolates the session network, so its task types cannot take `needs.ports`. For a repo with untrusted reporters, leaving `agentClis` out is not enough when the host's `defaults` set it, since an entry without the key takes the `defaults` list: add `"agentClis": []` to the entry.

Sessions commit as the host's git identity (`commitAuthor: "host"`, the default). `"commitAuthor": "agent"` on the entry makes tender's agent identity, `tender@tender.invalid`, the author instead; if the repo has a ruleset that restricts author emails or a CLA check, which reject that address, keep it on `host`, and set `"commitAuthor": "host"` on the entry when the host's `defaults` select `agent`. Orthogonal to `commitAuthor`, `"attribution": false` (the default) appends the no-attribution rule to the prompt header, passes `attribution: { commit: "", pr: "" }` to Claude Code, omits `Opened by tender` from PR footers, and uses a neutral `From <ID> (<url>)` line on filed findings; set `"attribution": true` in `defaults` or on the entry to write tender's footers and omit the no-attribution rule and Claude setting. `"maxFindings"` in `defaults` or on the entry, on the hub's host, is the most tickets filed from one ticket's findings (0-20, default 5); `0` lists them in one comment on the ticket instead. The `tender` PR label is always added as a triage filter.

Ask whether the user wants to allowlist any skills for `skill:<name>` ticket labels on this repo: add `"skills": ["<name>", …]` to the entry (or to `defaults` in `tender.json`; default `[]`). It is host-only (never in `.tender/config.yaml`), so a PR cannot widen the allowlist, and `tender runner doctor` does not check that listed skills exist.

With no tracker, `tender.json` needs nothing more: a hub's `sources` default to none, and a runner of a remote hub has no `hub` section to add them to.

If the user has or plans more than one machine on the same tracker, point them at "Scaling out" in `<tender>/docs/deploying.md`: all of them must share one hub, or each starts the same tickets.

Then tell the user to commit `.tender/` (and `.agents/skills/verify-*/`, if written) and push it to the base branch, through a PR if the branch is protected. tender never auto-merges changes to `.tender/**`.
