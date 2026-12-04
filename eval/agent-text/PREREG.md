# Agent-text ablation: pre-registration

Written and committed before any replicate ran. Base code for every condition: commit 7ae04b7.

## Conditions (differ only in this text)

- A: AGENTS.md as at aa12b39 (2808 B), docs/code-layout.md, 4 skills in .agents/skills with .claude/skills symlinks.
- B: pruned AGENTS.md (7ae04b7), docs/code-layout.md, no skills (.agents/skills and .claude/skills removed).
- C: pruned AGENTS.md without the code-layout pointer, docs/code-layout.md and its README line removed, no skills.

User docs (README, docs/*.md other than code-layout.md) are product and identical in every condition; tests read some of them.

## Tasks and scoring

- t1: configurable notify timeout (t1.prompt.txt). t2: `GET /v1/asks/:id` (t2.prompt.txt).
- 3 replicates per condition per task, model claude-sonnet-5-5, `claude -p` with `--setting-sources project --strict-mcp-config`, cwd in a fresh worktree.
- Probe pass rate: probe-t1.ts and probe-t2.ts (copied into tests/ as *.test.ts after a run) (written before runs, checked against a reference) plus `tsc` and the full `bun test`, each counted as one probe.
- Rubric score 0-10 by a blinded judge (claude-opus-5-5, separate process) on the shuffled diff only, without condition labels:
  - t1: validation incl. bounds, integer and key-naming error (2); Config field and parse (2); notifying + CLI use (2); tests added for validation and the timeout (2); docs/config.md updated, stale "10 s" text fixed (1); minimal idiomatic diff (1).
  - t2: route and same shape as the list item (2); asks:read and repo scope 403 (2); all 404 cases incl. visibility (2); tests added and the route table in tests/hub-api.test.ts updated (2); docs/hub-api.md row (1); minimal idiomatic diff (1).

## Prune rule

Per condition, take the median rubric score of each task, then the mean of the two task medians (M), and the same for probe pass rate (P).

1. A vs B (original AGENTS.md prose and skills): restore the original AGENTS.md prose only if M(A) >= M(B) + 2 or P(A) >= P(B) + 20 points. Otherwise it stays deleted. The skill files are shipped to users (`npx skills add`) and the .claude/skills symlinks serve users onboarding from the clone (docs/setup.md), so a fail here is reported, not acted on.
2. B vs C (docs/code-layout.md and its pointers): keep them only if M(B) >= M(C) + 2 or P(B) >= P(C) + 20 points. Otherwise delete docs/code-layout.md, its README line and the AGENTS.md pointer.
