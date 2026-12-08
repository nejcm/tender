# ADR 0005: a PR in review holds no claim

## Decision

- A runner releases its claim once a PR waits for review.
- Agent-fixable feedback opens a new round, a claim any runner may take at once. The round starts in a fresh clone of the pushed branch ([lifecycle](../lifecycle.md)).
- Run notes are the agent-written hand-off summary (`.tender/run/handoff.md`), stored on the hub as the task's one `notes` artifact, latest only (`MAX_NOTES_ARTIFACT`).

## Why

- No session is held alive for hours on a pod that may be gone.
- Only what was pushed was reviewed, so a kept clone or session has nothing worth reusing.
- The next runner gets the context it needs without the hub storing transcripts.

## Options considered

- **Keeping the session alive in tmux during review.** It assumes one long-lived host.
- **Soft affinity for the runner that reported the PR.** Dropped: every round starts in a new clone anyway, so it bought nothing.
- **Storing `history.md`.** Unneeded: every start rebuilds it from the hub's comments.
- **Storing transcripts.** See [ADR 0008](0008-agent-surface.md).
