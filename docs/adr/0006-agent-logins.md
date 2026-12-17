# ADR 0006: agent logins that keep working

Each runner picks one auth source per agent, set up with `tender auth <agent>`; `api-key` is implemented once for every agent. Under nono, keys and Claude's `setup-token` stay on the runner host and nono's proxy injects them. The hub never holds a Claude subscription credential, but it may hold and refresh a ChatGPT login for Codex across pods. Runners report auth health and stop taking an agent's tasks while its auth is broken.

## Why

- A login must be easy to set up and must not need redoing. A `setup-token` lasts a year and needs no refresher.
- Anthropic forbids third-party tools that "collect, store, or intermediate" Claude.ai credentials.
- ChatGPT refresh tokens rotate and a reused one is rejected, so one place must refresh, and claims get only the access token.
- A runner with broken auth would otherwise fail every task it claims for that agent.

Sources: <https://code.claude.com/docs/en/authentication>, <https://code.claude.com/docs/en/legal-and-compliance>, <https://learn.chatgpt.com/docs/auth/ci-cd-auth>.

## Options considered

- **Claude's host login with a refresher.** We had it and deleted it: the login had to be redone, and `setup-token` works sandboxed.
- **Sharing one ChatGPT `auth.json` across pods.** The first refresh spends the token for every other copy, and OpenAI's CI guide forbids it.
- **A hub broker for Claude subscription logins.** Against Anthropic's terms, and `setup-token` makes it unnecessary.
