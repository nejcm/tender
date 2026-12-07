# Agent logins

How Claude Code and Codex sessions authenticate.

## API keys

`runner.auth` selects a credential source per agent. Omit an agent to use its host `login`. To use API keys on a runner whose repos all use nono, set `"auth": {"claude": "api-key", "codex": "api-key"}` inside `runner` in `tender.json`. Set either agent independently.

- Claude reads its key through nono from `~/.claude-tender/api-key`. The proxy replaces `ANTHROPIC_API_KEY`'s phantom with the real `x-api-key` for `api.anthropic.com`. Tender approves only the phantom for the interactive CLI.
- Codex reads its key through nono from `~/.codex-tender/api-key`. The proxy replaces `OPENAI_API_KEY`'s phantom with the real bearer for `api.openai.com`. Codex's sandbox writes only that phantom to its own `auth.json`.

A sandboxed process can use the key through nono on any endpoint of the provider's API, subject to the key's permissions. Use a dedicated project key with the most restrictive permissions the CLI needs.

nono derives each base URL variable from its route name. The `anthropic` route sets `ANTHROPIC_BASE_URL` to `http://127.0.0.1:<port>/anthropic`, and the `openai` route sets `OPENAI_BASE_URL` to `http://127.0.0.1:<port>/openai`. Leave both base URLs unset in the agent templates so the CLIs use the proxy URLs. In the Codex template, use the default model provider and keep `cli_auth_credentials_store` at its default or set it to `"file"`.

Use a regular file with mode 600 and one key per file. `tender runner doctor` checks that the configured files are usable locally and unreadable from the sandbox. `scripts/setup.sh` checks only the `login` sources, so with `api-key` ignore its login TODOs and rely on `runner doctor`. Sessions and judges get the selected source. Restart an existing session after replacing its key; when nono rereads the file has not been checked. API usage is billed to the key's account.

## Claude auth

With `login`, sandboxed (`nono`) sessions use your own Claude login in `~/.claude` (`claude auth login` if you have none). The session holds only nono's phantom in `CLAUDE_CODE_OAUTH_TOKEN`. For each request to `api.anthropic.com`, nono's proxy swaps in the real access token, read on the host from `~/.claude/.credentials.json` by tender's own `bun` (`TENDER_BUN`), from `/`, under `env -i`, uncached. The session never sees the token or the file. Each session keeps the `TENDER_BUN` path it was launched with, so restart running sessions if that bun is removed (e.g. a mise-managed bun on upgrade). Codex sessions get the selected Claude source and their own `<ID>.claude` dir, so a `claude` they run works too.

Claude refreshes only inside the last 5 minutes of the access token's 8 hours, and never from an env token, so `tender runner run` refreshes your login itself: at start and every 60 s it checks the expiry, and inside that window runs `claude -p /cost` on the host (the real executable that `mise which claude` resolves to, not the mise wrapper, with a clean env, `--safe-mode`, no setting sources and tender's dir as cwd). That makes no model turn, and Claude's own lock keeps it from racing your interactive sessions. `status`, `watch` and `tail` never refresh. If `tender` is down for longer than the token has left, sessions get 503s from nono's proxy (Claude reports a server-side error) until your own Claude use or `tender` refreshes it. When the login itself reaches its time limit, run `claude auth login`; `tender` warns 3 days ahead, and a sandboxed Claude start fails once it has passed.

Unsandboxed (`none`) Claude sessions authenticate with a long-lived token instead:

```bash
claude setup-token   # prints the token; save it with:
install -m 600 /dev/stdin ~/.claude-tender/oauth-token   # paste, then Ctrl-D
```

The launch script reads it on the host and passes it as `CLAUDE_CODE_OAUTH_TOKEN`, so it never lands in the script, the prompt or the logs. An unsandboxed Claude start fails while the file is missing, empty or whitespace-only. Copying `.credentials.json` per ticket would not work: Claude rotates refresh tokens, so the copies would log each other out.

## Codex auth

For the `login` source, log Codex in with a template separate from your own:

```bash
CODEX_HOME=~/.codex-tender codex login
```

Codex uses that ChatGPT login, so sessions draw on your plan's Codex limits (Plus, Pro, Business or Enterprise), shared by all concurrent sessions. Each ticket gets its own `CODEX_HOME`, `<workspaceRoot>/<owner>/<name>/<ID>.codex`, recreated at every start from the `~/.codex-tender` template: a copy of `config.toml` (and `hooks.json`) with `[projects."<session clone>"] trust_level = "trusted"` appended unless already there, so Codex starts without its folder-trust prompt (a template it would make invalid TOML, e.g. an inline `projects` table, fails the start), `AGENTS.md` and `skills` linked to their resolved targets, and `auth.json` (0600). Sessions can read only the template's `AGENTS.md` and `skills` (unless `skills` is itself a link elsewhere; keep it a plain directory) and write none of it, so a session cannot plant config, MCP servers, hooks, instructions or transcripts for other tickets.

