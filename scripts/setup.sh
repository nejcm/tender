#!/usr/bin/env bash
# Usage: scripts/setup.sh [--github] [--linear] [--plane] [--clickup] [--sandbox=none] [owner/repo ...]   Idempotent; never overwrites real files. Writes tender.json for the repos given: no tracker (hub tasks on a local hub) unless --github adds the GitHub source (and creates its labels) --linear the example Linear one, --plane the example Plane one, or --clickup the example ClickUp one.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."

host=$(hostname -s)
export PATH="$HOME/.local/bin:$PATH"
# ${repos[@]+...}: before Bash 4.4 (macOS ships 3.2), set -u fails on an empty array.
github=0 linear=0 plane=0 clickup=0 sandbox=nono repos=()
for a in "$@"; do
  case $a in
    --github) github=1 ;;
    --linear) linear=1 ;;
    --plane) plane=1 ;;
    --clickup) clickup=1 ;;
    --sandbox=none) sandbox=none ;;
    -*) echo "usage: $0 [--github] [--linear] [--plane] [--clickup] [--sandbox=none] [owner/repo ...]"; exit 1 ;;
    *) repos+=("$a") ;;
  esac
done

if [ "$sandbox" = none ] && [ ! -e tender.json ]; then
  list=; for r in ${repos[@]+"${repos[@]}"}; do list+="${list:+, }\"$r\""; done
  echo "REFUSED: --sandbox=none runs as a runner of a hub served elsewhere, one session at a time; this script writes no such tender.json. Write one, then run setup again:"
  echo "  { \"host\": \"$host\", \"defaults\": { \"sandbox\": \"none\" }, \"repos\": [${list:-\"owner/repo\"}], \"runner\": { \"hub\": \"https://<hub>\", \"token\": \"file:node.token\", \"maxConcurrent\": 1 } }"
  echo "then tender join <code> from the hub's tender agent new (docs/deploying.md)."
  exit 1
fi

link() {
  if [ -L "$2" ]; then echo "ok   $2"; return; fi
  if [ -e "$2" ]; then echo "skip $2 (exists, not a symlink)"; return; fi
  if [ ! -e "$1" ]; then echo "skip $2 ($1 missing)"; return; fi
  ln -s "$1" "$2" && echo "link $2 -> $1"
}

mkdir -p ~/.claude-tender ~/.claude-tender.lock ~/.codex-tender ~/agent-ws ~/agent-repos
link ~/.claude/CLAUDE.md ~/.claude-tender/CLAUDE.md
link ~/.claude/AGENTS.md ~/.claude-tender/AGENTS.md
link ~/.claude/skills ~/.claude-tender/skills
link ~/.claude/AGENTS.md ~/.codex-tender/AGENTS.md
link ~/.claude/skills ~/.codex-tender/skills

if [ ! -e ~/.codex-tender/config.toml ]; then
  cat > ~/.codex-tender/config.toml <<TOML
# tender: the sandbox is nono (or the VM); Codex's own sandbox and approvals are off.
sandbox_mode = "danger-full-access"
approval_policy = "never"

[projects."$HOME/agent-ws"]
trust_level = "trusted"
TOML
  echo "write $HOME/.codex-tender/config.toml"
else
  echo "ok   ~/.codex-tender/config.toml"
fi
scripts/codex-hooks.sh ~/.codex-tender/config.toml

for c in bun git gh tmux pgrep $([ "$(uname)" = Darwin ] && echo gtimeout flock || echo timeout systemd-run systemctl); do command -v "$c" >/dev/null || { echo "MISSING: $c"; exit 1; }; done
gh auth status >/dev/null 2>&1 || { echo "MISSING: gh login (gh auth login)"; exit 1; }
for c in claude codex; do command -v "$c" >/dev/null && echo "ok   $c" || echo "WARN: $c not on PATH; sessions that use it cannot start"; done
[ "$(uname)" = Darwin ] || bun -e 'import { landlockAbi, landlockProblem } from "./src/session/needs"; const abi = landlockAbi(); console.log(landlockProblem(abi) ? `WARN: ${landlockProblem(abi)}` : `ok   Landlock ABI ${abi}`)'

