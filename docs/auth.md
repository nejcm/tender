# Agent logins

How Claude Code and Codex sessions authenticate.

## API keys

`runner.auth` selects a credential source per agent. Omit an agent to use its default: Claude's [`token`](#claude-auth), Codex's [`login`](#codex-auth). To use API keys on a runner whose repos all use nono, set `"auth": {"claude": "api-key", "codex": "api-key"}` inside `runner` in `tender.json`. Set either agent independently.

- Claude reads its key through nono from `~/.claude-tender/api-key`. The proxy replaces `ANTHROPIC_API_KEY`'s phantom with the real `x-api-key` for `api.anthropic.com`. Tender approves only the phantom for the interactive CLI.
- Codex reads its key through nono from `~/.codex-tender/api-key`. The proxy replaces `OPENAI_API_KEY`'s phantom with the real bearer for `api.openai.com`. Codex's sandbox writes only that phantom to its own `auth.json`.

A sandboxed process can use the key through nono on any endpoint of the provider's API, subject to the key's permissions. Use a dedicated project key with the most restrictive permissions the CLI needs.

nono derives each base URL variable from its route name. The `anthropic` route sets `ANTHROPIC_BASE_URL` to `http://127.0.0.1:<port>/anthropic`, and the `openai` route sets `OPENAI_BASE_URL` to `http://127.0.0.1:<port>/openai`. Leave both base URLs unset in the agent templates so the CLIs use the proxy URLs. In the Codex template, use the default model provider and keep `cli_auth_credentials_store` at its default or set it to `"file"`.

`tender auth claude` or `tender auth codex` stores the key for the selected source: from `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` when set, else from stdin (a prompt on a terminal). Use a regular file with mode 600 and one key per file. `tender runner doctor` checks that the configured files are usable locally and unreadable from the sandbox. `scripts/setup.sh` checks only the default sources, so with `api-key` ignore its token and login TODOs and rely on `runner doctor`. Sessions and judges get the selected source. Restart an existing session after replacing its key; when nono rereads the file has not been checked. API usage is billed to the key's account.

## Claude auth

Claude's default source, `token`, is a long-lived token from `claude setup-token`, stored on the runner by:

```bash
tender auth claude   # runs `claude setup-token`, then asks you to paste the token it printed
```

With `CLAUDE_CODE_OAUTH_TOKEN` set (a pod secret, say) it stores that instead and runs nothing, taking the mint date from `CLAUDE_CODE_OAUTH_TOKEN_MINTED` (`YYYY-MM-DD`; anything else fails the command). Without that date the token is stored with none, so its expiry is unknown and the hub never [alerts](#health-on-the-hub) before it runs out. Sessions never see either variable; with stdin not a terminal (`printf %s "$TOKEN" | tender auth claude`) it reads the token from stdin, also without running `claude setup-token`. It writes `~/.claude-tender/oauth-token` (mode 600) and `~/.claude-tender/oauth-token.minted`, the mint date and the token's sha256. The token is valid for a year and cannot be inspected, so its expiry is that date plus a year, which the source's health reports. A token from `setup-token` or stdin is dated when it is first stored; storing the same token again keeps that date. A token saved by hand has no date and reads as healthy without an expiry. Nothing refreshes it: run `tender auth claude` again before it expires and restart running sessions, since nono reads the file only when a session starts. Once the date plus a year has passed, the source reads as broken. The file must be a private (mode 600), non-empty regular file; a Claude start fails otherwise, and `tender runner doctor` reports it (a warning while `runner.auth` leaves Claude at its default, a failure when it selects `token`).

Sandboxed (`nono`) sessions hold only nono's phantom in `CLAUDE_CODE_OAUTH_TOKEN`. nono reads the file on the host when the session starts and swaps the real token in for each request to `api.anthropic.com`; the session never sees the token or the file. Codex sessions get the same route and their own `<ID>.claude` dir, so a `claude` they run can authenticate; tender's `--model` default applies only to sessions it starts, so pass `--model` to that `claude` yourself. Unsandboxed (`none`) sessions get the token from their launch script, which reads the file on the host and exports it as `CLAUDE_CODE_OAUTH_TOKEN`, so it never lands in the script, the prompt or the logs.

The token has only the `user:inference` scope, so Claude cannot read the plan to choose a model: every session is started with `--model`, the type's or label's model, else `opus`. `/usage` and Remote Control are unavailable. Your own `claude auth login` on the host is never used or refreshed by tender; sessions cannot read `~/.claude/.credentials.json`.

## Codex auth

For the `login` source, log Codex in with a template separate from your own:

```bash
tender auth codex   # runs CODEX_HOME=~/.codex-tender codex login
```

Codex uses that ChatGPT login, so sessions draw on your plan's Codex limits (Plus, Pro, Business or Enterprise), shared by all concurrent sessions. Each ticket gets its own `CODEX_HOME`, `<workspaceRoot>/<owner>/<name>/<ID>.codex`, recreated at every start from the `~/.codex-tender` template: a copy of `config.toml` (and `hooks.json`) with `[projects."<session clone>"] trust_level = "trusted"` appended unless already there, so Codex starts without its folder-trust prompt (a template it would make invalid TOML, e.g. an inline `projects` table, fails the start), `AGENTS.md` and `skills` linked to their resolved targets, and `auth.json` (0600). Sessions can read only the template's `AGENTS.md` and `skills` (unless `skills` is itself a link elsewhere; keep it a plain directory) and write none of it, so a session cannot plant config, MCP servers, hooks, instructions or transcripts for other tickets.

Only the host holds the refresh token. ChatGPT refresh tokens rotate and Codex rejects a reused one, so a copy that could refresh would log the template out. The ticket's `auth.json` holds only what an access-token login needs, copied from the template: `auth_mode`, `last_refresh` and the tokens' `id_token`, `access_token`, `account_id`, `login_owner_id` and `oauth_provenance`, with `refresh_token` set to `""` (Codex refuses the file without the key). Anything else in the template (an API key, a personal access token, Bedrock keys, fields a newer Codex adds) stays on the host. It carries the access token, which lives 10 days and which the session can read: its own credential, like the Claude token. Before copying, if the template's access token (its JWT `exp`) expires within 24 hours, `tender` refreshes it on the host: Codex has no refresh command, so `tender` runs `CODEX_HOME=~/.codex-tender codex app-server` and sends `account/read` with `refreshToken: true` (the app-server's forced refresh), waiting for the reply before closing it, under `flock` on `~/.codex-tender` so two `tender` processes never refresh at once. A refresh killed at its 60 s deadline after the server rotated the token but before Codex saved it loses the template login; log in again. If the token still expires within 24 hours afterwards, or the template has no ChatGPT login, the start fails with the fix (`CODEX_HOME=~/.codex-tender codex login`) in the log. A Claude start never fails over it; its Codex is then just not logged in. So a session starts with at least a day of token. At seed time `tender` records, in `<ID>.codex-account` beside the session-writable `<ID>.codex`, the login's `account_id` (a workspace, shared by its members), its user (the `id_token`'s `sub`) and the sha256 of the access token it wrote. Each poll, for sessions whose tmux window is open and whose record matches the template's account and user, `tender` runs the same refresh check on the template (skipped when no such session exists), lists the windows again, and for each session whose window still has the same tmux window id rewrites its `auth.json` when its access token differs from the template's and still hashes to the recorded one or the one before it (same allowlist, `refresh_token` `""`, the copy's own top-level `agent_identity` kept). The new hash is recorded first (written to a temp file and renamed), so a crash before the copy's rename leaves the old hash accepted, and a copy that already equals the template heals the record. A copy whose token the session changed itself (another `codex login`) is left alone and logged once; the copy is re-read just before the rename, but a session login landing in that sub-millisecond gap is overwritten, as is one whose window closes just after the second listing. The write goes through a no-follow descriptor on `<ID>.codex` (owned by this user) to a fresh `auth.json.tmp` (mode 600) renamed over `auth.json`; an `auth.json` that is missing, a symlink, hard-linked, not a regular file or over 64 KiB is never read or created, only logged once. Codex rereads `auth.json` before its own refresh and on a 401 and takes the new token for the same account (from the Codex source; not checked live), so a long session keeps working without a restart. A failed refresh is logged once and, since each try starts `codex app-server`, not retried for an hour unless the template changes; that wait is per `tender` process and only applies to this poll step, not to starts. Limits: a template with `cli_auth_credentials_store = "keyring"` has no `auth.json`, so nothing is refreshed; a template logged in again to a different account or user is never copied into older sessions, which keep their token until it expires; a template without both is never copied at all; a session with no record is skipped (restart the ticket to enroll). If a session still runs past expiry, Codex tries to refresh with the empty token, which fails, and its requests fail with "Your access token could not be refreshed…": the session stays open but cannot work, and likely reads as idle rather than stalled. Restart the ticket for a fresh copy.

No trust step: Claude keys folder trust on the git repository root ([docs](https://code.claude.com/docs/en/permissions#project-allow-rules-and-workspace-trust)), here the session's own clone, so trusting `~/agent-ws` or your home does not cover it. Each Claude ticket gets its own config dir, `<workspaceRoot>/<owner>/<name>/<ID>.claude`, which `tender` recreates at every start: symlinks to the template's `settings.json`, `CLAUDE.md`, `AGENTS.md`, `skills` and `plugins` (resolved, so they point at the real files), and a `.claude.json` holding only `hasCompletedOnboarding` plus `projects["<session clone>"].hasTrustDialogAccepted` (the documented way to trust a folder by hand) and external `CLAUDE.md` imports declined (an ancestor `~/.claude/CLAUDE.md` reads as project memory once the config dir moves), so the session starts without a dialog. The session `--settings` also set `skipDangerousModePermissionPrompt`, so bypass mode starts without its warning, and `promptSuggestionEnabled: false` ([docs](https://code.claude.com/docs/en/settings-reference#promptsuggestionenabled)), so the input line never offers a predicted prompt that someone attached to the pane could send (a `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION` in the session's environment overrides it). `~/.claude-tender` is the template, at a fixed path (one tender install per user; `~/.codex-tender` likewise): sessions can write only their own dir and read only the template's `settings.json`, `CLAUDE.md`, `AGENTS.md`, `skills/` and `plugins/` (unless `skills` is itself a link elsewhere; keep it a plain directory), so a session cannot plant hooks, instructions, MCP servers or plugins for other tickets. Anything it leaves in its own dir is gone at the next start and at cleanup.

Check the sandbox profiles parse:

```bash
nono profile validate nono/tender-claude.json
```

```bash
nono profile validate nono/tender-codex.json
```

```bash
nono profile validate nono/tender-check.json
```

```bash
nono profile validate nono/tender-push.json
```

A Claude session authenticates with an inference-only token (nono's phantom of it when sandboxed), so Remote Control is unavailable.

## Health on the hub

Each pass a runner reads the local health of every agent it may run: those `runner.auth` or the judge names, and those named by a repo config it has read (a repo's `agent` and its types'). Every `POST /v1/renew` carries it; an agent a report leaves out stays at its last state (as after a restart, before the runner has read its repo configs again, or once it stops running that agent), and a runner keeps at most 8 agents, so `tender status` shows it on the runner's node line: `ok`, `expires <date>` for a Claude `token` with a mint date, or `broken (<reason>)`, the reason shown only to the runner's owner. A Codex `login` reads `ok`, since the runner refreshes it itself; a refresh that fails is seen only when a task starts, and does not read `broken`.

The hub alerts the runner's owner in the [feed](hub-api.md#owner-alerts): `alert.auth_expiry` once from 14 days before a known expiry, and `alert.auth_broken` once when an agent turns broken. Neither repeats while the state holds, across restarts of the runner or the hub. An unknown expiry never alerts. Health is local: a key revoked at the provider still reads `ok`.

A runner never starts a task whose agent is broken on it. It gives a granted one back, logged as `<agent> auth is broken: <reason>`, and passes over that task until the agent reads healthy again, so another runner can take it; its other agents' tasks start as usual. Which agent a task runs is known only once the runner reads the repo's config and the ticket's labels, so the hub grants such a task once per runner before it is passed over.
