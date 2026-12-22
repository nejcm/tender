# ADR 0011: a hub refuses machines on another tender minor

Every request a machine sends carries its tender version in `Tender-Version`. A hub that knows its own version answers `409 version_skew` to one whose `major.minor` differs, or that names no version. `GET /v1/health`, `GET /v1/runs`, the webhooks and a session token's calls are never checked.

## Why

- Hub and runners change together until the API is stable, so a machine left behind got a `400`, `404` or `scope_denied` that did not say why. One named refusal carries both versions and the tag to check out.
- The version is the release tag (`git describe --tags` in tender's checkout), because CI computes the tag after the merge, so no committed number can be right. `TENDER_VERSION` overrides it for a copy without `.git`.
- A patch release must not break the wire, so only `major.minor` counts. The refusal carries `min` and `max`, both the hub's own minor for now, so accepting a range later changes no client.
- `join` and `enroll` are checked before the code or secret is used, so a refused machine can use the same code after its upgrade. Every other call is checked after its token, so a bad token still gets its own refusal.
- A refused call touches neither the token nor the machine's last-seen time. Its claims are then requeued and its pool slot freed about 15 minutes after its last accepted call, as for a silent runner. The cost: `tender status` shows it as not seen, and its token expires once unused for its window: 30 days for a joined machine, which then needs a new join code, a day for a pool runner, which enrolls again.
- A session token is exempt: it exists only on a claim its runner got after passing the check, it runs that runner's checkout, and its sandbox may not be able to run `git`.
- The run log (`GET /v1/runs`) is exempt: reporting scripts that are not tender read it, have no tender version to send, and only read. Such a call counts as use of its token like any other.
- Runners need no code for it. The refusal is not a lost lease, so no claim starts and sessions run on until their leases run out; a runner restarted on the hub's tag before that keeps them.
- A hub that cannot tell its version serves, warns once and checks nothing: a clone without tags still works. A [local hub](../config.md#local-hub) is the runner's own code, so it is not checked.

## Options considered

- **Count refused calls as heartbeats.** The token stays alive, but a runner that keeps calling holds its orphaned tasks and its pool slot until someone upgrades or stops it.
- **A hand-bumped protocol number.** Exact and needs no git, but only as good as the habit of bumping it.
- **Refuse only `claim-next`, `startup`, `join` and `enroll`.** An old runner could finish its work, at the price of the unexplained errors on every other route.
- **Accept the previous minor too.** It needs compatible changes between minors, which an alpha does not promise.
- **Refuse to start a hub with no version.** It breaks every clone without tags, CI included.
- **Send the agent CLIs' versions too.** The hub has no use for them yet, and the runner would have to run each CLI.
