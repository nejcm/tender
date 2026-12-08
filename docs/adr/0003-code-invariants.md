# ADR 0003: invariants the code relies on

## Context

These decisions were recorded only as code comments next to the code that depends on them. Cross-module decisions live here instead, beside the decisions they build on. Decisions that belong to the roles split are in [ADR 0002](0002-roles-split.md): the in-process hub, the hub as the only tracker reader and writer, session tokens and the hub-held Codex login.

## Decisions

| Topic | Decision | Where it shows |
|---|---|---|
| Done goes through the gate | Only the hub's gate moves a task to `done` and closes its ticket. An agent's report stops at `in_review` or `failed`, and no runner or session calls `Tracker.done`. | `src/hub/gate.ts` `close`, `src/hub/tasks.ts` `OUTCOMES` |
| Stores have no migrations | `hub.db` and `node.db` are created whole in an empty file. Any schema change bumps `user_version`, and a store at another version must be deleted (alpha: no backwards compatibility). | `src/db.ts` `SCHEMA` |
| A session reaches the hub by its runner's hub kind | Behind a remote hub, a session calls the hub with a token bound to its own attempt, removed once no claim backs it. Behind a local (in-process) hub there is no listener, so the session goes through its runner's run files. | `src/node/claim-files.ts` `seat` |
| Roles meet in two files | Only `src/local.ts` and `tender.ts` compose hub and runner code in one process. Runner and developer code read only id shapes and secret names from the tracker registry. Intake, the judge and guardrails keep their hub halves in `src/intake.ts`, `src/judge.ts` and `src/guardrail.ts`, and runners share only the wire format in `src/intake-protocol.ts`. | `tests/boundary.test.ts` `HUB_SIDE` |

## Consequences

- A change that lets a runner, a session or an agent report end a ticket breaks the gate's merge checks. Route it through the gate instead.
- A schema change needs no migration code, and existing stores are deleted on upgrade.
- The boundary test enforces the role rule. The other three rows are enforced only by review.
