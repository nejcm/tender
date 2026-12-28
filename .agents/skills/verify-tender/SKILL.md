---
name: verify-tender
description: Verify a tender change live, beyond the test suite, without touching a real tracker, hub, home directory or metered API. Use when verifying, live-checking or smoke-testing a tender phase, branch or change, or writing a plan's `Live:` line for one.
---

# verify tender

The test suite already covers the in-process hub on `memoryDb()`, `fakeIo` and `fakeTracker`. A live check runs something the suite does not: the compiled binary, the CLI on real files, or nono itself. Read the diff and the phase's success criteria, pick the checks below that exercise what changed, and report what each ran, its output, and what could not run and why. Edit no repo file; everything you create lives in a scratch directory outside the checkout, removed when you finish.

## Never

- Never start `tender runner run`, `node` or `hub serve` against a real tracker or hub, and never with the real `~/.config/tender/tender.json` or a `tender.json` in the checkout.
- Never run `scripts/setup.sh` with the real `HOME`; it writes config dirs, `.env` and `tender.json`, and links skills into both agent config dirs.
- Never read, copy or print real credentials: agent logins, API keys, `gh` tokens, `.env`. Use fake values, except a subscription login only the agent CLI or tender's own auth code reads (below).
- Never call a tracker API, push, or open a PR.
- Never spend more than US$1 in total on metered API calls in one verification (below).
- Don't add files to the repo, even untracked: `tests/docs-sync.test.ts` fails on a test file outside `tests/`.

## Agent calls

- Subscription logins (Claude `token`, Codex `login`, Antigravity `login`) cost nothing per call: use them freely, with any number of real agent runs, to verify and pass a change. Reach them only through the agent CLI or tender's own auth code (`~/.claude-tender`, `~/.codex-tender`, `~/.antigravity-tender/login`), never by opening the files.
- Metered API keys (`api-key` sources, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) cost money per call: keep every metered call of one verification under US$1 combined, with the cheapest model and short prompts, report the estimated spend, and stop at the cap; more needs the user's go-ahead. A login you cannot tell from a metered one counts as metered.

## Allowed checks

Run each with `HOME=<scratch>/home`, `XDG_CONFIG_HOME=<scratch>/config`, `XDG_STATE_HOME=<scratch>/state` and `GIT_CONFIG_GLOBAL=<scratch>/gitconfig`, so nothing reads or writes the real home; with `XDG_CONFIG_HOME` set in the environment, `HOME` alone leaves git's global config real.

1. **Hub and node over loopback:** `bun scripts/soak.ts --minutes 3`. It compiles `dist/tender`, then runs its `hub serve` and `node` on 127.0.0.1 in a temp dir with an offline `gh` stub and no tracker, drives task cycles through the HTTP API, and prints a JSON verdict. Judge a short run by `crash`, `caughtUp`, `load.errors` and `node.disorder`; its memory trend over 3 minutes is noise, so `ok: false` from memory alone is not a failure. Use it for changes to the hub API, node protocol, leases, claims, feed delivery or `hub serve`/`node` startup. For a change that can slow or starve dispatch (claims, renewals, feed, sweeps, tracker sync), also run `bun scripts/bench-hub.ts --workers 10 --minutes 2`: simulated runners against the same compiled hub, one run per scenario and two for `tracker`, about 13 minutes. Judge it by exit code 0 and the missed-renewal and error columns; compare latencies only with a run of the base commit on the same idle machine.
2. **CLI on a scratch config:** write `<scratch>/tender.json` (and a scratch repo with `.tender/config.yaml` when the change is repo config), then run `bun tender.ts check <scratch>/repo --config <scratch>/tender.json` (keys in `docs/config.md`; it needs a `hub`, `runner` or `dev` section and a `sandbox`), or without `--config` to check only the repo's `.tender/`, plus `--help` and bad-argument runs of the changed commands. Cover the happy path and the error the diff targets; quote exit codes and stderr. Use it for config loading, validation, CLI flags and messages.
3. **In-process hub on a scratch file:** a probe test under `<scratch>`, run from the tender root with `bun test <scratch>/probe.test.ts`, that imports from `<tender>/src` and `<tender>/tests/helpers.ts` (`fakeTracker`, `fakeIo`, `config`), opens the hub store on a file under `<scratch>` instead of `memoryDb()`, and drives `hub(db, …).fetch` as `nodeSetup` does in `tests/lifecycle.ts`. Restart it on the same file to check persistence; for migrations, start from an old-schema file made with `storeV20(<file>)` from `<tender>/tests/fixtures/store-v20.ts`, then close it and call `migrateStore(<file>)` from `src/hub/backup.ts` (or start `hub serve` on it, as check 2 runs the CLI). Use it for schema, store and multi-step flows the suite only runs in memory.
4. **nono with fake keys:** under `env -i HOME=<scratch>/home`, with fake API-key and token files in the scratch home, compose the session profile the change touches (`nono/tender-*.json` and the code under `src/agents/` that adds to it) and run a shell command inside nono that prints what the session would see: env values (phantoms, not the fake keys), which host files are denied, base URLs. Send no request to a metered provider API. Use it for sandbox profiles, auth routing and intake scripts.
5. **Scripted none run, nono absent:** a probe under `<scratch>`, like check 3, with fake `claude`/`codex` executables first on `PATH` (printing their argv and env) and no `nono` anywhere on it, on a config with `sandbox: "none"` and secrets files under the scratch home. Drive the real `spawnRun`, or run the generated launch script, under `env -i HOME=<scratch>/home PATH=<scratch>/bin:/usr/bin:/bin`, with tracker, agent and another repo's secret names preset to decoys, and assert what the fake sees: its own repo's real keys exported, the decoys unset or replaced by its own repo's values, own clone and temp dir, no nono call. Cover intake and judge the same way: they see only `PATH`, `HOME`, `LANG`, `TMPDIR` and their own vars. Use it for `sandbox: "none"`, launch scripts and unboxed intake or judge runs.
6. **Real agent run on a subscription login:** like check 5, but with the real `claude`, `codex` or `agy` on `PATH` and the agent's subscription source (see Agent calls) in place of fake keys, on a fake tracker, a scratch clone and a scratch `HOME` otherwise. Assert what the agent did (files written, `.tender/run/*` contents, exit code), quoting its output. Use it for prompts, hooks, inbox and answer delivery, launch scripts and anything only a real session shows.

If none of these reaches the change, say so and give the reason; that is the skip reason for the phase, not "tests pass".
