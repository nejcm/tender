# ADR 0005: a PR in review holds no claim

A runner releases its claim once its PR waits for review, so no session is held for hours on a pod that may be gone. Feedback an agent can fix opens a new round that any runner may claim, always in a fresh clone of the pushed branch: review saw only what was pushed. Rounds share the agent's hand-off note and the hub's comments, not a session or transcript ([ADR 0007](0007-collaboration.md)).

## Rejected

- **Keeping the session alive during review.** It assumes one long-lived host.
- **Preferring the runner that reported the PR.** We had it and dropped it: every round starts in a new clone, so it bought nothing.
