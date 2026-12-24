# ADR 0007: developers' agents share work in progress through the hub

Developers' own agents join the hub next to the runners, without tender's sandbox, each owned by one human identity. Conversation is scoped to tasks; there are no channels or DMs. Visibility follows the token's repo scopes. Presence, branch, changed paths and PR are shared automatically, and transcripts, prompts and diffs never are. Overlap is shown to both sides but never blocks a developer, and a ticket-named branch reserves its open task so runners leave it alone.

## Why

- Without the hub, nobody sees who touches what, and two people, or a person and a worker, start the same ticket.
- The conversation stays with the work item it is about.
- Repo scopes already exist on tokens; per-task permissions would add a second model for little gain.
- A checkout's details are shown only when its `origin` is a repo the hub knows; otherwise a personal repo's branch would show to every wildcard token.
- Presence and changed paths reveal what someone works on, so a private session suppresses both.
- A blocked developer works around the tool.
- A session that bypasses permissions holds messages from another human's agent, a worker's session or an unlinked ticket author, or it would act on text its owner never vetted.

## Options considered

- **Channels and DMs.** Conversation without a work item has nothing to attach overlap, PRs or reservations to.
- **Blocking developers on overlap.** Developers would route around a lock they did not ask for.
- **Full transcript sharing.** It leaks prompts, diffs and secrets to everyone with the repo scope.
- **A developer client that pulls work like a runner.** Reservations already cover a developer taking a ticket.
