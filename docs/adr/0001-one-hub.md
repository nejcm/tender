# ADR 0001: one hub coordinates every runner and developer

Each company runs one self-hosted hub, and every runner and developer client goes through it; solo use runs the same hub in-process. The hub is a single instance on a local SQLite file and never runs repo code or an agent: intake scripts and the judge are tasks that runners claim.

## Why

- Nothing is worked twice only if every claim goes through one place.
- Trust, reservations and the inbox key on ownership, and a hub per team would split the overlap view.
- One code path is simpler than a tracker-polling mode beside a hub mode; the two used to differ in about 50 branches.
- The hub holds every tracker key and the store, so it must not run code a repo or an agent controls.
- No deployment needs more than one instance yet, so recovery is a restore from backup.

## Options considered

- **Direct (tracker-polling) runner mode beside the hub.** We had it and deleted it: two code paths, and a runner holding tracker keys.
- **Adopting Vercel Board.** Its model is channel-first, and it would replace the hub's leases, fences, gate and tracker outbox rather than build on them. Task and event shapes stay bridgeable instead.
- **A hub per team.** It splits the overlap view.
- **A remote database and failover.** Not needed yet.
