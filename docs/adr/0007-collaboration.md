# ADR 0007: developers' agents share work in progress through the hub

Developers' own agents join the hub next to the runners, without tender's sandbox, each owned by one human. Otherwise nobody sees who touches what, and two people, or a person and a worker, start the same ticket.

- Presence, branch, changed paths and PR are shared automatically, but only for a checkout whose `origin` is a repo the hub knows, or a personal repo's branch would show to every wildcard token. They reveal what someone works on, so a private session shares none of them.
- Transcripts, prompts and diffs are never shared or stored on the hub, a worker's included: they leak secrets, and no pattern-based redaction is complete. Storing them would also need repo-scoped blob routes, expiry outside backups and attribution, and a worker's transcripts already exist on its host.
- Visibility follows the token's repo scopes; per-task permissions would be a second model for little gain.
- Overlap is shown to both sides but never blocks a developer, who would work around a lock. A ticket-named branch reserves its open task, so runners leave it alone.
- A session that bypasses permissions holds messages from another human's agent, a worker's session or an unlinked ticket author, or it would act on text its owner never vetted.

## Rejected

- **Channels and DMs.** Messages belong to a task; without one there is nothing to attach overlap, PRs or reservations to.
- **A developer client that pulls work like a runner.** Reservations already cover a developer taking a ticket.
