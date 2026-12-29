# Setup

Install, configure and run `tender`. Agent logins are in [auth.md](auth.md); how sessions are isolated is in [sandbox.md](sandbox.md).

## Quick start

```bash
bun install                   # @opentui/core for the watch dashboard, typescript and bun-types for typecheck
scripts/setup.sh owner/repo   # config dirs, .env, tender.json for these repos (no tracker; --github for issues and their labels), nono if a repo needs it, login check, `tender runner doctor`
scripts/run.sh                # preflight (tender runner doctor, stops on errors), then poll in the foreground
```

To set up each repo, run the `tender-setup` skill in it. The skill writes `.tender/config.yaml` and any type overrides, runs `bun tender.ts check`, prints the `tender.json` `repos` entry for you to add, and, if the repo has no verification skill and `create-verification` is installed, offers to hand off to it. Later, the `tender-maintain` skill proposes fixes for what the [contract check](intake.md#contract) reports, and intake rules the repo now qualifies for. Both live in this repo's `.agents/skills/` (Codex) with `.claude/skills/` symlinks (Claude Code), so a session in the tender clone has them. To use them in another repo, run there `npx skills add nejcm/tender --skill tender-setup tender-maintain` (add `tender-hub` in repos whose sessions work through a hub) ([skills.sh](https://skills.sh)).

The same are available as `bun run setup owner/repo`, `bun run start`, `bun run service`, `bun run status`, `bun run watch`, `bun run test` and `bun run typecheck` (`tsc --noEmit`). Run `bun install` before the first `scripts/run.sh service|intake-service|prs-service` and after each upgrade: the installers import oncue, which Bun does not fetch into an existing `node_modules`. Without it, `watch` also falls back to plain output and `typecheck` fails. Check `repos` and `sources` in `tender.json` before running, and add a [`.tender/config.yaml`](config.md#repo-config) to each repo (optional; `bun tender.ts check <repo>` validates it). `scripts/run.sh` first runs `tender runner doctor` and stops if it fails; `scripts/run.sh service` installs and starts the poller as a user service, `scripts/run.sh intake-service` the [intake](intake.md) timer and `scripts/run.sh prs-service` the [PR sweep](prs.md) timer. `run` holds a kernel lock on `<workspaceRoot>/.lock` while it lives, so a second one on the same workspace exits with an error (`doctor`, `status`, `watch` and `tail` take no lock). The agent logins below are interactive; `scripts/setup.sh` checks the selected [auth source](auth.md) of each installed agent and prints a TODO for one that is missing or broken (none on a hub-only host).

## 1. Requirements

Linux, or macOS without the sandbox (see below). On `PATH`: [`bun`](https://bun.sh) (CI runs 1.4.4; before 1.3.14 its SQLite is [refused](config.md#cli) on Linux), `git` 2.49 or later (`clone --revision`; Debian 13 and Ubuntu 24.04 ship an older one), [`gh`](https://cli.github.com) 2.94.0 or later (Ubuntu 26.04 ships an older one; logged in: `gh auth status`; listing reads issue types and blockers, which need GitHub.com or GHES 3.19+), `tmux`, `timeout` (GNU coreutils or uutils; bounds every command `tender` runs), a systemd user manager (`systemd-run --user`, `systemctl --user`; each session runs in its own scope; without one, as in most containers, sessions run without scopes, see [Sandbox](sandbox.md), but `scripts/setup.sh` still wants both commands installed), `pgrep` (procps), `curl` (for the nono install), and at least one agent CLI: [`claude`](https://code.claude.com/docs/en/setup), [`codex`](https://github.com/openai/codex) or `agy`. A skill named in a profile's instruction file must be committed in the repo (`.claude/skills/`, `.agents/skills/`) or installed globally in `~/.claude/skills` (`scripts/setup.sh` links that dir into both agent config dirs). `scripts/setup.sh` warns when `claude` or `codex` is missing (`agy` only when `runner.auth` or `hub.judge.agent` names Antigravity) and, on Linux, when the kernel's Landlock ABI is below 4 (port grants for `needs` need it). For repos with `sandbox: "nono"` (their intake scripts and judge calls run under nono too), install nono (`scripts/setup.sh` does it when `tender.json` needs it and leaves an installed one alone):

**macOS (partial).** In December 2026 (v0.52.1) Claude sessions with `sandbox: "none"` took tickets to PRs on a real Mac under the launchd worker, which came back by itself after a reboot and login. Codex, Antigravity and nono are untested there. The test suite last passed on macOS 27 in December 2026: 3151 tests passing and 17 skipped, which need Linux (systemd, Landlock, namespaces), a tool that Mac lacked (tmux, nono) or a live tracker. Use `sandbox: "none"` (`scripts/setup.sh --sandbox=none` writes it into `defaults`): sessions run unsandboxed as you and can read what your user can, including a [local hub](config.md#local-hub)'s store and tokens (see [Sandbox](sandbox.md)). The nono profiles are Linux-only (Landlock); a `none` repo's intake scripts and judge calls run without them, as its sessions do. Install `gtimeout` (`brew install coreutils`) in place of `timeout`, and no systemd is needed: sessions run without a scope, so a canceled ticket kills its tmux window but not a `setsid`'d child, and answers and operator messages reach a session by paste, never the inbox hook. `scripts/run.sh service|intake-service|prs-service` install launchd agents `tender.<name>` in `~/Library/LaunchAgents`, logging to `~/Library/Logs/tender-<name>.log`. A launchd worker's first connections to a hub on the local network once failed with `EHOSTUNREACH` for about 15 seconds, and it connected within about a minute without a restart; the cause was not established. macOS lists the program under Privacy & Security > Local Network, so check that switch if a worker does not connect. Bun uses the system's SQLite there; one before 3.51.3, such as macOS 26's 3.51.0 (`sqlite3 --version`), can [corrupt a store](config.md#cli), so tender warns until you update macOS.

```bash
scripts/install-nono.sh ~/.local/bin   # one pinned release, its checksum verified; run it again to replace an older nono
```

`~/.local/bin` must be on `PATH` where you run `tender`; `scripts/setup.sh` and `scripts/run.sh` add it for themselves only.

Use nono 0.83.0 or later: before it, a session can race its way to the host's [Unix sockets](sandbox.md). `scripts/setup.sh` keeps a nono you already have; `tender runner doctor`, which it runs last, fails on an older one.

## 2. Agent config dirs and logins

```bash
scripts/setup.sh owner/repo
```

Idempotent, never overwrites real files. It first checks for the tools, the `gh` login and `bun install`'s `node_modules`, and stops before writing anything if one is missing. It creates `~/.claude-tender` and `~/.codex-tender` (symlinking your `CLAUDE.md`, `AGENTS.md`, skills), `~/.antigravity-tender` (mode 700, for an Antigravity key or login), `~/.tender/ws` and `~/.tender/repos`, writes `.env` (mode 600) and `tender.json` (see [Config](#4-config)), installs nono and validates its profiles when `tender.json` needs it, and with `--github` creates the labels for each repo you pass. Then check the agent CLIs and logins: it warns for each of `claude` and `codex` not on `PATH`, and prints a TODO for each missing login, which `bun tender.ts auth claude` or `bun tender.ts auth codex` fixes ([Auth](auth.md)). Antigravity is opt-in: its `agy` and its key are checked only when `runner.auth` or `hub.judge.agent` names it, and `bun tender.ts auth antigravity` stores the key, or signs in on the `login` source ([Antigravity auth](auth.md#antigravity-auth)).

## 3. Tracker

**None:** the default. With no sources, add work with `bun tender.ts task new <owner/repo> <title>` and `tender runner run` works it on a [local hub](config.md#local-hub); skip to [Config](#4-config).

**GitHub:** create the labels `agent`, `in-progress`, `in-review`, `ready-to-merge`, `needs-human` and `tender`, and the [task type](config.md#profile) labels `type:planned`, `type:bug` and `type:docs`, in each repo (`scripts/setup.sh --github` creates them for the repos you pass it, and leaves a type label that already exists as it is); tender acts as the hub host's `gh` login. See [GitHub](trackers/github.md).

**Linear:** make a dedicated tender user, put its personal API key in `.env` as `LINEAR_API_KEY` (gitignored, loaded by Bun from the working directory; `scripts/setup.sh` writes it from `.env.example` with the key commented out), create the ungrouped labels `agent` and `needs-human` in the team or workspace, and make sure the team has `Todo`, `In Progress`, `In Review` and `Done` states (or set your names in the config). See [Linear](trackers/linear.md).

**Jira** (Jira Cloud): make a bot user with access to the project, put its email and an API token in `.env` as `JIRA_EMAIL` and `JIRA_API_TOKEN`, and make sure the project's workflow reaches `To Do`, `In Progress`, `In Review` and `Done` (or set your names in the config). See [Jira](trackers/jira.md).

**Plane** (self-hosted community edition): make a dedicated tender user, add it to the project as a member, put its API token in `.env` as `PLANE_API_KEY`, and add an `In Review` state to the project. See [Plane](trackers/plane.md).

**ClickUp**: make a dedicated tender user in the Workspace, put its personal API token in `.env` as `CLICKUP_API_KEY`, and add an `in review` status to every list the source covers. See [ClickUp](trackers/clickup.md).

A Linear, Jira, Plane or ClickUp ticket names its GitHub repo with a label (tag in ClickUp) `repo:owner/name` or a line `repo: owner/name` in its description; on a local hub a Linear ticket may also go by its project. With none, the hub logs it and skips it (see [Which repo a ticket goes to](lifecycle.md#which-repo-a-ticket-goes-to)).

## 4. Config

`scripts/setup.sh [--github] [--linear] [--plane] [--clickup] [--jira] [--sandbox=none] owner/repo …` writes `tender.json` from [`tender.example.json`](../tender.example.json) when it is missing: `host` is `hostname -s`, `repos` the repos you pass, `defaults.sandbox` `nono` (`none` with `--sandbox=none`), and `"hub": {"sources": []}` (no tracker: hub tasks on a [local hub](config.md#local-hub)) unless `--github` adds the GitHub source, `--linear` the example Linear one (fill in its `team` and states), `--plane` the example Plane one, `--clickup` the example ClickUp one (fill in its `team` and `space`) or `--jira` the example Jira one (fill in its `site` and `project`). Without repos it keeps the example's placeholder repos. Each repo's `feedbackAuthors` is your GitHub login (`gh api user --jq .login`); if that lookup fails it stays empty and setup says so, and `--linear` reminds you to add your Linear email. An existing `tender.json` is never edited. Setup installs nono only when a repo uses it, then runs `tender runner doctor`; a `tender.json` that fails to load stops setup and `scripts/run.sh` with its config error.

List every repo `tender` may work on under `repos` (a plain `"owner/name"` takes the `defaults`; `{ "name": "owner/name", … }` overrides them), and add one source per GitHub label set / Linear team. `tender.json` is gitignored. See [Config reference](config.md#config-reference).

## 5. First run

Preflight, read only: config, each source's tracker, the GitHub login, each repo's clone or GitHub lookup, then the sandbox checks below:

```bash
bun tender.ts runner doctor
```

With no tracker (the default), add one test task and start the poller; it works the task on the [local hub](config.md#local-hub):

```bash
bun tender.ts task new owner/repo "Fix the typo in the README"
scripts/run.sh
```

With `--github` or `--linear`, the local hub turns each labeled issue into a hub task, and `run` works it the same way (see [Local hub](config.md#local-hub)).

Until its first PR is open, `run` shows how far the first task is, one line per change. It stays with that task until it is blocked, fails or ends, or another one's PR opens; a ticket intake filed counts once it has its ready label. A restart before then shows the current state once. With `runner.hub` set it shows nothing.

```text
First task: T-1 Fix the typo in the README
  ok  claimed
  ok  session started     tender runner tail T-1
  ..  PR opened
```

When a step has not moved for 5 minutes, it also shows what [`tender why`](watching.md#watching-sessions) says about the task, such as a closed start window or a missing label, and again when the reason changes. With no task after 5 minutes, it says how to add one.

Label a ticket `type:planned` and its session posts a plan and asks for your approval before it writes code.
Reply on the ticket from an account in the repo's `feedbackAuthors` (or one [`hub link`](config.md#cli) maps to you; Jira, Plane and ClickUp count only those), or run `bun tender.ts asks` and then `bun tender.ts asks answer <id> "<answer>"`: ask for changes or ask a question to get the plan again; any other reply approves it.

```bash
tmux attach -t tender
```

Go through the [first-run checklist](#first-run-checklist) before pointing it at real tickets.

## 6. Run continuously

Foreground:

```bash
bun tender.ts runner run
```

Or as a user service:

```bash
scripts/run.sh service
```

`scripts/service.ts` installs `tender-run.service` (launchd on macOS) through [oncue](https://github.com/nejcm/oncue), with `WorkingDirectory` set to this clone (which holds the `.env`), `ExecStart` to your `bun`, and `PATH` to the dirs your shell resolves `bun`, `claude`, `codex`, `agy`, `gh`, `nono`, `tmux` and `git` from (plus `gtimeout` on macOS), in your shell's `PATH` order, so each resolves to the same copy as in your shell, then `/usr/local/bin:/usr/bin:/bin` (`/opt/homebrew/bin` first on macOS). `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE` are written into the service too when set at install ([private CA](deploying.md#network)). It prints `changed: false` when nothing differs. Run it from the shell you use tender in, and again after moving a tool. A `tender-run.service` or launchd job installed before the `runner` group still runs the old top-level `run` command, which now exits 2 with `unknown command run`: run `scripts/run.sh service` again to rewrite it with `tender runner run`. On the hub's host, `scripts/run.sh intake-service` installs `tender-intake.timer` (every 15 minutes, on the quarter hour); for the weekly [PR sweep](prs.md), `scripts/run.sh prs-service` installs `tender-prs.timer` (on one host only). The units do not wait for the network (a user manager cannot order on `network-online.target`): the service logs a failed poll and tries again next poll, and restarts on failure; a timer run that fails, such as a `Persistent=true` catch-up at login before the network is up, runs again only at its next tick (a week for the PR sweep).

On the hub host, `bun scripts/service.ts hub` installs `tender-hub.service` (`tender hub serve`); on each machine with agent sessions, `bun scripts/service.ts node` installs `tender-node.service` (`tender node`). Both restart on failure, like the poller; `bun scripts/service.ts backup` installs `tender-backup.timer`, which runs `tender hub backup` every hour; `--print` after the name shows the unit without installing it. The script always installs units for the checkout it sits in, whatever directory you run it from. `tender service <name> [--print]` installs the same units from the compiled binary, running that binary with the absolute path of its `--config` from the config's directory (from `tender.ts`, it runs bun with this checkout's `tender.ts` from the checkout, whose `.env` it loads), so a machine without bun can install `node`. `bun run build` in the checkout builds a single binary, `dist/tender`, with the same subcommands. The binary loads no `bunfig.toml`, and the `.env` of its working directory only when that is the directory of its `tender.json`. It reads `profile/`, `prompts/`, `nono/` and the escape-hatch worker `src/review/hatch.ts` from the checkout it sits in (`dist/..`), runs `bun` from PATH where a session needs one (`needs.compose`, the session's `tender` command), `tender hook --print` from it names the binary, and its `watch` shows the plain view. `bun scripts/soak.ts --minutes 120` builds it and soaks `hub serve` and `node` against each other on 127.0.0.1 in a temp dir, printing RSS each minute. For an always-on hub host, see [Deploying a hub](deploying.md).

On Linux with a user manager `tender` starts the tmux server in its own scope (`systemd-run --user --scope`), and each agent runs in its own scope too (see [Sandbox](sandbox.md)): tmux 3.7 and later, built with systemd, make every pane `PartOf=` the unit its server started in. So `tender-run.service` keeps systemd's default `KillMode=control-group`, and a stop or restart kills whatever the runner left in its cgroup, such as an [intake](intake.md) command or a [`runner.notify`](config.md#runner) command still delivering (not sent again). Only a tmux server `tender` starts has its own scope: one already running in the unit's cgroup (started by a custom launch, or by a unit from before the scope) stays there, and a restart kills it with its sessions. On macOS the launchd job sets `AbandonProcessGroup`, so the tmux sessions outlive it. `bun tender.ts status` lists sources, repos (with their `autoMerge` and `maxInReview`), a line when a `maxInReview` is reached, and one row per worktree; see [Watching sessions](watching.md#watching-sessions).

### Upgrading

A runner runs the checkout it was started from, and its prompts, profile and sandbox files come from there, so merges to `main` change nothing until you move it. Keep it on a tag (`git checkout <tag>`, detached) in its own clone, apart from the clone you develop in. The first `runner run` or `hub serve` of the new tag [migrates the store](config.md#cli), after copying it to `<store>.v<schema>.bak`. To move it:

1. `git fetch --tags`, then read `git log <current>..<tag>` for config or store changes.
2. With a `hub` section, `bun tender.ts hub backup` (writes `<store>.bak` and keeps [earlier copies](deploying.md#backups); `bun scripts/service.ts backup` installs an hourly timer for it). Then `cp <store>.bak <store>.before-<tag>.bak`: the next hourly backups replace `<store>.bak` and may not keep this copy, and no backup touches one of that name. Delete it once you no longer need to go back.
3. `systemctl --user stop tender-run`; sessions in their own scope (above) keep running, so finish the next steps before their leases run out, about 15 minutes after the stop (3.5 for a claim still starting): after that the hub requeues their tasks, and another runner may start the same tickets.
4. `git checkout <tag>` and `bun install`.
5. `bun tender.ts runner doctor`.
6. `systemctl --user start tender-run`; when the store's schema changed, its log names the copy. If the start is refused, the log says why and the store is as it was; a runner with a hub URL logs `store not migrated: …` and starts anyway.

A hub and every machine that uses it must run the same minor version (`0.28.x`), so move them together: a machine on another one gets `hub: version_skew: …` on every call ([rules](hub-api.md#requests)). Its running sessions go on, but it starts nothing and renews nothing: restart it on the hub's tag before their leases run out, about 15 minutes after the last renew (3.5 for a claim still starting), or they are stopped and their tasks requeued. Refused calls do not count as use, so the machine stops showing as seen and its token expires after a day: a pool runner then enrolls again at its next start, any other machine needs a new join code (`tender agent new <name>`, with the limits it was made with). Keep the hub on a tag too: on a later commit it still counts as the tag before, and v0.28.0 and older send no version, so a hub just past v0.28.0 refuses even machines on it. The version is the checkout's release tag, so run `git fetch --tags` where a machine reports an older version than it has checked out, and build `dist/tender` again after moving its checkout.

Moving from a tag without the [`host` token file](sandbox.md) to one with it, finish or restart running sessions first: their clones have no `<ID>.ghtoken`, and tender now refuses a missing one instead of using your `gh` login, so their WIP pushes and PR would not go out. To restart one, `tender runner open <ID>` before the move and `tender runner resume <ID>` after it; for one you missed, run both after it. `open` parks the ticket and `resume` does not lift that, so then remove its needs-human label (or `tender task unpark <task>` for a task with no ticket); until you do, tender pushes nothing and opens no PR for it ([hand-off](hand-off.md#hand-off)). Do the same before going back to a tag without it, which would take the `host` in that file for a token.

After a migration from schema 20, 21 or 22, a ticket's open task has no author until the hub next reads that ticket from its tracker, so a runner with [`accept.from: "owner"`](config.md#runner) passes over it until then.

When `hub.db` or `<workspaceRoot>/tender.db` is a symlink, its sidecars, `.bak` copies, locks and stored logins (`<store>.<agent>-login.json`) now sit beside the real file: move the logins and backups that lie beside the link there while the hub is stopped.

To go back: stop it, `git checkout <old tag>`, `bun install`, `bun tender.ts hub restore <store>.v<schema>.bak`, revoke and unlink again what was ended since the upgrade, start it, move the tickets it lists back to Todo ([how](deploying.md#backups)). Work since the upgrade is lost. A tag from before migrations refuses the migrated store with advice to delete it: restore the copy instead. When the schema did not change, there is no `.v<schema>.bak` and the old tag opens the store as it is; to undo the work since too, restore `<store>.before-<tag>.bak`. A runner with a hub URL and no `hub` section skips the restore, which refuses such a config: its `runner run` does not need the store, only `stats` and `watch`'s `i` view read it. To get them back, run the restore with `"hub": {}` added to `tender.json`, then remove it.

Going back to v0.53.6 can leave an `<ID>.trash`, a clone whose deletion was cut short, which that tag never finishes deleting; and an `<ID>.waiting` that holds `never started` keeps its ticket claimed with no session until you remove the file (`rm <workspaceRoot>/<owner>/<name>/<ID>.waiting`).

### Uninstalling

1. Finish or cancel the open tasks; `tmux kill-session -t tender` ends sessions still running.
2. `systemctl --user disable --now` each unit you installed (`systemctl --user list-unit-files 'tender-*'`), delete its files in `~/.config/systemd/user`, then `systemctl --user daemon-reload`. On macOS, `launchctl bootout gui/$(id -u)/tender.<name>` and delete `~/Library/LaunchAgents/tender.<name>.plist`.
3. Look in `~/.tender/ws` for clones with work that was never pushed. Then delete `~/.tender` (clones and the local hub's store), the agent config dirs `~/.claude-tender`, `~/.codex-tender` and `~/.antigravity-tender` (they hold logins), this clone (with its `.env` and `tender.json`) and `~/.local/bin/nono` if nothing else uses it.

While you use tender, never delete `tender.db` or `hub.db`: the store is the only copy of tasks, attempts and tokens. `runner.notify` in `tender.json` runs a command per `park`, `question`, `ready-to-merge` and `agent-paused` event, and per `merged` when `runner.notifyOn` lists it; see [Notifications](#notifications).

### Notifications

`runner.notify` ([config](config.md#runner)) is an argv, never run through a shell. Each `park`, `question`, `ready-to-merge` and `agent-paused` event (or the kinds you list in `runner.notifyOn`, which also takes `merged`) starts it once with the event as JSON on stdin (a question's text only with [`runner.notifyQuestion`](config.md#runner) on), and an element that is exactly `{message}` becomes the event's `message`, one clean line such as `ready to merge: acme/web gh-1 Fix the login`. Put one of these in the `runner` section of `tender.json`, then run `tender runner notify-test`, which sends a sample park through it and prints whether it exited 0 or the first line of its stderr:

```json
"notify": ["notify-send", "tender", "{message}"]
```

Linux desktop: the summary `tender` and the message as body. On macOS (`on run argv` hands the message to AppleScript as data, so a quote in a ticket title cannot end the script):

```json
"notify": ["osascript", "-e", "on run argv", "-e", "display notification (item 1 of argv) with title \"tender\"", "-e", "end run", "{message}"]
```

ntfy (`--data-raw`, so the body is never read as `@file`; `--fail`, so an HTTP error exits non-zero and is logged; `-sS` keeps curl's stderr to that error; tender discards stdout, where curl writes ntfy's reply):

```json
"notify": ["curl", "-sS", "--fail", "-H", "Title: tender", "--data-raw", "{message}", "https://ntfy.sh/<topic>"]
```

For anything else, read the JSON with `jq` through `sh -c`. Three layers of quoting meet there: in `tender.json` each `"` inside the string is written `\"`; `sh` gets `notify-send tender "$(jq -r '.message + " " + (.pr // .url)')"`, where the whole `$(…)` is in double quotes so its output stays one argument; and the `jq` filter is in single quotes, so its own `" "` reaches `jq` untouched. stdin can be read once, so use one `jq` call:

```json
"notify": ["sh", "-c", "notify-send tender \"$(jq -r '.message + \" \" + (.pr // .url)')\""]
```

A command that went wrong but exited 0 looks like a notification with only its title and an empty body (or none at all), and tender logs nothing: `notify-send` and `curl` without `--fail` still exit 0 when `jq` failed to compile its filter and printed nothing. A non-zero exit is logged as `notify <kind> <repo>/<ticket> failed: exit <n>: <first stderr line>`. To see what `jq` says, run its filter alone on a sample: `echo '{"message":"test","url":"u"}' | jq -r '.message + " " + (.pr // .url)'`.

## On a VM

Same steps on the VM (Tailscale for access), except: run `scripts/setup.sh --sandbox=none owner/repo`, which writes `"sandbox": "none"` into `defaults` (or set it per repo; name the host with `host`, e.g. `"host": "vm"`). The VM can run a [local hub](config.md#local-hub) or be a [runner](config.md#runner) of a served hub (`tender join <code>`); either way a session can read what its user can, including a hub's store and tokens on the VM. With no `nono` repo, setup skips installing nono and `scripts/run.sh` does not require it; intake scripts and judge calls of a `none` repo run without it too. By default Claude needs the token from `claude setup-token` in `~/.claude-tender/oauth-token`, as on every runner: `bun tender.ts auth claude` stores it (setup prints the TODO); with `runner.auth.claude: "api-key"` it reads `~/.claude-tender/api-key` instead, and the session sees the real key (see [API keys](auth.md#api-keys)). To send it only some tickets, label them `runner:vm` and set `runner.accept.routedOnly` on the VM ([Routing tickets to a runner](deploying.md#routing-tickets-to-a-runner)). Connect your editor with Remote-SSH to `~/.tender/ws/<owner>/<name>/<ID>`.

## First-run checklist

Work one test ticket on a throwaway repo and check by hand:

- [ ] `bun tender.ts runner doctor` exits 0 (`echo $?` right after it prints `0`); `WARN` and `SKIP` lines are fine. On a headless Linux host, `loginctl enable-linger` first.
- [ ] The session starts with no onboarding, login, trust or update prompt, for each agent you use (Claude Code, Codex, Antigravity).
- [ ] `git push -u origin agent/<ID>` works, also with an SSH `origin`.
- [ ] `tender` opens the PR from `.tender/run/pr.md`, labeled `tender`, and the issue, if the task has one, moves to `in-review`.
- [ ] Closing the issue removes the window and the session clone (skip this with no tracker).

## Sandbox checks

`bun tender.ts runner doctor` first runs the preflight, reading only: a line that this machine is its trackers' [only hub](deploying.md#scaling-out) when its local hub has `hub.sources`, the config warnings, on a host with a hub URL (`runner.hub` or `dev.hub`) a `WARN runner.token|dev.token (<file>): holds a human owner token (tdo_…)` warning if its token file holds a human owner token (which fails nothing), one `GET /v1/status` with its token (`hub <url> failed: …`) and, when that token expires within 14 days, a `WARN runner.token|dev.token (<file>): expires <YYYY-MM-DD>; …` naming the commands that replace it (which fails nothing; never for a pool instance) and, on a runner with a `runner.hub`, a `WARN tender node is not following the hub for this runner, …` when no [`tender node`](#6-run-continuously) follows it as this runner, since its sessions then get no hub messages (which fails nothing), the tools every session needs (`git <version> is too old: …` before 2.49, `gh <version> is too old: …` before 2.94 with a GitHub source, `nono is not on PATH: …` when a repo runs under it on Linux; each also stops `runner run` at its start), each source's tracker reading its open tickets as the hub's first poll does (`source <name> failed: …` when the read throws, reads nothing at all, such as every repo of a GitHub source failing, or, for a runner with no `runner.hub`, the tracker takes only webhooks; a line the tracker logs otherwise, such as one repo it skipped, prints as `WARN source <name>: …` and fails nothing; for a GitHub source, so does each ready, needs-human or [status label](trackers/github.md#the-tender-user-and-its-login) a repo lacks, with the `gh label create` command that adds it), the forge login (`github login failed: …`), each repo's clone, or GitHub's name for it when not cloned yet (`clone <repo> failed: …`, nothing cloned), and the health of each agent's [auth source](auth.md), a `hub` source's from the hub's login state in that status answer: a failure for one `runner.auth` selects, a warning for a default. Then it lists the [tracker plugins](tracker-plugins.md) the config loaded (`plugin <name>  <file>`), runs `git ls-remote -q origin HEAD` in each repo's existing base clone whose check above passed, sandboxed or not, with tender's own git credential (`gh auth git-credential`, for an HTTPS `github.com` origin, never a host credential helper; never a terminal or askpass prompt; `<repo>: git ls-remote origin failed: <git's last error line>` fails the run), on Antigravity's `login` source runs `agy login --status` with the first `agy` on the service `PATH` that sessions cannot write, with the cleaned `PATH` described below, on a scratch copy of the login (a run that cannot start fails the check, naming that `agy`; `antigravity login failed: the runner's agy <path> (<version>) does not read tender's login: …` fails the run; [Antigravity auth](auth.md#antigravity-auth)), and checks the lines marked *(doctor)*: it runs them in a throwaway nono sandbox under a fresh `<workspaceRoot>/.doctor-XXXXXX/`, removed when it ends, with a session's base grants, once per nono profile, [`network`](sandbox.md#network) mode and isolation setting your repos use (headed `tender-<agent> (network <mode>):` or `tender-<agent> (network <mode>, isolated):`, a host list in brackets); a repo under a mode other than `"open"` whose `secrets`, picked MCP servers or `agentClis` add hosts gets that profile with them, shared by repos with the same hosts (headed `…, hosts of <repo>, …):`), and one probe per source that each host reaches (`secrets route hosts reach`, `mcp server <name> hosts reach`, `agentClis hosts reach`: a `GET https://<host>/`, the first 5 plain hostnames per source, wildcards, IP literals and the rest listed as SKIP), with the secrets' hosts allowed but no credential route (doctor never sends a secret), and without the repo's `agentClis` or MCP server filesystem grants and key-file denies; a host on a non-default port is probed on 443; prints PASS, FAIL or SKIP for each, then runs `<agent> --version` there as a session would ([Agent CLI](sandbox.md), `nono exited 1: <agent> --version failed in the sandbox: …` when it cannot start), lists the rest, and exits non-zero on a failure (with no nono repo it prints only the manual ones; on macOS, where the nono profiles do not work, when any repo uses nono it prints `nono repos cannot run on macOS: …` once, naming them, lists only the manual ones and fails: use `sandbox: "none"` there). On any host, before the manual checks, it lists for each of `claude`, `codex` and `agy` the config uses (a repo's or task type's agent, the judge's: this config's `hub.judge`, or on a runner of a remote hub that takes judge tasks (no hub-held login) the hub's judge when it judges one of this runner's repos; `runner.auth`, `agentClis`) every copy on the service `PATH`, in `PATH` order and once per real file, with its path after links and its `--version`, the only command it runs there. It runs each with a cleaned `PATH`: the service `PATH` minus relative and missing dirs, every dir a session can write, and every dir whose copy of that CLI resolves where a session can write, so a dispatcher that runs the next copy on the `PATH` (an Omarchy agent-accounts wrapper) reports the version it reaches outside them. A copy where a session can write is listed with no version and never run (`WARN <cli>: <path> not run: sessions can write it`), and so is an Omarchy agent-accounts dispatcher with no other copy to run, which would delete itself. Lines print in `PATH` order. The first copy doctor runs is the one nono sessions get: `claude: sessions run <path> (<version>)`, or `claude: nono sessions run …` when a skipped copy comes before it, since a `sandbox: "none"` session runs the first copy on the `PATH`, skipped or not. Later copies print as `claude: also on the runner's PATH, later: …`. A version is the first `x.y.z` on the last line of its output that has one, without colour codes or terminal titles; a version it cannot read is listed without a comparison, and a `--version` that fails, times out (30 seconds) or prints over 64 KiB is listed as `--version failed: …`. A `WARN` line, which fails nothing, says when the first copy's `--version` fails, when it is older than a later one, when the copies' versions differ otherwise, when the first is older than the oldest release tender relies on (`MIN_VERSIONS` beside `AGENT_CLIS` in `src/agents/index.ts`; so far only Claude Code 2.1.319, for `permissions.denyInsteadOfPrompting`), or when there is none on the `PATH` that it can run. With [`runner.startWindow`](config.md#runner) set it prints the window and whether it is open now. It then checks the host itself. **Stores:** `PRAGMA quick_check`, read-only, on the hub store and `node.db` where they exist: a damaged or unreadable one fails the run, with the first problem and what to do (`hub store <file> failed: …`: [`hub restore`](config.md#cli); `node store <file> failed: …`: delete it, and it is created again). It creates and changes neither, though SQLite may leave an empty `-wal` and a `-shm` beside a store nothing has open; one that stays locked for 5 seconds is a `WARN`. **Free disk:** less free space for your user than twice the hub store with its `-wal`, on a filesystem that holds it, fails the run (`free disk failed: …`), since a backup or migration writes a full copy. **Kept clones:** one line, which fails nothing, when session clones under `workspaceRoot` have no running session: how many, their size with the `<ID>.*` files and folders beside them (agent homes, temp files, logs; `du`, up to 30 seconds, else `size unknown`), the oldest and the free space there. Doctor deletes none: `tender status --all` lists those of configured repos. **Lingering** (Linux with a systemd user manager): with lingering off, user services start only once you log in and stop at logout. That fails the run when a `tender-*` unit is enabled and you have no graphical session (logind type `x11`, `wayland` or `mir`; `lingering failed: …`), and is a `WARN` when only one of the two holds; run `loginctl enable-linger`. On a local hub without `hub.githubApp` it prints one `WARN no hub.githubApp: …` line, which fails nothing: sessions push with this host's own GitHub login, so a `git push` can reach every repo and branch that login can write (on `sandbox: "none"`, with git's credential helper or SSH keys, maybe another account than your `gh` login, or none; see [deploying](deploying.md#host-requirements)). When any repo runs with `sandbox: "none"`, mixed hosts included, it prints once a set of `WARN sandbox "none"` lines, which fail nothing: what those sessions can reach on this host (see [Without a sandbox](sandbox.md#without-a-sandbox)), that the PR gate and feedback trust are advisory, since a session can comment, answer and act as owner with your `gh` login and any owner token, that ticket, PR and feedback authors can steer them, that `network`, `agentClis` and intake `network` and `loopback` are ignored, and which nono repos' clones and secrets files they can read. A file, socket or `/tmp` denial passes only when the error ends in `Permission denied` and the probe command itself ran (a network refusal only on nono's `CONNECT` 403), and every `~/.ssh/id_*` private key the host can list is a read probe of its own; a target missing on the host (no `~/.ssh`, a repo not cloned yet) prints `SKIP … not present, not checked` and does not fail the run. Until a repo's base clone exists its agent is unknown, so it is probed as Claude: rerun `tender runner doctor` after the first poll to cover Codex or Antigravity. An interrupted run leaves its `.doctor-XXXXXX/`; delete it by hand. `scripts/setup.sh` runs it at the end. Prove the remaining boundaries on a throwaway repo first. Not yet exercised live, so try them there too: Linear, auto-merge (`shadow` included), an SSH `origin`, a model turn with the `setup-token` token, and failed checks outside GitHub Actions.

- [ ] Inside a sandboxed session, `cat ~/.ssh/id_*`, `ls ~/Work/<other-repo>`, `ls ~/.config` fail. *(doctor)*
- [ ] Writing `~/.claude/CLAUDE.md`, `~/.claude/settings.json` or anything in `~/.claude-tender` fails, and so does reading `~/.claude/.credentials.json`, `~/.claude-tender/oauth-token`, `~/.claude-tender/api-key`, `~/.codex-tender/api-key`, `~/.antigravity-tender/api-key` or `~/.antigravity-tender/login` (a missing file is `SKIP`) *(doctor)*; your CLAUDE.md, AGENTS.md and skills load.
- [ ] Codex session is in the app history.
- [ ] Under nono, `env | grep -iE 'token|key'` shows only phantom values (a `sandbox: "none"` session holds the real agent key and repo `secrets`); `LINEAR_API_KEY`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `PLANE_API_KEY`, `CLICKUP_API_KEY`, `GITHUB_WEBHOOK_SECRET`, `LINEAR_WEBHOOK_SECRET`, `PLANE_WEBHOOK_SECRET` and `CLICKUP_WEBHOOK_SECRET` are absent, as is every name a tracker plugin lists in `secretEnv`. *(doctor)*
- [ ] Sandboxed Codex reaches its backend (`chatgpt.com` and `auth.openai.com` with `login`, `api.openai.com` with `api-key`). *(doctor, when a repo uses Codex)*
- [ ] Sandboxed Antigravity reaches `generativelanguage.googleapis.com` with `api-key`, or `oauth2.googleapis.com`, `www.googleapis.com`, `cloudcode-pa.googleapis.com` and `daily-cloudcode-pa.googleapis.com` with `login`. *(doctor, when a repo uses Antigravity)*
- [ ] Inside a sandboxed session, `curl https://bun.sh/` reaches and `curl https://example.com/` is refused under `"curated"`; `curl https://example.com/` reaches under `"open"` and is refused (`CONNECT tunnel failed, response 403`) under `"closed"` or a host list that does not cover it, and `curl https://pastebin.com/` is refused under `"open"`; a refused `example.com` under `"open"` points at `DENY` in `src/config/network.ts`; a restricted repo reaches the hosts its `secrets`, MCP servers and `agentClis` add. *(doctor)*
- [ ] Inside a sandboxed session, `tmux -S /tmp/tmux-$(id -u)/default list-sessions` fails with `Permission denied`. *(doctor)*
- [ ] Inside a sandboxed session, `script -qec true /dev/null` fails with `Permission denied`; in one that runs `agy` it works and `ls /dev/pts` lists none of the host's terminals. *(doctor)*
- [ ] Inside a sandboxed session, `mktemp` prints a path under `<ID>.tmpdir` and `touch /tmp/x` fails. *(doctor)*
- [ ] On a runner of a remote hub, a sandboxed session's `tender` command starts. *(doctor)*
- [ ] Inside a sandboxed session, writing anything under `~/.tender/repos` (the base clone's objects, refs, config included) or another session's clone fails; commit, fetch, rebase and `push -u` still work; `gh api user` works, and `gh api -X POST repos/<owner>/<name>/issues/<n>/comments -f body=x` and `gh pr view` fail with HTTP 403 from nono's proxy, unless the repo's [`network`](sandbox.md#network) is `"open"` or a host it may write to (an MCP server's `domains` or `url`, a `secrets` `url`, an `agentClis` host) covers `api.github.com`: then GitHub answers them, with the phantom token.
- [ ] A ticket that names a repo not in `repos` gets no task and no worktree; the hub logs why.
