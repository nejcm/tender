# ADR 0004: runners join by pool, and sessions get narrow tokens

## Decision

- A runner joins with a pool enrollment secret scoped to repos, kinds and an instance count, and exchanges it for its own identity and token. Each is listed in `team` and `status` and is revocable alone. Join codes stay for single hosts.
- Behind a remote hub, a runner mints a session token per claim, bound to (task, attempt). It reaches only an allowlist of routes on its own task, writes only under the attempt's live hold, dies with the attempt and never counts as the runner. Behind a local hub there is no listener, so sessions go through the runner's run files.
- Remote runners push and open PRs only with a per-claim, single-repo GitHub App token, refreshable only with the live fence.
- A runner may run without nono (`sandbox: none`) only one session at a time. A host that runs both the hub and a runner must use nono.

## Why

- Single-use join codes do not fit autoscaled pods.
- A session must not act as its runner or on other tasks, and a local hub needs no network path into the sandbox.
- A runner that lost its lease must not be able to push onto the requeued branch. It empties the claim's token file and refuses its own pushes, but a token already issued stays valid until it expires (at most an hour), and nothing revokes it.
- Landlock may be missing in pods, so `none` has to be possible. Then the container is the only boundary, which holds for one session, and next to the hub it would expose `hub.db` and the hub's keys.

## Options considered

- **One shared push login on pods.** A lost lease could still push.
- **Session calls with the runner's own token.** A session could act as its runner.
