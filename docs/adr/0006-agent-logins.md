# ADR 0006: agent logins that keep working

## Decision

- Each runner has one auth source per agent:
  - `api-key`, for any agent; an unsandboxed session sees the real key.
  - `token` (Claude `setup-token`), Claude's default.
  - `login` (the host's own login), Codex's default on a single host.
  - `hub`, a ChatGPT login the hub holds and refreshes for Codex across pods.
- Under nono, `api-key` and Claude's `token` resolve on the runner host into what nono's proxy injects, and the sandbox holds only a placeholder. Codex's `login` and `hub` sources hand the session a real access token, and an unsandboxed session sees the real credential.
- `tender auth <agent>` sets up or redoes a source. A pod runs it at startup to read a `token` or `api-key` secret from env, and the runner itself never reads env.
- Runners report each agent's auth health with their heartbeat. A runner whose auth for an agent is broken stops taking that agent's tasks (it hands back any it is granted), and the owner is alerted before a known expiry.
- Auth is one member of the agent contract, and `api-key` is implemented once for every agent.

## Why

- Logins must be easy to set up and must not need redoing. A `setup-token` lasts a year and needs no refresher.
- Anthropic forbids third-party tools that "collect, store, or intermediate" Claude.ai credentials, so the hub never holds Claude subscription tokens.
- ChatGPT refresh tokens rotate and a reused one is rejected, so one place must refresh, and claims get only the access token.

Sources: <https://code.claude.com/docs/en/authentication>, <https://code.claude.com/docs/en/legal-and-compliance>, <https://learn.chatgpt.com/docs/auth/ci-cd-auth>.

## Options considered

- **Claude's host login with a refresher.** It had to be redone, and the refresher was deleted once `setup-token` worked sandboxed.
- **Sharing one ChatGPT `auth.json` across pods.** The first refresh spends the token for every other copy, and OpenAI's CI guide forbids it.
- **A hub broker for Claude subscription logins.** Against Anthropic's terms, and `setup-token` makes it unnecessary.
