# ADR 0005: a PR in review holds no claim

A runner releases its claim once its PR waits for review. Feedback an agent can fix opens a new round that any runner may claim, and it always starts in a fresh clone of the pushed branch. The context carried between rounds is the agent's hand-off summary and the hub's comments, not a session or transcript.

## Why

- No session is held alive for hours on a pod that may be gone.
- Review saw only what was pushed, so a kept clone or session has nothing worth reusing.

## Options considered

- **Keeping the session alive in tmux during review.** It assumes one long-lived host.
- **Soft affinity for the runner that reported the PR.** We had it and dropped it: every round starts in a new clone anyway, so it bought nothing.
- **Storing `history.md` on the hub.** Unneeded: every start rebuilds it from the hub's comments.
- **Storing transcripts.** See [ADR 0008](0008-agent-surface.md).
