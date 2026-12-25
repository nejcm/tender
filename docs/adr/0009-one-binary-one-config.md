# ADR 0009: one binary, one config, enforced layering

tender is one repo and one binary with role subcommands, configured by one `tender.json` whose role sections are strict. Separate repos or binaries would have to version the shared types, store and protocol; that is worth it only if size or dependencies (OpenTUI, nono) ever hurt the developer install. A solo host runs hub and runner together, so one file keeps it to one config.

The role split erodes without a check, so `tests/boundary.test.ts` enforces which modules each role may import.
