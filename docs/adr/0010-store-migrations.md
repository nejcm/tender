# ADR 0010: the tender store migrates at start, after a backup

The tender store is the only copy of tasks, tokens and pools, so it migrates, from schema 20 on, the one v0.26.0 and v0.27.0 released. `hub serve` and `runner run` copy it aside at start, then run every pending step in one transaction: a failed upgrade leaves a store the older tender still opens, never one at a version no release reads. Every other command refuses an older store. A newer one is refused, never downgraded. [Details](../config.md#cli).

`node.db` has no migrations: it is one machine's own state, never the only copy of a task, so a schema change means deleting it.

## Rejected

- **A `hub migrate` command.** One more step to forget at an upgrade.
- **A migration library or table.** `user_version` already records the schema, and a step is a function.
