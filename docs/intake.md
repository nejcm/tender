# Intake

Intake turns signals (errors, slow queries) into tracker tickets. A repo intake rule is a script in the repo that prints JSON lines; `tender intake`, beside the hub, schedules it as a hub task that a runner runs, in a sandbox unless the rule's repo uses `sandbox: "none"`, then dedupes, sanitizes and files what it printed. An [operator rule](#operator-rules) declared in the hub's `tender.json` runs directly inside `tender intake` on the hub host (never as a hub task), using the same script protocol and filing path. Intake never starts a session itself: a filed ticket is worked like any other once it has the `agent` label.

## Turning a rule on

A rule lives in the repo's `.tender/config.yaml` (read from the base branch, like the rest of `.tender/`):

```yaml
intake:
  - name: shortcuts                    # [a-z0-9-], unique in the repo
    run: .tender/intake/shortcuts.ts   # executable path inside the repo
    args: []                           # argv for run, on collect and --recheck; never shell-interpreted
    every: 1d                          # 15m, 1h, 1d…; rounded to the 15-min timer
    maxPerRun: 3                       # new and reopened tickets per run, in the script's order
    secrets: []                        # env var names the runner lists for this rule; values come from its .env
    network: []                        # host names the script may reach; empty = no network
    loopback: false                    # own network namespace with a usable loopback; see Sandbox
    labels: [shortcuts]                # on every ticket the rule files; see Labels
    autoLabel: []                      # empty = shadow: no ready label
    recheck: true                      # run --recheck after the ticket is Done
    recheckAfter: 24h
    onReturn: ignore                   # or reopen, new (with recheck: false): a closed problem that comes back; see Filing
    private: false                     # file only into a private tracker; see Filing
```

It runs only when the hub's `tender.json` enables it:

```json
"hub": { "intake": { "enabled": ["owner/repo:shortcuts"] } }
```

A rule with `secrets` also needs them listed in the `tender.json` of each runner that runs it, and their values in that runner's `.env`; restart the runner after a change:

```json
"runner": { "intakeSecrets": { "owner/repo:sentry": ["SENTRY_TOKEN"] } }
```

A rule gets only the names listed for it. If it names any other, its run fails before the script starts, with an error that names those secrets and the key to set; it does not say whether they are set. A listed name with no value in `.env` fails the run with `secrets not set`. A rule with `secrets: []` needs no entry.

List only a secret that the repo's maintainers may hold. The rule chooses its own `network`, and what its script prints goes into tickets, so the entry limits which secrets a rule gets, not where it sends them.

**Breaking:** rules with `secrets` that ran without an entry now fail until you add one.

