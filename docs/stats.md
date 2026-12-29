# Trust signals

`tender stats` shows how agent PRs fared per repo and per trust path, so you can decide when to raise a path's [`autoMerge`](auto-merge.md#auto-merge). It only reads: no GitHub, tracker or config writes. It recommends; it never changes `autoMerge`, which stays a human edit.

```bash
bun tender.ts stats [--days 90] [--by type|agent] [--json]
```

`--json` prints the same data as the table, whose lines have control, escape and bidi characters removed; `--json` writes them as `\uXXXX`. Log lines go to stderr. It reads the hub's store: [`hub.db`](config.md#hub) when set, else `<workspaceRoot>/tender.db`, opened read-only: its content is never written, and it is never created (SQLite may create its `-wal` and `-shm` sidecars). A missing or still-empty file counts as no history; any other file that is not this version's store is an error.

## Window and bounds

Per allowlisted repo: `gh pr list --state all --search "created:>=<date> sort:created-desc" --limit 500`, so only PRs opened in the last `--days` (default 90, at most 3650) count. GitHub's search returns at most 1000 hits, so while a call lists the full 500 the next one searches `created:<date>..<oldest createdAt seen>`, until a call lists fewer or reaches past the window; a PR seen twice counts once. A repo with 500 or more PRs opened in one second cannot be stepped past and is flagged, as some PRs may be missing (`truncated` in `--json`; `limit` is the per-call size). Events count only when recorded in the same window. A repo whose name GitHub resolves to another repo, or whose listing fails, is reported as skipped.

## Trust path

