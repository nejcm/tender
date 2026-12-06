# Hub task model

[HubTask.tla](HubTask.tla) is a TLA+ model of one hub task (`src/hub/tasks.ts`, `gate.ts`, `outbox.ts`) worked by two nodes (`src/node/worker.ts`), as of main after #142. It covers:

- **Claims and fencing:** claim, a lost claim answer replayed by its idempotency key, lease expiry, a renew that takes a lapsed lease and revives its own orphan until the requeue, orphan sweep and requeue (blocked after `MaxOrphaned` orphanings until a human reopens; the model keeps one fault class with one retry, where the hub allows 3 infra and 1 agent retry), and proof of exit, which an old fence cannot use to change the task.
- **Standing:** a session starts, and `resume` reopens a held attempt, only after the hub confirms a live lease.
- **Hand-off:** `tender runner open` labels the ticket itself, only with a park target from the hub; `resume` keeps the label; only a human removes it.
- **Park and deliver:** a holder queues a park through the outbox only under a live lease; delivery applies it while its attempt still holds the task (an orphan not yet requeued included) or is in review, and an undelivered park of the current attempt holds the gate as the label does.
- **Reserve and session claims:** a human reserves an open, unclaimed task (`reserve`). A developer's session claims with `session` and releases its claim, loses it to a refused renew, or has its lapsed claim reopened by the sweep, reserved for its owner; a worker node's lapse (an interactive node's worker included, which may hold a reserved task) is orphaned as before.
- **Hub-linked PRs:** `DevLinksPR` is the hub reporting `in_review` on a session claim's own attempt when it links the developer's PR (`settle` in `src/hub/intake.ts`). `PinUnmergeable` blocks that review when its PR can no longer merge, never moving it to another PR, and `PinFixed` (`pinned` in `src/hub/tasks.ts`) puts back only the attempt it blocked (`pinFence`), so a task blocked any other way stays blocked. While so blocked, a human may merge its PR, a queued park of that attempt is still delivered, and a closed ticket does not cancel it.
- **Gate:** approve, merge, send back, a human merge, cancel, reopen, and the tracker closing, taking or readying the ticket.

The hub's pause flag (`paused`, [hub API](../hub-api.md#pause)) is the label of a task with no ticket; the model is not extended for it.

Invariants, in [HubTask.cfg](HubTask.cfg): only the gate sets done, at most one live claim, an old fence changes nothing, an attempt once taken over is never merged by the gate before a human removes the label nor ahead of its own queued park, a task a human canceled never starts again, a twice-orphaned task stays blocked (or canceled) until a human reopens it, it is requeued at most once until its owner reopens it, a held task is never reserved, at most one live claim counting the developer's, a session claim is never orphaned, and a requeued task is held by nothing until claimed again.

## Running

With tla2tools 1.7.4, inside the spec's directory (TLC resolves the spec from the cwd):

```sh
java -cp tla2tools.jar tlc2.TLC -workers auto -metadir states HubTask.tla
```

Last result: 5,750,776 states generated, 1,037,502 distinct, no error.

## Mutants

Each [mut/](mut) directory is the spec with one deliberate bug; run it the same way inside that directory.

| Mutant | Change | Result |
| --- | --- | --- |
| `no-label-on-open` | `open` leaves the label as it was | `TakenOverNeverMergedByGate` violated |
| `resume-unlabels` | `resume` removes the label | `TakenOverNeverMergedByGate` violated |
| `park-no-fence` | a queued park no longer holds the gate | `TakenOverNeverMergedByGate` violated |
| `start-no-lease` | a start needs only to be the last holder at its fence, with no live lease, even when the task is canceled | `CanceledNeverStartsAgain` violated |
| `reserve-held` | `reserve` drops its `open` guard, so a held task can be reserved | `HeldNeverReserved` violated |
| `session-orphans` | the sweep orphans a lapsed session claim as it does a worker's | `SessionClaimNeverOrphaned` violated |
| `pin-any-block` | `PinFixed` puts any hub-blocked task back in review, not only the attempt whose PR blocked it | `TwiceOrphanedStaysBlocked` violated |
| `renew-after-requeue` | `renew` revives an orphan after the sweep requeued it | `RequeuedNeverHeld` violated |
| `resume-any-attempt` | `resume` drops the marker whatever the task's state, not only for the holder or the reviewed attempt | survives (217,008 distinct states), as expected: no invariant constrains the marker; the gate's hold is the label, which `resume` leaves alone |
