# ADR 0003: runners pull work and hold it by lease

## Decision

- Runners pull: `claim-next` long-polls and claims up to the runner's free slots. The hub never picks a runner; placement is the runner's scopes.
- A claim is held by a lease (`LEASE`), renewed in one batched call per runner (`RENEW_MS`). Claimed-but-not-started work has a shorter start lease (`START_LEASE`).
- A lapsed `working` claim gets an orphan grace (`ORPHAN_GRACE`) before the hub requeues it. Until then its holder may renew it, so a short hub outage costs no session. Runner and hub stop on the same deadline, the hub's `requeue_ms`.
- At startup a runner reports the tasks it holds, and the hub requeues its other claims at once, except intake runs.
- An intake run stops early enough (`INTAKE_CMD_MS`) that its commands end before its claim does. A process that escapes the command's process group is not contained, but the fence still refuses its writes.
- Each attempt records why it failed. Infrastructure deaths retry more often than agent faults, and provider errors (a usage or rate limit, an unreachable provider) more often still; then the task blocks (an intake task fails) and alerts its owner. A model the login cannot use blocks at once.

## Why

- Pull works behind NAT and in any pod with outbound HTTPS only, and a long poll starts a new task within about a second.
- A restarted runner frees its old work at once instead of waiting out leases. A hard crash costs one lease, not the attempt.
- A command that a crashed intake run started may still be running, so its claim must not be handed on early.
- One batched renew per runner keeps renewals from eating the hub's per-identity write limit, which would otherwise cap how many claims a runner can hold.
- A hub or laptop that comes back inside the grace loses no work.
- A crash says nothing about the agent, so it should not use up the agent's retries.
- A provider error passes with time, and the runner pauses that agent meanwhile, so its retries are cheap; a retry cannot fix a model name.

## Options considered

- **Push or WebSocket dispatch.** It needs inbound reachability or a held connection per runner, and a second way to claim.
- **Extending leases when the hub starts.** Unneeded once claims stay renewable until requeue.
