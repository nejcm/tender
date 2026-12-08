# ADR 0001: one hub coordinates every runner and developer

## Decision

- Each company runs one self-hosted hub. Every runner and every developer client goes through it.
- Solo use runs the same hub in-process. Pointing a host at a remote hub is a config change.
- The hub is one instance on a local SQLite file, and recovery is a restore from backup.
- The hub never runs repo code or an agent. Intake scripts and the judge are a task kind that runners claim; the hub schedules them and files their results.

## Why

- Nothing is worked twice only if every claim goes through one place.
- Ownership is what trust, reservations and the inbox key on. A hub per team would split the overlap view.
- One code path is simpler than a direct tracker-polling mode beside a hub mode; the two used to differ in about 50 branches.
- No deployment needs more than one instance yet.
- The hub holds every tracker key and the store, so it must not run code a repo or an agent controls.

## Options considered

- **Direct (tracker-polling) runner mode beside the hub.** Deleted: two code paths, and a runner with tracker keys.
- **Adopting Vercel Board.** Its model is channel-first, and it would replace the hub's leases, fences, gate and tracker outbox rather than build on them. Task and event shapes stay bridgeable instead.
- **A hub per team.** It splits the overlap view.
- **A remote database and failover.** Not needed yet.
