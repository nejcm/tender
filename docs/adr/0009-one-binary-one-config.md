# ADR 0009: one binary, one config, enforced layering

## Decision

- One repo and one compiled `tender` binary with role subcommands (`hub …`, `runner …`); developer commands stay top-level ([CLI](../config.md#cli)).
- One `tender.json` with strict `hub`, `runner` and `dev` sections; the few keys both hub and runner read stay top-level. A runner with no hub URL uses the in-process hub built from the `hub` section.
- `tests/boundary.test.ts` enforces which modules each role may import. Only `src/local.ts` and `tender.ts` compose hub and runner code in one process.
- Stores have no migrations: a schema change bumps the store's version, and a store at another version must be deleted.

## Why

- Shared types, store and protocol would need versioning across repos for no gain while tender is in alpha.
- A key that means nothing for a role is an error that names it, not silently ignored, and one file keeps solo use to one config.
- The split erodes without a check.
- While nobody runs a hub, rebuilding a store is cheaper than migration code.

## Options considered

- **Separate repos or binaries per role.** Only if size or dependencies (OpenTUI, nono) ever hurt the developer install.
- **Three config files.** A solo host needs hub and runner together.
