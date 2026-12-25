# ADR 0006: agent logins that keep working

Each runner picks one auth source per agent. Under nono, API keys and Claude's `setup-token` stay on the runner host and nono's proxy injects them. The hub never holds a Claude subscription credential, because Anthropic forbids third-party tools that "collect, store, or intermediate" Claude.ai credentials. It may hold a ChatGPT login for Codex: refresh tokens rotate and a reused one is rejected, so one place must refresh, and claims get only the access token. A runner stops taking an agent's tasks while its auth is broken, or it would fail every one it claims.

Sources: <https://code.claude.com/docs/en/authentication>, <https://code.claude.com/docs/en/legal-and-compliance>, <https://learn.chatgpt.com/docs/auth/ci-cd-auth>.

## Rejected

- **Claude's host login with a refresher.** We had it and deleted it: the login had to be redone, while a `setup-token` lasts a year and works sandboxed.
- **Sharing one ChatGPT `auth.json` across pods.** The first refresh spends the token for every other copy, and OpenAI's CI guide forbids it.
