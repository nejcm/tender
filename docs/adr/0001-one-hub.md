# ADR 0001: one hub claims, writes trackers and merges

Each company runs one self-hosted hub, a single instance on a local SQLite file; solo use runs the same hub in-process. Every runner and developer client goes through it. Only the hub reads and writes trackers, so runners need no tracker keys. One gate merges both worker PRs and developer PRs linked to a task, and only it closes a ticket: an agent's report never does. The hub holds every tracker key, so it never runs repo code or an agent: intake scripts and the judge are tasks that runners claim.

Nothing is worked twice only if every claim goes through one place, one writer can dedupe and order comments, and one merge path leaves no second one to audit.

## Rejected

- **Runners that poll and write trackers themselves.** We had this mode and deleted it: two code paths, two write paths, and tracker keys on every worker.
- **A hub per team.** Trust, reservations and the inbox key on ownership, and it would split the overlap view.
- **Adopting Vercel Board.** It is channel-first and would replace the leases, fences, gate and outbox, not carry them.
- **A remote database and failover.** No deployment needs more than one instance yet; recovery is a restore from backup.
