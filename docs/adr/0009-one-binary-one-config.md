# ADR 0009: one binary, one config, enforced layering

tender is one repo and one binary with role subcommands, configured by one `tender.json` whose role sections are strict. `tests/boundary.test.ts` enforces which modules each role may import. `node.db` has no migrations: a schema change bumps its version, and an old file must be deleted. The tender store migrates; see [ADR 0010](0010-store-migrations.md).

## Why

- Separate repos would have to version the shared types, store and protocol, which buys nothing while tender is in alpha.
- One file keeps solo use, where hub and runner run together, to one config, and a key a role does not read is an error that names it instead of being silently ignored.
- The role split erodes without a check.
- `node.db` is one machine's own state, never the only copy of a task, so deleting it is cheaper than migration code.

## Options considered

- **Separate repos or binaries per role.** Worth it only if size or dependencies (OpenTUI, nono) ever hurt the developer install.
- **One config file per role.** A solo host needs hub and runner together.
