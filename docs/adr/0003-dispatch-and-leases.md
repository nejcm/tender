# ADR 0003: runners pull work and hold it by lease

Runners long-poll the hub and claim tasks for their free slots; the hub never picks a runner. A claim is a lease the runner renews. A lapsed claim waits out a grace period before it is requeued, so a hub or laptop that comes back in time loses no session. Failed attempts retry by cause: infrastructure deaths and provider errors more often than agent faults, since they say nothing about the agent, and a wrong model name blocks at once, since a retry cannot fix it.

Pull works behind NAT and in a pod with outbound HTTPS only, and a long poll still starts a task within about a second.

## Rejected

- **Push or WebSocket dispatch.** It needs inbound reachability or a held connection per runner, and a second way to claim.
