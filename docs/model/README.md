# Hub task model

[HubTask.tla](HubTask.tla) is a TLA+ model of one hub task (`src/hub/tasks.ts`, `gate.ts`, `outbox.ts`) worked by two nodes (`src/node/worker.ts`), as of main after #142 plus phase 7a's feedback rounds. It covers:

- **Claims and fencing:** claim, a lost claim answer replayed by its idempotency key, lease expiry, a renew that takes a lapsed lease and revives its own orphan until the requeue, orphan sweep and requeue (blocked after `MaxOrphaned` orphanings until a human reopens; the model keeps one fault class with one retry, where the hub allows 3 infra and 1 agent retry), and proof of exit, which an old fence cannot use to change the task.
- **Standing:** a session starts, and `resume` reopens a held attempt, only after the hub confirms a live lease. A session stopped while its question waits (`runner.releaseWaitingAfter`) is restarted the same way, through `seated` and `resumed`, on the attempt it kept, so the hub's transitions and the model are unchanged.
- **Hand-off:** `tender runner open` labels the ticket itself, only with a park target from the hub; `resume` keeps the label; only a human removes it.
- **Park and deliver:** a holder queues a park through the outbox only under a live lease; delivery applies it while its attempt still holds the task (an orphan not yet requeued included) or is in review, and an undelivered park of the current attempt holds the gate as the label does.
- **Reserve and session claims:** a human reserves an open, unclaimed task (`reserve`). A developer's session claims with `session` and releases its claim, loses it to a refused renew, or has its lapsed claim reopened by the sweep, reserved for its owner; a worker node's lapse (an interactive node's worker included, which may hold a reserved task) is orphaned as before.
- **Hub-linked PRs:** `DevLinksPR` is the hub reporting `in_review` on a session claim's own attempt when it links the developer's PR (`settle` in `src/hub/intake.ts`). `PinUnmergeable` blocks that review when its PR can no longer merge (not modeled: `gate.ts` also blocks a worker's review whose PR closed unmerged, or merged into another base, on an open ticket, puts it back in review once that PR is open or merged into the base, and cancels it once the ticket closes with the PR in neither state), never moving it to another PR, and `PinFixed` (`pinned` in `src/hub/tasks.ts`) puts back only the attempt it blocked (`pinFence`), so a task blocked any other way stays blocked. While so blocked, a human may merge its PR, a queued park of that attempt is still delivered, and a closed ticket does not cancel it.
- **Gate:** approve, merge, send back, a human merge, cancel, reopen, and the tracker closing, taking or readying the ticket.
- **Feedback rounds (phase 7a):** a worker's PR report ends its claim and stops its session. `GateOpensRound` reopens a worker's reviewed task (never a session's) for any node, only with no label and no queued park of that attempt; the round's claim keeps a merge of its PR; a human may merge the PR during any round, and a closed ticket cancels no round itself; `DropRound` puts a round in any state whose PR merged back in review, held by the node that reported it, past a new fence once a claim since the round opened moved it (in `gate.ts`, the task's attempt is no longer the reporter's), for the gate to close (not modeled: in `gate.ts` a closed ticket drops it the same way and is then canceled, and a PR closed unmerged drops it and blocks it the next round); a twice-orphaned round so leaves `blocked`, which `TwiceOrphanedStaysBlocked` allows only into review or done, once its PR merged; a cancel ends the round.

The model's `st = "orphaned"` with `requeueOk` is the hub's `requeued` state, and without it `orphaned`; a task blocked on its PR (`PinBlocked`) is one with `block_cause` `pr_unmergeable`.

The hub's pause flag (`paused`, [hub API](../hub-api.md#pause)) is the label of a task with no ticket; the model is not extended for it.

Invariants, in [HubTask.cfg](HubTask.cfg): only the gate sets done, at most one live claim, an old fence changes nothing, an attempt once taken over is never merged by the gate before a human removes the label nor ahead of its own queued park, a task a human canceled never starts again, a twice-orphaned task stays blocked (or canceled) until a human reopens it, or merges its PR and it goes through review, it is requeued at most once until its owner reopens it, a held task is never reserved, at most one live claim counting the developer's, a session claim is never orphaned, a requeued task is held by nothing until claimed again, no feedback round opens over a hand-off's label or a queued park of the reviewed attempt, and a task in review always has a holder.

## Running

With tla2tools 1.7.4 and `java` on the path, [run.sh](run.sh) copies the spec into a temporary directory and runs TLC there:

```sh
TLA2TOOLS=path/to/tla2tools.jar docs/model/run.sh
```

Last result: 9,566,463 states generated, 1,805,194 distinct, no error.

## Mutants

Each [mut/](mut) patch adds one deliberate bug to the spec; `run.sh <mutant>` applies it before running TLC, and `run.sh <mutant> <invariant>` also drops that invariant from the config. TLC stops at the first violated invariant, so the three label and park mutants, which first trip `RoundNeverOverAHold`, run with it dropped to show their target catching them.

| Mutant | Change | Result |
| --- | --- | --- |
| `no-label-on-open` | `open` leaves the label as it was | with `RoundNeverOverAHold` dropped, `TakenOverNeverMergedByGate` violated |
| `resume-unlabels` | `resume` removes the label | with `RoundNeverOverAHold` dropped, `TakenOverNeverMergedByGate` violated |
| `park-no-fence` | a queued park no longer holds the gate | with `RoundNeverOverAHold` dropped, `TakenOverNeverMergedByGate` violated |
| `start-no-lease` | a start needs only to be the last holder at its fence, with no live lease, even when the task is canceled | `CanceledNeverStartsAgain` violated |
| `reserve-held` | `reserve` drops its `open` guard, so a held task can be reserved | `HeldNeverReserved` violated |
| `session-orphans` | the sweep orphans a lapsed session claim as it does a worker's | `SessionClaimNeverOrphaned` violated |
| `pin-any-block` | `PinFixed` puts any hub-blocked task back in review, not only the attempt whose PR blocked it | `TwiceOrphanedStaysBlocked` violated |
| `renew-after-requeue` | `renew` revives an orphan after the sweep requeued it | `RequeuedNeverHeld` violated |
| `round-over-hold` | `GateOpensRound` drops its `~Parked` guard | `RoundNeverOverAHold` violated |
| `drop-round-no-holder` | `DropRound` leaves the task in review with no holder | `ReviewHasAHolder` violated |
| `resume-any-attempt` | `resume` drops the marker whatever the task's state, not only for the holder or the reviewed attempt | survives (2,042,514 distinct states), as expected: no invariant constrains the marker; the gate's hold is the label, which `resume` leaves alone |
