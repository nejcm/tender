#!/usr/bin/env bash
# Usage: scripts/setup.sh [--github] [--linear] [--plane] [--clickup] [--jira] [--sandbox=none] [owner/repo ...]   Idempotent; never overwrites real files. Writes tender.json for the repos given: no tracker (hub tasks on a local hub) unless --github adds the GitHub source (and creates its labels) --linear the example Linear one, --plane the example Plane one, --clickup the example ClickUp one, or --jira the example Jira one.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."

usage="usage: $0 [--github] [--linear] [--plane] [--clickup] [--jira] [--sandbox=none] [owner/repo ...]"
host=$(hostname -s 2>/dev/null) || host=$(uname -n)
host=${host%%.*}
case ":$PATH:" in *":$HOME/.local/bin:"* | *":$HOME/.local/bin/:"*) onpath=1 ;; *) onpath=0 ;; esac
export PATH="$HOME/.local/bin:$PATH"
# ${repos[@]+...}: before Bash 4.4 (macOS ships 3.2), set -u fails on an empty array.
github=0 linear=0 plane=0 clickup=0 jira=0 sandbox=nono todo=0 repos=()
for a in "$@"; do
  case $a in
    --github) github=1 ;;
    --linear) linear=1 ;;
    --plane) plane=1 ;;
    --clickup) clickup=1 ;;
    --jira) jira=1 ;;
    --sandbox=none) sandbox=none ;;
    -h | --help) echo "$usage"; exit 0 ;;
    -*) echo "$usage" >&2; exit 1 ;;
    *) [[ $a =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*/[A-Za-z0-9_.-]+$ && $a != *..* && $a != */. && ! $a =~ \.[Gg][Ii][Tt]$ ]] || { printf 'not an owner/repo: %q\n%s\n' "$a" "$usage" >&2; exit 1; }
      repos+=("$a") ;;
  esac
done

link() {
  if [ -L "$2" ]; then [ -e "$2" ] && echo "ok   $2" || echo "WARN: $2 links to $(readlink "$2"), which does not exist"; return; fi
  if [ -e "$2" ]; then echo "skip $2 (exists, not a symlink)"; return; fi
  if [ ! -e "$1" ]; then echo "skip $2 ($1 missing)"; return; fi
  ln -s "$1" "$2" && echo "link $2 -> $1"
}

for c in bun git gh tmux pgrep $([ "$(uname)" = Darwin ] && echo gtimeout || echo timeout systemd-run systemctl); do command -v "$c" >/dev/null || { echo "MISSING: $c (see docs/setup.md#1-requirements)"; exit 1; }; done
gh auth status >/dev/null 2>&1 || { echo "MISSING: gh login (gh auth login)"; exit 1; }
[ -d node_modules/@nejcm/oncue ] || { echo "MISSING: node_modules (run: bun install)"; exit 1; }

mkdir -p ~/.claude-tender ~/.codex-tender ~/.tender/ws ~/.tender/repos
mkdir -p -m 700 ~/.antigravity-tender
link ~/.claude/CLAUDE.md ~/.claude-tender/CLAUDE.md
link ~/.claude/AGENTS.md ~/.claude-tender/AGENTS.md
link ~/.claude/skills ~/.claude-tender/skills
link ~/.claude/AGENTS.md ~/.codex-tender/AGENTS.md
link ~/.claude/skills ~/.codex-tender/skills

if [ ! -e ~/.codex-tender/config.toml ]; then
  cat > ~/.codex-tender/config.toml <<TOML
# tender: nono is the sandbox, or none with sandbox "none"; Codex's own sandbox and approvals are off.
sandbox_mode = "danger-full-access"
approval_policy = "never"

[projects."$HOME/.tender/ws"]
trust_level = "trusted"
TOML
  echo "write $HOME/.codex-tender/config.toml"
else
  echo "ok   ~/.codex-tender/config.toml"
fi
scripts/codex-hooks.sh ~/.codex-tender/config.toml

[ "$(uname)" = Darwin ] || bun -e 'import { landlockAbi, landlockProblem } from "./src/session/needs"; const abi = landlockAbi(); console.log(landlockProblem(abi) ? `WARN: ${landlockProblem(abi)}` : `ok   Landlock ABI ${abi}`)'

[ -e .env ] || { install -m 600 .env.example .env && echo "write .env (set LINEAR_API_KEY if you use Linear, PLANE_API_KEY if you use Plane, CLICKUP_API_KEY if you use ClickUp, JIRA_EMAIL and JIRA_API_TOKEN if you use Jira)"; }
[ -z "$(find -L .env -perm -040 -o -perm -004)" ] || echo "WARN: other users can read .env and its keys; run: chmod 600 .env"
if [ ! -e tender.json ]; then
  login=$(gh api user --jq .login 2>/dev/null) || login=
  bun -e '
    const [host, sandbox, github, linear, plane, clickup, jira, login, ...repos] = process.argv.slice(1);
    const c = await Bun.file("tender.example.json").json();
    Object.assign(c, { host, defaults: { ...c.defaults, sandbox } }, repos.length && { repos });
    c.repos = c.repos.map((r) => ({ ...(typeof r === "string" ? { name: r } : r), feedbackAuthors: login ? [login] : [] }));
    c.hub.sources = c.hub.sources.filter((s) => (s.tracker === "github" && github === "1") || (s.tracker === "linear" && linear === "1") || (s.tracker === "plane" && plane === "1") || (s.tracker === "clickup" && clickup === "1") || (s.tracker === "jira" && jira === "1"));
    await Bun.write("tender.json", JSON.stringify(c, null, 2) + "\n");
  ' "$host" "$sandbox" "$github" "$linear" "$plane" "$clickup" "$jira" "$login" ${repos[@]+"${repos[@]}"}
  echo "write tender.json (check repos and sources)"
  [ -n "$login" ] || echo "WARN: gh api user failed; feedbackAuthors left empty in tender.json: add your GitHub login, or answers and PR comments never reach sessions"
  [ "$linear" = 0 ] || echo "Linear: add your Linear email to each repo's feedbackAuthors in tender.json, so your Linear replies reach sessions"