An agent PR is a same-repo PR from `agent/<ID>`, as for [`tender prs`](prs.md#orphans-closed-at-once). Its path is the repo's first [`trust`](config.md#repo-config) rule matching its files, read from `.tender/` at `origin/<base>` in the clone (not fetched); `(rest)` when no rule matches any file. `(mixed)` holds PRs whose files fall under different rules (or some under a rule and some under none), PRs with a renamed file (GraphQL's file list has no old path) and PRs with no files or 100 or more (the list may be cut): their mode is unknown, so `(mixed)` shows `-` and never gets a recommendation. The `mode` column is that path's mode today (the rule's or repo's `autoMerge`, capped by the host's), not the mode each PR was decided under. Without a readable `.tender/`, PRs are mapped as if there were no trust rules, the totals are still shown, and the repo gets no recommendation (`configError` in `--json`).

## Columns

From GitHub, so every host sees the same numbers:

- `merged`: agent PRs merged.
- `reverted`: merged agent PRs that a later (higher-numbered) merged PR in the same repo reverts with GitHub's own `Reverts owner/repo#N` line (the revert button). A hand-made revert, or one in another repo, is not counted.
- `hours`: median hours from PR opened to merged.

From this host's store's events. A host with a hub URL (`runner.hub` or `dev.hub`) sends its events, except intake's, to the hub ([`POST /v1/events`](hub-api.md#run-log)) instead of its own `tender.db`, and the hub's gate records its `gate` and `merged` events there, so `stats` on the hub host sees every node's sessions; on a node host it sees only what was recorded there before:

- `rounds`: mean `feedback-round` events per merged PR's ticket.
- `shadow`: `agreed/total` over PRs that got a `gate` event in `shadow` mode and are no longer open, using the PR's last one. It agrees when `would auto-merge` was then merged at the head it judged, or `not auto-merged` was not (closed, or merged after a new push). A PR tender later auto-merged (its `merged` event says `auto`, e.g. after the path moved to `intelligent`) is left out, as no human judged it; it assumes one host makes merge decisions for a repo: an auto-merge by another host is not seen and counts as a human merge. Only `gate`, `merged` and `judge` events the hub or runner recorded itself count; one posted with a token to `POST /v1/events` is stored but ignored here. The table's closing note and `shadowAssumes` in `--json` say so.

Per repo, also from events:

- `judge`: each verdict (not one adopted from a comment, nor a ticket the judge gave up on) against what happened next. *Worked*: the ticket had a `start` event after the verdict. *Closed*: no start, and intake last saw the ticket `closed`, `canceled` or `done` (a `reopened`, `rechecking` or `returning` ticket is not closed). Agreed: the judge added the ready label and it was worked, or held it in shadow and it was closed. Disagreed: labeled but closed without work, or held but labeled by hand and worked. Neither is *not acted on*, outside the ratio; so is an unworked ticket that `onReturn: new` has followed with a newer one, since intake keeps only a key's newest ticket.
- `recheck`: reopens out of rechecks, from the `recheck` event intake records per ticket: `gone` when the recheck closes it, `still` only once the reopen has landed (or a later sweep finds the ticket open again after a reopen that reported failure), so a failed or dropped reopen is not counted. Each reopen of a [returned problem](intake.md#filing) (`onReturn: reopen`) counts as one more recheck that reopened.
- `warnings`: per [`warning`](hub-api.md#run-log) code, `events` (rows), `attempts` (distinct attempts the rows are bound to) and `unbound` (distinct identity and UTC hour among rows bound to no live attempt). An unbound row counts under `unbound`, never as an attempt, so read the three together. The table prints one `warnings:` line per repo, a skipped one too, with each code's registry title; codes not in the registry are left out. To read volume on the hub host over the whole store:

  ```sql
  SELECT json_extract(data,'$.code') AS code, count(*) AS events, count(DISTINCT json_extract(data,'$.attempt_id')) AS attempts, count(DISTINCT iif(json_extract(data,'$.attempt_id') IS NULL, coalesce('i' || actor_id, 'h' || host) || ' ' || substr(at,1,13), NULL)) AS unbound FROM events WHERE kind='warning' GROUP BY 1
  ```

## By task type

`--by type` adds one table of repo × [task type](config.md#repo-config), to see which type's instructions produce feedback rounds, parks, reverts and slow phases. Each ticket counts under the type its latest `start` event in the window names (a `phase` event whose ticket has no `start` in the window falls back to the event's own `type`); tickets with neither go under `(unknown)`. `merged`, `reverted`, `rounds` and `hours` are as above, over that type's agent PRs. `parks` is tickets tender parked at least once (a `park` event) out of tickets started, e.g. `3/12`; a park label a human added is not counted, as the note under the table says. `phases` shows the slowest 5 observed phases' median wall time (`review 7m, verify 2m, …`, followed by `, +N more` when there are more, `-` when none), from the `phase` events the runner records when a timed phase reaches `done`; events whose `key` does not match `[a-z0-9][a-z0-9-]{0,39}`, whose duration is missing, negative, non-finite or over 30 days, or whose `startedAt`/`endedAt` contradict `durationMs` (or have `endedAt < startedAt`) are ignored. `--json` adds `byType` per repo (`started` and `parked` give the ratio; `phases` maps every phase key, slowest first, to `{count, medianMs}`). No recommendations are made per type. Without the flag the output is unchanged.

## By agent

`--by agent` adds one table of repo × `agent/model`, from the `agent` and `model` each `start` event stores, so it covers past work too. A ticket restarted on another agent or model counts only under its latest `start` in the window. A start with no model set shows as `(default)`, e.g. `codex/(default)`; tickets with no `start` in the window, or one that names no agent, go under `(unknown)`. Effort is not split out.

`merged`, `reverted`, `rounds`, `parks` and `hours` are as in the type table. The sample size is `merged`, and the second number in `parks` for tickets started. `*` after `merged` marks a group with fewer than 20 merged PRs (`MIN_MERGED`). There are no phase times. `--json` adds `byAgent` per repo, with `agent`, `started`, `parked` and the other columns.

The table describes what happened; it does not rank agents. Tickets are not assigned to agents at random, so one agent may have had the harder work. No recommendations are made per agent.

## Recommendations

A path gets one line, one mode up, when all of these hold (constants in `src/stats.ts`):

- at least 20 merged (`MIN_MERGED`) and no revert;
- from `shadow` to `intelligent`: at least 20 shadow decisions (`MIN_SHADOW`) agreeing at 95% or more (`MIN_AGREE`);
- from `intelligent` to `all`: nothing more.

`off` and `(mixed)` never get one: turning on `shadow` costs nothing and is your call. A line says the thresholds are met and what the evidence does not cover, never that a mode is safe. For example: `acme/web docs/**: 40 merged, 0 reverts, shadow agreed 38/40 → consider \`intelligent\` (now \`shadow\`): thresholds met, but hand-made reverts are not counted`. From `intelligent`, the line says instead that the sample cannot show how large changes, edited tests and unassessed medium changes fare, which `all` also merges.
