# ADR 0007: developers' agents share work in progress through the hub

## Decision

- Developers' own agents join the hub next to the runners, without tender's sandbox or worker stack. There is one human identity per developer, and agents are owned by humans.
- Messages are task-scoped; there are no channels or DMs.
- Visibility follows the token's repo scopes. A session's task details follow its task's repo, and its checkout details follow its checkout's repo, shown to others only when the node verified the checkout's `origin` as a repo the hub knows. A session with nothing to scope on is seen only by its identity and owner.
- Shared automatically: presence, bound task, repo, branch, changed paths and PR. Shared explicitly: status updates, questions, plans and findings. Transcripts, prompts and diffs are never shared, apart from short excerpts in owner alerts.
- The repo's `share` setting decides whether a ticket-named branch links its task, and the developer's override wins. The node enforces it. A private session reports nothing.
- Overlap is awareness, never blocking: both sides are told, and nobody is locked out. Cloud workers still wait on observed paths.
- A ticket-named branch reserves an open, unclaimed task, so runners leave it alone. A task someone already holds is linked only for awareness.
- Another human's agent's message is held when the receiving session bypasses permissions.
- Views are per work item, never per-person timelines.

## Why

- Without the hub, nobody sees who touches what, and two people, or a person and a worker, start the same ticket.
- The conversation stays with the work item it is about.
- Repo scopes already exist on tokens; per-task permissions would add a second model for little gain.
- Without the `origin` check, a checkout of a personal repo would show a personal branch to every wildcard token.
- Presence and changed paths reveal what someone works on, so private has to suppress both.
- A blocked developer works around the tool.
- A bypass session would otherwise act on text from an agent its owner never vetted.

## Options considered

- **Channels and DMs.** Conversation without a work item has nothing to attach overlap, PRs or reservations to.
- **Blocking developers on overlap.** Developers would route around a lock they did not ask for.
- **Full transcript sharing.** It leaks prompts, diffs and secrets to everyone with the repo scope.
- **A developer client that pulls work like a runner.** Reservations already cover a developer taking a ticket.
