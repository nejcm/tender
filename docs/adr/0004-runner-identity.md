# ADR 0004: runners join by pool, and sessions get narrow tokens

A runner joins with a pool enrollment secret and swaps it for its own revocable identity; single-use join codes stay for single hosts. Each claim gets its own credentials: a session token bound to the task and attempt, and a single-repo GitHub App token that can be refreshed only while the claim is held. `sandbox: none` is allowed on any host.

## Why

- Single-use join codes do not fit autoscaled pods.
- A session must not act as its runner or on other tasks.
- A runner that lost its lease must not push onto the requeued branch. An already-issued App token stays valid until it expires (at most an hour); the runner empties its token file and refuses its own pushes, and that gap is accepted.
- Landlock may be missing in pods, so running without nono has to be possible. The user account or container is then the only boundary between sessions, the hub's store and its keys. That is accepted on a developer's own machine; a host that needs separation uses nono.

## Options considered

- **One shared push login on pods.** A runner with a lapsed lease could still push.
- **Sessions calling the hub with the runner's token.** A session could act as its runner.
