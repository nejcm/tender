# ADR 0002: the hub owns tracker access and the gate owns done

Only the hub reads and writes trackers; runners hold no tracker credentials and report through hub artifacts and asks, which the hub mirrors. One gate merges both worker PRs and developer PRs linked to a held task, and only the gate closes a ticket; an agent's report never does.

## Why

- One writer dedupes and orders comments, and pods carry no tracker keys.
- One merge path applies the same rules to people and agents, so there is no second path to audit.

## Options considered

- **Runners writing trackers directly, the hub only for hosts that opt in.** It left tracker keys on every worker and two write paths.
- **Letting an agent's report end a ticket's task.** It would skip the gate's checks.
