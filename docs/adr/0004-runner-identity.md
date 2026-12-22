# ADR 0004: runners join by pool, and sessions get narrow tokens

A runner joins with a pool enrollment secret and swaps it for its own revocable identity; single-use join codes stay for single hosts. Each claim gets its own credentials: a session token bound to the task and attempt, and, with `hub.githubApp`, a single-repo GitHub App token that can be refreshed only while the claim is held; without the App its session pushes with the runner host's own GitHub login. A joined token lasts 30 days unused and 365 days in all, for a worker and a laptop alike; `tender status` and `tender runner doctor` warn in the last 14 days, and a human mints the next join code. `sandbox: none` is allowed on any host.

## Why

- Single-use join codes do not fit autoscaled pods.
- A session must not act as its runner or on other tasks.
- A runner that lost its lease must not push onto the requeued branch. An already-issued App token stays valid until it expires (at most an hour); the runner empties its token file and refuses its own pushes, and that gap is accepted. Without the App there is no token to expire: the runner still refuses its own pushes, and only stopping the session ends the session's.
- Landlock may be missing in pods, so running without nono has to be possible. The user account or container is then the only boundary between sessions, the hub's store and its keys. That is accepted on a developer's own machine; a host that needs separation uses nono.
- A day unused ended the token of every machine switched off over a weekend, and each needed a human on the hub host. 30 days covers a holiday, and 365 days matches owner and pool tokens.
- The idle limit only ends a copy of the token that nobody uses. A thief who uses a copy is stopped by `tender agent revoke` or the 365 days, so nothing may extend those.

## Options considered

- **The host's own push login as the only way.** A session whose runner's lease lapsed could still push until it is stopped, so the App stays the choice for pods; the login is what a hub without one uses.
- **Sessions calling the hub with the runner's token.** A session could act as its runner.
- **A longer idle limit for laptops only.** A worker off for over a day would still need a human.
- **90 days in all.** Cuts off a thief sooner, for about four re-joins per machine per year.
- **Renewing a live token in place.** No re-joins, but whoever holds a copy can renew it too, so only revoking would end it.
- **Swapping the token at each renewal.** Shows a theft and ends the copy, but needs handling for lost replies, processes that share one token file, read-only token mounts and claims tied to a token. Worth another look if tokens leave trusted machines.