Only the host holds the refresh token. ChatGPT refresh tokens rotate and Codex rejects a reused one, so a copy that could refresh would log the template out. The ticket's `auth.json` holds only what an access-token login needs, copied from the template: `auth_mode`, `last_refresh` and the tokens' `id_token`, `access_token`, `account_id`, `login_owner_id` and `oauth_provenance`, with `refresh_token` set to `""` (Codex refuses the file without the key). Anything else in the template (an API key, a personal access token, Bedrock keys, fields a newer Codex adds) stays on the host. It carries the access token, which lives 10 days and which the session can read: its own credential, like the Claude token. Before copying, if the template's access token (its JWT `exp`) expires within 24 hours, `tender` refreshes it on the host: Codex has no refresh command, so `tender` runs `CODEX_HOME=~/.codex-tender codex app-server` and sends `account/read` with `refreshToken: true` (the app-server's forced refresh), waiting for the reply before closing it, under `flock` on `~/.codex-tender` so two `tender` processes never refresh at once. A refresh killed at its 60 s deadline after the server rotated the token but before Codex saved it loses the template login; log in again. If the token still expires within 24 hours afterwards, or the template has no ChatGPT login, the start fails with the fix (`CODEX_HOME=~/.codex-tender codex login`) in the log. A Claude start never fails over it; its Codex is then just not logged in. So a session starts with at least a day of token. At seed time `tender` records, in `<ID>.codex-account` beside the session-writable `<ID>.codex`, the login's `account_id` (a workspace, shared by its members), its user (the `id_token`'s `sub`) and the sha256 of the access token it wrote. Each poll, for sessions whose tmux window is open and whose record matches the template's account and user, `tender` runs the same refresh check on the template (skipped when no such session exists), lists the windows again, and for each session whose window still has the same tmux window id rewrites its `auth.json` when its access token differs from the template's and still hashes to the recorded one or the one before it (same allowlist, `refresh_token` `""`, the copy's own top-level `agent_identity` kept). The new hash is recorded first (written to a temp file and renamed), so a crash before the copy's rename leaves the old hash accepted, and a copy that already equals the template heals the record. A copy whose token the session changed itself (another `codex login`) is left alone and logged once; the copy is re-read just before the rename, but a session login landing in that sub-millisecond gap is overwritten, as is one whose window closes just after the second listing. The write goes through a no-follow descriptor on `<ID>.codex` (owned by this user) to a fresh `auth.json.tmp` (mode 600) renamed over `auth.json`; an `auth.json` that is missing, a symlink, hard-linked, not a regular file or over 64 KiB is never read or created, only logged once. Codex rereads `auth.json` before its own refresh and on a 401 and takes the new token for the same account (from the Codex source; not checked live), so a long session keeps working without a restart. A failed refresh is logged once and, since each try starts `codex app-server`, not retried for an hour unless the template changes; that wait is per `tender` process and only applies to this poll step, not to starts. Limits: a template with `cli_auth_credentials_store = "keyring"` has no `auth.json`, so nothing is refreshed; a template logged in again to a different account or user is never copied into older sessions, which keep their token until it expires; a template without both is never copied at all; a session with no record is skipped (restart the ticket to enroll). If a session still runs past expiry, Codex tries to refresh with the empty token, which fails, and its requests fail with "Your access token could not be refreshed…": the session stays open but cannot work, and likely reads as idle rather than stalled. Restart the ticket for a fresh copy.

No trust step: Claude keys folder trust on the git repository root ([docs](https://code.claude.com/docs/en/permissions#project-allow-rules-and-workspace-trust)), here the session's own clone, so trusting `~/agent-ws` or your home does not cover it. Each Claude ticket gets its own config dir, `<workspaceRoot>/<owner>/<name>/<ID>.claude`, which `tender` recreates at every start: symlinks to the template's `settings.json`, `CLAUDE.md`, `AGENTS.md`, `skills` and `plugins` (resolved, so they point at the real files), and a `.claude.json` holding only your login's onboarding and account keys (from `~/.claude.json`) plus `projects["<session clone>"].hasTrustDialogAccepted` (the documented way to trust a folder by hand) and external `CLAUDE.md` imports declined (an ancestor `~/.claude/CLAUDE.md` reads as project memory once the config dir moves), so the session starts without a dialog. The session `--settings` also set `skipDangerousModePermissionPrompt`, so bypass mode starts without its warning, and `promptSuggestionEnabled: false` ([docs](https://code.claude.com/docs/en/settings-reference#promptsuggestionenabled)), so the input line never offers a predicted prompt that someone attached to the pane could send (a `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION` in the session's environment overrides it). `~/.claude-tender` is the template, at a fixed path (one tender install per user; `~/.codex-tender` likewise): sessions can write only their own dir and read only the template's `settings.json`, `CLAUDE.md`, `AGENTS.md`, `skills/` and `plugins/` (unless `skills` is itself a link elsewhere; keep it a plain directory), so a session cannot plant hooks, instructions, MCP servers or plugins for other tickets. Anything it leaves in its own dir is gone at the next start and at cleanup.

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

A sandboxed Claude session holds only an inference-only token (nono's phantom), so Remote Control is unavailable; `sandbox: "none"` lanes use the `claude setup-token` token instead.
