# ADR 0003: runners pull work and hold it by lease

Runners long-poll the hub and claim work for their free slots; the hub never picks a runner, and a runner's scopes decide placement. A claim is a lease the runner renews in one batched call. A lapsed claim gets a grace period before it is requeued, a restarted runner frees its old claims at once, and failed attempts retry by cause: infrastructure deaths and provider errors more often than agent faults.

## Why

- Pull works behind NAT and in a pod with outbound HTTPS only, and a long poll still starts a task within about a second.
- A hub or laptop that comes back inside the grace loses no session; a hard crash costs one lease, not the attempt.
- A command a crashed intake run started may still be running, so its claim must not be handed on before that command's own deadline.
- One batched renew keeps renewals inside the hub's per-identity write limit, which would otherwise cap how many claims a runner holds.
- A crash says nothing about the agent, and a provider error passes with time, so neither should use up the agent's retries. A retry cannot fix a model name, so that blocks at once.

## Options considered

- **Push or WebSocket dispatch.** It needs inbound reachability or a held connection per runner, and a second way to claim.
- **Extending leases when the hub starts.** Unneeded once claims stay renewable until requeue.
