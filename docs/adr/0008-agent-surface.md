# ADR 0008: agents reach the hub through the tender CLI

## Decision

- Agents use the hub through the `tender` CLI, taught by the `tender-hub` skill. There is no MCP server.
- The CLI loads the token from its file, so the agent never handles it. This is a convention, not a boundary: an unsandboxed local agent runs as the same user and can read the file.
- The hub stores no transcripts. A short hand-off summary carries what others need.

## Why

- The CLI already exists on every node, keeps the token and idempotency keys out of the agent's hands and transcript, and takes the fence from the bound session.
- A real credential boundary (the node holds the token behind a socket) waits until the convention proves insufficient.
- Storing transcripts needs repo-scoped blob routes, expiry outside backups, attribution and redaction that pattern matching cannot make complete. Worker transcripts already exist on the host.

## Options considered

- **An MCP server.** A second agent surface with its own token handling, duplicating what the CLI does.
- **curl from the skill.** It puts the token, idempotency keys and fences in the agent's transcript.
- **Storing agents' full traces on the task.** Deferred for the costs above.
