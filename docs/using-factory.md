# Using tender with the factory

The agents repo's factory preset (`presets/factory`: `setup-factory`, `automate-factory`, `agent-analytics`) sets up a repo for unattended agent work: a profile, scheduled reports, triage and its own issue pipeline. It knows nothing about tender. It has generic settings for an *external runner*, one that watches a label, works each ticket in its own session and opens the PR, and tender fits them. With them set, the factory keeps reporting, triage and measurement, and leaves fixing tickets to tender.

## Profile

`setup-factory`'s interview records the runner in `.factory/profile.md`, `Interview` section. For tender:

```markdown
- Executor: external (user, interview)
- Hand-off labels: agent (user, interview)
- External branches: `agent/` (user, interview)
- Run log: http://127.0.0.1:7420/v1/runs?schema=1, token env var `TENDER_HUB_TOKEN` (user, interview)
```

- **Executor:** `external` makes `issue-pipeline` refuse its `fix` and `repro-only` flows, so it never opens a PR beside tender's; it must use flow `handoff`.
- **Hand-off labels:** the labels that make a ticket ready for tender: the source's `readyLabel` (`agent` by default, see [Config reference](config.md#sources)). To send them to one machine, add `runner:<its name>` ([Routing tickets to a runner](deploying.md#routing-tickets-to-a-runner)).
- **External branches:** tender's PRs are on `agent/<ID>` branches. `pr-babysitting` leaves them alone, since tender delivers their feedback itself ([PR feedback](lifecycle.md#pr-feedback)).
- **Run log:** optional, for the weekly analytics below. Leave it `none` without a hub.

The factory never reads `tender.json`, `.env` or the token value: the user puts the token in the analytics job's environment.

## Issue pipeline: flow `handoff`

`issue-pipeline` with flow `handoff` runs no stage and opens no branch or PR. A GitHub issue gets the hand-off labels; an error-tracker group (`err-` item) first gets its spec and ticket, then the labels. The item ends `outcome=delegated reason=handoff`, and `linked.tsv` records it so a rerun skips it. tender then claims the ticket on its next poll like any other ready one. `new-error-triage`'s attended follow-up does the same: it files each confirmed group with the hand-off labels and stops.

## Repo config from the profile

`.tender/config.yaml` is tender's, so the factory proposes nothing for it. Map profile facts by hand, then run `bun tender.ts check <path to the repo>` from tender's checkout; a repo whose config fails it gets no tickets started:

| Profile fact | `.tender/config.yaml` key |
| --- | --- |
| `Interview` risk paths | `criticalPaths` |
| Test directories outside tender's built-in test paths (`**/test/**`, `**/tests/**`, `**/spec/**`, `**/*.test.*`, ...) | `testPaths` |
| `Verification` feature paths, one entry per feature | `scopes`: the feature name, lowercased to `[a-z][a-z0-9-]` and at most 32 characters, to its globs |

Globs take `*`, `**` and `?` only: `{`, `}` or a leading `!` fails the config load, so expand such a glob into several (each list takes at most 100, of 4096 characters together). tender's `*` stops at `/` while the factory's crosses it, so a risk path `src/billing/*` becomes `src/billing/**`.

```yaml
criticalPaths: ["src/billing/**", "migrations/**"]
testPaths: ["qa/**"]
scopes:
  api: ["src/api/**"]
  web: ["web/**"]
```

## Recurring tickets from factory jobs

A factory catalog entry with a `Ticket` section (such as `daily-test-coverage`) can run as a recurring tender ticket instead of a factory job. `automate-factory` writes its ticket spec to `.factory/tickets/<entry>.md`: a `# <title>` line, `Labels:` and `Period:` (`day` or `week`) lines, a blank line, then the body. [`intake/factory.ts`](../intake/factory.ts) turns that file into one [intake](intake.md) line per period:

- key `<entry>:<first day of the period>` (UTC; weeks start on Monday), so tender files once per period;
- title `<title> (<period> of <first day>)`, body the spec's body, facts `{ kind: "recurring", period }`;
- `--recheck` is always `gone`: a finished period stays finished.

A spec whose first line is not `# <title>`, whose `Period` is not `day` or `week`, or whose file name is not `[A-Za-z0-9.-]` fails the run, which files nothing. Copy the script to `.tender/intake/factory.ts` (keep it executable) and add one rule per spec:

```yaml
intake:
  - name: factory-daily-test-coverage
    run: .tender/intake/factory.ts
    args: [.factory/tickets/daily-test-coverage.md]
    every: 1d                          # checks daily; the key changes once a period
    maxPerRun: 1
    labels: [factory-daily-test-coverage]   # the spec's Labels
    autoLabel: [{ kind: recurring }]
    recheck: false
```

`labels` comes from the spec's `Labels` line: scripts print no labels, and tender refuses its ready label there. `autoLabel` on `kind: recurring` makes each ticket ready; leave it out to review each one first. On GitHub tender creates a missing label on first use (it needs write access to the repo); elsewhere create it first, since tender files nothing with a missing label. Enable the rule in the hub's `tender.json` (`"intake": { "enabled": ["owner/repo:factory-daily-test-coverage"] }`). `.factory/tickets/` is not a critical path by default; add `.factory/tickets/**` to `criticalPaths` if an agent PR must not change what tender files. Every tender ticket ends in a PR, so entries that end in a report stay factory jobs. Commit the spec to the base branch: intake reads it from a fresh clone, so an uncommitted spec fails every run.

## Weekly analytics

`agent-analytics --runs-log <file>` reads the factory's run-log format, schema 1: one NDJSON line per finished run with `schema`, `finished_at`, and optionally `repo`, `merged`, `parked` and `cost_usd`. tender's [`GET /v1/runs`](hub-api.md#run-log) with `schema=1` answers exactly that: the same lines with `"schema": 1` first. The token needs `runs:read` and should be the script's own, [not a runner's](hub-api.md#run-log).

```bash
curl -fsS -G -d since=2026-11-23 -H "Authorization: Bearer $TENDER_HUB_TOKEN" 'http://127.0.0.1:7420/v1/runs?schema=1' > runs.jsonl
python3 <agent-analytics>/scripts/agent_analytics.py --runs-log runs.jsonl --since 2026-11-23
```

The factory's `weekly-agent-analytics` job does this from the profile's `Run log` line. Its "Run log" section counts runs, merged, parked and cost per ISO week of `finished_at`: the same weeks and merged and parked counts as the `jq` check in [Hub API](hub-api.md#run-log).
