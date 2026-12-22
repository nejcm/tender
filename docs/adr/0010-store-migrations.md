# ADR 0010: the tender store migrates at start, after a backup

The tender store (`hub.db`, else `tender.db`) migrates from schema 20 on. `hub serve` and `runner run` do it at start, before anything opens the store: they copy it to `<store>.v<schema>.bak`, then run every pending step in one transaction. Every other command refuses an older store and names those two. A newer store is refused, never downgraded. `node.db` has no migrations.

## Why

- The store is the only copy of tasks, tokens and pools, so deleting it on every schema change costs a deployed hub everything.
- The floor is schema 20, which v0.26.0 and v0.27.0 released, so the first steps and their test run on a schema real stores have.
- One transaction for all steps: a failed upgrade leaves a store the older tender still opens, never one at a version no release reads.
- Only those two commands migrate because they hold the exclusive lock of the store, or of the workspace. A run with a hub URL holds only the workspace's, so it takes the store's too, and leaves the store alone when a hub holds it. Such a run does not read the store, so a failed migration does not stop it. Both take `<store>.admin.lock` alone while they migrate, so no admin command writes meanwhile.
- The copy has its own name because the hourly backup replaces `<store>.bak` and thins the older copies in `<store>.backups/`. It is made even of a store whose migration then fails, since the older tender can restore it, and it never replaces a different copy: that one moves to `.bak.1`, so the store as it was before a hand edit survives. An unchanged store gives the same bytes, so a service that retries a refused start adds no copies.
- Runner names that clash once case is ignored (new in schema 21) stop the upgrade, by name. Which one keeps the name decides where `runner:<name>` tickets go, so a person renames them.
- `hub backup` and `hub restore` take any schema from the floor on. Backup dry-runs the migration on its copy, so a good `<store>.bak` is one this tender can restore; restore migrates its staged copy before it replaces the store.
- A runner host's `tender.db` is the same store, so it migrates by the same path. `node.db` is one machine's own state: delete it and join again.

## Rebuilding a table

SQLite cannot change a `CHECK` or drop a constraint in place. A step that must: create the new table under another name, `INSERT … SELECT` the rows, drop the old table, rename the new one, then recreate that table's indexes and, for `tasks`, its triggers `tasks_unread` and `tasks_round_closed`, which the drop removed. The schema has no foreign keys, so there is no enforcement to turn off. The step holds its SQL as it is at release, not a constant `sql` shares, since a later edit would change it.

## Options considered

- **Delete the store on a schema change.** What ADR 0009 chose while nobody ran a hub.
- **Start the steps at schema 23.** Every store from before the loop is lost, and the loop is first used on real data at the next change.
- **One transaction per step.** A failure half-way leaves a store that neither tender opens.
- **A `hub migrate` command.** One more step to forget at an upgrade; the start does it.
- **Rename or disable clashing runners automatically.** It would route tickets to a runner nobody chose.
- **A migration library or a migrations table.** `user_version` already records the schema, and a step is a function.
