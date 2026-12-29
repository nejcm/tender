#!/usr/bin/env bash
# Usage: scripts/run.sh [run|service|intake-service|prs-service]   Preflight (tender runner doctor), then poll in the foreground; "service" installs the poller as a user service (systemd or launchd), "intake-service" the intake timer, "prs-service" the weekly PR sweep.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."
export PATH="$HOME/.local/bin:$PATH"

case "${1:-run}" in
  run | service | intake-service | prs-service) ;;
  -h | --help) echo "usage: $0 [run|service|intake-service|prs-service]"; exit 0 ;;
  *) echo "usage: $0 [run|service|intake-service|prs-service]" >&2; exit 1 ;;
esac
[ -e tender.json ] || { echo "tender.json missing: run scripts/setup.sh first"; exit 1; }
sandboxes=" $(bun -e 'import { loadConfig } from "./src/config/config"; try { const c = await loadConfig(`${process.cwd()}/tender.json`); console.log(Object.values(c.repos).map((r) => r.sandbox).join(" ")); } catch (e) { console.error(`FAILED: tender.json: ${(e as Error).message}`); process.exit(1); }') " || { echo "fix tender.json, then run again"; exit 1; }
case $sandboxes in *" nono "*) nono=nono ;; *) nono= ;; esac
mac=; [ "$(uname)" = Darwin ] && mac=1
for c in bun git gh tmux $nono $([ -n "$mac" ] && echo gtimeout || echo systemd-run systemctl); do command -v "$c" >/dev/null || { echo "MISSING: $c (run scripts/setup.sh)"; exit 1; }; done
out=$(bun tender.ts runner doctor 2>&1) || { echo "$out"; echo "preflight failed: bun tender.ts runner doctor"; exit 1; }
grep -E '^WARN |: feedbackAuthors is empty' <<<"$out" || true

case "${1:-run}" in
  run) exec bun tender.ts runner run ;;
  service) exec bun scripts/service.ts run ;;
  intake-service) exec bun scripts/service.ts intake ;;
  prs-service) exec bun scripts/service.ts prs ;;
esac