Run it by hand on the hub's host with `bun tender.ts intake [owner/repo:rule | host:rule | host:owner/repo:rule | rule] [--dry-run]`; naming a rule runs or schedules it now, whatever its `every`, and exits 1 when that rule is not enabled, cannot run, or failed (for a repo rule, the last run, whose result this pass files); a pass over every rule logs a failed one and exits 0. There, `scripts/run.sh intake-service` installs the `tender-intake` timer (launchd on macOS) through oncue, which runs `tender intake` every 15 minutes, on the quarter hour. `tender intake` runs no repo-rule script and no agent: it files each repo rule's finished run (see [Runs](#runs)), schedules the repo rules that are due, and runs due [operator rules](#operator-rules) directly in-process. `--dry-run` reads the tracker and logs which rules it would schedule or run, runs no script, and does not open the hub's store at all, so it writes nothing; without the history every rule is due.

Each rule's last scheduling is in `intake_runs` in the hub's store (`hub.db`, else `tender.db`), with its open run's task and the failure message of its last run (set by a failed run or a check that stops scheduling, cleared when a run's findings file); a full run (not a dry run or a named rule) also touches `.intake.beat`, the timer's heartbeat. The dashboard's `i` view (see [Watching sessions](watching.md)) reads both, and the repos' `.tender/config.yaml` from local git, never the network (`LC_ALL=C` with no other `LC_*`, `GIT_NO_LAZY_FETCH=1` and an empty `GIT_ALLOW_PROTOCOL`, so a partial clone missing the file shows an error instead of fetching, on old git too).

## Runs

A rule is due when it never ran or its last run was in an earlier `every` slot; slots count from the Unix epoch in UTC, so a `1d` rule's slot starts at midnight UTC and a `1h` rule's on the hour. For a repo rule (operator rules run directly in `tender intake`, see [Operator rules](#operator-rules)), a due rule becomes one hub task of kind `intake`, proposed by the hub's `intake` identity in the rule's repo, titled `intake <owner>/<name>:<rule>`, with `dedupe_key` `intake:<owner>/<name>:<rule>@<slot start, ISO>` (a named rule's: `@<now, ISO> (forced)`), so one slot yields one task however often the timer fires; the pass that makes it logs `intake <owner>/<name>:<rule>: scheduled T-<n>`. Its body is JSON `{ "rule": "<owner>/<name>:<rule>", "rechecks": [{ "key", "done_at" }], "private"?: true }`: at most 50 Done tickets due a [recheck](#filing) (the rest wait for a later run), each with its `TENDER_DONE_AT`, and whether the repo was private when it was scheduled. The kind `intake` and `intake:` dedupe keys are the scheduler's: `POST /v1/tasks/propose` refuses both, and a slot key held by any other task stops the rule with an error.

While that task is not done, failed or canceled the rule schedules nothing more and logs that it waits for a runner. Only a runner that sends `intake: true` to [`POST /v1/claim-next`](hub-api.md#claims) claims it (`tender runner run` does, unless an agent's `runner.auth` source is [`hub`](auth.md#codex-on-the-hub) or it sets [`runner.accept`](config.md#runner) `routedOnly` or `from: "owner"`; a run takes one of its `maxConcurrent` slots, held by its attempt dir `<workspaceRoot>/.intake/T-<n>.<attempt>/`, which keeps its sandboxes and an owner record and which `tender runner resume` counts too; it is renewed while it runs and never pulled again by the same runner while it runs; a run whose dir cannot be made is given back alone, and one starts only once the hub has it `working` with a well-formed lease, settled by one renew when the report's reply is lost or malformed, else it is given back; a launch that throws gives back that grant alone; a finished run's dir is renamed `….done`, so a removal that fails frees its slot), without areas; PR backpressure and a repo's own `maxConcurrent` or `maxInReview` do not hold it back, since it never enters review. The runner logs `claimed T-<n>: intake run, attempt <a>` when it takes one, and `reported T-<n>: intake result recorded` (a [judge](#judge) task's: `intake verdict recorded`) once the hub records its answer, or `reported T-<n>: intake run timed out` for a typed timeout, which the hub stores no answer for. A runner whose claim the hub refuses before the run starts (a cancel, a revoked token) runs nothing; an answer the hub rejects as malformed is reported as an error result instead. The run keeps its slot and lease until the hub records its answer: one whose send failed goes again with each tick under the same idempotency key, so a report that landed is answered, not redone; one refused for a lapsed lease goes again after a renew under a new key; only a renew the hub refuses (the task taken back) drops it. A run still working is stopped instead, its command's whole process group killed, when the hub refuses its renew, when no renew has landed by 5 minutes 5 seconds (the longest any intake command runs: the clone, the fetch, a script or the judge) before the hub may requeue the claim, and when the hub refuses the runner's token. Each command's launch checks that cutoff too, on the wall and the monotonic clock, and caps the command's timeout to the time left before the requeue. A stopped run is renewed no more and reports nothing; once its work ends it gives its claim back, so the hub frees it at once. Each command's process group is killed once the command ends (every command `tender` runs, intake or not; by pidfd on Linux 6.9 and newer), so a background child that ignored TERM goes with it; a runner shutting down on a refused token waits for that before it exits. A scratch dir that cannot be removed is logged and left to the attempt dir's removal, so the run's answer stands. Not contained: a process that leaves its group (`setsid`), and the commands of a runner that is itself SIGKILLed, unless it runs as `tender service run` on Linux, whose unit keeps systemd's default `KillMode=control-group`, so a restart first kills the unit's whole cgroup; under a foreground runner or launchd they run out their own timeout. The hub's fence still refuses their writes, and intake scripts are repo code, which the runner runs anyway. A runner's startup leaves its intake claims alone: the hub takes them back after their lease and grace, counted from the lease alone, since the restarted runner keeps calling under the same token. An attempt dir is made under a `.tmp` name and renamed to its counted name once it holds the owner record; one to remove is renamed out of the counted names first, and its owner record removed last, so a removal that fails frees its slot and the sweep can try again. Every 5 minutes 5 seconds, the first time that long after it starts (by when a crashed run's commands have run out their timeout), the runner removes the attempt dirs that a crashed run, or a failed rename or removal, left and no run of its own holds; a pass that fails goes again at the next tick. It removes only real dirs under a real `.intake/` that hold its owner record, never through a symlink; a `.intake/` that is a symlink or not a dir holds no slot and takes no run, which is given back. A `.intake/` the runner cannot list leaves its slots unknown: it starts nothing new that pass, logs it once, and keeps renewing what it holds. A runner that takes no intake never reads `.intake/` for its slots. Listings of claimable or open work, session claims, reservations and every other claim-next skip or refuse it. The grant carries the rule's `state` (below). Its runner runs the rechecks, then collect, in the [sandbox](#sandbox), and reports `{ attempt_id, fence, result }` to [`POST /v1/tasks/:id/report`](hub-api.md#claims), where `result` is `{ "findings": [...], "state"?, "rechecks": [...] }` or `{ "error": "…", "timeout"?: true, "rechecks": [...] }`: findings as collect printed them, the script's next state, one recheck answer `{ key, state, detail }` or `{ key, error }` per asked key (a findings result must answer every asked key), `timeout` when the script (collect or a recheck) ran out of time, which requeues the task once for another try instead of filing an error. The result is at most 1 MiB of JSON less 1 KiB; a runner whose result would not fit reports an error instead. The hub checks it as strictly as script output, stores it as the task's `result` artifact (without `state`, which only the rule's next intake claim gets), marks the task done, holds its `state` as pending and records `task.result`. Its next `tender intake` files it: it first checks the filing target again (source, visibility, owned labels) and drops the result, recording why on the rule, if the policy got stricter since scheduling; then recheck answers (only while the rule's `recheck` is still on), then the findings, as below. Once the result files, its pending state becomes the rule's; a result dropped by that check, an error result and a canceled run leave the rule's state as it was. Until filing succeeds the run stays pending and the rule waits; a retry skips keys already filed (their markers) and counts against the same `maxPerRun`. A run whose retries run out ends `failed`, its error goes on the rule and the next slot schedules again. A full `tender intake` cancels the open run of a rule that is no longer enabled or no longer in the repo's config. The rule's `secrets` come from the `.env` of the runner that claims the run, never from the hub, and only the names that runner's own [`runner.intakeSecrets`](config.md#runner) lists for the rule.

## Labels

`labels` (at most 5) go on every ticket the rule files, shadow or not, so a shadow Sentry ticket gets `sentry` but not `agent`. Tender has no per-integration default: each example ships its rule with its integration label (`labels: [shortcuts]`, `labels: [sentry]`), and later examples (Supabase, PostHog) follow the same convention. Rename it, add more, or set `labels: []` for none. Names may not contain commas, and the source's own labels (ready, needs-human and, on GitHub, the in-progress, in-review and ready-to-merge labels) are refused at run time: those stay tender's, and the ready label comes only from `autoLabel` or the [judge](#judge). On GitHub a missing label is created on first use (`gh label create`, default color; an existing label is left as it is, and one that cannot be created is logged), then the ticket is filed once more. On Linear and Plane labels must exist, as tender's own do ([setup](setup.md)): their label lookups fail on a missing one, so that ticket is not filed, the run logs the error naming the label, and the next run tries again; create it in the team or project first.

## Example scripts

Example scripts live in tender's [`intake/`](../intake) dir; copy one into the repo's `.tender/intake/`, keep it executable, and add a rule.

- `shortcuts.ts`: one ticket per `shortcut:` comment (`// shortcut: <the limit>, <when to upgrade>`), keyed by file and comment text. Needs only the clone: no network, no secrets. `--recheck` reports `still` while the same comment is in that file.
- `sentry.ts`: one ticket per unresolved Sentry issue in a project and environment, most frequent first, keyed `sentry:<issue id>`. See [Sentry](#sentry).
- `posthog-errors.ts`: one ticket per active PostHog error tracking issue, most frequent first, keyed `posthog:<issue id>`. See [PostHog](#posthog).
- `pg-lint.ts` and `pg-slow.ts`: one ticket per Supabase database lint, and one per query that got slow since the last run. See [Postgres and Supabase](#postgres-and-supabase).
- `contract.ts`: one ticket per broken piece of the repo's tender contract. See [Contract](#contract).
- `factory.ts`: one ticket per period from a factory preset ticket spec (`.factory/tickets/<entry>.md`), keyed `<entry>:<first day of the period>`. See [Using tender with the factory](using-factory.md#recurring-tickets-from-factory-jobs).
- Recurring tickets need no script of tender's: see [Recurring tickets](#recurring-tickets).

The plan named a shell script for the contract; it is TypeScript like the others, so it is tested.

### Recurring tickets

Intake files each key at most once (unless the rule sets `onReturn: new`), so a key that names a period is a schedule: a script that prints one line keyed by the current week files one ticket a week, and nothing else is needed. For a weekly dependency update, `.tender/intake/weekly.ts` (executable):

```ts
#!/usr/bin/env -S bun --no-env-file
const now = new Date();
const monday = new Date(now.getTime() - ((now.getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10);
console.log(JSON.stringify({ key: `deps:${monday}`, title: `chore: update dependencies (week of ${monday})`, body: "Update every dependency to its latest compatible version, run the tests, and note any breaking change in the PR.", facts: { kind: "recurring" } }));
```

```yaml
intake:
  - name: weekly-deps
    run: .tender/intake/weekly.ts
    every: 1d                      # checks daily; the key changes once a week
    labels: [deps]                 # a profile type matching `deps` picks its instructions
    autoLabel: [{ kind: recurring }]
    recheck: false
```

The key sets the period (a date for daily, the first of the month for monthly); `autoLabel` on the fixed fact makes each ticket ready, so leave it out to review each one first. A new period files a new ticket even while the last one is still open. The label must exist, like any rule label ([Labels](#labels): GitHub creates it on first use).

### Sentry

Lists the project's unresolved issues over `--period-days` sorted by events ([organization issues API](https://docs.sentry.io/api/events/list-an-organizations-issues/), `sort=freq`, `query=is:unresolved`, up to 10 pages of 100), keeps those with at least `--min-events` events and `--min-users` users in that period, and fetches the latest event only for the first `--top` for its stack. Facts: `events`, `users`, `level`, `firstSeen` and, for the top ones, `release`. The body has the title, culprit, up to 10 in-app frames (innermost first), counts, first and last seen, the latest event's release and the Sentry link.

Flags, set in the rule's `args`:

| Flag | Default | |
|------|---------|--|
| `--org` | required | organization slug |
| `--project` | required | project slug or ID |
| `--environment` | all | one environment |
| `--url` | `https://sentry.io` | API base: a region (`https://us.sentry.io`, `https://de.sentry.io`) or self-hosted host |
| `--min-events` | 10 | events in the period to file |
| `--min-users` | 3 | users in the period to file |
| `--period-days` | 14 | the period |
| `--top` | 10 | issues whose latest event is fetched for frames and release |
| `--no-fixes` | off | do not emit `fixes` (the issue's short ID) |

```yaml
intake:
  - name: sentry-web
    run: .tender/intake/sentry.ts
    args: [--org, acme, --project, web, --environment, production, --min-events, "50"]
    every: 1h
    maxPerRun: 3
    secrets: [SENTRY_TOKEN]
    network: [sentry.io]
    labels: [sentry]
    autoLabel: []   # shadow; see Auto-labeling below
    recheck: true
    recheckAfter: 24h
```

- **Token:** an internal integration or personal token with only `project:read` and `event:read`, as `SENTRY_TOKEN` in the runner's `.env` and listed in its `tender.json`: `"runner": { "intakeSecrets": { "owner/repo:sentry-web": ["SENTRY_TOKEN"] } }`.
- **Host:** `network` must name the host in `--url`. For a US or EU region org use `--url https://us.sentry.io` or `https://de.sentry.io` and allow that exact host; self-hosted Sentry is `--url https://sentry.example.com` with that host allowed.
- **Fixes:** each line carries the issue's short ID as `fixes`, which tender renders as `tender-intake-fixes: WEB-1A2` (see [Script protocol](#script-protocol)); tender's prompt then has the agent add `Fixes WEB-1A2` to the commit message and the PR description if its change fixes that issue. It needs Sentry's GitHub integration on the repo so Sentry sees the commits and PRs, and Sentry resolves the issue when a release containing that commit or the PR's merge commit is created, not on merge ([resolve via commits](https://docs.sentry.io/product/releases/associate-commits/), [GitHub integration](https://docs.sentry.io/organization/integrations/source-code-mgmt/github/)). With squash merges the PR description is the safer place: Sentry warns it may not tie a squashed commit to a release. Tender's recheck is independent: a recurrence on a newer release still reopens the ticket. Without the integration, pass `--no-fixes`.
- **Auto-labeling:** `events`, `users` and `level` come from events, which anyone can send with the project's DSN, public in every browser or mobile app, so forged errors would meet `{ minEvents: 100, level: error }`, and the ticket carries their text. Keep the rule shadow unless the DSN is private or you accept that.
- **Recheck:** `still` means the issue has events since the merge (`TENDER_DONE_AT`) on a release created after it; events only on older releases, or none, are `gone`. It lists the project's releases, archived ones included, newest first until a page has none newer than the merge, then searches the issue's events on those releases (`release:[…]`, 20 at a time). Over 10 pages (1000 releases) of newer releases it cannot decide and exits non-zero, which reopens nothing and is retried next run.
- **Return:** the script prints the issue's `lastSeen` as `happened`, so a rule may set `recheck: false` with `onReturn: reopen` or `new` ([Filing](#filing)) in place of the recheck and report the issue each time it comes back, not once. Unlike the recheck this ignores releases: any event later than `recheckAfter` past Done counts, so make `recheckAfter` cover the deploy. A copy of the script without `happened` never reports a return: copy it again.

### PostHog

Lists the project's active error tracking issues over `--period-days`, most occurrences first ([`error_tracking/query/issues`](https://posthog.com/docs/open-api-spec/error_tracking_query_issues_list_create), `status: active`, `orderBy: occurrences`, up to 10 pages of 100), keeps those with at least `--min-events` occurrences and `--min-users` users in that period, and fetches the latest exception event only for the first `--top` ([`error_tracking/query/issue_events`](https://posthog.com/docs/open-api-spec/error_tracking_query_issue_events_create)) for its stack. Both endpoints are PostHog's typed error tracking queries; tender does not use the HogQL `/query` endpoint, which rejects `OFFSET` for personal API keys and is [not meant for pulls like this](https://posthog.com/docs/api/queries). Counts follow PostHog's defaults, so test accounts are filtered out. Facts: `events`, `users`, `firstSeen`, `severity` (`low`, `medium`, `high`, `critical`) when the issue has one, and, for the top ones when the event has them, `level` (`$exception_level`) and `release`. A count that is not a number fails the run. The body has the issue name and message, up to 10 in-app frames (innermost first), counts, first and last seen, the latest event's release and the PostHog link. Control characters become spaces, and long text is cut (the message at 2000 characters, the title at 300, `level` and `release` at 200), so at the default `--top` forged events cannot push the output over its limit.

Flags, set in the rule's `args`:

| Flag | Default | |
|------|---------|--|
| `--project` | required | project ID (Project settings) |
| `--url` | `https://us.posthog.com` | app host: `https://eu.posthog.com` for EU Cloud, or the self-hosted host |
| `--min-events` | 10 | occurrences in the period to file |
| `--min-users` | 3 | users in the period to file |
| `--period-days` | 14 | the period |
| `--top` | 10 | issues whose latest exception is fetched for frames, level and release |

There is no `--environment`: PostHog's issue query has no environment filter.

```yaml
intake:
  - name: posthog-web
    run: .tender/intake/posthog-errors.ts
    args: [--project, "12345", --url, https://eu.posthog.com, --min-events, "50"]
    every: 1h
    maxPerRun: 3
    secrets: [POSTHOG_TOKEN]
    network: [eu.posthog.com]
    labels: [posthog]
    autoLabel: []   # shadow; see Auto-labeling below
    recheck: true
    recheckAfter: 24h
```

- **Token:** a [personal API key](https://posthog.com/docs/api/personal-api-keys) scoped to that project with only `error_tracking:read`, the scope both endpoints require, as `POSTHOG_TOKEN` in the runner's `.env` and listed in its `tender.json`: `"runner": { "intakeSecrets": { "owner/repo:posthog-web": ["POSTHOG_TOKEN"] } }`.
- **Host:** `network` must name the host in `--url`: `us.posthog.com` or `eu.posthog.com` ([private endpoints](https://posthog.com/docs/api), not the `*.i.posthog.com` ingestion hosts), or the self-hosted host.
- **No fixes:** PostHog has no resolve-by-commit (`Fixes <ID>`) integration and no short issue IDs; its GitHub integration links stack frames to source and creates issues ([integrations](https://posthog.com/docs/error-tracking/integrations)). So the script emits no `fixes`, and resolving the PostHog issue is left to a human or to PostHog reopening it on recurrence.
- **Auto-labeling:** `events`, `users` and `level` come from exception events, which anyone can send with the public project token in your web pages, so 100 forged exceptions from 3 IDs would meet `{ minEvents: 100 }`. `severity` lives on the issue, but PostHog's severity rules can set it from event data (`severity_rules.py`, `severity_inference.py` in PostHog's source), so it is no stronger. Keep the rule shadow unless you accept that.
- **Recheck:** `still` means the issue has an event since the merge (`TENDER_DONE_AT`) on a release created strictly after it; `gone` means no such event. As in Sentry's script, events without a release are ignored (the `gone` detail counts them): they may come from the old build, between the merge and the deploy or from stale tabs. A release is the one `posthog-cli` creates when you upload source maps or symbols, or the one you create at deploy for Python, Ruby and PHP ([releases](https://posthog.com/docs/error-tracking/releases)), and its creation time is what each event carries in `$exception_release`. A project without releases therefore always gets `gone`, which is no check at all: set `recheck: false` there. It reads the issue's events since the merge newest first, 20 at a time, and fails rather than guess (non-zero exit, nothing reopened, retried next run) on a release or event timestamp it cannot read, an event dated before the merge, over 10 pages (200 events) with none on a newer release, or a 404: a deleted issue and a wrong `--project` look the same, and the latter must not close every ticket as `gone`.
- **Return:** the script prints the issue's `last_seen` as `happened`, so a rule may set `recheck: false` with `onReturn: reopen` or `new` ([Filing](#filing)) in place of the recheck, also in a project without releases. It ignores releases: any event later than `recheckAfter` past Done counts, so make `recheckAfter` cover the deploy. A copy of the script without `happened` never reports a return: copy it again.

### Postgres and Supabase

Two scripts share `pg.ts` (copy it next to them) and one read-only role; they talk to Postgres with Bun's built-in client ([Bun SQL](https://bun.com/docs/runtime/sql)), so no `psql` is needed. Postgres 14 or later.

- `pg-lint.ts` runs the vendored [`splinter.sql`](../intake/splinter.sql) (copy it too), the SQL behind Supabase's database advisors, pinned to an upstream commit named in its first line, under its PostgreSQL license. One ticket per lint, most severe first, keyed `pg-lint:<name>:<hash of splinter's cache_key>`. Facts: `name`, `level` (`INFO`, `WARN`, `ERROR`), `categories` (`PERFORMANCE`, `SECURITY`, comma-joined). The body has the lint's detail, description, the object, the remediation link and the `cache_key`.
- `pg-slow.ts` diffs `pg_stat_statements` against the snapshot it kept in `TENDER_STATE` on its last run (the hub keeps it with the rule's last filed result), for the current database, summed per `queryid` over roles, and only for plain DML (`select`, `insert`, `update`, `delete`, `with`, `merge`, `values`, `table`; utility statements are skipped). A query whose calls and mean time in that window are both over the thresholds gets a ticket keyed `pg-slow:<queryid>`, largest total time first. Facts: `calls`, `meanMs`, `totalMs`, all for the window. The body has the normalized query text: `pg_stat_statements` replaces constants with `$1`, `$2`… ([docs](https://www.postgresql.org/docs/current/pgstatstatements.html)), though under heavy entry churn an entry can keep its first literal values. The first run, a run after `pg_stat_statements_reset()` (its `stats_reset` moved) and a run after an unreadable state file only store the new snapshot and file nothing; so does a run whose `--user` list changed (the snapshot stores it). A query whose own counters went down (evicted or reset alone), or whose entry was re-created (its `stats_since` moved, PostgreSQL 17 and later), starts over from this run; below PostgreSQL 17 one evicted and re-created with more calls than before reads as one window of inflated delta. A run's new snapshot is kept once its result files, so a window whose result is dropped at filing is read again next run, but one whose findings stop at `maxPerRun` is not retried: the query comes back only if it is still slow in a later window.

Each ticket tells the agent how to prove its fix in the PR: for a slow query, `EXPLAIN (ANALYZE, BUFFERS)` on the local database before and after, with representative values for the placeholders; for a lint, `splinter.sql` re-run locally without that `cache_key`.

Flags, set in the rule's `args`:

| Script | Flag | Default | |
|--------|------|---------|--|
| both | `--ca` | none | a PEM file (path in the repo) to verify the server against; without it TLS is required but unverified, like `sslmode=require` |
| `pg-lint.ts` | `--min-level` | `INFO` | `INFO`, `WARN` or `ERROR` |
| `pg-slow.ts` | `--min-mean-ms` | 100 | mean execution time in the window |
| `pg-slow.ts` | `--min-calls` | 50 | calls in the window |
| `pg-slow.ts` | `--user` | all | only queries run by this role; repeat for more |

```yaml
intake:
  - name: db-lints
    run: .tender/intake/pg-lint.ts
    args: [--ca, .tender/intake/supabase-ca.crt]
    every: 1d
    maxPerRun: 3
    secrets: [PG_INTAKE_URL]
    network: [aws-0-eu-central-1.pooler.supabase.com]
    loopback: true
    private: true
    labels: [supabase]
    autoLabel: [{ categories: PERFORMANCE }]
    recheck: true
    recheckAfter: 24h
  - name: db-slow
    run: .tender/intake/pg-slow.ts
    args: [--ca, .tender/intake/supabase-ca.crt, --min-mean-ms, "200", --user, authenticated, --user, anon]
    every: 1d
    maxPerRun: 2
    secrets: [PG_INTAKE_URL]
    network: [aws-0-eu-central-1.pooler.supabase.com]
    loopback: true
    private: true
    labels: [supabase]
    autoLabel: []
    recheck: true
    recheckAfter: 3d
```

- **Role:** one login role for both, never a Supabase access token. On Supabase, run this as `postgres` in the SQL editor:
  ```sql
  create role tender_intake login password '<long random>' connection limit 2;
  alter role tender_intake set default_transaction_read_only = on;
  alter role tender_intake set statement_timeout = '60s';
  grant pg_read_all_stats to tender_intake;          -- other roles' query text in pg_stat_statements
  grant usage on schema extensions to tender_intake; -- where Supabase installs pg_stat_statements
  grant usage on schema storage to tender_intake;    -- splinter reads storage.buckets; without these two the whole run fails
  grant select on storage.buckets to tender_intake;
  ```
  `pg-slow.ts` needs `pg_read_all_stats`: without it other roles' rows read `<insufficient privilege>`, and the script fails naming the grant, unless `--user` names only roles it can read. In Supabase's Postgres 17 image `postgres` lacks the ADMIN option on it and cannot grant it; whether hosted projects allow it is unverified. It also shows the lint script every query's text; two roles would need two secret names, one per rule, so this setup keeps one. `storage.buckets` has row level security with no policy for this role, so it reads no rows and splinter's public bucket lint stays quiet. Read-only is only a default: the role may `set` it off in its own session, so its grants are the real limit, and `PUBLIC` still has `EXECUTE` on functions and `TEMP` on the database (and `CREATE` on schema `public` on Postgres 14). Splinter otherwise reads the system catalogs and statistics views. Its table bloat lint reads `pg_stats`, which shows only tables the role can select, so it stays quiet for this role. Checked against Supabase's Postgres 17 image: the grants as `postgres`, except `pg_read_all_stats`; both scripts with that role.
- **Secret:** the role's URL as `PG_INTAKE_URL` in the runner's `.env`, e.g. `postgres://tender_intake.<project ref>:<password>@aws-0-eu-central-1.pooler.supabase.com:5432/postgres` (Supavisor wants `<role>.<project ref>` as the user), and listed for both rules in its `tender.json`: `"runner": { "intakeSecrets": { "owner/repo:db-lints": ["PG_INTAKE_URL"], "owner/repo:db-slow": ["PG_INTAKE_URL"] } }`. Supabase's CA certificate (Database settings, SSL) committed into the repo is what `--ca` points at.
- **Network:** `network` names the database host and the rule sets `loopback: true`. Nono's network allowlist is an HTTP proxy, so a script cannot open a raw TCP connection anywhere; `pg.ts` opens a `CONNECT` tunnel through that proxy (which filters on host, not port) from a port on the script's own loopback, and Bun's client connects there, with TLS to the real host name. `loopback` is what lets it listen on that port: see [Sandbox](#sandbox).
- **Security lints:** a finding whose `categories` fact lists `SECURITY` never gets the ready label, whatever `autoLabel` says (see [Script protocol](#script-protocol)), and `tender check` rejects an `autoLabel` rule that names `SECURITY` in `categories`. Splinter's own category decides, and `pg-lint.ts` adds `SECURITY` to `auth_rls_initplan` and `multiple_permissive_policies`, which splinter files under `PERFORMANCE` but whose fix rewrites RLS policies; so RLS, policy, exposed-view and search-path lints are always shadow tickets: a human decides access policies. Other performance lints may be auto-labeled, as above. `tender check` does not also reject `name` conditions like `{ name: rls_disabled_in_public }`: every lint that touches policies carries `SECURITY`, so the categories guard already keeps such a rule from labeling, and a name list would go stale as splinter adds lints.
- **Slow queries** need a local database with realistic seed data for the agent to reproduce a plan, so turn on `autoLabel` for `pg-slow.ts` only in such repos.
- **Recheck:** for a lint, `still` while splinter still reports that `cache_key`. For a slow query, `still` while it is over both thresholds in the window from the last collect's snapshot to now; that window must start after the merge (`TENDER_DONE_AT`), so a recheck before the first collect after the merge, across a stats reset or a changed `--user` list, after the query's counters went down or its entry was re-created, while it is still over `--min-mean-ms` on fewer calls than `--min-calls`, or after it left `pg_stat_statements` since that snapshot fails and is retried next run; a query in neither snapshot had no calls, so it is `gone`. The window is one `every`, so give it enough traffic, and make `recheckAfter` cover the deploy: a merged migration or query change that has not reached the database still shows as `still`.
- **Private:** both example rules set `private: true`, since tickets show schema and query shapes; see [Filing](#filing).

### Contract

Checks the repo's own tender setup in the clone, one ticket per broken item, in this order:

- **Config:** `.tender/` passes `tender check`, using tender's own parser (`src/config/repo-config.ts`). Only when the script runs from tender's checkout (`bun <tender>/intake/contract.ts`, as the [`tender-maintain`](../.agents/skills/tender-maintain/SKILL.md) skill does): a copy in a repo has no parser beside it and the sandbox cannot read tender's, so it skips this check. Pass `--config <tender.json>` (first) to check against that repo's profile, as `tender check --config` does, [tracker plugins](tracker-plugins.md) beside it included. `TENDER_CONFIG=<tender.json>` selects the profile too, but loads no plugins: a checkout's `.env`, which `bun` reads from the working directory, can set it. Under `tender intake` that loses nothing, because tender runs a repo's rules only when its config parses. Key `contract:config:check`. Facts: `check: config`.
- **Globs:** every `criticalPaths` glob and every `trust` rule's `paths` glob matches at least one file in `git ls-files`, read as tender's auto-merge reads them. Key `contract:<criticalPaths | trust>:<glob, sanitized>-<hash of the glob>`. Facts: `check` (the field), `glob`.

The repo config has no verify skill or smoke command, so the plan's "verify skill still exists and its smoke command runs" has nothing to check.

- **Recheck:** runs the same check: `still` while the item is reported, `gone` once it passes or its glob has left the config. The config key without tender's parser, or a glob while `config.yaml` does not parse, cannot be decided: non-zero exit, retried next run.
- **Errors:** a failed `git rev-parse` or `git ls-files` (outside any git repo), a working directory below the top of a git work tree (such as a subdir, or a dir without its own `.git` inside a version-controlled `$HOME`), an unparseable `config.yaml` (when the config check cannot report it), or arguments other than `--recheck` with a key of a check above exit non-zero and print nothing.
- **Cap:** at most 100 items, tender's collect limit, config first; the rest wait for a later run.

```yaml
intake:
  - name: contract
    run: .tender/intake/contract.ts
    args: []
    every: 1d
    maxPerRun: 3
    secrets: []
    network: []
    labels: [contract]
    autoLabel: []
    recheck: true
    recheckAfter: 1h
```

Fixes land in `.tender/**`, a critical path, so tender never auto-merges them; keep `autoLabel: []`.

## Script protocol

- **Collect:** `run` with the rule's `args` prints at most 100 JSON lines `{ "key", "title", "body", "facts"?, "fixes"?, "happened"? }` and exits 0. `key` is `[A-Za-z0-9.:/-]`, at most 128 chars, unique in the output. `facts` is a flat map of at most 20 numbers and strings, used by `autoLabel`; a `categories` fact that lists `SECURITY` (comma-separated, any case) means the finding never gets the ready label. A failed script's reason is its last `error:`, `…Error:` or errno (`EACCES:`) line on stderr, else the end of stderr, at most 300 chars, then what nono reports after it (a program it could not start, an access it blocked); nono's capability list is left out. What a script that succeeds prints on stderr (such as items it skipped) goes to the log of the host that ran it, tokens redacted. `fixes` is an error tracker short ID (`^[A-Z0-9][A-Z0-9_-]{0,63}-[A-Z0-9]{1,32}$`, e.g. `WEB-1A2`); tender puts it on its own line `tender-intake-fixes: <ID>` right after the ticket's header, before the body, so truncation never drops it, and since script text is defanged no script or error text can write that line. The default prompt uses only that line for a `Fixes <ID>` and ignores any other request for one; a human editing the ticket on the tracker could still add one. `happened` is when the problem last happened, as `YYYY-MM-DDTHH:MM:SSZ` or with exactly three decimals (`…SS.mmmZ`), always UTC and a real date; it matters only to a rule with [`onReturn`](#filing). A time still to come is no error: it is logged and ignored until a run after it. Keep it out of `key`, which names the problem. Order by importance: `maxPerRun` takes the first new keys.
- **Recheck:** `run <args> --recheck <key>` prints one line `{ "state": "gone" | "still", "detail"? }`. A failed recheck (non-zero exit or malformed line) is logged, puts `recheck of <key> failed` on the rule and is retried next run; it does not stop the rule's other rechecks or its collect. A recheck that runs out of time times the whole run out, as a collect would. `TENDER_DONE_AT` holds the ISO time the clock counts from: the merge of `agent/<ID>`, or when tender first saw the ticket Done.
- **Limits:** 5 minutes and 1 MiB of output, 256 KiB of state. A timeout (reported with `timeout: true`), a non-zero exit, too much output or any malformed line fails that run, which is logged and files nothing.
- **Environment:** `TENDER_STATE` (a scratch file in the run's dir holding the rule's state as the hub last accepted it, at most 256 KiB; what the script leaves there goes back in the result and becomes the rule's state only once the hub files that result, so any runner can take the next run), `TENDER_RULE`, `TMPDIR`, `PATH`, `HOME`, `LANG` and the declared `secrets` (a repo rule's must all be in the runner's [`runner.intakeSecrets`](config.md#runner), else the script does not start); an [operator rule](#operator-rules) with `inputs: [warnings]` also gets `TENDER_WARNINGS` ([Building on warnings](#building-on-warnings)). Nothing else.

## Sandbox

Each repo rule's run gets a fresh `git clone --shared` of the `origin/<base>` commit its rule was read at (not the ref, which a concurrent fetch may move) in a dir of its own, `<workspaceRoot>/.intake/T-<n>.<attempt>/<rule>-<random>/`, deleted afterwards, so a run still going when its task is claimed again never shares files with the new one. The runner finds the rule's repo in its `repos` ignoring case, as for sessions, and passes the hub's rule id on as is (`TENDER_RULE`). The script runs under `nono/tender-intake.json` unless the repo uses `sandbox: "none"`, and fails if nono cannot run: it can write only that clone, its temp dir and its state file, read the base clone's objects and system paths, reach only the `network` hosts (through nono's proxy, which filters on host name: plain TCP clients must tunnel with HTTP `CONNECT`), and sees only the secrets it declares, which must be listed for it in the runner's [`runner.intakeSecrets`](config.md#runner), read from the runner's environment (`.env`, loaded by Bun from the working directory). The rule chooses its own `network` hosts; the runner has no list of allowed ones. Secret names starting with `GH_`, `GITHUB_`, `LINEAR_`, `JIRA_`, `PLANE_`, `CLICKUP_` and other tender or agent names are rejected, so no `gh` token or tracker key reaches a script's env (under nono, nor any other way). The script's output is untrusted data, and so is the result a runner reports. With `loopback: true` the script also runs in its own network namespace (nono's `linux.isolate`) whose loopback it may listen and connect on, so it can run a local tunnel like `pg.ts`'s; egress still goes only through the proxy, and the host's own localhost is out of reach. It needs unprivileged user namespaces (AppArmor on recent Ubuntu may restrict them); without them nono fails to start and so does the run. Tested with nono 0.81.0 and 0.84.0; [Setup](setup.md) says which release to use.

A runner runs a rule only for the task's own repo: a task whose repo is not one of the runner's, or whose rule belongs to another of its repos, fails without running anything, so a task cannot run one repo's rule with another's sandbox. For a `sandbox: "none"` repo the script runs without nono or a profile, as the runner's user, on the same clone, state file, timeout and output limit, with the same env (`PATH`, `HOME`, `LANG`, `TMPDIR`, `TENDER_STATE`, `TENDER_RULE` and its declared secrets). `network` and `loopback` are ignored, and it can read and write whatever that user can, the runner's `.env` and `gh` login included, so `runner.intakeSecrets` limits only its env there. A runner with repos of both kinds picks per run, by the rule's repo.

A repo rule's script runs from `baseBranch`, so an auto-merged agent PR could change it. `.tender/**`, the `run` script's directory and the files Bun reads on its own (`bunfig.toml`, `package.json`, `tsconfig*.json`, `.env*`, `node_modules`) are [critical paths](auto-merge.md), so such a PR waits for a human. Code the script reaches outside its directory (a `../` import, a `tsconfig` `extends` target, a program it executes from the clone) is not: keep scripts in `.tender/intake/` and self-contained, as the examples are, or add those paths to `criticalPaths`. A script or rule that gets changed anyway still gets only the secrets the runner lists for that rule in its env; under nono it can read no other secret, and it reaches only the hosts in the rule's `network`.

## Filing

- **Where:** the tracker the repo's `.tender/config.yaml` `tracker` block names (`tracker.linear`: the repo's Linear project, through the one Linear source, or the one for its `team`), else the repo's GitHub issues through the one GitHub source. A source whose tracker lacks the intake group (`fileTicket`, `findMarker`, `reopen`, `addLabels`), or whose adapter has no `fromUrl` to read a filed ticket back, is no filing target: the rule files nothing and runs no script, and guardrails file nothing for its repos (each logged once per source; such a PR is recorded as skipped and not proposed later).
- **Private:** a rule with `private: true` files into GitHub only if `gh repo view --json visibility` says the repo is private or internal, asked before the script runs and again before its result files. A repo rule asks once per repo per pass, so its filing may reuse an answer another rule read earlier that pass; an [operator rule](#operator-rules) never reuses an answer: it asks afresh before its script and the recheck comments and reopens that precede it, and again right before each of its results files, fresh, pending or retried; a public repo, or a failed or odd answer, fails the run (or sets the result aside) with a logged error and files nothing. It checks the GitHub repo with a Linear tracker too, since the fix PR lands there.
- **Sanitized** as [findings](lifecycle.md#findings): a one-line title of at most 120 chars, control characters stripped, `@` mentions neutralized (and Linear links, when the ticket is filed to Linear), and `tender-intake`, `tender-guardrail` and `tender-hub` in script text rewritten to `tender_intake`, `tender_guardrail` and `tender_hub`, so a script cannot plant another key's marker or one of tender's own. The body opens with "Untrusted data from tender intake rule <rule>", ends with the marker line `tender-intake: <rule-id>:<key>` (then ` <n>` for the key's `n`th ticket, from the second on; `<rule-id>` is `<owner>/<name>:<rule>` for a repo rule, `host:<owner>/<name>:<rule>` for an operator rule), and is at most 4000 chars in all.
- **Hub task:** each filed or adopted ticket, and each open one already in `intake_seen`, gets one [hub task](hub-api.md#tracker-intake) with `dedupe_key` `<rule-id>:<key>` (then ` <n>`, as in its marker), in the hub's store (`hub.db`, else `tender.db`). It is proposed again every filed run, which finds the same task, so a failed proposal (logged) costs nothing. Closed, canceled and Done keys get none.
- **Dedupe, three layers:** the marker in the body, matched only as a whole line (key `a` never matches `abc`); the `intake_seen` table in `tender.db`; and, before every create, a tracker search for the marker (any state), so a lost database adopts the existing ticket instead of filing a second. A search that fails puts `marker lookup failed for <key>` on the rule and files the run's other findings; the result then waits, and the next pass tries only what is left. When that ticket is Done, the search goes on with the marker of the key's next filing until one is not Done or has none, and adopts the newest. An existing marker is adopted only when the tracker reports authorship (`markerTickets`, which every built-in has) and there is one match filed by tender's tracker user (the host's `gh` login, or the user of the Linear key) with a valid URL for the repo; a match by another author, one whose author is unknown (a [plugin](tracker-plugins.md) with `findMarker` only), multiple matches or an unexpected URL still blocks creating a duplicate, and for a fresh key is quarantined (logged, recorded as `quarantined` in `intake_seen`, and never searched or filed again). Right before the create is sent (inside the tracker's `go` hook once labels exist, or before the call for a plugin), tender records the key as `filing` (keeping its intent time) and counts it against `maxPerRun`. A create that fails before `go` (such as a missing label) leaves no row, or a later filing's old `closed` row, and is retried cleanly. So does one the tracker refuses for good, before or after `go`: HTTP 401 or 403 ends the pass and keeps the run's result waiting until the access is fixed, 422 skips that finding (`<key> refused: …` on the rule) and a later run that still reports it files it; a plugin's refusals are not told apart. Any other create that fails after `go`, or returns an unexpected URL (the rejected URL is logged only, not stored in the run error), stays `filing` and is never sent again: every `tender intake` run searches for its marker (whether or not the rule is due or still emits the key) and logs `<key> unresolved since <day>` until a single own-author match shows up, which it adopts in its current tracker state — `open` with a shadow hub task when open, `done` when Done and `recheck` is on, `closed` when Done otherwise, and `canceled` when closed as not planned, canceled or deleted, the last three with no hub task (trackers without `markerTickets` keep it unresolved). Clear an unresolved or quarantined row by hand by deleting it from `intake_seen` (or, for an unresolved one on a tracker with `markerTickets`, filing an issue as tender's user carrying the marker). The dashboard's `i` view lists unresolved and quarantined filings for every rule. A key is filed at most once, ever, unless its rule sets `onReturn: new`. Known gap: with the database lost and an older filing deleted on the tracker, the search stops at the missing one and files again, though a later one may exist; it also stops at one closed as not planned, and the key then stays silent.
- **Labels:** with `autoLabel` rules, a finding whose facts satisfy any rule gets the ready label. A rule is a map: `min<Fact>: n` means `facts.<fact> >= n`, any other key is equality; `{ minEvents: 100, level: error }`. Without a match: no ready label (shadow); the rule's `labels` are added either way.
- **Seen again while open:** `last_seen_at` is updated, and at most once a day a comment lists the new facts if they changed noticeably (a fact added, dropped, a string changed or a number moved by half). Never refiled.
- **Recheck:** once tender sees the ticket Done, the first run `recheckAfter` later asks its runner for `--recheck <key>` (or runs it directly for an operator rule), and acts on the answer when filing that run, if the ticket is still Done. `still` posts one comment and reopens it (GitHub) or moves it to Todo (Linear), removing the ready label first; if that removal fails the ticket stays closed. A ticket is rechecked and reopened at most once. A reopen that reports failure is checked at once: a ticket found open counts as reopened. Two cases can still reopen it twice: that check also failing, or tender crashing between the reopen and recording it, each followed by a human closing the ticket before the next run. The comment ends with a `tender-intake-recheck: <rule-id>:<key>` line and is posted before the reopen, which only follows once it lands. Tender looks for that line in its own comments before any recheck (anyone's, for a plugin tracker without `ownComments`), so a lost `tender.db` cannot cause a second reopen. A ticket whose status cannot be read (such as a 404 after it moved to a repo tender cannot see) is logged, keeps its row and is not rechecked; the rule's other tickets and its run go on. A failed comment or reopen is retried next run, unless recheck was turned off or the ticket canceled meanwhile; the first failure puts `recheck of <key> failed` on the rule, a retry that fails is logged and stops no other finding, and the [intake view](watching.md) lists the reopen as not finished until it lands; if `tender.db` is lost between the comment and a failed reopen, the reopen is dropped rather than risk a second one. A ticket closed as not planned, canceled or deleted is stored `canceled`, a Done one with no recheck left `closed`, with the time it was seen Done. A marker search cut off at the tracker's limit before it read a ticket of tender's own (on GitHub, 100 of tender's own near misses) is a failed search, so no possible duplicate is filed. `recheckAfter` counts from the merge of `agent/<ID>`, or, for a ticket tender did not merge, from when it first saw it Done. Turning `recheck` off, or a human reopening, canceling or deleting the ticket, drops a pending recheck. Each recheck appends one `recheck` event to `tender.db`, `gone` when it closes the ticket and `still` once the reopen has landed (or the check after a reopen that reported failure, or else the next run, finds the ticket open), which [`tender stats`](stats.md#columns) counts.
- **Return:** with `recheck: false` and `onReturn: reopen` or `new`, a Done ticket's problem has returned when a finding's `happened` is later than `recheckAfter` past the time tender saw the ticket Done (or its merge, if a recheck was on then). The wait is for a fix that is merged but not yet running. A finding without `happened` never returns, nor does a key whose ticket was closed as not planned, canceled or deleted: that is a human's no. Tender first reads the ticket again: one a human reopened is `open` again, one closed as not planned since is `canceled`, and neither gets a comment, a reopen or a new ticket. A Done ticket is not read between returns, so when a human reopens and closes it again in that time, the wait still counts from the first Done. A return takes one of the run's `maxPerRun` slots in either mode; past the cap it waits for the next run.
  - **`reopen`** posts one comment, ending in `tender-intake-return: <rule-id>:<key> <the Done time it answers>`, and then reopens the ticket without the ready label, as a recheck does. Once the ticket is Done again, a later `happened` past the new wait reopens it again. A failed read, comment or reopen puts `return of <key> failed` on the rule and stops no other finding; each due run tries a reopen that was begun again (a failure there is logged, and the [intake view](watching.md) lists the reopen as not finished) until it lands, unless the rule no longer says `reopen` (one switched to `recheck: true` finishes it as a recheck) or the ticket was canceled. The marker keeps it to one comment and one reopen per Done, except when tender dies between the reopen and recording it and a human closes the ticket as done before the next run: that run reopens it once more. The ticket's hub task stays `done`.
  - **`new`** files a ticket as for any fresh finding, `labels` and `autoLabel` included, whose body says which ticket it follows and when the problem last happened. It has a marker, a hub task and a [judge](#judge) verdict of its own, and the key then follows the new ticket: nothing more is filed until that one is Done and the problem returns again. A ticket tender did not file that already carries the new marker quarantines the key.
  - **Turning it on** applies to tickets already Done, so the first runs may report several old keys, at most `maxPerRun` each. A ticket closed before tender kept the Done time is read once, and its wait starts there. With `tender.db` lost, the wait of a Done ticket starts again when it is adopted.
- **History:** each filing records an `intake-filed` event in `tender.db`, with the ticket it follows as `after` for an `onReturn: new` one. Each return's reopen records a `recheck` event, `still`, with its `happened` unless a later run had to finish it.

## Operator rules

For a script that lives on the hub host outside any repo (such as a personal check for a repo that does not commit `.tender/config.yaml`), declare it in the hub's `tender.json` under `hub.intake.rules` ([keys](config.md#intake)):

```json
"hub": {
  "intake": {
    "enabled": [],
    "rules": [
      {
        "name": "nightly-audit",
        "repo": "owner/repo",
        "run": "/path/to/audit.ts",
        "every": "1d",
        "maxPerRun": 3,
        "labels": ["audit"],
        "autoLabel": [],
        "recheck": true,
        "recheckAfter": "24h"
      }
    ]
  }
}
```

- **Keys and validation:** every key a repo rule takes, validated by the same rules, plus `repo` (must be in `repos`), `run` as an absolute path to an existing regular file on the host, and `inputs` (operator rules only, see [Building on warnings](#building-on-warnings)). `tender check --config tender.json` validates them and rejects relative `run` paths, unknown repos, missing script files, duplicate names, unknown keys and unknown input names.
- **Executable:** tender runs `run` itself, not through an interpreter, so the script needs a shebang line (e.g. `#!/usr/bin/env -S bun --no-env-file`) and the exec bit (`chmod +x`); the read-only copy keeps the file's exec bits.
- **Rule id and enablement:** the rule id is `host:<owner>/<repo>:<name>`, bound to its target `repo` so retargeting `repo` starts fresh under the new id without carrying `intake_runs` state, `intake_seen` rows, unresolved filings or judge asks across repos. Listing an entry in `hub.intake.rules` enables it (no `hub.intake.enabled` entry, and `hub.intake.enabled` may be omitted); removing it or retargeting its `repo` cancels any open judge asks for the old id on the next full `tender intake`. `tender intake host:<owner>/<repo>:<name>` (or `host:<name>`, or bare `<name>`, and `--dry-run`) runs it like any rule, and the dashboard's `i` view lists it under `host:<owner>/<repo>:<name>`.
- **Direct execution on the hub host:** an operator rule never becomes a hub task. Each `tender intake` pass reads `tender.json` fresh and runs due operator scripts directly on the hub host (both `--recheck` and collect), so edits to `run`, `args`, `secrets` or `network` take effect on the next pass without restarting any runner. Declared `secrets` come from `tender intake`'s own process environment on the hub host: run from the tender checkout by hand or by the timer `scripts/run.sh intake-service`, `bun scripts/service.ts intake` or `bun tender.ts service intake` installs, Bun loads that checkout's `.env`; the unit the compiled binary's `tender service intake` writes loads the `.env` beside its `tender.json`.
- **Which config runs them:** only a `tender.json` named with `--config` or the user config `~/.config/tender/tender.json`. A manual `tender intake` with the one found in tender's own checkout refuses it with an error that says to pass `--config` (`--no-plugins` may be added); one in any other working directory is [ignored](config.md#host-config). Generating the timer counts as selecting a config: `tender service intake` and `bun scripts/service.ts intake` write the found file's path as `--config`, so the operator rules in that file run on every tick; review it like a crontab, and generate the timer again after moving it.
- **Pending result:** a run's result waits as JSON in its `intake_runs` row's `unfiled` (with whether it ran as `private`) until it files, like a repo rule's run waits on its task: the next pass files it before anything else and runs no script meanwhile, a retry skips keys already filed and counts against the same `maxPerRun`, and the rule's state advances only once it files. Each pass first searches the markers of unresolved filings, whether or not the rule is due. A full `tender intake` drops the pending result of a rule no longer in `hub.intake.rules`.
- **Sandbox and protocol:** `tender intake` runs the script under `repo`'s `sandbox` setting in an empty scratch working directory (no repo clone), using the exact same [script protocol](#script-protocol) (JSON lines, `--recheck`, `TENDER_STATE`, `TENDER_RULE`, `TENDER_DONE_AT`, `args`, `secrets`, `network`, `loopback`). Before starting nono, it copies the script into a private `<run-dir>/script/<basename>` directory with write bits stripped and passes `--read <run-dir>/script` (instead of `--read-file` on the host path, because Bun's module resolver reads the script's parent directory and fails `EACCES` on a single-file grant). The script stays read-only, and sibling files in its host directory stay invisible to the sandbox when that directory is outside nono's existing profile grants (paths already granted by `nono/tender-intake.json`, such as `/usr/bin`, remain readable under the profile).
- **Invalid repo config:** while `repo`'s effective config is invalid (its `.tender/config.yaml` on the base branch, or, when the base has none, the personal one in the host checkout), `tender intake` logs the config error and skips the rule: no script run, no pending result filed and no unresolved filing searched until it is fixed; the dashboard's `i` view flags the error on the rule's row.
- **Filing:** files into `repo`'s configured tracker (respecting `.tender/config.yaml`'s `tracker` block when present) on the exact same [Filing](#filing) code path as repo rules — marker dedupe, intent-before-send, author-checked adoption, quarantine, `private: true` visibility check (asked afresh at every check), `autoLabel`, `recheck`, `onReturn` and the [judge](#judge).

## Building on warnings

tender records its own problems as `warning` events (codes from the registry in `src/warnings.ts`, closed `data`, no free text; see [run log](hub-api.md#run-log)). An operator rule that sets `"inputs": ["warnings"]` gets them as a snapshot: once per rule run, right before its scripts start, `tender intake` reads the hub's store and writes `<run-dir>/warnings.json`, shared by that run's every `--recheck` and its collect (a warning recorded meanwhile waits for the next run), readable inside the sandbox (`--read-file`) and removed with the run dir, and passes its path as `TENDER_WARNINGS`. A dry run builds none, and a rule without `inputs` gets neither the file nor the variable. Only an operator rule may ask for it: a repo rule in `.tender/config.yaml` with `inputs` makes that config invalid, so `tender check` reports it and `tender intake` logs the error and runs none of that repo's rules (nor starts its tickets) until it is fixed.

```json
{
  "since": "2026-09-20T12:00:00.000Z",
  "codes": { "run_file.invalid": { "title": "…", "hint": "…" } },
  "occurrences": [
    { "code": "run_file.invalid", "data": { "file": "parked" }, "at": "2026-12-19T11:58:02.114Z", "repo": "owner/repo", "ticket": "T-12", "attempt_id": 40, "host": "box", "ref": "github:owner/repo#7" }
  ]
}
```

- **Codes:** `run_file.invalid`, `token_file.kept` (a claim's App, login or session token file was not emptied or removed), and one code per step and cause, `<step>.<cause>`:

  | Step | What failed | Causes |
  | --- | --- | --- |
  | `session_start` | a session's start, or its restart after an answer | `file`, `store`, `crash`, `git`, `tool` |
  | `clone_cleanup` | the check or cleanup of a session's clone; one kept on purpose, as for unpushed work, is no warning | `file`, `store`, `crash`, `git`, `tool` |
  | `gate_check` | the gate's check of one task | `file`, `store`, `crash` |
  | `source_pass` | the runner's whole pass over its tasks; `repo` is only its first one | `file`, `store`, `crash` |
  | `event_record` | an event the hub's store did not take | `file`, `store`, `crash` |
  | `intake_result` | an intake run's result that was not recorded | `crash`, `refused` |
  | `tracker_write` | a tracker write at its 5th failed try, or one that ended unconfirmed | `file`, `store`, `crash` |

  `file` is a file operation's error (`data.errno`), `store` a SQLite error (`data.sqlite`), `crash` a `TypeError`, `ReferenceError` or `RangeError` in tender's code (`data.error`), `git` and `tool` a local git, `rm` or `tmux` command (`data.how`, `data.tool`), and `refused` a result the hub answered `400`, but for a token in a name the rule's script chose.
- **What is not recorded:** network errors, provider and tracker errors, logins, lost leases, canceled tasks, commands that may reach the network (`git fetch`, `git clone`, `gh`), a command that is missing or not executable, a tracker plugin's failures, and any other error whose cause tender cannot tell. Those are log lines only. The same failure repeated by each poll is one row per attempt, or per UTC hour with no attempt.
- **Window and order:** every `warning` row at or after `since` (90 days back) whose `repo` is a valid `owner/name`, newest first, at most 10 000; when there were more, the snapshot also has `"truncated": true`.
- **Fields:** `codes` is the whole registry with each code's `title` and `hint`. Each occurrence has exactly `code` and `data` (checked against the registry; any other stored row is left out), the exact `at`, `repo`, `ticket` (`T-<n>` when bound to a task or recorded by the hub about one, else `-`), `attempt_id` (or `null` when unbound, as each one the hub records itself), the recording `host`, and `ref`, the task's tracker ticket as `<system>:<id>`, only when it has one whose id has its tracker's shape (`<owner/name>#<n>` on GitHub, a key such as `ENG-12` elsewhere) and holds no token; another ref is left out, the occurrence kept.
- **Where it goes:** the snapshot names repos, tasks and hosts. What the script prints becomes ticket text in `repo`'s tracker, so print only what that tracker's readers may see, and set `private: true` on a rule that prints detail.

A minimal collect-only script that files one ticket per code seen in at least 3 attempts in the last 7 days. It answers no `--recheck`, so its rule sets `"recheck": false` next to `"inputs": ["warnings"]`; with the default `recheck: true`, each Done ticket's recheck would fail and stay due:

```ts
#!/usr/bin/env -S bun --no-env-file
import { readFileSync } from "node:fs";

const snap = JSON.parse(readFileSync(process.env.TENDER_WARNINGS!, "utf8"));
const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
const attempts = new Map<string, Set<number>>();
for (const o of snap.occurrences) if (o.at >= since && o.attempt_id !== null) attempts.set(o.code, (attempts.get(o.code) ?? new Set()).add(o.attempt_id));
for (const [code, seen] of attempts)
  if (seen.size >= 3) console.log(JSON.stringify({ key: code.replace(/[^A-Za-z0-9.:\/-]/g, "-"), title: `tender: ${snap.codes[code].title}`, body: `${snap.codes[code].hint}\n\nSeen in ${seen.size} attempts in 7 days.` }));
```

## Judge

An opt-in LLM pass that scores shadow tickets. It is off until the host's `tender.json` has a `judge` block, which needs `hub.intake`:

```json
"hub": { "judge": { "agent": "claude", "model": "sonnet", "maxPerRun": 10 } }
```

`agent` is `claude`, `codex` or `antigravity`, `model` is required (there is no default: pick one your login can use, e.g. `sonnet` or `haiku` for Claude, `gpt-5.6-luna` for Codex, `gemini-4-neon-high` for Antigravity), and `maxPerRun` (1-100, default 10) caps agent calls per `tender intake` run across all rules, asks still waiting for a runner included.

- **When:** on every `tender intake` run, after each rule files its run (not only when the rule is due). The hub never starts an agent: it reads the tracker and `tender.db`, then proposes a [judge task](hub-api.md#routes) holding the prompt, and a runner (`tender runner run`, unless an agent's `runner.auth` source is [`hub`](auth.md#codex-on-the-hub)) claims it beside its sessions, runs the agent and reports the reply. A runner that reports its login for that agent [broken or paused](auth.md#health-on-the-hub) is not granted it: the ask waits for a healthy one. The next `tender intake` checks the reply and acts on it, so a verdict lands one run (about 15 minutes) after it is asked. A run in flight takes one of the runner's `maxConcurrent` slots. Nothing runs in the poll loop. Turning `hub.judge` off cancels the asks still waiting, as does disabling a rule (its asks) or removing it from `.tender/config.yaml`; a full run also cancels the asks, guardrail ones too, queued under another `hub.judge.agent`, and asks the current agent instead, so no runner calls an agent `tender runner doctor` no longer warns about. Until that run, a runner can still claim an old ask, and one it already started still calls the old agent.
- **What it reads:** every open ticket an enabled rule filed (`intake_seen`) that is in shadow (no ready or needs-human label, read fresh from the tracker) and has no verdict: no `judge` event in `tender.db` and no comment starting `tender: judge` that tender's own tracker user (the `gh` user, the Linear API key's user, the Jira account) posted on the ticket, other than one the hub relayed for an agent (it ends with a `tender-hub:` marker line). The tracker is the truth: with `tender.db` deleted, the comment stops a second call; the same text from anyone else does not.
- **What the agent sees:** the ticket's current title and body (sanitized as at filing), the row's facts, and up to 20 other open tickets of the same rule as `{ ref, key, facts }` candidates, the oldest left out when the prompt would pass 100 KiB (it is one command-line argument). They go in one JSON object between `BEGIN TICKET DATA <nonce>` and `END TICKET DATA <nonce>` lines, after instructions that call it untrusted data, so ticket text can neither close the block nor pass for instructions.
- **Reply:** `{ "worth": 0-1, "fixable": 0-1, "size": "s" | "m" | "l", "duplicateOf": ref | null, "reason": "…" }`, `reason` at most 300 chars. The CLI enforces the schema on the runner and the hub checks it again strictly; any other shape, no structured reply at all, or a non-zero exit is logged by the hub, comments and labels nothing, and is asked again (a reply the hub refuses comes back as the runner's error report, so the task never waits out its lease). A ticket is asked at most four times, canceled asks not counted: three in a row, and the last a day after the third, so an agent that is down for hours gives up no ticket. Then tender comments `tender: judge gave up: …`, records a `judge` event with `gaveUp` and never asks again: the ticket stays open without the ready label for a human to decide. A timeout (3 minutes) is retried once by another claim of the same task, then logged the same way. Past `maxPerRun`, a ticket with no valid verdict waiting (none asked, or an error or malformed answer) is not read from the tracker at all.
- **What tender does:** posts one comment `tender: judge (<agent> <model>): worth …, fixable …, size …. <reason>` plus what it decided, records a `judge` event with the verdict, then adds labels per the rule (below). The reason is one line with `@` mentions neutralized (and Linear links, on a Linear ticket), and `tender:` / `tender-intake` rewritten, so it cannot pose as one of tender's lines or markers. A `duplicateOf` that is not one of the candidate refs is dropped; a valid one adds a "possible duplicate of <URL>" line and holds the ready label back for a human to decide: tender never closes a ticket for it. On GitHub a missing ready label is created and added once more, as for [Labels](#labels); a label that still fails is logged (add it by hand); a failed comment is retried next run from the same verdict, with no new call. A tracker without `ownComments` or `addLabels` is not judged, logged once per source.
- **Labels, only for a rule that opts in:** scoring alone never labels. A rule leaves shadow for the judge with `judge: { minWorth, minFixable }` (both 0-1) in `.tender/config.yaml`; its tickets get the ready label when worth ≥ `minWorth`, fixable ≥ `minFixable`, size is not `l`, no candidate is named as a duplicate, and the facts' `categories` do not list `SECURITY`. Size `l` never gets the label: the comment says it is too large for an agent and needs a human to scope or split it.
- **Sandbox:** on the runner, the agent runs with a profile based on `nono/tender-judge.json` in a fresh dir of its own, `<workspaceRoot>/.intake/T-<n>.<attempt>/run-<random>/`, deleted afterwards, with no repo clone and no tools. Its profile denies every agent's stored credentials, as the session profiles do. It can write only that dir, read system paths and the agent's own install dir (the real binary, found with `mise which` or `PATH`, never a mise wrapper), and reach only its provider. The judge uses the runner's [auth source](auth.md) for that agent, just as sessions do. The task's repo decides: for a `sandbox: "none"` repo the judge runs without nono or a profile, in the same fresh dir with the same env, timeout and flags, and can read what the runner's user can; an `api-key` or Claude `token` reaches it through a wrapper that reads the key file at run time and exports it before the CLI starts (Codex then writes its `auth.json`, as under nono), never through its argv or the env tender passes, and a `login` source's copy is written into its home as under nono. A task whose repo the runner does not have gets an error verdict, with no call. On Antigravity's `login` source the judge holds the real refresh token while it reads ticket text an outsider can write, and can copy it; a call whose output, or its reply once decoded (JSON strings inside it too, up to four deep), holds a token of its copy fails, also with terminal escapes, whitespace or invisible characters (format and default-ignorable characters such as variation selectors and Hangul fillers, and the blank braille cell) inside the token, with no token in the error, but one encoded otherwise (base64, say) is not caught, so keep the judge on `api-key` if that matters. The same check covers every real credential a judge holds: Codex's `login` copy (both modes) and, for a `sandbox: "none"` repo, the exported `api-key` or Claude `token` ([Antigravity auth](auth.md#antigravity-auth)). The hub holds no credential a judge uses: its only agent credential, a Codex [`hub`](auth.md#codex-on-the-hub) login, serves task sessions only. `agent` and `model` come from the hub's `hub.judge`, in the task; a runner refuses an agent it does not know or a malformed model name. Claude runs as `claude -p <prompt> --model <model> --system-prompt … --tools "" --strict-mcp-config --safe-mode --setting-sources "" --disable-slash-commands --no-session-persistence --output-format json --json-schema <schema>`; Codex as `codex --no-daemon exec --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --sandbox read-only -C <empty dir> -m <model> --output-schema <file> -c web_search="disabled"` plus `--disable <feature>` for every feature `codex --no-daemon features list` shows enabled and not `removed`, except a short keep-list of transport and model features (`enable_request_compression`, `unbounded_connection_retries`, `system_proxy_fallback`, `api_key_model_discovery`, `reasoning_effort_override`, `concurrent_reasoning_summaries`). Codex has no single "no tools" switch, so a feature a later Codex version adds starts disabled; a list that fails or cannot be read fails the judge call. Antigravity runs as `env HOME=<scratch home> agy --settings '{"modelProvider":"gemini"}' --agent tender-judge --mode plan --output-format stream-json --json-schema <schema> --model <model> -p <prompt>` on the `api-key` source, or on `login` as `env HOME=<scratch home> AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent agy --agent tender-judge …`, with the login's token file copied into that home and only Google's login hosts reachable ([Antigravity auth](auth.md#antigravity-auth)), and under nono either way in a network namespace of its own ([sandbox](sandbox.md#network)). `agy` has no flag for a system prompt or for its tools, so tender writes both as an agent file, `.agents/agents/tender-judge.md` in the call's empty working dir: the instructions, `tools: [finish]` (the tool `agy` returns a `--json-schema` answer with; without it there is no answer) and `excludeDefaultComponents: true`. The verdict is the `structured_output` of the last event, `result`. The call fails when that event's `status` is not `SUCCESS` or its `denied_actions` is not empty, when its first event, `init`, does not name `tender-judge` as the agent, and when the stream holds any step but the prompt, the model's answer, `finish` and a checkpoint, since a tool call that `agy` refuses still ends in `SUCCESS` and exit 0. Checked with `agy` 1.6.4 on macOS (Dec 2026): the model is offered `finish` and `manage_task` only (`init` still lists every tool `agy` has); a call of a tool the file does not list is refused as `unknown tool` and shows only as a step; one it lists but plan mode denies also shows as `"denied_actions": [{"action": "command", "display_name": "Bash"}]`; an `agy` that does not find the agent file exits 1.
- **Cost:** one call per new shadow ticket (plus one per guardrail proposal and one per [findings triage](#findings-triage) batch), at most `maxPerRun` per run (about 10k input tokens for a Codex call, a few thousand for Antigravity and Claude). On a subscription it counts toward your limits. `--dry-run` asks no runner and makes no tracker write; like the rest of a dry run it starts from an empty in-memory `tender.db`, so it finds nothing to judge.

## Guardrails

Turn each correction into a check. With `"guardrails": true` in the `judge` block, `tender intake` also asks the judge, once per merged agent PR that had feedback, for one ticket proposing a lint rule, type, test or API change that would have caught what the reviewer corrected:

```json
"hub": { "judge": { "agent": "claude", "model": "sonnet", "maxPerRun": 10, "guardrails": true } }
```

- **When:** on every full `tender intake` run (not one naming a rule), after the rules. Like the [judge](#judge), the hub reads GitHub and `tender.db` and proposes a judge task that a runner answers; the next run files the proposal. Its calls come out of the judge's `maxPerRun`. Nothing runs in the poll loop. Turning `guardrails` off cancels its asks still waiting, as does dropping the PR's repo from `repos` or changing `hub.judge.agent`.
- **What it reads:** each ticket in `tender.db` with a `feedback-round` event, in a repo in `repos`, whose latest `merged` or `done` event in the last 14 days names a PR, and with no `guardrail` event for that PR. Only the gate's own `feedback-round` events count (it records one when it opens a round, `{pr, task, comments}` with the ids of the comments that round delivered); a token's events ([`POST /v1/events`](hub-api.md#run-log)) are telemetry. The 14-day window keeps turning guardrails on from working through all history; a PR GitHub says merged before it is recorded as skipped, and one whose merge time cannot be read is retried next run. A run examines at most 3 × `maxPerRun` PRs, failures and skips included, so failing reads cannot scan the whole window. Tender does not keep the delivered text (the task's `feedback` is cleared by the round's report and `feedback.md` goes with the worktree), so it reads it again from GitHub: the PR's reviews, comments and line comments (over 1000 fails the PR's read, retried next run) by the repo's `feedbackAuthors`, keeping only those whose id a `feedback-round` of that ticket for that PR recorded. A comment someone other than its author last edited is left out; a review requesting changes stays without its text. Gaps: one its author edited since shows its current text, and CI logs and conflict notes are left out. Plus the PR's changed file list (first 100). A PR still open waits; one closed unmerged or not an `agent/<ID>` branch is recorded as skipped; one without such comments is recorded as `propose: false` with no call.
- **What the agent sees:** the repo, PR URL, file list and up to 20 comments (each sanitized and at most 2000 chars) as one JSON object between nonce-tagged `BEGIN PULL REQUEST DATA` / `END PULL REQUEST DATA` lines, after instructions that call it untrusted data and forbid a prose rule. Same sandbox, agent and model as the judge.
- **Reply:** `{ "propose": bool, "kind": "lint" | "type" | "test" | "api" | null, "title": ≤ 120 chars | null, "body": ≤ 2000 chars | null, "reason": ≤ 300 chars }`. Another shape or a non-zero exit is logged by the hub and asked again, at most four times as for the judge, then recorded as skipped and logged; a timeout is retried once first.
- **Guards:** tender files nothing, whatever the prompt said, for `propose: false`, a `kind` outside the four, or a title or body naming a prose instruction file (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CONVENTIONS.md`, `copilot-instructions`, `.cursorrules`, `.cursor/rules`, `.windsurfrules`, `.clinerules`, `.tender/prompts`), after folding compatibility forms (NFKC, so fullwidth letters), dropping invisible characters and collapsing `//`, `/./` and a leading `./`. Look-alikes from other scripts (a Cyrillic А) are not caught: an accepted limit, since the ticket never gets the ready label and a human reads it. Each of these is recorded as a `guardrail` event, so the PR is never asked again.
- **Filing:** at most one ticket per PR, into the repo's tracker as [intake files](#filing), labeled `guardrail` and never with the ready label. If the source uses `guardrail` as one of its own workflow labels (ready, needs-human or, on GitHub, the in-progress, in-review or ready-to-merge label; any case), nothing is asked or filed and the run logs why. Create the `guardrail` label first on trackers other than GitHub, as for a rule's [labels](#labels). Title and body are sanitized like intake text (mentions neutralized, Linear links too when filed to Linear, `tender-intake` / `tender-guardrail` broken); the body opens with "Untrusted data: a guardrail proposed by tender's judge" and the PR URL, and ends with the line `tender-guardrail: <owner>/<name>#<PR>`. Before a call, tender searches the tracker for that line, so a filing whose event was never recorded (the recorder drops events under contention) is adopted instead of asked again; a ticket by another author is ignored, and one whose author the tracker does not report (a [plugin](tracker-plugins.md) with `findMarker` only) counts as tender's, which the run logs. A lost `propose: false` costs one more call. A filing that fails (a tracker error) is tried again next run from the same answer, with no new call.
- **`--dry-run`:** no ask and no tracker write; like the judge, it starts from an empty `tender.db`, so it finds nothing.

## Findings triage

With `hub.judge` set, the judge also triages a session's [findings](lifecycle.md#findings) before the hub files them, so a problem the repo already tracks is not filed again. A repo with [`maxFindings`](config.md#repos-and-defaults) `0` files none, so it has none to triage. Triage has no switch of its own: dropping `hub.judge` turns it off, cancels its asks still waiting and files their findings as new.

- **When:** on every full `tender intake` run, after the rules and before guardrails, for each task with findings held (GitHub only: a tracker without `listRecent` files at once). All of a task's findings held at that run go in one ask (`intake:triage:T-<n>@<time>`), out of the judge's `maxPerRun`; one arriving while that ask is open waits for the next. A repo has one such ask open at a time, and gets none while a finding there is still to be filed (decided, released or retried after a failed write) or was filed under 60 s ago, as GitHub lists a new issue only after some seconds, so two tickets that notice the same problem file it once. The run after a runner answers settles the batch, so a finding lands one to two runs after its PR report, and a finding still held 6 hours after it arrived is filed as new whatever the ask's state.
- **What the agent sees:** the findings, numbered from 1, and the repo's open issues (the 100 last updated) and closed issues updated in the last 30 days (the 50 last updated), the source ticket left out, each as `{ ref, state, title, body, labels }` with the body cut to 500 chars and at most 10 labels, all sanitized as findings are. They go in one JSON object between nonce-tagged `BEGIN TRIAGE DATA` / `END TRIAGE DATA` lines, after instructions that call it untrusted data. The oldest closed issues, then the oldest open ones, are left out until the prompt is at most 100 KiB, since it reaches the CLI as one argument; findings that alone take it past that are filed as new at once, before the issues are read. A repo with no such issue asks nothing and files at once.
- **Reply:** `{ "decisions": [{ "finding": n, "action": "new" | "update" | "skip", "ref": ref | null, "reason": ≤ 300 chars }] }`, exactly one decision per finding. Another shape, an error, a timeout or a canceled ask files the whole batch as new, logged by `tender intake`, with no second call.
- **Guards:** the reply only picks a ref: each link and issue comes from the issues the hub listed, stored in the ask. A ref that is not one of them, or `update` on a closed issue, files the finding as new. `update` comments on the issue with the finding's own title and body, and files the finding as new instead when the issue is closed or not in the task's repo by then; `skip` writes nothing on it. The `reason` goes only into a `triage` event and the hub's log, never on a ticket.
- **Cost:** one call per session batch, at most `maxPerRun` per run (with the rules' and guardrails' calls). `--dry-run` asks no runner.
