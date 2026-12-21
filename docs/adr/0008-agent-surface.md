# ADR 0008: agents reach the hub through the tender CLI

Agents use the hub through the `tender` CLI, taught by the `tender-hub` skill; there is no MCP server. The CLI reads the token from its file so the agent never handles it, which is a convention, not a boundary: an unsandboxed local agent runs as the same user and can read the file. On a remote hub, the CLI also refuses hub writes with a human's `tdo_` token when run inside a live registered agent session — again a convention, not a boundary. The hub stores no transcripts.

## Why

- The CLI already exists on every node, keeps the token and idempotency keys out of the agent's transcript, and takes the fence from the bound session.
- A real credential boundary (the node holding the token behind a socket) waits until the convention proves insufficient.
- Storing transcripts needs repo-scoped blob routes, expiry outside backups, attribution, and redaction that pattern matching cannot make complete. Worker transcripts already exist on the host.

## Options considered

- **An MCP server.** A second agent surface with its own token handling, duplicating the CLI.
- **curl from the skill.** It puts the token, idempotency keys and fences in the agent's transcript.
- **Storing agents' full traces on the task.** Deferred for the costs above.