else
  for r in ${repos[@]+"${repos[@]}"}; do grep -Fqi "\"$r\"" tender.json || { todo=1; echo "TODO: tender.json exists, so it was not changed: add \"$r\" to its repos"; }; done
fi

clis=$(bun -e 'import { loadConfig } from "./src/config/config"; import { AGENT_NAMES, AGENTS, optedIn } from "./src/agents"; const c = await loadConfig(`${process.cwd()}/tender.json`); console.log(AGENT_NAMES.filter((a) => optedIn(c, a)).map((a) => AGENTS[a].binary).join(" "))' 2>/dev/null || echo claude codex)
for c in $clis; do command -v "$c" >/dev/null && echo "ok   $c" || echo "WARN: $c not on PATH; sessions that use it cannot start"; done

sandboxes=" $(bun -e 'import { loadConfig } from "./src/config/config"; try { const c = await loadConfig(`${process.cwd()}/tender.json`); console.log(Object.values(c.repos).map((r) => r.sandbox).join(" ")); } catch (e) { console.error(`FAILED: tender.json: ${(e as Error).message}`); process.exit(1); }') " || { echo "fix tender.json, then run setup again"; exit 1; }
case $sandboxes in
  *" nono "*)
    if ! command -v nono >/dev/null; then
      command -v curl >/dev/null || { echo "MISSING: curl (it downloads nono)"; exit 1; }
      scripts/install-nono.sh "$HOME/.local/bin"
    fi
    [ "$onpath" = 1 ] || [ "$(command -v nono)" != "$HOME/.local/bin/nono" ] || { todo=1; echo "TODO: put ~/.local/bin on your PATH, or tender does not find nono: export PATH=\"\$HOME/.local/bin:\$PATH\""; }
    for f in nono/tender-*.json; do nono profile validate "$f" >/dev/null && echo "ok   $f"; done ;;
esac

[ "$github" = 1 ] && for repo in ${repos[@]+"${repos[@]}"}; do
  for l in agent in-progress in-review ready-to-merge needs-human tender; do
    gh label create "$l" --repo "$repo" --force >/dev/null
    echo "label $repo $l"
  done
  # No --force: it would rewrite the color and description of a label the repo already uses.
  for l in type:planned type:bug type:docs; do
    if out=$(gh label create "$l" --repo "$repo" 2>&1); then echo "label $repo $l"
    elif [[ $out == *"already exists"* ]]; then echo "ok   $repo $l"
    else echo "$out" >&2; exit 1; fi
  done
done

todos=$(bun -e '
  import { homedir } from "node:os";
  import { loadConfig } from "./src/config/config";
  import { authTodos } from "./src/agents";
  try {
    console.log(authTodos(await loadConfig(`${process.cwd()}/tender.json`), homedir()).join("\n"));
  } catch (e) {
    console.log(`TODO: fix tender.json: ${(e as Error).message}`);
  }
')
[ -z "$todos" ] || { todo=1; echo "$todos"; }
grep -Eq '"tracker": *"linear"' tender.json && echo "Linear sources: create labels agent and needs-human in the team, and set LINEAR_API_KEY in .env."
grep -Eq '"tracker": *"plane"' tender.json && echo "Plane sources: set baseUrl, workspace and project in tender.json, PLANE_API_KEY in .env, and see docs/trackers/plane.md."
grep -Eq '"tracker": *"clickup"' tender.json && echo "ClickUp sources: set team and space (and prefix, with Custom Task IDs) in tender.json, CLICKUP_API_KEY in .env, and see docs/trackers/clickup.md."
grep -Eq '"tracker": *"jira"' tender.json && echo "Jira sources: set site and project in tender.json, JIRA_EMAIL and JIRA_API_TOKEN in .env, and see docs/trackers/jira.md."
bun tender.ts runner doctor || { echo "WARN: tender runner doctor reported failures (exit $?)"; todo=1; }
[ "$todo" = 0 ] && echo "Setup done. Next: scripts/run.sh"
[ "$todo" = 0 ] || echo "Fix the lines above, then run setup again."
grep -Eq '"sources": *\[\]' tender.json && echo "No tracker: add work with \`bun tender.ts task new <owner/repo> <title>\`; scripts/run.sh runs it on a local hub."
exit 0