[ -e .env ] || { cp .env.example .env && echo "write .env (set LINEAR_API_KEY if you use Linear, PLANE_API_KEY if you use Plane, CLICKUP_API_KEY if you use ClickUp)"; }
if [ ! -e tender.json ]; then
  login=$(gh api user --jq .login 2>/dev/null) || login=
  bun -e '
    const [host, sandbox, github, linear, plane, clickup, login, ...repos] = process.argv.slice(1);
    const c = await Bun.file("tender.example.json").json();
    Object.assign(c, { host, defaults: { ...c.defaults, sandbox } }, repos.length && { repos });
    c.repos = c.repos.map((r) => ({ ...(typeof r === "string" ? { name: r } : r), feedbackAuthors: login ? [login] : [] }));
    c.hub.sources = c.hub.sources.filter((s) => (s.tracker === "github" && github === "1") || (s.tracker === "linear" && linear === "1") || (s.tracker === "plane" && plane === "1") || (s.tracker === "clickup" && clickup === "1"));
    await Bun.write("tender.json", JSON.stringify(c, null, 2) + "\n");
  ' "$host" "$sandbox" "$github" "$linear" "$plane" "$clickup" "$login" ${repos[@]+"${repos[@]}"}
  echo "write tender.json (check repos and sources)"
  [ -n "$login" ] || echo "WARN: gh api user failed; feedbackAuthors left empty in tender.json: add your GitHub login, or answers and PR comments never reach sessions"
  [ "$linear" = 0 ] || echo "Linear: add your Linear email to each repo's feedbackAuthors in tender.json, so your Linear replies reach sessions"
fi

sandboxes=" $(bun -e 'import { loadConfig } from "./src/config/config"; const c = await loadConfig(`${process.cwd()}/tender.json`); console.log([...Object.values(c.repos).map((r) => r.sandbox), c.intake?.host === c.host && "intake"].filter(Boolean).join(" "))' 2>/dev/null || echo nono none) "
case $sandboxes in
  *" nono "* | *" intake "*)
    if ! command -v nono >/dev/null; then
      echo "install nono -> ~/.local/bin"
      curl -fsSL https://nono.sh/install.sh | NONO_INSTALL_DIR="$HOME/.local/bin" sh
    fi
    for f in nono/tender-*.json; do nono profile validate "$f" >/dev/null && echo "ok   $f"; done ;;
esac

[ "$github" = 1 ] && for repo in ${repos[@]+"${repos[@]}"}; do
  for l in agent in-progress in-review ready-to-merge needs-human tender; do
    gh label create "$l" --repo "$repo" --force >/dev/null && echo "label $repo $l"
  done
done

todo=0
# nono sessions use your own login in ~/.claude through nono's proxy; this is tender's own startup check of it.
case $sandboxes in *" nono "*) bun -e 'import { checkLogin, readLogin } from "./src/agents/claude/auth"; try { const w = checkLogin(readLogin(process.env.HOME), Date.now()); if (w) console.log(`WARN: ${w}`) } catch (e) { console.log(`TODO: ${e.message}`); process.exit(1) }' || todo=1 ;; esac
case $sandboxes in *" none "*) [ -s ~/.claude-tender/oauth-token ] || { todo=1; echo "TODO: claude setup-token, then save the token to ~/.claude-tender/oauth-token (chmod 600); needed by sandbox: \"none\" repos"; } ;; esac
CODEX_HOME=~/.codex-tender codex login status >/dev/null 2>&1 || { todo=1; echo "TODO: CODEX_HOME=~/.codex-tender codex login"; }
grep -Eq '"tracker": *"linear"' tender.json && echo "Linear sources: create labels agent and needs-human in the team, and set LINEAR_API_KEY in .env."
grep -Eq '"tracker": *"plane"' tender.json && echo "Plane sources: set baseUrl, workspace and project in tender.json, PLANE_API_KEY in .env, and see docs/trackers/plane.md."
grep -Eq '"tracker": *"clickup"' tender.json && echo "ClickUp sources: set team and space (and prefix, with Custom Task IDs) in tender.json, CLICKUP_API_KEY in .env, and see docs/trackers/clickup.md."
case $sandboxes in *" nono "*) bun tender.ts runner doctor || { echo "WARN: tender runner doctor reported failures (exit $?)"; todo=1; } ;; esac
[ "$todo" = 0 ] && echo "Setup done. Next: scripts/run.sh"
grep -Eq '"sources": *\[\]' tender.json && echo "No tracker: add work with \`bun tender.ts task new <owner/repo> <title>\`; scripts/run.sh runs it on a local hub."
exit 0
