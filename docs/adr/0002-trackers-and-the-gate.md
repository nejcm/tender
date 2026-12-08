# ADR 0002: the hub owns tracker access and the gate owns done

## Decision

- Only the hub reads trackers (intake, webhooks) and writes them. Runners hold no tracker credentials.
- Phases, findings and questions are hub artifacts and asks, which the hub mirrors to the tracker.
- One gate, under the repo's `autoMerge`, merges worker PRs and developer PRs linked to a held task. Only the gate closes a ticket and moves its task to `done`; an agent's report never does. (A finished intake run is a hub-only task and ends without the gate.)

## Why

- One writer dedupes and orders comments, and pods carry no tracker keys.
- One merge path applies the same rules to people and agents, and there is no second path to audit.

## Options considered

- **Runners writing trackers directly, with the hub writing only for hosts that opt in.** It left tracker keys on every worker and two write paths.
- **Letting an agent's report end a ticket's task.** It would skip the gate's checks.
