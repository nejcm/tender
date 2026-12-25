# ADR 0004: runners join by pool, and sessions get narrow tokens

A runner swaps a pool's enrollment secret for its own revocable identity, since single-use join codes do not fit autoscaled pods; the codes stay for single hosts. Each claim gets its own credentials, so a session cannot act as its runner or on other tasks: a session token bound to the task and attempt and, with `hub.githubApp`, a GitHub App token for that repo alone, refreshed only while the claim is held.

A runner that lost its lease must not push onto the requeued branch. It empties the App token file and refuses its own pushes, but a token already issued works until it expires, at most an hour: that gap is accepted. Without the App, sessions push with the host's own GitHub login, which only stopping the session ends, so pods should use the App.

`sandbox: none` is allowed on any host because pods may lack Landlock. The user account or container is then the only boundary between sessions, the hub's store and its keys, so a host that needs separation uses nono.
