---
name: tender-maintain
description: Maintain a repo's tender setup. Proposes repairs for what tender's contract check reports in .tender/config.yaml and suggests intake rules the repo now qualifies for. Use when the user asks to maintain, repair, update or review a repo's tender config, or acts on a "tender contract" ticket.
---

# tender maintain

Work in the root of a repo that already has `.tender/`; for a repo without one, use the `tender-setup` skill. This skill proposes and never applies: it edits nothing. Ask the user for the path to their tender clone, the directory that holds `tender.ts`, and to their `tender.json`. They are called `<tender>` and `<tender.json>` below. `tender` is `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null <tender>/tender.ts`; keep the flags: without them bun loads the `bunfig.toml`, `.env` and `tsconfig.json` of the directory you are in, and a repo's can run its code on this machine.

Show each proposed change as a diff or a YAML block for the user to apply. tender reads `.tender/` only from `origin/<base branch>`, so nothing takes effect until it is committed and pushed there.

## 1. Check the contract

Run `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null <tender>/intake/contract.ts --config <tender.json>` from the repo root, with the user's `tender.json` so the check uses this repo's profile (without it, tender's own `profile/`). It prints one JSON line per broken item and nothing when all is well; a non-zero exit is a failed run, not a finding. A `tender contract` ticket names the same `key`.

- `contract:config:check`: `.tender/` fails `tender check . --config <tender.json>`, so tender starts no tickets here. Propose a fix for each listed problem; the keys are documented in `<tender>/docs/config.md` under "Repo config".
- `contract:criticalPaths:…` or `contract:trust:…`: the glob in the item's `glob` fact matches no file in `git ls-files`. Find where the files went (`git log --stat -1 -- <old path>` shows the commit that moved or removed them), and propose the new glob or removing it. Never widen a glob to make it match.

After the user applies the fixes and pushes them to the base branch, run `tender check . --config <tender.json>` and the contract script again until both are clean. `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null <tender>/intake/contract.ts --config <tender.json> --recheck <key>` answers `still` or `gone` for one item.

## 2. Suggest intake rules

Read `.tender/config.yaml`'s `intake` and suggest only rules the repo lacks, each with the evidence that qualifies it. The rule, its flags, secrets and network hosts are in `<tender>/docs/intake.md` under the section named.

| Evidence in the repo | Rule | Section |
|---|---|---|
| a `supabase/` dir, or Postgres migrations | `pg-lint.ts`, `pg-slow.ts` | Postgres and Supabase |
| an `@sentry/*` dependency, or `sentry-sdk` in Python deps | `sentry.ts` | Sentry |
| a `posthog-js` or `posthog-node` dependency, or `posthog` in Python deps | `posthog-errors.ts` | PostHog |
| `shortcut:` comments (`git grep -n 'shortcut:'`) | `shortcuts.ts` | Example scripts |
| no `contract` rule yet | `contract.ts` | Contract |

For each, show the rule block from the doc filled in from the repo (project slugs), with `labels` set (on Linear or Plane, tell the user to create each label in the team or project first, or filing fails; GitHub creates a missing one), `autoLabel: []` and no `judge` key, so tickets start in shadow: nothing gives them the ready label. A Sentry or PostHog rule may take `recheck: false` with `onReturn: reopen` or `new` instead of the recheck, so a closed problem that comes back is reported each time; see **Return** in its section. Add `judge: { minWorth, minFixable }` only when the user wants the hub's judge (`hub.judge` in `tender.json`) to label them; a runner then uses its `runner.auth` source for the judge's agent, and a runner with a `hub` source, `runner.accept.routedOnly` or `runner.accept.from: "owner"` takes no judge or intake work (see tender's `docs/auth.md` and `docs/deploying.md` under "Routing tickets to a runner"), so at least one runner must have neither. The user copies the script from `<tender>/intake/` to `.tender/intake/`, keeps it executable, adds any secrets to the `.env` of the runners that run intake (the scripts run there, not on the hub) and lists their names there in `tender.json` under `runner.intakeSecrets`, and enables the rule in `tender.json` `hub.intake.enabled`. For scripts that live outside the repo on the hub host, the operator can instead declare them under `hub.intake.rules` in `tender.json` (enabled as `host:<owner>/<repo>:<name>` without an `enabled` or `runner.intakeSecrets` entry, with `repo` and an absolute `run` path, run directly in `tender intake` with secrets from its environment on the hub host (the checkout's `.env` when run from the checkout, else the environment of the unit `tender service intake` wrote), only from a `tender.json` named with `--config` (the timer names the one it was generated from, so its rules run every tick) or the user config; an operator rule may add `inputs: [warnings]` for a snapshot of tender's own warnings, which a repo rule may not; see `<tender>/docs/intake.md` under "Operator rules" and "Building on warnings").

For a rule with `secrets`, print the entry, with this repo's name and the rule's, for the user to add on each of those runners before restarting them: `"runner": { "intakeSecrets": { "owner/repo:sentry-web": ["SENTRY_TOKEN"] } }`. Without it the rule's runs fail. Tell the user to list only secrets the repo's maintainers may hold.

## 3. Hand off

Once the user has applied the changes, run `tender check . --config <tender.json>` once more, then tell the user to commit `.tender/` and push it to the base branch, through a PR if the branch is protected. tender never auto-merges changes to `.tender/**`.
