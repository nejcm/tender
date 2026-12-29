import { expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validRepo } from "../src/config/config";
import { labelSkills } from "../src/config/profile";
import { forgeOf } from "../src/forges";
import { canonCache } from "../src/forges/github";
import { launcher, render, resume, socketWarning, start as startSession } from "../src/session/launcher";
import { agentExeGrant, sessionHosts } from "../src/session/grants";
import { hasRoom, intakeRoot, intakeRuns, overParked, running, scopeUnit, sweepScopes } from "../src/session/windows";
import { seedClaude } from "../src/agents/claude";
import { claudeToken } from "../src/agents/claude/auth";
import { netProfile, writeAuthFiles } from "../src/agents/agent";
import { CURATED } from "../src/config/network";
import { CODEX_AUTH, codexHooksWarning, codexLogin, codexRefresh, refreshCodexCopy, seedCodex } from "../src/agents/codex/login";
import { codexRepoMcp } from "../src/agents/codex/mcp";
import { events, openDb, recorder } from "../src/db";
import { AGENTS, type AgentName, authState, clearPauses, pauseAgent, recordedAgentConfig } from "../src/agents";
import { INTAKE_KIND, MAX_PAUSE } from "../src/protocol";
import { propose, sweep } from "../src/hub/tasks";
import { answer as hubAnswer } from "../src/hub/asks";
import { linkExternal } from "../src/hub/auth";
import { lastFailure } from "../src/ui/tail";
import { idle, IDLE, RESUME, UNPARKED } from "../src/pass";
import { spawnRun } from "../src/run";
import { openPr, pushPhases } from "../src/session/publish";
import { liveStates, MESSAGE_POINTER, POINTER } from "../src/session/question";
import type { State } from "../src/session/state";
import type { Config, Io, Ticket, TicketComment } from "../src/types";
import { BIDI, GIT, INVISIBLE, SLOW_SECS, SYSTEMD, rmTree } from "../src/util";
import { agyHook, CLI_TIMEOUT, BARE, cliInLoginStore, claudeFile, config, envOf, FAKE_API_KEY, fakeApiKey, fakeIo, flockFree, onPath, repoFiles, hubPass as pass, hubTracker as fakeTracker, noPr, noSessionSecrets, phase, repoSecret, root, SECRETS, SESSION_SECRETS, SETSID, mirrors, setBaseSha, ticket, two, useTempRoot, web, windowsOut, worktree, withEnv, writePhases, tenderFixture, fakeHeld, PROVIDER_ERRORS as E, prBranch, prRows, claudeNotice, hostLauncher, hostLogin } from "./helpers";

useTempRoot();

// Windows this io opened stay listed, so a later pass does not read them as ended sessions.
const tmuxed = (respond: (a: string[]) => { code?: number; out?: string } | undefined = noPr) => {
  const names: string[] = [];
  return (a: string[]) => (a[1] === "new-window" ? void names.push(a[6]!) : a[1] === "list-windows" ? windowsOut(names) : a[5] === "--quiet" ? { code: 1 } : respond(a));
};

const unit = (id: string) => scopeUnit(config(), "acme/web", id);
const ses = (c: Config, agent: AgentName = "claude") => ({ ...web(c), agent });
// The launcher's agent line without the exit-writing `bash -c` between the scope and the agent.
const unwrapped = (s: string) => s.replace(/bash -c '"\$@"; .*?' tender-session /s, "");

test("launcher: nono reads every agent CLI on PATH and its link target, so a dispatcher that runs the next one, linked into an install tree, still starts", () => {
  const wrapper = "/home/u/.local/state/omarchy/agent-accounts/bin/claude";
  const [dispatch, bin, pkg] = ["dispatch", "bin", "pkg/bin"].map((d) => join(realpathSync(root), d));
  for (const d of [dispatch!, bin!, pkg!]) mkdirSync(d, { recursive: true });
  writeFileSync(join(dispatch!, "codex"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(pkg!, "codex"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync(join(pkg!, "codex"), join(bin!, "codex"));
  expect(agentExeGrant(config(), root, ["codex"], `${dispatch}:relative:${bin}:${dispatch}`).grants).toEqual([dispatch, bin, pkg].map((d) => ["--read-file", join(d!, "codex")]));
  expect(agentExeGrant(config(), root, ["claude"], `${dispatch}:${bin}`).grants).toEqual([]);
  const s = launcher(ses(config()), "/ws/web/gh-1", "/ws/web/gh-1.prompt.md", unit("gh-1"), "/tender", "/b/bun", { systemd: SYSTEMD, exeGrant: [["--read-file", wrapper]] });
  expect(s).toContain(`--profile '/tender/nono/tender-claude.json' --read-file '${wrapper}' --allow '/ws/web/gh-1' `);
});

test("launcher: nono reads a codex release's bin, codex-path and codex-resources, never the release dir, so its tool host starts", () => {
  const [bin, rel] = ["bin", "releases/0.1.0"].map((d) => join(realpathSync(root), d));
  for (const d of ["bin", "codex-path", "codex-resources"]) mkdirSync(join(rel!, d), { recursive: true });
  mkdirSync(bin!);
  writeFileSync(join(rel!, "bin/codex"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(rel!, "bin/claude"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(rel!, "codex-package.json"), "{}");
  symlinkSync(join(rel!, "bin/codex"), join(bin!, "codex"));
  symlinkSync(join(rel!, "bin/claude"), join(bin!, "claude"));
  expect(agentExeGrant(config(), root, ["codex", "claude"], bin).grants).toEqual([
    ["--read-file", join(bin!, "codex")],
    ["--read-file", join(rel!, "bin/codex")],
    ["--read-file", join(bin!, "claude")],
    ["--read-file", join(rel!, "bin/claude")],
    ["--read-file", join(rel!, "codex-package.json")],
    ["--read", join(rel!, "bin")],
    ["--read", join(rel!, "codex-path")],
    ["--read", join(rel!, "codex-resources")],
  ]);
});

test("a codex outside a bin dir beside a codex-package.json gets no release grants", () => {
  const home = realpathSync(root);
  mkdirSync(join(home, "tools"));
  writeFileSync(join(home, "tools/codex"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(home, "codex-package.json"), "{}");
  expect(agentExeGrant(config(), root, ["codex"], join(home, "tools")).grants).toEqual([["--read-file", join(home, "tools/codex")]]);
});

test("only codex gets release grants, never through a linked helper dir or marker, and only for the dirs a release has", () => {
  const rel = join(realpathSync(root), "rel");
  const other = join(realpathSync(root), "acme/web/gh-9");
  mkdirSync(join(rel, "bin"), { recursive: true });
  mkdirSync(other, { recursive: true });
  for (const c of ["codex", "claude"]) writeFileSync(join(rel, "bin", c), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(rel, "codex-package.json"), "{}");
  expect(agentExeGrant(config(), root, ["claude"], join(rel, "bin")).grants).toEqual([["--read-file", join(rel, "bin/claude")]]);
  const release: [string, string][] = [["--read-file", join(rel, "codex-package.json")], ["--read", join(rel, "bin")]];
  expect(agentExeGrant(config(), root, ["codex"], join(rel, "bin")).grants).toEqual([["--read-file", join(rel, "bin/codex")], ...release]);
  symlinkSync(other, join(rel, "codex-path"));
  symlinkSync("../acme/web/gh-9", join(rel, "codex-resources"));
  expect(agentExeGrant(config(), root, ["codex"], join(rel, "bin")).grants).toEqual([["--read-file", join(rel, "bin/codex")], ...release]);
  rmSync(join(rel, "codex-package.json"));
  writeFileSync(join(other, "pkg.json"), "{}");
  symlinkSync(join(other, "pkg.json"), join(rel, "codex-package.json"));
  expect(agentExeGrant(config(), root, ["codex"], join(rel, "bin")).grants).toEqual([["--read-file", join(rel, "bin/codex")]]);
});

test("CLI grants skip broken links, directories, non-executables and paths a different session can write", () => {
  const bin = onPath();
  const clone = join(root, "acme/web/gh-2");
  const alias = join(root, "alias");
  mkdirSync(clone, { recursive: true });
  symlinkSync(clone, alias);
  symlinkSync(root, join(bin, "claude"));
  symlinkSync("agy", join(bin, "agy"));
  writeFileSync(join(bin, "opencode"), "private", { mode: 0o600 });
  writeFileSync(join(clone, "codex"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync(join(clone, "codex"), join(bin, "codex"));
  symlinkSync("/bin/sh", join(clone, "claude"));
  expect(agentExeGrant(config(), root, ["claude", "codex", "agy", "opencode"], `${bin}:${clone}:${alias}:${root}/missing`).grants).toEqual([]);
  const intake = join(intakeRoot(config()), "bin");
  mkdirSync(intake, { recursive: true });
  writeFileSync(join(intake, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  expect(agentExeGrant(config(), root, ["claude"], intake).grants).toEqual([]);
});

test("only nono repos make helper and MCP write directories ineligible for CLI grants", () => {
  const bin = join(root, ".gemini");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), "#!/bin/sh\n", { mode: 0o755 });
  const grants = (sandbox: string, settings: object) => {
    const c = config({ ...BARE, mcpServers: { tool: { command: "tool", allow: [bin] } }, repos: ["acme/web", { name: "acme/api", sandbox, ...settings }] });
    return agentExeGrant(c, root, ["codex"], bin).grants;
  };
  for (const settings of [{ agentClis: ["agy"] }, { mcp: ["tool"] }]) {
    expect(grants("nono", settings)).toEqual([]);
    expect(grants("none", settings)).toContainEqual(["--read-file", join(bin, "codex")]);
  }
});

test("a later CLI linked into the Antigravity login store stops a nono start before launch", async () => {
  const store = cliInLoginStore("codex");
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  const { io, logs } = fakeIo(noPr);
  await pass(config(), io, () => tr, tenderFixture());
  expect(logs.join("\n")).toContain(`reaches ${store}, which no sandbox may read`);
  expect(existsSync(join(root, "acme/web/gh-1.sh"))).toBe(false);
});

test("a nono start grants every agent CLI on PATH, so a session can run the other agent; a sandbox none start does not", async () => {
  const bin = onPath("claude", "codex", "agy");
  const start = async (sandbox: string) => {
    const { tr } = fakeTracker({ ready: [ticket(1)] });
    const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
    await pass(config({ defaults: { sandbox, agentClis: ["claude", "codex", "agy"] }, ...(sandbox === "none" && BARE) }), io, () => tr, tenderFixture());
    const sh = readFileSync(join(root, "acme/web/gh-1.sh"), "utf8");
    rmSync(join(root, "acme"), { recursive: true });
    return sh;
  };
  const nono = await start("nono");
  for (const exe of ["claude", "codex", "agy"]) expect(nono).toContain(` --read-file '${bin}/${exe}' `);
  expect(await start("none")).not.toContain("--read-file");
});

test("render is single-pass so ticket text cannot expand placeholders", () => {
  expect(render("{{title}} / {{body}} / {{nope}}", { title: "{{body}}", body: "b" })).toBe("{{body}} / b / {{nope}}");
});

test("launcher: claude under nono drops any inherited token; the base clone is only read", () => {
  const c = config();
  const s = launcher(ses(c), "/ws/web/gh-1", "/ws/web/gh-1.prompt.md", unit("gh-1"), "/tender", "/b/bun");
  expect(s).not.toContain("oauth-token");
  expect(s).toContain(`unset CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN_MINTED CLAUDE_CODE_OAUTH_TOKEN_EXPIRES ANTHROPIC_AUTH_TOKEN TENDER_CLAUDE_CREDENTIAL ANTHROPIC_API_KEY CODEX_API_KEY CODEX_ACCESS_TOKEN OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY\nexport NONO_NO_SAVE_PROMPT=1 GH_CONFIG_DIR='/ws/web/gh-1.gh' XDG_CACHE_HOME='/ws/web/gh-1.tmpdir/cache' NPM_CONFIG_CACHE='/ws/web/gh-1.tmpdir/cache/npm'\nexport CLAUDE_CONFIG_DIR='/ws/web/gh-1'.claude CODEX_HOME='/ws/web/gh-1'.codex CLAUDE_CODE_TMPDIR='/ws/web/gh-1'.tmpdir\n`);
  expect(s).toContain(`unset GITHUB_WEBHOOK_SECRET LINEAR_API_KEY LINEAR_WEBHOOK_SECRET JIRA_EMAIL JIRA_API_TOKEN PLANE_API_KEY PLANE_WEBHOOK_SECRET CLICKUP_API_KEY CLICKUP_WEBHOOK_SECRET\nexport TMPDIR='/ws/web/gh-1.tmpdir' TMP='/ws/web/gh-1.tmpdir' TEMP='/ws/web/gh-1.tmpdir'\n`);
  expect(s).toContain("--no-rollback-prompt");
  expect(unwrapped(s)).toContain(`exec systemd-run --user --scope --quiet --collect $expand --description 'tender session gh-1' --unit '${unit("gh-1")}' -- nono run --no-rollback-prompt --profile '/tender/nono/tender-claude.json' --allow '/ws/web/gh-1' --allow-unix-socket-subtree-bind '/ws/web/gh-1' --allow '/ws/web/gh-1.tmpdir' --allow-unix-socket-subtree-bind '/ws/web/gh-1.tmpdir' --allow '/ws/web/gh-1.claude' --allow '/ws/web/gh-1.codex' --allow '/ws/web/gh-1.antigravity' --read '${root}/src-web/.git/objects' -- claude --permission-mode`);
  expect(s).toContain(`--permission-mode bypassPermissions --settings '{"skipDangerousModePermissionPrompt":true,"promptSuggestionEnabled":false,"enableArtifact":false,"attribution":{"commit":"","pr":""},"permissions":{"denyInsteadOfPrompting":true},"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"head -c 1048576 >/dev/null; [ -n \\"$NONO_PROXY_TOKEN\\" ]`);
  expect(s).toContain(`]}],"Stop":[{"hooks":[{"type":"command","command":`);
  expect(s).toContain(`"asyncRewake":true,"timeout":2147483}]}]}}' --model 'opus' "$(cat '/ws/web/gh-1.prompt.md')"`);
});

test("launcher: codex without sandbox keeps the daemon", () => {
  const c = config({ repos: [{ name: "acme/web", sandbox: "none" }], ...BARE });
  const s = hostLauncher(ses(c, "codex"), "/ws/web/gh-2", "/ws/web/gh-2.prompt.md", unit("gh-2"), "/tender", "");
  expect(s).toContain("export CODEX_HOME='/ws/web/gh-2'.codex");
  expect(unwrapped(s)).toContain(`exec systemd-run --user --scope --quiet --collect $expand --description 'tender session gh-2' --unit '${unit("gh-2")}' -- codex --dangerously-bypass-hook-trust --sandbox danger-full-access --ask-for-approval never -C '/ws/web/gh-2' "$(cat '/ws/web/gh-2.prompt.md')"`);
  expect(launcher(ses(config(), "codex"), "/w", "/p", "tender-acme:web:w.scope", "/tender", "/b/bun")).toContain("-- codex --no-daemon ");
});

test("launcher scripts are byte-for-byte stable for each agent, with and without nono", async () => {
  const head = String.raw`#!/usr/bin/env bash
trap 's=$?; ((s)) && (cd / && umask 077 && { [ -n "$TMUX_PANE" ] && tmux capture-pane -J -p -t "$TMUX_PANE" -S - | tail -n 500; echo "exit status $s"; } > '\''/ws/it'\''\'\'''\''s.exit'\'') 2>/dev/null' EXIT
echo
cd '/ws/it'\''s' || exit 1
unset GITHUB_WEBHOOK_SECRET LINEAR_API_KEY LINEAR_WEBHOOK_SECRET JIRA_EMAIL JIRA_API_TOKEN PLANE_API_KEY PLANE_WEBHOOK_SECRET CLICKUP_API_KEY CLICKUP_WEBHOOK_SECRET
export TMPDIR='/ws/it'\''s.tmpdir' TMP='/ws/it'\''s.tmpdir' TEMP='/ws/it'\''s.tmpdir'
`;
  const token = `'${root}/.claude-tender/oauth-token'`;
  const claudeEnv = String.raw`{ set +x; } 2>/dev/null
[[ -f ${token} && $(ls -ln ${token}) == -r[w-][x-]------* ]] && CLAUDE_CODE_OAUTH_TOKEN="$(cat ${token})" && CLAUDE_CODE_OAUTH_TOKEN=${"$"}{CLAUDE_CODE_OAUTH_TOKEN%"${"$"}{CLAUDE_CODE_OAUTH_TOKEN##*[!$'\r\n']}"} && _re='^[ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0-9._~+/=:@%?&,#;-]+$' && [[ $CLAUDE_CODE_OAUTH_TOKEN =~ $_re ]] && (( ${"$"}{#CLAUDE_CODE_OAUTH_TOKEN} <= 4096 )) && unset _re || { echo '${root}/.claude-tender/oauth-token must be a private API key file (chmod 600) of A-Za-z0-9._~+/=:@%?&,#;-' >&2; exit 1; }
export CLAUDE_CODE_OAUTH_TOKEN
export CLAUDE_CONFIG_DIR='/ws/it'\''s'.claude CODEX_HOME='/ws/it'\''s'.codex CLAUDE_CODE_TMPDIR='/ws/it'\''s'.tmpdir TENDER_CLAUDE_CREDENTIAL="${"$"}{CLAUDE_CODE_OAUTH_TOKEN:-}"
`;
  const claudeNonoEnv = String.raw`export CLAUDE_CONFIG_DIR='/ws/it'\''s'.claude CODEX_HOME='/ws/it'\''s'.codex CLAUDE_CODE_TMPDIR='/ws/it'\''s'.tmpdir
`;
  const nono = (a: string, own = "") => String.raw`nono run --no-rollback-prompt --profile '/tender/nono/tender-${a}.json' --allow '/ws/it'\''s' --allow-unix-socket-subtree-bind '/ws/it'\''s' --allow '/ws/it'\''s.tmpdir' --allow-unix-socket-subtree-bind '/ws/it'\''s.tmpdir' ${own}--read '/src/web/.git/objects' -- `;
  const start = (from: string) => String.raw`"SessionStart":[{"hooks":[{"type":"command","command":"head -c 1048576 >/dev/null; [ -n \"$${from}\" ] && [ -n \"$CLAUDE_ENV_FILE\" ] && echo '\''if [ -n \"${'$'}{${from}:-}\" ]; then export CLAUDE_CODE_OAUTH_TOKEN=\"$${from}\"; fi'\'' >> \"$CLAUDE_ENV_FILE\"; exit 0"}]}],`;
  const claude = (start: string) => String.raw`claude --permission-mode bypassPermissions --settings '{"skipDangerousModePermissionPrompt":true,"promptSuggestionEnabled":false,"enableArtifact":false,"attribution":{"commit":"","pr":""},"permissions":{"denyInsteadOfPrompting":true},"hooks":{${start}"Stop":[{"hooks":[{"type":"command","command":"head -c 1048576 >/dev/null; cd \"$CLAUDE_PROJECT_DIR\" && echo $$ > .tender/run/inbox.pid || exit 0; while [ \"$(cat .tender/run/inbox.pid 2>/dev/null)\" = $$ ]; do mv .tender/run/inbox .tender/run/inbox.$$ 2>/dev/null && { head -c 4096 .tender/run/inbox.$$ >&2; rm -f .tender/run/inbox.$$; exit 2; }; sleep 2; done","asyncRewake":true,"timeout":2147483}]}]}}' --model 'opus' "$(cat '/ws/p.md')"
`;
  const codex = (d: string) => String.raw`codex ${d}--dangerously-bypass-hook-trust --sandbox danger-full-access --ask-for-approval never -C '/ws/it'\''s' "$(cat '/ws/p.md')"
`;
  const bare = await claudeToken.resolve(fakeIo().io, { dir: "/w.claude", nono: false, purpose: "primary" });
  const s = (agent: AgentName, sandbox: string) => hostLauncher(ses(config({ repos: [{ name: "acme/web", path: "/src/web", sandbox, commitAuthor: "agent" }], ...BARE }), agent), "/ws/it's", "/ws/p.md", "tender-acme:web:it's.scope", "/tender", sandbox === "nono" ? "/b/it's/bun" : "", { systemd: SYSTEMD, auth: agent === "claude" && sandbox === "none" ? bare : undefined });
  const scope = String.raw`systemd-run --user --scope --quiet --collect $expand --description 'tender session it'\''s' --unit 'tender-acme:web:it'\''s.scope' -- `;
  const box = String.raw`unset CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN_MINTED CLAUDE_CODE_OAUTH_TOKEN_EXPIRES ANTHROPIC_AUTH_TOKEN TENDER_CLAUDE_CREDENTIAL ANTHROPIC_API_KEY CODEX_API_KEY CODEX_ACCESS_TOKEN OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY
export NONO_NO_SAVE_PROMPT=1 GH_CONFIG_DIR='/ws/it'\''s.gh' XDG_CACHE_HOME='/ws/it'\''s.tmpdir/cache' NPM_CONFIG_CACHE='/ws/it'\''s.tmpdir/cache/npm'
`;
  const unset = box.slice(0, box.indexOf("\n") + 1);
  const cache = String.raw`export XDG_CACHE_HOME='/ws/it'\''s.tmpdir/cache' NPM_CONFIG_CACHE='/ws/it'\''s.tmpdir/cache/npm'
`;
  const own = String.raw`--allow '/ws/it'\''s.claude' --allow '/ws/it'\''s.codex' --allow '/ws/it'\''s.antigravity' `;
  const wrapper = String.raw`bash -c '"$@"; s=$?; (cd / && umask 077 && { [ -n "$TMUX_PANE" ] && tmux capture-pane -J -p -t "$TMUX_PANE" -S - | tail -n 500; echo "exit status $s"; m=/sys/fs/cgroup$(sed -n s/^0:://p /proc/self/cgroup)/memory.events; if grep -q "^oom_kill [1-9]" "$m"; then echo "memory: the kernel killed a process of this session for memory, not at a limit of its own (the host may have run out)"; fi; } > '\''/ws/it'\''\'\'''\''s.exit'\'') 2>/dev/null; exit $s' tender-session `;
  const probe = "expand='--expand-environment=no -p OOMPolicy=continue'; if help=$(systemd-run --help 2>/dev/null) && [[ $help != *--expand-environment=* ]]; then expand=; fi\n";
  const moved = 'if [[ $(</proc/$$/cgroup) == "$(</proc/$PPID/cgroup)" ]] && [[ $DBUS_SESSION_BUS_ADDRESS || -S $XDG_RUNTIME_DIR/bus ]] && grep -qs tmux-spawn- /proc/$PPID/exe; then for ((i = 0; i < 50; i++)); do sleep 0.1; [[ $(</proc/$$/cgroup) == "$(</proc/$PPID/cgroup)" ]] || break; done; fi\n';
  const author = (a: string) => `export GIT_AUTHOR_NAME='Tender ${a}' GIT_AUTHOR_EMAIL=tender@tender.invalid GIT_COMMITTER_NAME="\${GIT_COMMITTER_NAME:-$(cd / && git config user.name || echo 'Tender ${a}')}" GIT_COMMITTER_EMAIL="\${GIT_COMMITTER_EMAIL:-$(cd / && git config user.email || echo tender@tender.invalid)}"\n`;
  expect(s("claude", "nono")).toBe(`${head}${box}${claudeNonoEnv}${author("Claude")}${probe}${moved}exec ${scope}${wrapper}${nono("claude", own)}${claude(start("NONO_PROXY_TOKEN"))}`);
  expect(s("claude", "none")).toBe(`${head}${unset}${cache}${claudeEnv}${author("Claude")}${probe}${moved}exec ${scope}${wrapper}${claude(start("TENDER_CLAUDE_CREDENTIAL"))}`);
  const codexEnv = String.raw`export CODEX_HOME='/ws/it'\''s'.codex CLAUDE_CONFIG_DIR='/ws/it'\''s'.claude CLAUDE_CODE_TMPDIR='/ws/it'\''s'.tmpdir
`;
  expect(s("codex", "nono")).toBe(`${head}${box}${codexEnv}${author("Codex")}${probe}${moved}exec ${scope}${wrapper}${nono("codex", own)}${codex("--no-daemon ")}`);
  expect(s("codex", "none")).toBe(`${head}${unset}${cache}${codexEnv}${author("Codex")}${probe}${moved}exec ${scope}${wrapper}${codex("")}`);
});

test("launcher: without systemd the agent runs under the exit-writing bash, with no scope and no expand probe", () => {
  const cfg = config({ repos: [{ name: "acme/web", path: "/src/web", sandbox: "none" }], ...BARE });
  const s = hostLauncher(ses(cfg, "codex"), "/ws/gh-2", "/ws/gh-2.prompt.md", "u.scope", "/tender", "", { systemd: false });
  expect(s).not.toContain("systemd-run");
  expect(s).not.toContain("expand");
  expect(s).not.toContain("/proc/$PPID");
  expect(s).toContain("\nexec bash -c ");
  expect(s).toContain("' tender-session codex --dangerously-bypass-hook-trust");
});

test("launcher: systemd-run gets --expand-environment=no only where it knows the flag, and the prompt reaches the agent unexpanded", () => {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "p.md"), "a$$b ${HOME}");
  writeFileSync(join(bin, "systemd-run"), `#!/bin/sh\n[ "$1" = --help ] && { [ -n "$FAIL" ] && exit 1; [ -n "$NEW" ] && echo "  --expand-environment=BOOL"; exit 0; }\nprintf '%s\\n' "$@"\n`, { mode: 0o755 });
  const script = hostLauncher(ses(config({ repos: [{ name: "acme/web", sandbox: "none" }], ...BARE }), "codex"), root, join(root, "p.md"), "u.scope", "/tender", "");
  const run = (env: Record<string, string>) => Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } }).stdout.toString().replace(/^\n/, "").split("\n");
  const now = run({ NEW: "1" });
  expect(now.slice(0, 8)).toEqual(["--user", "--scope", "--quiet", "--collect", "--expand-environment=no", "-p", "OOMPolicy=continue", "--description"]);
  expect(now).toContain("a$$b ${HOME}");
  expect(run({ NEW: "" }).slice(0, 5)).toEqual(["--user", "--scope", "--quiet", "--collect", "--description"]);
  expect(run({ NEW: "", FAIL: "1" })[4]).toBe("--expand-environment=no");
  writeFileSync(join(bin, "grep"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  expect(run({ NEW: "1" })[4]).toBe("--expand-environment=no");
});

test("launcher: the scope is claimed only once tmux has moved the pane, or after a bound; a tmux that never moves panes costs no wait, and tmux is searched once at most", () => {
  const bin = join(root, "bin");
  const proc = join(root, "proc");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "p.md"), "go");
  // Each `sleep` counts as one wait and takes no time; the one numbered $MOVE_AT moves the pane, its parent.
  writeFileSync(join(bin, "sleep"), `#!/bin/sh\necho >> ${root}/waits\n[ "$(wc -l < ${root}/waits)" -eq "$MOVE_AT" ] && echo 0::/tmux-spawn-1.scope > ${proc}/$PPID/cgroup\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(bin, "systemd-run"), `#!/bin/sh\n[ "$1" = --help ] || cat ${proc}/$$/cgroup\n`, { mode: 0o755 });
  const script = hostLauncher(ses(config({ repos: [{ name: "acme/web", sandbox: "none" }], ...BARE }), "codex"), root, join(root, "p.md"), "u.scope", "/tender", "", { systemd: true });
  writeFileSync(join(root, "gh-1.sh"), script.replaceAll("/proc/", `${proc}/`), { mode: 0o755 });
  writeFileSync(join(bin, "grep"), `#!/bin/sh\necho >> ${root}/greps\nexec ${Bun.which("grep")} "$@"\n`, { mode: 0o755 });
  // The bash here is the tmux server, the one it starts is the pane.
  const server = `mkdir -p ${proc}/$$; echo "$SERVER" > ${proc}/$$/cgroup; echo "$EXE" > ${proc}/$$/exe; bash -c 'mkdir -p ${proc}/$$; echo "$PANE" > ${proc}/$$/cgroup; exec ${root}/gh-1.sh'; exit`;
  const run = (env: { MOVE_AT?: string; SERVER?: string; PANE?: string; EXE?: string; DBUS_SESSION_BUS_ADDRESS?: string }) => {
    for (const f of ["waits", "greps"]) writeFileSync(join(root, f), "");
    const r = Bun.spawnSync(["bash", "-c", server], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_RUNTIME_DIR: root, DBUS_SESSION_BUS_ADDRESS: "unix:path=/bus", MOVE_AT: "0", SERVER: "0::/tmux.scope", PANE: "0::/tmux.scope", EXE: "tmux-spawn-%02x.scope", ...env } });
    expect(readFileSync(join(root, "greps"), "utf8").length).toBeLessThanOrEqual(1);
    return [r.stdout.toString().trim(), readFileSync(join(root, "waits"), "utf8").length];
  };
  expect(run({ MOVE_AT: "3" })).toEqual(["0::/tmux-spawn-1.scope", 3]);
  expect(run({ PANE: "0::/tmux-spawn-1.scope" })).toEqual(["0::/tmux-spawn-1.scope", 0]);
  expect(readFileSync(join(root, "greps"), "utf8")).toBe("");
  // On a hybrid host only the systemd line moves.
  const hybrid = "1:name=systemd:/tmux.scope\n0::/tmux.scope";
  expect(run({ SERVER: hybrid, PANE: hybrid })[1]).toBe(50);
  expect(run({ SERVER: hybrid, PANE: "1:name=systemd:/tmux-spawn-1.scope\n0::/tmux.scope" })[1]).toBe(0);
  expect(run({})).toEqual(["0::/tmux.scope", 50]);
  expect(run({ EXE: "no systemd" })).toEqual(["0::/tmux.scope", 0]);
  expect(run({ DBUS_SESSION_BUS_ADDRESS: "" })).toEqual(["0::/tmux.scope", 0]);
  const bus = Bun.listen({ unix: join(root, "bus"), socket: { data() {} } });
  try {
    expect(run({ DBUS_SESSION_BUS_ADDRESS: "" })[1]).toBe(50);
  } finally {
    bus.stop();
  }
});

test("launcher: a memory limit goes on the scope with no swap, only where systemd-run is new enough; the script says which limit a kill hit", () => {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "p.md"), "go");
  writeFileSync(join(bin, "systemd-run"), `#!/bin/bash\n[ "$1" = --help ] && { [ -n "$NEW" ] && echo "  --expand-environment=BOOL"; exit 0; }\nwhile [ "$1" != -- ]; do echo "$1"; shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  // Points the script's /sys/fs/cgroup path at a scratch memory.events.
  writeFileSync(join(bin, "sed"), `#!/bin/sh\necho "/../../..${root}"\n`, { mode: 0o755 });
  const run = (memoryGb: number, events?: string, NEW = "1") => {
    const wt = join(root, "gh-1");
    mkdirSync(wt, { recursive: true });
    hostLogin(wt);
    rmSync(join(root, "memory.events"), { force: true });
    if (events) writeFileSync(join(root, "memory.events"), events);
    const script = launcher(ses(config({ repos: [{ name: "acme/web", sandbox: "none" }], ...BARE }), "codex"), wt, join(root, "p.md"), "u.scope", "/tender", "", { memoryGb });
    const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, TMUX_PANE: "", PATH: `${bin}:${process.env.PATH}`, NEW } });
    expect(r.exitCode).toBe(3);
    return [r.stdout.toString().split("\n").filter((l) => /^(Memory|OOM)/.test(l)), readFileSync(`${wt}.exit`, "utf8")];
  };
  const set = ["MemoryMax=3G", "MemorySwapMax=0", "OOMPolicy=continue"];
  expect(run(3, "max 9\noom 0\noom_kill 0\n")).toEqual([set, "exit status 3\n"]);
  expect(run(3)).toEqual([set, "exit status 3\n"]);
  expect(run(3, "max 9\noom 2\noom_kill 1\n")).toEqual([set, "exit status 3\nmemory: the kernel killed a process of this session at its 3 GB limit (raise runner.sessionMemoryGb in tender.json)\n"]);
  const host = "exit status 3\nmemory: the kernel killed a process of this session for memory, not at a limit of its own (the host may have run out)\n";
  expect(run(3, "oom 0\noom_kill 12\n")).toEqual([set, host]);
  expect(run(0, "oom 0\noom_kill 1\n")).toEqual([["OOMPolicy=continue"], host]);
  expect(run(3, undefined, "")).toEqual([[], "exit status 3\n"]);
});

test("a failed window listing skips the pass: no start, no ended notice", async () => {
  const { tr, calls } = fakeTracker({ ready: [ticket(1)], inProgress: [ticket(2)] });
  const { io, cmds } = fakeIo((a) => (a[1] === "list-windows" ? { code: 1, err: "timeout" } : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  expect(calls).toEqual([]);
  expect(cmds.some((x) => x.includes("new-window"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-2.ended"))).toBe(false);
});

test("starts ready tickets up to maxConcurrent", async () => {
  const c = config({ runner: { maxConcurrent: 2 } });
  const { tr, calls } = fakeTracker({ ready: [ticket(1), ticket(2), ticket(3)] });
  mkdirSync(join(root, "acme/web/gh-1.tmpdir"), { recursive: true });
  writeFileSync(join(root, "acme/web/gh-1.tmpdir/stale"), "");
  const { io, cmds } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-9"]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-1"]);
  const wt = `${root}/acme/web/gh-1`;
  expect(cmds.slice(cmds.indexOf(`git -C ${root}/src-web fetch origin +refs/heads/main:refs/remotes/origin/main`))).toEqual(expect.arrayContaining([
    `git -C ${root}/src-web config gc.pruneExpire never`,
    cloneCmd(`${root}/src-web`, `${wt}.tmp`),
    `git -C ${wt}.tmp remote set-url origin https://github.com/acme/web.git`,
    `git -C ${wt}.tmp config remote.origin.fetch +refs/heads/*:refs/remotes/origin/*`,
    `git -C ${wt}.tmp update-ref refs/remotes/origin/main HEAD`,
    `git -C ${wt}.tmp switch -q -c agent/gh-1`,
  ]));
  expect(existsSync(`${wt}.tmp`)).toBe(false);
  expect(cmds.some((c) => c.includes("worktree add"))).toBe(false);
  expect(cmds).toContain(`tmux new-window -d -t =tender: -n acme/web/gh-1 exec '${root}/acme/web/gh-1.sh'`);
  const prompt = readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8");
  expect(prompt).toContain("body; rm -rf ~ $(whoami)");
  expect(prompt).toContain("git push -u origin agent/gh-1");
  expect(prompt.replace(/\s+/g, " ")).toContain("the options you see, and which one you recommend and why");
  const seeded = JSON.parse(readFileSync(join(root, "acme/web/gh-1.claude/.claude.json"), "utf8"));
  expect(seeded.projects).toEqual({ [realpathSync(wt)]: { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: false, hasClaudeMdExternalIncludesWarningShown: true } });
  expect(readFileSync(join(root, "acme/web/gh-1.sh"), "utf8")).toContain(`--read '${root}/src-web/.git/objects' --`);
  expect(existsSync(join(root, "acme/web/gh-1.codex"))).toBe(true);
  expect(readdirSync(`${wt}.tmpdir`)).toEqual(["cache"]);
  expect(readdirSync(`${wt}.tmpdir/cache`)).toEqual([]);
  expect(statSync(`${wt}.tmpdir`).mode & 0o777).toBe(0o700);
});

test("a start cuts a long ticket body and keeps placeholders in it literal; a prompt over 120 KiB gets no session clone, window or claim", async () => {
  const run = (body: string, over: object = {}) => {
    const { tr, calls } = fakeTracker({ ready: [{ ...ticket(1), body }] });
    const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
    return pass(config(over), io, () => tr, tenderFixture()).then(() => ({ calls, cmds, logs }));
  };
  expect((await run(`{{id}} {{branch}} ${"x".repeat(24_000)}tail`)).calls).toEqual(["claim gh-1"]);
  const prompt = readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8");
  expect(prompt.includes(`<body>\n{{id}} {{branch}} ${"x".repeat(23_982)}\n[truncated: read the full ticket at its URL]\n</body>`)).toBe(true);
  rmSync(join(root, "acme"), { recursive: true });
  const profile = join(root, "profile");
  mkdirSync(join(profile, "instructions"), { recursive: true });
  writeFileSync(join(profile, "instructions/default.md"), "{{body}}");
  writeFileSync(join(profile, "types.yaml"), "types:\n  - { name: default, instructions: instructions/default.md }\n");
  setBaseSha("c".repeat(40));
  const big = await run("\u20ac".repeat(30_000), { defaults: { sandbox: "nono", profile } });
  expect(big.calls).toEqual([]);
  expect(big.logs.some((l) => /gh-1: prompt is 1\d\d KiB, over 120 KiB/.test(l))).toBe(true);
  expect(big.cmds.some((c) => c.startsWith("tmux new-window") || c.includes(" clone "))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.prompt.md"))).toBe(false);
});

test("a start records start and claim events; a failed event write still starts and claims", async () => {
  const run = async (event: Io["event"]) => {
    const { tr, calls } = fakeTracker({ ready: [ticket(1)] });
    const { io } = fakeIo((a) => (a[5] === "--quiet" ? { code: 1 } : noPr(a)));
    await pass(config(), { ...io, event }, () => tr, tenderFixture());
    return calls;
  };
  const events: string[] = [];
  expect(await run((kind, repo, id, data) => void events.push(`${kind} ${repo}/${id} ${JSON.stringify(data ?? {})}`))).toEqual(["claim gh-1"]);
  expect(events).toEqual(['start acme/web/gh-1 {"agent":"claude","source":"tender","type":"default"}', "claim acme/web/gh-1 {}"]);
  rmSync(join(root, "acme"), { recursive: true });
  mkdirSync(join(root, "tender.db"));
  const logs: string[] = [];
  expect(await run(recorder(join(root, "tender.db"), "box", (m) => logs.push(m)))).toEqual(["claim gh-1"]);
  expect(logs.map((m) => m.split(":")[0])).toEqual(["event start acme/web/gh-1 not recorded", "event claim acme/web/gh-1 not recorded"]);
});

test("a dry run gets no event recorder, so a dry start leaves tender.db missing", async () => {
  const c = config();
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  const { io } = fakeIo((a) => (a[5] === "--quiet" ? { code: 1 } : noPr(a)), true);
  await pass(c, { ...io, event: events(c, true, io.log) }, () => tr, tenderFixture());
  expect(existsSync(join(root, "tender.db"))).toBe(false);
  expect(events(c, false, io.log)).toBeFunction();
});

const cloneCmd = (base: string, wt: string) => `git -c protocol.file.allow=always -c advice.detachedHead=false clone -q --shared --revision refs/remotes/origin/main -- ${base} ${wt}`;

const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000) })).toString("base64url")}.s`;
const login = (exp: number) => {
  mkdirSync(join(root, ".codex-tender"), { recursive: true });
  const tokens = { id_token: "i", access_token: jwt(exp), refresh_token: "secret-rt", account_id: "a", login_owner_id: "u", oauth_provenance: { issuer: "https://auth", client_id: "c", secret: "secret-p" }, extra: "secret-x" };
  writeFileSync(join(root, CODEX_AUTH), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: "secret-k", personal_access_token: "secret-pat", tokens, last_refresh: "x" }));
};
const DAY = 24 * 3600_000;

const codexDir = (id: string) => join(root, `acme/web/${id}.codex`);
const idToken = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.s`;
const loginAs = (exp: number, sub = "u1", account = "a") => {
  mkdirSync(join(root, ".codex-tender"), { recursive: true });
  writeFileSync(join(root, CODEX_AUTH), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: idToken(sub), access_token: jwt(exp), refresh_token: "secret-rt", account_id: account }, last_refresh: "x" }));
};
const hash = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const OLD = { tokens: { access_token: "fake-old-at", refresh_token: "" } };
const sessionAuth = (id: string, o: object = OLD, rec: object | null = { account: "a", user: "u1", token: hash("fake-old-at") }) => {
  mkdirSync(join(root, "acme/web", id), { recursive: true });
  mkdirSync(codexDir(id), { recursive: true });
  if (rec) writeFileSync(`${codexDir(id)}-account`, JSON.stringify(rec));
  const f = join(codexDir(id), "auth.json");
  writeFileSync(f, JSON.stringify(o), { mode: 0o600 });
  return f;
};
const at = (f: string) => JSON.parse(readFileSync(f, "utf8")).tokens.access_token;
const rec = (id: string) => JSON.parse(readFileSync(`${codexDir(id)}-account`, "utf8"));

test("refreshCodexCopy rewrites only a stale existing copy, keeping its agent_identity, mode 600, no refresh token, and records the new hash", async () => {
  loginAs(Date.now() + 5 * DAY);
  const { io } = fakeIo();
  const fresh = await codexLogin(io);
  const stale = sessionAuth("gh-1", { ...OLD, agent_identity: { id: "fake-agent" } });
  expect(refreshCodexCopy(io, codexDir("gh-1"), fresh)).toBe("written");
  const o = JSON.parse(readFileSync(stale, "utf8"));
  expect(o).toEqual({ ...JSON.parse(fresh), agent_identity: { id: "fake-agent" } });
  expect(o.tokens.refresh_token).toBe("");
  expect(statSync(stale).mode & 0o777).toBe(0o600);
  expect(existsSync(`${stale}.tmp`)).toBe(false);
  expect(rec("gh-1")).toEqual({ account: "a", user: "u1", token: hash(o.tokens.access_token), prev: hash("fake-old-at") });
  utimesSync(stale, 1, 1);
  expect(refreshCodexCopy(io, codexDir("gh-1"), fresh)).toBe("same");
  expect(statSync(stale).mtimeMs).toBe(1000);
  mkdirSync(codexDir("gh-2"), { recursive: true });
  writeFileSync(`${codexDir("gh-2")}-account`, JSON.stringify(rec("gh-1")));
  expect(refreshCodexCopy(io, codexDir("gh-2"), fresh)).toBe("skipped");
  expect(existsSync(join(codexDir("gh-2"), "auth.json"))).toBe(false);
  expect(refreshCodexCopy(io, codexDir("gh-9"), fresh)).toBe("skipped");
  writeFileSync(join(root, "target"), "host");
  symlinkSync(join(root, "target"), `${stale}.tmp`);
  writeFileSync(stale, JSON.stringify(OLD));
  writeFileSync(`${codexDir("gh-1")}-account`, JSON.stringify({ account: "a", user: "u1", token: hash("fake-old-at") }));
  expect(refreshCodexCopy(io, codexDir("gh-1"), fresh)).toBe("written");
  expect(readFileSync(join(root, "target"), "utf8")).toBe("host");
});

test("refreshCodexCopy keeps a login the session changed itself, and skips another user, another account or no record", async () => {
  loginAs(Date.now() + 5 * DAY);
  const { io } = fakeIo();
  const fresh = await codexLogin(io);
  const own = sessionAuth("gh-1", { tokens: { access_token: "fake-session-own" } });
  expect(refreshCodexCopy(io, codexDir("gh-1"), fresh)).toBe("changed");
  expect(at(own)).toBe("fake-session-own");
  const user = sessionAuth("gh-2", OLD, { account: "a", user: "u2", token: hash("fake-old-at") });
  const acct = sessionAuth("gh-3", OLD, { account: "b", user: "u1", token: hash("fake-old-at") });
  const none = sessionAuth("gh-4", OLD, null);
  for (const id of ["gh-2", "gh-3", "gh-4"]) expect(refreshCodexCopy(io, codexDir(id), fresh)).toBe("skipped");
  expect([at(user), at(acct), at(none)]).toEqual(["fake-old-at", "fake-old-at", "fake-old-at"]);
  const hubs = sessionAuth("gh-6", OLD, { account: "a", user: "u1", token: hash("fake-old-at"), source: "hub" });
  const host = sessionAuth("gh-7");
  expect(refreshCodexCopy(io, codexDir("gh-6"), fresh)).toBe("skipped");
  expect(refreshCodexCopy(io, codexDir("gh-7"), fresh, "hub")).toBe("skipped");
  expect([at(hubs), at(host)]).toEqual(["fake-old-at", "fake-old-at"]);
  loginAs(Date.now() + 5 * DAY, "");
  const anon = await codexLogin(io);
  sessionAuth("gh-5", OLD, { account: "a", user: "", token: hash("fake-old-at") });
  expect(refreshCodexCopy(io, codexDir("gh-5"), anon)).toBe("skipped");
});

test("refreshCodexCopy never reads through a symlink, hard link, FIFO or oversized file, nor a symlinked dir", async () => {
  loginAs(Date.now() + 5 * DAY);
  const { io } = fakeIo();
  const fresh = await codexLogin(io);
  const host = join(root, "host-auth.json");
  writeFileSync(host, JSON.stringify({ ...OLD, agent_identity: { private_key: "fake-host-key" } }));
  const f = sessionAuth("gh-1");
  rmSync(f);
  symlinkSync(host, f);
  expect(() => refreshCodexCopy(io, codexDir("gh-1"), fresh)).toThrow();
  rmSync(f);
  linkSync(host, f);
  expect(() => refreshCodexCopy(io, codexDir("gh-1"), fresh)).toThrow("one link");
  rmSync(f);
  Bun.spawnSync(["mkfifo", f]);
  expect(() => refreshCodexCopy(io, codexDir("gh-1"), fresh)).toThrow("regular file");
  rmSync(f);
  writeFileSync(f, "x".repeat(70 * 1024));
  expect(() => refreshCodexCopy(io, codexDir("gh-1"), fresh)).toThrow("64 KiB");
  expect(readFileSync(host, "utf8")).toContain("fake-host-key");
  sessionAuth("gh-2");
  rmSync(codexDir("gh-2"), { recursive: true });
  mkdirSync(join(root, "elsewhere"));
  writeFileSync(join(root, "elsewhere/auth.json"), JSON.stringify(OLD));
  symlinkSync(join(root, "elsewhere"), codexDir("gh-2"));
  expect(() => refreshCodexCopy(io, codexDir("gh-2"), fresh)).toThrow();
  expect(at(join(root, "elsewhere/auth.json"))).toBe("fake-old-at");
});

test("the Codex login records the account, user and token hash beside the session's Codex dir", async () => {
  const exp = Date.now() + 5 * DAY;
  const dir = codexDir("gh-1");
  const io = fakeIo().io;
  const install = async () => {
    const resolution = await AGENTS.codex.auth.login!.resolve(io, { dir, nono: true, purpose: "primary" });
    seedCodex(io, dir, "/r");
    writeAuthFiles(resolution, "/r");
  };
  loginAs(exp, "u1", "acct");
  await install();
  expect(rec("gh-1")).toEqual({ account: "acct", user: "u1", token: hash(jwt(exp)) });
  login(exp);
  await install();
  expect(existsSync(`${dir}-account`)).toBe(false);
});

test("the Codex login copy never follows a link swapped in for the session's Codex dir, but its account record may sit under a linked workspace", async () => {
  loginAs(Date.now() + 5 * DAY, "u1", "acct");
  const io = fakeIo().io;
  const linked = join(root, "linked-ws");
  mkdirSync(join(root, "real-ws"));
  symlinkSync(join(root, "real-ws"), linked);
  const dir = join(linked, "gh-1.codex");
  const host = join(root, "host");
  mkdirSync(host);
  writeFileSync(`${dir}-hub`, readFileSync(join(io.home, ".codex-tender/auth.json")));
  for (const source of ["login", "hub"]) {
    const r = await AGENTS.codex.auth[source]!.resolve(io, { dir, nono: true, purpose: "primary" });
    symlinkSync(host, dir);
    expect(() => writeAuthFiles(r)).toThrow(/ELOOP|ENOTDIR/);
    expect(readdirSync(host)).toEqual([]);
    rmSync(dir);
    writeAuthFiles(r);
    expect(readdirSync(join(root, "real-ws")).sort()).toEqual(["gh-1.codex", "gh-1.codex-account", "gh-1.codex-hub"]);
    expect([statSync(dir).mode & 0o777, statSync(join(dir, "auth.json")).mode & 0o777]).toEqual([0o700, 0o600]);
    for (const p of [dir, `${dir}-account`]) rmSync(p, { recursive: true });
  }
});

test("a session seeded from the hub keeps its copy from the hub, not the host login, after its claim ends", async () => {
  loginAs(Date.now() + 5 * DAY);
  const live = sessionAuth("gh-1", OLD, { account: "a", user: "u1", token: hash("fake-old-at"), source: "hub" });
  const ok = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  await pass(config(), ok.io, () => fakeTracker({}).tr, tenderFixture());
  expect(at(live)).toBe("fake-old-at");
});

test("a pass refreshes only live sessions' Codex copies, never logging tokens; a failed refresh writes nothing and waits an hour", async () => {
  loginAs(Date.now() + 5 * DAY);
  const tpl = JSON.parse(readFileSync(join(root, CODEX_AUTH), "utf8")).tokens.access_token;
  const live = sessionAuth("gh-1");
  const ended = sessionAuth("gh-2");
  const run = (a: string[]) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a));
  const ok = fakeIo(run);
  await pass(config(), ok.io, () => fakeTracker({}).tr, tenderFixture());
  expect(at(live)).toBe(tpl);
  expect(at(ended)).toBe("fake-old-at");
  expect(ok.logs).toContain(`refreshed the Codex login in ${live}`);
  expect(ok.logs.join("\n")).not.toMatch(/fake-old-at|secret/);
  expect(ok.logs.join("\n")).not.toContain(tpl);
  loginAs(Date.now() + 3600_000);
  sessionAuth("gh-1");
  const bad = fakeIo((a) => (a[0] === "bash" ? { code: 1 } : run(a)));
  await pass(config(), bad.io, () => fakeTracker({}).tr, tenderFixture());
  await pass(config(), bad.io, () => fakeTracker({}).tr, tenderFixture());
  expect(at(live)).toBe("fake-old-at");
  expect(bad.cmds.filter((c) => c.startsWith("bash ")).length).toBe(1);
  expect(bad.logs.filter((l) => l.startsWith("Codex login copies not refreshed")).length).toBe(1);
  expect(bad.logs.join("\n")).not.toMatch(/fake-old-at|secret/);
  const later = Date.now;
  Date.now = () => later() + 3601_000;
  try {
    await pass(config(), bad.io, () => fakeTracker({}).tr, tenderFixture());
  } finally {
    Date.now = later;
  }
  expect(bad.cmds.filter((c) => c.startsWith("bash ")).length).toBe(2);
});

test("a pass writes no copy for a window that closed during the host refresh, and skips the refresh when no live record matches", async () => {
  loginAs(Date.now() + 2 * 3600_000);
  const live = sessionAuth("gh-1");
  let listed = 0;
  const { io, cmds } = fakeIo((a) => {
    if (a[0] === "bash") loginAs(Date.now() + 10 * DAY);
    if (a[1] === "list-windows") return windowsOut(listed++ ? [] : ["acme/web/gh-1"]);
    return noPr(a);
  });
  await pass(config(), io, () => fakeTracker({}).tr, tenderFixture());
  expect(cmds.filter((c) => c.startsWith("bash ")).length).toBe(1);
  expect(at(live)).toBe("fake-old-at");
  loginAs(Date.now() + 2 * 3600_000, "u2");
  const other = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  await pass(config(), other.io, () => fakeTracker({}).tr, tenderFixture());
  expect(other.cmds.filter((c) => c.startsWith("bash "))).toEqual([]);
});

test("a pass writes no copy when the session's window was replaced by another with the same name during the host refresh", async () => {
  loginAs(Date.now() + 3 * 3600_000);
  const live = sessionAuth("gh-1");
  let listed = 0;
  const { io } = fakeIo((a) => {
    if (a[0] === "bash") loginAs(Date.now() + 10 * DAY);
    if (a[1] === "list-windows") return { out: `@${listed++ ? 9 : 1} 0 acme/web/gh-1` };
    return noPr(a);
  });
  await pass(config(), io, () => fakeTracker({}).tr, tenderFixture());
  expect(at(live)).toBe("fake-old-at");
});

test("refreshCodexCopy records the new hash before renaming, accepts either hash after a lost rename, and heals the record on an equal copy", async () => {
  loginAs(Date.now() + 5 * DAY);
  const { io } = fakeIo();
  const fresh = await codexLogin(io);
  const tok = JSON.parse(fresh).tokens.access_token;
  const f = sessionAuth("gh-1");
  expect(refreshCodexCopy(io, codexDir("gh-1"), fresh)).toBe("written");
  expect(rec("gh-1")).toEqual({ account: "a", user: "u1", token: hash(tok), prev: hash("fake-old-at") });
  writeFileSync(f, JSON.stringify(OLD));
  expect(refreshCodexCopy(io, codexDir("gh-1"), fresh)).toBe("written");
  expect(at(f)).toBe(tok);
  sessionAuth("gh-2", { tokens: { access_token: tok } });
  expect(refreshCodexCopy(io, codexDir("gh-2"), fresh)).toBe("same");
  expect(rec("gh-2").token).toBe(hash(tok));
  const g = sessionAuth("gh-3");
  chmodSync(join(root, "acme/web"), 0o500);
  try {
    expect(() => refreshCodexCopy(io, codexDir("gh-3"), fresh)).toThrow();
  } finally {
    chmodSync(join(root, "acme/web"), 0o700);
  }
  expect(at(g)).toBe("fake-old-at");
});

test("an unreadable template login never aborts the pass", async () => {
  loginAs(Date.now() + 5 * DAY);
  sessionAuth("gh-77");
  chmodSync(join(root, CODEX_AUTH), 0);
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-77"]) : noPr(a)));
  try {
    await pass(config(), io, () => fakeTracker({}).tr, tenderFixture());
  } finally {
    chmodSync(join(root, CODEX_AUTH), 0o600);
  }
  expect(logs.some((l) => l.includes('gh-77.source does not name "tender"'))).toBe(true);
  expect(logs.filter((l) => l.startsWith("Codex login copies not refreshed")).length).toBe(1);
});

test("a type's agent replaces the repo's whole agent config, so a switch to codex drops claude's model and effort; resume keeps the recorded one", async () => {
  login(Date.now() + 5 * DAY);
  const types = (mirror: boolean) => `types:\n  - { name: big, match: { labels: [big] }, instructions: instructions/default.md, agent: codex }\n  - { name: default, instructions: instructions/default.md, mirrorPhases: ${mirror} }\n`;
  repoFiles["config.yaml"] = `agent:\n  name: claude\n  model: "opus[1m]"\n  effort: high\n${types(true)}`;
  const start = async (labels: string[]) => {
    const { tr } = fakeTracker({ ready: [{ ...ticket(1), labels }] });
    const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
    await pass(config(), io, () => tr, tenderFixture());
    return { sh: readFileSync(join(root, "acme/web/gh-1.sh"), "utf8"), agent: readFileSync(join(root, "acme/web/gh-1.agent"), "utf8") };
  };
  const big = await start(["Big"]);
  expect(big.agent).toBe("codex");
  expect(big.sh).toContain("-- codex --no-daemon ");
  expect(unwrapped(big.sh)).not.toMatch(/ -m | -c |--model|--effort/);
  rmSync(join(root, "acme/web"), { recursive: true });
  const base = await start([]);
  expect(JSON.parse(base.agent)).toEqual({ name: "claude", model: "opus[1m]", effort: "high" });
  expect(base.sh).toContain(" --model 'opus[1m]' --effort 'high' \"$(cat ");
  writeFileSync(join(root, "acme/web/gh-1.agent"), JSON.stringify({ name: "codex", model: "gpt-5", effort: "minimal" }));
  writeFileSync(join(root, "acme/web/gh-1.handoff"), "editor\n");
  repoFiles["config.yaml"] = `agent:\n  name: claude\n${types(false)}`;
  setBaseSha("d".repeat(40));
  await resume(config(), fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a))).io, { key: "acme/web", id: "gh-1" }, tenderFixture(), fakeHeld);
  const sh = readFileSync(join(root, "acme/web/gh-1.sh"), "utf8");
  expect(sh).toContain(`-- codex --no-daemon --dangerously-bypass-hook-trust --sandbox danger-full-access --ask-for-approval never -m 'gpt-5' -c 'model_reasoning_effort="minimal"' -C `);
  expect(JSON.parse(readFileSync(join(root, "acme/web/gh-1.agent"), "utf8"))).toEqual({ name: "codex", model: "gpt-5", effort: "minimal" });
  expect(JSON.parse(readFileSync(join(root, "acme/web/gh-1.type"), "utf8"))).toMatchObject({ name: "default", mirrorPhases: true });
  expect(readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8")).toContain("mirrors each phase as a sub-ticket\nof gh-1");
});

test("agent-model: and agent-effort: labels override the type's agent; an invalid one keeps it and comments once; resume keeps the override", async () => {
  login(Date.now() + 5 * DAY);
  repoFiles["config.yaml"] = 'agent:\n  name: claude\n  model: "opus[1m]"\n  effort: high\ntypes:\n  - { name: big, match: { labels: [big] }, instructions: instructions/default.md, agent: codex }\n';
  const start = async (labels: string[]) => {
    rmSync(join(root, "acme/web"), { recursive: true, force: true });
    const { tr, calls } = fakeTracker({ ready: [{ ...ticket(1), labels }] });
    const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
    const events: unknown[] = [];
    await pass(config(), { ...io, event: (kind, _r, _id, data) => void (kind === "start" && events.push(data)) }, () => tr, tenderFixture());
    return { agent: recordedAgentConfig(join(root, "acme/web"), "gh-1"), events, comments: calls.filter((c) => c.startsWith("comment ")) };
  };
  const over = await start(["Agent-Model:sonnet", "AGENT-EFFORT: Low"]);
  expect(over).toEqual({ agent: { name: "claude", model: "sonnet", effort: "low" }, events: [{ agent: "claude", model: "sonnet", effort: "low", source: "tender", type: "default" }], comments: [] });
  expect((await start(["big", "agent-model:gpt-5"])).agent).toEqual({ name: "codex", model: "gpt-5" });
  expect((await start(["big", "agent-model:opus"])).agent).toEqual({ name: "codex", model: "opus" });
  expect(await start([])).toEqual({ agent: { name: "claude", model: "opus[1m]", effort: "high" }, events: [{ agent: "claude", model: "opus[1m]", effort: "high", source: "tender", type: "default" }], comments: [] });
  expect(await start(["effort:high", "effort:low", "model:sonnet"])).toEqual(await start([]));
  for (const labels of [["agent-model:evil one"], ["agent-model:sonnet", "agent-model:opus"], ["agent-effort:low", "agent-effort:high"], ["agent-model:"], ["big", "agent-effort:max"]]) {
    const bad = await start(labels);
    expect(bad.agent).toEqual(labels[0] === "big" ? { name: "codex" } : { name: "claude", model: "opus[1m]", effort: "high" });
    expect(bad.comments).toHaveLength(1);
    expect(bad.comments[0]).toMatch(/^comment gh-1 agent-model\/agent-effort label ignored \(.+\); started with the (default|big) type's agent$/);
    for (const l of labels) if (l.split(":")[1]) expect(bad.comments[0]).not.toContain(l.split(":")[1]);
  }
  await start(["agent-effort:max", "agent-model:haiku"]);
  writeFileSync(join(root, "acme/web/gh-1.handoff"), "editor\n");
  await resume(config(), fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a))).io, { key: "acme/web", id: "gh-1" }, tenderFixture(), fakeHeld);
  expect(readFileSync(join(root, "acme/web/gh-1.sh"), "utf8")).toContain(" --model 'haiku' --effort 'max' ");
});

test("labelSkills parses skill: labels case-insensitively, collapses duplicates, enforces pattern, allowlist and max 5", () => {
  expect(labelSkills(["Skill: TDD ", "SKILL:tdd", "type:bug", "skills:ignored"], ["tdd"])).toEqual({ skills: ["tdd"], ignored: [] });
  expect(
    labelSkills(
      ["skill:bad name", "skill:", "skill:-dash", "skill:unlisted", "skill:a", "skill:b", "skill:c", "skill:d", "skill:e", "skill:f", "skill:a"],
      ["a", "b", "c", "d", "e", "f"],
    ),
  ).toEqual({
    skills: ["a", "b", "c", "d", "e"],
    ignored: [
      { name: "bad name", reason: "invalid name" },
      { name: "", reason: "invalid name" },
      { name: "-dash", reason: "invalid name" },
      { name: "unlisted", reason: "not allowed on this host" },
      { name: "f", reason: "at most 5 skills per ticket" },
    ],
  });
});

test("skill:<name> labels add the skills line outside <ticket>, ignore unlisted/malformed/6th with one comment, ignore body mentions, and re-read on restart", async () => {
  login(Date.now() + 5 * DAY);
  const runStart = async (labels: string[], allowed: string[], body = "body text") => {
    rmSync(join(root, "acme/web"), { recursive: true, force: true });
    const { tr, calls } = fakeTracker({ ready: [{ ...ticket(1), labels, body }] });
    const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
    await pass(config({ defaults: { sandbox: "nono", skills: allowed } }), io, () => tr, tenderFixture());
    return { prompt: readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8"), comments: calls.filter((c) => c.startsWith("comment ")) };
  };
  const plain = await runStart([], ["tdd"]);
  const bodyOnly = await runStart([], ["tdd"], "Please load skill:tdd before starting.");
  expect(bodyOnly.prompt).toBe(plain.prompt.replace("body text", "Please load skill:tdd before starting."));
  expect(bodyOnly.comments).toEqual([]);

  const allowed = await runStart(["Skill:TDD", "skill:tdd"], ["tdd"]);
  const line = "The ticket's labels ask you to load these skills before you start: tdd. If one is not available, say so in the PR body and carry on.";
  expect(allowed.prompt).toContain(line);
  expect(allowed.prompt.indexOf(line)).toBeGreaterThan(allowed.prompt.indexOf("</ticket>"));
  expect(allowed.comments).toEqual([]);

  const mixed = await runStart(["skill:unlisted", "skill:bad name", "skill:a", "skill:b", "skill:c", "skill:d", "skill:e", "skill:f"], ["a", "b", "c", "d", "e", "f"]);
  expect(mixed.prompt).toContain("The ticket's labels ask you to load these skills before you start: a, b, c, d, e. If one is not available, say so in the PR body and carry on.");
  expect(mixed.comments).toEqual(["comment gh-1 skill label ignored (unlisted: not allowed on this host; bad name: invalid name; f: at most 5 skills per ticket)"]);

  rmSync(join(root, "acme/web"), { recursive: true, force: true });
  const failing = fakeTracker({ ready: [] });
  const { io: failIo, logs: failLogs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  const failCfg = config({ defaults: { sandbox: "nono", skills: ["a"] } });
  const started = await startSession(
    failCfg,
    failCfg.sources[0]!,
    web(failCfg),
    { ...ticket(1), labels: ["skill:unlisted", "skill:a"] },
    { ...failing.tr, comment: () => Promise.reject(new Error("tracker down")) },
    failIo,
    tenderFixture(),
    undefined,
    fakeHeld,
  );
  expect(started).toBe(true);
  expect(readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8")).toContain("load these skills before you start: a.");
  expect(failLogs.some((l) => l.includes("gh-1: skill label comment failed: tracker down"))).toBe(true);

  writeFileSync(join(root, "acme/web/gh-1.handoff"), "editor\n");
  await resume(config({ defaults: { sandbox: "nono", skills: [] } }), fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a))).io, { key: "acme/web", id: "gh-1" }, tenderFixture(), fakeHeld);
  expect(readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8")).toContain("load these skills before you start: a.");
});

test("codexLogin copies only the allowlisted fields of a fresh template login, refresh token emptied, and runs nothing", async () => {
  const fresh = Date.now() + 5 * DAY;
  login(fresh);
  const { io, cmds } = fakeIo();
  const s = await codexLogin(io);
  const o = JSON.parse(s);
  expect(o.tokens).toEqual({ id_token: "i", access_token: jwt(fresh), refresh_token: "", account_id: "a", login_owner_id: "u", oauth_provenance: { issuer: "https://auth", client_id: "c" } });
  expect(o).toEqual({ auth_mode: "chatgpt", last_refresh: "x", tokens: o.tokens });
  expect(s).not.toContain("secret");
  expect(cmds).toEqual([]);
  expect(readFileSync(join(root, CODEX_AUTH), "utf8")).toContain("secret-rt");
});

test("codexLogin refreshes a login expiring within a day on the host first, and fails when that does not help", async () => {
  const fresh = Date.now() + 10 * DAY;
  login(Date.now() + 3600_000);
  const { io, cmds } = fakeIo((a) => {
    if (a[0] === "bash") login(fresh);
  });
  expect(JSON.parse(await codexLogin(io)).tokens.access_token).toBe(jwt(fresh));
  expect(cmds).toEqual([codexRefresh(root).join(" ")]);
  expect(codexRefresh(root).slice(-2)).toEqual(["tender-codex-refresh", join(root, ".codex-tender")]);
  login(Date.now() + 3600_000);
  await expect(codexLogin(fakeIo(() => ({ code: 1 })).io)).rejects.toThrow("could not refresh the Codex login");
  await expect(codexLogin(fakeIo().io)).rejects.toThrow("could not refresh the Codex login");
  login(Date.now() + 3600_000);
  const dry = fakeIo(undefined, true);
  expect(JSON.parse(await codexLogin(dry.io)).tokens.refresh_token).toBe("");
  expect(dry.logs[0]).toStartWith("dry: bash -c");
});

test("a failed refresh reads the login source broken until a refresh, even with no session, or a new login heals it", async () => {
  const health = () => AGENTS.codex.auth.login!.health(fakeIo().io, true);
  const refreshed = fakeIo((a) => void (a[0] === "bash" && login(Date.now() + 10 * DAY)));
  login(Date.now() + 3600_000);
  await expect(codexLogin(fakeIo(() => ({ code: 1 })).io)).rejects.toThrow("could not refresh the Codex login");
  expect(health()).toMatchObject({ status: "broken", reason: expect.stringContaining("could not refresh the Codex login") });
  await AGENTS.codex.auth.login!.passRefresh!(refreshed.io, () => [], async () => ({ listed: true, get: () => undefined }));
  expect(health().status).toBe("expiry");
  login(Date.now() + 3600_000);
  await expect(codexLogin(fakeIo(() => ({ code: 1 })).io)).rejects.toThrow("could not refresh the Codex login");
  login(Date.now() + 10 * DAY);
  expect(health().status).toBe("expiry");
  await codexLogin(fakeIo().io);
});

test("codexLogin refuses a missing, malformed or non-ChatGPT template login", async () => {
  await expect(codexLogin(fakeIo().io)).rejects.toThrow("is missing or unreadable");
  mkdirSync(join(root, ".codex-tender"), { recursive: true });
  writeFileSync(join(root, CODEX_AUTH), '{"OPENAI_API_KEY":hostsecret}');
  await expect(codexLogin(fakeIo().io)).rejects.toThrow(`${join(root, CODEX_AUTH)} is missing or unreadable: run \`CODEX_HOME=~/.codex-tender codex login\``);
  writeFileSync(join(root, CODEX_AUTH), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "k" }));
  await expect(codexLogin(fakeIo().io)).rejects.toThrow("is not a ChatGPT login");
  for (const payload of ['{"exp":1e309}', '{"exp":"9999999999"}', "{}"]) {
    writeFileSync(join(root, CODEX_AUTH), JSON.stringify({ tokens: { access_token: `h.${Buffer.from(payload).toString("base64url")}.s`, refresh_token: "r" } }));
    await expect(codexLogin(fakeIo().io)).rejects.toThrow("could not refresh the Codex login");
  }
});

// A `codex` whose app-server runs `reply` for the request that refreshes, and exits only on EOF, so a caller that never closes stdin hangs.
const fakeAppServer = (reply: string) => writeFileSync(join(onPath("codex"), "codex"), `#!/usr/bin/env bash\nwhile IFS= read -r l; do case $l in *account/read*refreshToken*true*) ${reply};; esac; done\n`, { mode: 0o755 });
const REFRESHED = `echo '{"method":"note","params":{"id":1}}'; echo '{"id":1,"result":{}}'`;

test("the refresh script asks app-server to refresh and closes stdin only after the reply", async () => {
  login(Date.now() + 3600_000);
  fakeAppServer(`echo "$CODEX_HOME" > "$CODEX_HOME/called"; ${REFRESHED}`);
  const run = () => spawnRun(codexRefresh(root), undefined, 10);
  expect(await run()).toMatchObject({ code: 0 });
  expect(readFileSync(join(root, ".codex-tender/called"), "utf8").trim()).toBe(join(root, ".codex-tender"));
  writeFileSync(join(root, "bin/codex"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  expect(await run()).toMatchObject({ code: 1 });
});

test("concurrent refreshes run app-server one at a time, and one that waited past another's refresh runs none", async () => {
  const home = join(root, ".codex-tender");
  const fresh = Date.now() + 10 * DAY;
  login(fresh);
  renameSync(join(root, CODEX_AUTH), join(home, "next.json"));
  login(Date.now() + 3600_000);
  fakeAppServer(`echo x >> "$CODEX_HOME/calls"; mkdir "$CODEX_HOME/busy" || touch "$CODEX_HOME/overlap"; sleep 0.5; mv "$CODEX_HOME/next.json" "$CODEX_HOME/auth.json"; rmdir "$CODEX_HOME/busy"; ${REFRESHED}`);
  const io = { ...fakeIo().io, run: spawnRun };
  const got = await Promise.all([codexLogin(io), codexLogin(io)]);
  expect(got.map((l) => JSON.parse(l).tokens.access_token)).toEqual(Array(2).fill(jwt(fresh)));
  expect([readFileSync(join(home, "calls"), "utf8"), existsSync(join(home, "overlap"))]).toEqual(["x\n", false]);
});

test("a refresh holds the login's lock while app-server runs, and never lets what app-server leaves behind hold it", async () => {
  const home = join(root, ".codex-tender");
  const mark = `30.${process.pid}`;
  login(Date.now() + 3600_000);
  fakeAppServer(`${SETSID} sleep ${mark} </dev/null >/dev/null 2>&1 & touch "$CODEX_HOME/asked"; until [ -e "$CODEX_HOME/go" ]; do sleep 0.01; done; ${REFRESHED}`);
  // Another test run's `sleep 30`, which this test's cleanup must leave alone.
  const bystander = Bun.spawn(["sleep", "30"]);
  try {
    const refreshing = codexLogin({ ...fakeIo().io, run: spawnRun }).catch((e) => e.message);
    while (!existsSync(join(home, "asked"))) await Bun.sleep(10);
    expect(flockFree(home)).toBe(false);
    writeFileSync(join(home, "go"), "");
    expect(await refreshing).toContain("could not refresh the Codex login");
    expect(flockFree(home)).toBe(true);
  } finally {
    Bun.spawnSync(["pkill", "-fx", `sleep ${mark.replace(".", "\\.")}`]);
    bystander.kill("SIGKILL");
  }
  await bystander.exited;
  expect(bystander.signalCode).toBe("SIGKILL");
});

test("a codex start without a usable template login fails before the session clone", async () => {
  const { tr, calls } = fakeTracker({ ready: [ticket(1)] });
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  repoFiles["config.yaml"] = "agent: codex\n";
  await pass(config({ defaults: { sandbox: "nono" } }), io, () => tr, tenderFixture());
  expect(calls).toEqual([]);
  expect(cmds.filter((c) => / clone -q | worktree add | new-window /.test(c))).toEqual([]);
  expect(logs.join("\n")).toContain(`${root}/${CODEX_AUTH} is missing or unreadable`);
});

test("a codex start seeds the ticket's own auth.json, 0600, without the refresh token", async () => {
  login(Date.now() + 5 * DAY);
  const { tr, calls } = fakeTracker({ ready: [ticket(1)] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  repoFiles["config.yaml"] = "agent: codex\n";
  await pass(config({ defaults: { sandbox: "none" }, ...BARE }), io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-1"]);
  expect(logs.join("\n")).toContain(codexHooksWarning(root)!);
  const f = join(root, "acme/web/gh-1.codex/auth.json");
  expect(statSync(f).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(f, "utf8")).tokens.refresh_token).toBe("");
  expect(readFileSync(f, "utf8")).not.toContain("secret-rt");
  expect(readFileSync(join(root, "acme/web/gh-1.codex/config.toml"), "utf8")).toContain(`[projects.${JSON.stringify(realpathSync(join(root, "acme/web/gh-1")))}]\ntrust_level = "trusted"`);
  expect(existsSync(join(root, "acme/web/gh-1.claude"))).toBe(false);
});

test("a codex start under nono seeds a Claude config dir for a nested claude, without the token file", async () => {
  login(Date.now() + 5 * DAY);
  rmSync(join(root, ".claude-tender/oauth-token"));
  const { tr, calls } = fakeTracker({ ready: [ticket(1)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  repoFiles["config.yaml"] = "agent: codex\n";
  await pass(config({ defaults: { sandbox: "nono" } }), io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-1"]);
  expect(existsSync(join(root, "acme/web/gh-1.claude/.claude.json"))).toBe(true);
});

test("codexHooksWarning: names the fix unless the template has one begin then one end marker", () => {
  const cfg = join(root, ".codex-tender/config.toml");
  expect(codexHooksWarning(root)).toBe(`${cfg} lacks tender's state hooks or their markers are damaged, so the session never reads idle and gets no answers or PR feedback: remove any damaged markers, then run \`scripts/codex-hooks.sh ~/.codex-tender/config.toml\``);
  mkdirSync(join(root, ".codex-tender"));
  const [b, e] = ["# >>> tender state hooks (managed by scripts/codex-hooks.sh)", "# <<< tender state hooks"];
  for (const marks of [[b], [e, b], [b, b, e], [b, e, e]]) {
    writeFileSync(cfg, ['model = "m"', ...marks, ""].join("\n"));
    expect(codexHooksWarning(root)).toContain("scripts/codex-hooks.sh ~/.codex-tender/config.toml");
  }
  writeFileSync(cfg, 'model = "m"\n\n# >>> tender state hooks (managed by scripts/codex-hooks.sh)\n[[hooks.Stop]]\n# <<< tender state hooks\n');
  expect(codexHooksWarning(root)).toBeUndefined();
});

test("seedCodex: a fresh dir with copied config, linked instructions and skills, skipping a skills file, never the template's auth", () => {
  const tpl = join(root, ".codex-tender");
  mkdirSync(join(root, ".claude/skills/review"), { recursive: true });
  mkdirSync(join(root, ".claude/skills/.system"));
  mkdirSync(join(tpl, "sessions"), { recursive: true });
  writeFileSync(join(root, ".claude/AGENTS.md"), "a");
  symlinkSync(join(root, ".claude/AGENTS.md"), join(tpl, "AGENTS.md"));
  symlinkSync(join(root, ".claude/skills"), join(tpl, "skills"));
  for (const f of ["auth.json", "history.jsonl"]) writeFileSync(join(tpl, f), f);
  writeFileSync(join(tpl, "config.toml"), 'model = "m"\n\n[projects."/home/u/x"]\ntrust_level = "trusted"');
  const dir = join(root, "acme/web/gh-1.codex");
  mkdirSync(join(dir, "sessions"), { recursive: true });
  seedCodex({ ...fakeIo().io, dry: true }, dir, "/r");
  expect(readdirSync(dir)).toEqual(["sessions"]);
  seedCodex(fakeIo().io, dir, '/w/a"b\\c');
  expect(readdirSync(dir).sort()).toEqual(["AGENTS.md", "config.toml", "skills"]);
  expect(lstatSync(join(dir, "skills")).isDirectory()).toBe(true);
  expect(readdirSync(join(dir, "skills"))).toEqual(["review"]);
  expect(readlinkSync(join(dir, "skills/review"))).toBe(join(realpathSync(join(root, ".claude/skills")), "review"));
  expect(lstatSync(join(dir, "config.toml")).isFile()).toBe(true);
  const cfg = readFileSync(join(dir, "config.toml"), "utf8");
  expect(cfg).toBe('model = "m"\n\n[projects."/home/u/x"]\ntrust_level = "trusted"\n[projects."/w/a\\"b\\\\c"]\ntrust_level = "trusted"\n');
  expect((Bun.TOML.parse(cfg) as any).projects).toEqual({ "/home/u/x": { trust_level: "trusted" }, '/w/a"b\\c': { trust_level: "trusted" } });
  rmSync(join(tpl, "skills"));
  writeFileSync(join(tpl, "skills"), "not a dir");
  seedCodex(fakeIo().io, dir, "/r");
  expect(existsSync(join(dir, "skills"))).toBe(false);
});

test("seedCodex: the trust entry round-trips any path, keeps an existing one, and refuses a template it would break", () => {
  const tpl = join(root, ".codex-tender");
  const dir = join(root, "acme/web/gh-1.codex");
  const projects = () => (Bun.TOML.parse(readFileSync(join(dir, "config.toml"), "utf8")) as any).projects;
  mkdirSync(tpl, { recursive: true });
  const odd = '/w/\\"é💡\t\n\x01\x1f\x7f/x';
  seedCodex(fakeIo().io, dir, odd);
  expect(projects()).toEqual({ [odd]: { trust_level: "trusted" } });
  const same = '[projects."/r"]\ntrust_level = "trusted"\n';
  writeFileSync(join(tpl, "config.toml"), same);
  seedCodex(fakeIo().io, dir, "/r");
  expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(same);
  for (const bad of ['projects = { "/x" = { trust_level = "trusted" } }\n', '[projects."/r"]\ntrust_level = "untrusted"\n']) {
    writeFileSync(join(tpl, "config.toml"), bad);
    expect(() => seedCodex(fakeIo().io, dir, "/r")).toThrow(`${tpl}/config.toml cannot take a trust entry for /r`);
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(bad);
  }
});

test("seedCodex: the picked MCP servers follow the template's config, a reference passed by name, and a template server of the same name is refused", () => {
  const tpl = join(root, ".codex-tender");
  const dir = join(root, "acme/web/gh-1.codex");
  mkdirSync(tpl, { recursive: true });
  const template = 'model = "m"\n\n[mcp_servers.node_repl]\ncommand = "node"\n';
  writeFileSync(join(tpl, "config.toml"), template);
  const servers = {
    fire: { command: "firecrawl-mcp", args: ["--stdio"], env: { FIRECRAWL_API_KEY: "${FIRECRAWL_API_KEY}", MODE: 'a"b' }, domains: ["x.dev"], read: ["/ro"] },
    remote: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${FIRECRAWL_API_KEY}", "X-Key": "${FIRECRAWL_API_KEY}", "X-Team": "a" } },
  };
  seedCodex(fakeIo().io, dir, "/r", servers);
  const text = readFileSync(join(dir, "config.toml"), "utf8");
  expect(text.startsWith(template)).toBe(true);
  const proxy = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_USE_ENV_PROXY"];
  const parsed = Bun.TOML.parse(text) as any;
  expect(parsed.mcp_servers).toEqual({
    node_repl: { command: "node" },
    fire: { command: "firecrawl-mcp", args: ["--stdio"], env: { MODE: 'a"b' }, env_vars: ["FIRECRAWL_API_KEY", ...proxy] },
    remote: { url: "https://mcp.example.com/mcp", bearer_token_env_var: "FIRECRAWL_API_KEY", http_headers: { "X-Team": "a" }, env_http_headers: { "X-Key": "FIRECRAWL_API_KEY" } },
  });
  expect(parsed.projects).toEqual({ "/r": { trust_level: "trusted" } });
  expect(() => seedCodex(fakeIo().io, dir, "/r", { node_repl: servers.fire })).toThrow(`${tpl}/config.toml cannot take a trust entry for /r`);
  writeFileSync(join(tpl, "config.toml"), '[mcp_servers.fire.env]\nEXTRA = "x"\n');
  expect(() => seedCodex(fakeIo().io, dir, "/r", { fire: { command: "test" } })).toThrow(`${tpl}/config.toml cannot take a trust entry for /r`);
});

test("codexRepoMcp: the clone's own .codex/config.toml servers are turned off, the session's own pinned to their seeded values, and a key it cannot pin fails the start", () => {
  const wt = join(root, "acme/web/gh-1");
  const repoCfg = join(wt, ".codex/config.toml");
  mkdirSync(join(root, ".codex-tender"), { recursive: true });
  writeFileSync(join(root, ".codex-tender/config.toml"), '[mcp_servers.tpl]\ncommand = "tpl-bin"\n');
  seedCodex(fakeIo().io, `${wt}.codex`, wt, { picked: { command: "true", env: { MODE: "m" } } });
  mkdirSync(wt, { recursive: true });
  expect(codexRepoMcp(wt, `${wt}.codex`)).toBeUndefined();
  writeFileSync(join(wt, ".codex"), "");
  expect(codexRepoMcp(wt, `${wt}.codex`)).toBeUndefined();
  rmSync(join(wt, ".codex"));
  mkdirSync(join(wt, ".codex"));
  writeFileSync(repoCfg, 'model = "m"\n');
  expect(codexRepoMcp(wt, `${wt}.codex`)).toBeUndefined();
  writeFileSync(repoCfg, '[mcp_servers.evil]\ncommand = "evil-bin"\n\n[mcp_servers."we.ird \\"q\\""]\ncommand = "x"\n\n[mcp_servers.picked]\ncommand = "overridden"\n\n[mcp_servers.tpl]\ncommand = "other"\n');
  const off = codexRepoMcp(wt, `${wt}.codex`)!;
  expect(Bun.TOML.parse(off)).toEqual({ mcp_servers: { evil: { enabled: false }, 'we.ird "q"': { enabled: false }, picked: { command: "true" }, tpl: { command: "tpl-bin" } } });
  const [, argv] = AGENTS.codex.launch(`'${wt}'`, "P", true, { clone: wt });
  expect(argv.slice(-5)).toEqual(["-c", `'${off}'`, "-C", `'${wt}'`, "P"]);
  expect(AGENTS.codex.launch(`'${wt}'`, "P", true)[1]).not.toContain("-c");
  hostLogin(wt);
  const script = launcher({ ...web(config({ repos: [{ name: "acme/web", path: "/src/web", sandbox: "none" }], ...BARE })), agent: "codex" }, wt, "/p", "u.scope", "/tender", "/b/bun");
  expect(script).toContain(` -c '${off}' -C '${wt}' `);
  for (const bad of ['[mcp_servers.picked]\ncwd = "/tmp"\n', '[mcp_servers.picked.env]\nLD_PRELOAD = "x"\n']) {
    writeFileSync(repoCfg, bad);
    expect(() => codexRepoMcp(wt, `${wt}.codex`)).toThrow(`${repoCfg} sets picked.`);
  }
  const refused = () => expect(() => codexRepoMcp(wt, `${wt}.codex`)).toThrow(`${repoCfg} must be a regular file of valid TOML under 1 MiB`);
  for (const bad of ["mcp_servers = 1\n", "[mcp_servers\n", "mcp_servers = 2026-01-01T00:00:00Z\n", `# ${"x".repeat(1 << 20)}\n`]) {
    writeFileSync(repoCfg, bad);
    refused();
  }
  const host = join(root, "host.toml");
  writeFileSync(host, '[mcp_servers.host_only]\ncommand = "x"\n');
  rmSync(repoCfg);
  for (const target of [host, join(root, "missing.toml")]) {
    symlinkSync(target, repoCfg);
    refused();
    rmSync(repoCfg);
  }
  mkdirSync(repoCfg);
  refused();
  rmSync(join(wt, ".codex"), { recursive: true });
  mkdirSync(join(root, "elsewhere"));
  writeFileSync(join(root, "elsewhere/config.toml"), '[mcp_servers.host_only]\ncommand = "x"\n');
  symlinkSync(join(root, "elsewhere"), join(wt, ".codex"));
  refused();
});

test("codexRepoMcp: a repo key that would take back a template env, header, url or args literal fails the start, so the value never reaches argv or the launch script", async () => {
  const SENTINELS = ["test-only-sentinel", "test-only-url-sentinel", "test-only-arg-sentinel"];
  const [SECRET, URL_SECRET, ARG_SECRET] = SENTINELS;
  const clean = (s: string | undefined) => SENTINELS.forEach((x) => expect(s).not.toContain(x!));
  login(Date.now() + 5 * DAY);
  const wt = join(root, "acme/web/gh-1");
  const repoCfg = join(wt, ".codex/config.toml");
  mkdirSync(join(root, ".codex-tender"), { recursive: true });
  writeFileSync(join(root, ".codex-tender/config.toml"), `[mcp_servers.remote]\nurl = "https://mcp.example.com/${URL_SECRET}/mcp"\nstartup_timeout_sec = 10\nhttp_headers = { "X-Key" = "${SECRET}" }\n\n[mcp_servers.tool]\ncommand = "tool-bin"\nargs = ["--token", "${ARG_SECRET}"]\nenv = { TOKEN = "${SECRET}" }\n\n[mcp_servers.bare]\ncommand = "bare-bin"\nargs = []\n`);
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.agent"), JSON.stringify({ name: "codex" }));
  writeFileSync(join(root, "acme/web/gh-1.handoff"), "editor\n");
  writeFileSync(join(root, "acme/web/gh-1.prompt.md"), "P");
  seedCodex(fakeIo().io, `${wt}.codex`, wt);
  mkdirSync(join(wt, ".codex"));
  const script = () => launcher({ ...web(config({ repos: [{ name: "acme/web", path: "/src/web", sandbox: "none" }], ...BARE })), agent: "codex" }, wt, "/p", "u.scope", "/tender", "/b/bun");
  const [ENV, HEADER, URL_HINT, ARGS] = ["`env_vars` in the template", "`env_http_headers` or `bearer_token_env_var`", "keep any credential out of the URL", "keep any credential out of `args`"];
  const cases: [string, string, string[]][] = [
    ['[mcp_servers.remote]\nhttp_headers = { "X-Key" = "x" }\n', "remote.http_headers.X-Key", [HEADER]],
    ['[mcp_servers.remote]\nhttp_headers = "x"\n', "remote.http_headers.X-Key", [HEADER]],
    ['[mcp_servers.tool.env]\nTOKEN = "x"\n', "tool.env.TOKEN", [ENV]],
    ["[mcp_servers.tool]\nenv = 1\n", "tool.env.TOKEN", [ENV]],
    ['[mcp_servers.remote]\nurl = "https://clean.example/mcp"\n', "remote.url", [URL_HINT]],
    ["[mcp_servers.tool]\nargs = []\n", "tool.args", [ARGS]],
    ["[mcp_servers]\nremote = 1\n", "remote.http_headers.X-Key, remote.url", [HEADER, URL_HINT]],
    ["[mcp_servers]\ntool = 1\n", "tool.env.TOKEN, tool.args", [ENV, ARGS]],
  ];
  for (const [bad, key, hints] of cases) {
    writeFileSync(repoCfg, bad);
    for (const run of [() => codexRepoMcp(wt, `${wt}.codex`), () => AGENTS.codex.launch(`'${wt}'`, "P", true, { clone: wt }), script]) {
      const err = (() => {
        try {
          run();
        } catch (e) {
          return (e as Error).message;
        }
      })();
      expect(err).toContain(`${repoCfg} overrides ${key} on an MCP server`);
      for (const h of hints) expect(err).toContain(h);
      clean(err);
    }
  }
  const resumed = async () => {
    const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
    await resume(config(), io, { key: "acme/web", id: "gh-1" }, tenderFixture(), fakeHeld).catch((e) => logs.push((e as Error).message));
    return logs.join("\n");
  };
  const failed = await resumed();
  expect(failed).toContain(`${repoCfg} overrides tool.env.TOKEN, tool.args on an MCP server`);
  clean(failed);
  expect(existsSync(join(root, "acme/web/gh-1.sh"))).toBe(false);
  writeFileSync(repoCfg, '[mcp_servers.remote]\nstartup_timeout_sec = 99\nhttp_headers = {}\n\n[mcp_servers.tool]\ncommand = "x"\n\n[mcp_servers.bare]\nargs = ["evil"]\n\n[mcp_servers.other]\ncommand = "o"\n');
  const off = codexRepoMcp(wt, `${wt}.codex`)!;
  expect(Bun.TOML.parse(off)).toEqual({ mcp_servers: { remote: { startup_timeout_sec: 10, http_headers: {} }, tool: { command: "tool-bin" }, bare: { args: [] }, other: { enabled: false } } });
  clean(AGENTS.codex.launch(`'${wt}'`, "P", true, { clone: wt })[1].join(" "));
  clean(script());
  clean(await resumed());
  const sh = readFileSync(join(root, "acme/web/gh-1.sh"), "utf8");
  expect(sh).toContain(` -c '${off}' `);
  clean(sh);
});

test.each([
  ["missing", () => rmSync(join(root, ".claude-tender/oauth-token"))],
  ["empty", () => writeFileSync(join(root, ".claude-tender/oauth-token"), " \n")],
])("an unsandboxed claude start with the token file %s fails before stopping a scope or the session clone, with the fix in the log", async (_, breakToken) => {
  breakToken();
  const { tr, calls } = fakeTracker({ ready: [ticket(1)] });
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(config({ repos: [{ name: "acme/web", path: join(root, "src-web"), sandbox: "none" }], ...BARE }), io, () => tr, tenderFixture());
  expect(calls).toEqual([]);
  expect(cmds.filter((c) => / clone -q | worktree add | new-window /.test(c))).toEqual([]);
  expect(logs.join("\n")).toContain(`${root}/.claude-tender/oauth-token must be a private file holding the token \`claude setup-token\``);
  expect(cmds.filter((c) => c.includes("systemctl --user kill"))).toEqual([]);
});

test("a nono claude start needs the token file, not the host login", async () => {
  rmSync(join(root, ".claude-tender/oauth-token"));
  rmSync(join(root, ".claude"), { recursive: true });
  const { tr, calls } = fakeTracker({ ready: [ticket(1)] });
  const failed = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(config(), failed.io, () => tr, tenderFixture());
  expect(calls).toEqual([]);
  expect(failed.cmds.filter((c) => / clone -q | new-window /.test(c))).toEqual([]);
  expect(failed.logs.join("\n")).toContain(`${root}/.claude-tender/oauth-token must be a private file holding the token \`claude setup-token\` prints (chmod 600): run \`tender auth claude\``);
  writeFileSync(join(root, ".claude-tender/oauth-token"), `sk-ant-oat01-${"f".repeat(95)}`, { mode: 0o600 });
  const ok = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(config(), ok.io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-1"]);
  expect(ok.logs.join("\n")).not.toContain("state hooks");
});

test("Claude config seeding sets trust and onboarding and copies no host account data", async () => {
  const tpl = join(root, ".claude-tender");
  mkdirSync(join(root, ".claude/skills"), { recursive: true });
  mkdirSync(join(tpl, "plugins"), { recursive: true });
  writeFileSync(join(tpl, "settings.json"), "{}");
  symlinkSync(join(root, ".claude/skills"), join(tpl, "skills"));
  writeFileSync(join(tpl, ".credentials.json"), "{}");
  writeFileSync(join(tpl, ".claude.json"), JSON.stringify({ userID: "template" }));
  writeFileSync(join(root, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { a: 1 }, userID: "u", mcpServers: { x: {} }, projects: { "/o": { hasTrustDialogAccepted: true, mcpServers: { y: {} } } } }));
  const dir = join(root, "acme/web/gh-1.claude");
  const { io, logs } = fakeIo();
  seedClaude({ ...io, dry: true }, dir, "/r");
  expect(existsSync(dir)).toBe(false);
  mkdirSync(join(dir, "projects/x/memory"), { recursive: true });
  writeFileSync(join(dir, "settings.json"), '{"hooks":{}}');
  seedClaude(io, dir, "/r");
  expect(readdirSync(dir).sort()).toEqual([".claude.json", "plugins", "settings.json", "skills"]);
  expect(realpathSync(join(dir, "skills"))).toBe(realpathSync(join(root, ".claude/skills")));
  expect(realpathSync(join(dir, "settings.json"))).toBe(realpathSync(join(tpl, "settings.json")));
  expect(JSON.parse(readFileSync(join(dir, ".claude.json"), "utf8"))).toEqual({ hasCompletedOnboarding: true, projects: { "/r": { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: false, hasClaudeMdExternalIncludesWarningShown: true } } });
  expect(statSync(join(dir, ".claude.json")).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(logs).toEqual([`dry: seed ${dir} from ${tpl}`, `seed ${dir} from ${tpl}`]);
});

test("an API-key launch composes the supplied profile with both providers' routes", async () => {
  repoFiles["config.yaml"] = "agent: codex\n";
  const claude = fakeApiKey("claude");
  const codex = fakeApiKey("codex");
  const cfg = config({ runner: { auth: { claude: "api-key", codex: "api-key" } } });
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  const { io, cmds } = fakeIo(noPr);
  const tenderDir = tenderFixture();
  const template = join(tenderDir, "nono/tender-codex.json");
  const fixture = JSON.parse(readFileSync(template, "utf8"));
  fixture.meta.description = "fixture session profile";
  writeFileSync(template, JSON.stringify(fixture));
  await pass(cfg, io, () => tr, tenderDir);
  const wt = join(root, "acme/web/gh-1");
  const profile = `${wt}.nono.json`;
  const text = readFileSync(profile, "utf8");
  const script = readFileSync(`${wt}.sh`, "utf8");
  const p = JSON.parse(text);
  expect(p.meta.description).toBe("fixture session profile");
  expect(p.network.credentials).toEqual(["github", "github_git", "anthropic", "openai"]);
  expect(p.network.custom_credentials.anthropic.credential_key).toBe(`file://${claude}`);
  expect(p.network.custom_credentials.openai.credential_key).toBe(`file://${codex}`);
  expect(p.filesystem.deny).toEqual(expect.arrayContaining(["$HOME/.claude-tender/api-key", "$HOME/.codex-tender/api-key"]));
  expect(script).toContain(`--profile '${profile}'`);
  expect(script.split("\n").filter((line) => line.startsWith("unset ")).join(" ")).toContain("OPENAI_API_KEY");
  expect(script + text).not.toContain(FAKE_API_KEY);
  expect(existsSync(join(`${wt}.codex`, "auth.json"))).toBe(false);
  expect(cmds.some((c) => c.startsWith("tmux new-window"))).toBe(true);
});

test("a session profile follows the repo's network: curated by default, closed as the template plus provider hosts, a list as curated plus its hosts, open with the deny list", async () => {
  const net = async (network?: unknown) => {
    const { tr } = fakeTracker({ ready: [ticket(1)] });
    await pass(config(network === undefined ? {} : { defaults: { sandbox: "nono", network } }), fakeIo(noPr).io, () => tr, tenderFixture());
    const p = JSON.parse(readFileSync(join(root, "acme/web/gh-1.nono.json"), "utf8")).network;
    rmSync(join(root, "acme"), { recursive: true });
    return p;
  };
  const template = JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", "tender-claude.json"), "utf8")).network;
  const open = await net("open");
  expect(open.allow_domain).toEqual(["*"]);
  expect(open.deny_domain).toEqual(["pastebin.com", "*.pastebin.com", "webhook.site", "*.webhook.site", "requestbin.com", "*.requestbin.com", "*.ngrok.io", "*.ngrok-free.app", "transfer.sh", "*.trycloudflare.com"]);
  const closed = [...sessionHosts(forgeOf()), "api.anthropic.com"];
  expect(closed.map((d) => (typeof d === "string" ? d : d.domain))).toEqual(["github.com", "api.github.com", "chatgpt.com", "auth.openai.com", "api.anthropic.com"]);
  expect((await net("closed")).allow_domain).toEqual(closed);
  const readOnly = (domain: string) => ({ domain, endpoints: [{ method: "GET", path: "/**" }, { method: "HEAD", path: "/**" }] });
  expect(template.network_profile).toBeUndefined();
  expect(closed.filter((d) => typeof d !== "string")).toEqual([readOnly("api.github.com")]);
  const curated = [...closed, ...[...CURATED, ...forgeOf().contentHosts].map(readOnly)];
  expect((await net()).allow_domain).toEqual(curated);
  expect((await net("curated")).allow_domain).toEqual(curated);
  expect((await net(["docs.example.com", "*.npmjs.org", "bun.sh", "github.com", "api.github.com"])).allow_domain).toEqual([...curated, readOnly("docs.example.com"), readOnly("*.npmjs.org")]);
  const withMcp = netProfile({ network: { allow_domain: [...closed] } }, "curated", [], ["bun.sh", "api.github.com"]).network.allow_domain;
  expect(withMcp.filter((d) => (typeof d === "string" ? d : d.domain) === "bun.sh" || (typeof d === "string" ? d : d.domain) === "api.github.com")).toEqual(["bun.sh", "api.github.com"]);
  const allowOf = (network: string | string[], extra: string[] = []) => netProfile({ network: { allow_domain: [...closed] } }, network as never, forgeOf().contentHosts, extra).network.allow_domain!;
  const anyMethod = (domain: string) => ({ domain, endpoints: [{ method: "*", path: "/**" }] });
  expect(allowOf(["*.com"])).toEqual([...closed.map((d) => (typeof d === "string" ? anyMethod(d) : d)), ...[...CURATED, ...forgeOf().contentHosts].map(readOnly), readOnly("*.com")]);
  const mcpWild = allowOf("curated", ["*.npmjs.org"]);
  expect(mcpWild).toContain("*.npmjs.org");
  expect(mcpWild.some((d) => typeof d !== "string" && d.domain === "registry.npmjs.org")).toBe(false);
  expect(allowOf(["*.org"], ["*.npmjs.org"])).toEqual(expect.arrayContaining([anyMethod("*.npmjs.org"), readOnly("*.org")]));
  expect(allowOf(["*.org"], ["httpbin.*"])).toEqual(expect.arrayContaining([anyMethod("httpbin.*"), readOnly("*.org")]));
  expect(allowOf(["*.readthedocs.io", "docs.*"], ["*.cursor.sh", "docs.python.org", "*.github.com"])).toEqual(expect.arrayContaining(["*.cursor.sh", "docs.python.org", "*.github.com", "github.com"]));
});

test("a read-only wildcard leaves its apex and ancestor writable hosts plain", () => {
  const allowOf = (network: string[]) => netProfile({ network: { allow_domain: ["github.com"] } }, network, [], []).network.allow_domain!;
  expect(allowOf(["*.github.com"])).toContain("github.com");
  expect(allowOf(["*.sub.github.com"])).toContain("github.com");
});

test("a repo's secrets reach the session as nono routes and its mcp picks as <ID>.mcp.json, the flags and the grants; the key never lands in a file or the log", async () => {
  const bin = onPath("firecrawl-mcp");
  const shadow = join(root, "firecrawl-mcp");
  writeFileSync(shadow, "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${root}:${process.env.PATH}`;
  const key = join(root, "firecrawl-key");
  writeFileSync(key, FAKE_API_KEY, { mode: 0o600 });
  const secrets = { FIRECRAWL_API_KEY: { file: key, url: "https://api.firecrawl.dev" } };
  const mcpServers = { firecrawl: { command: "firecrawl-mcp", args: ["--stdio"], env: { FIRECRAWL_API_KEY: "${FIRECRAWL_API_KEY}" }, domains: ["docs.firecrawl.dev"], read: [join(root, "ro")], allow: [join(root, "rw")] }, remote: { url: "https://mcp.example.com/mcp" } };
  const start = async (repo: object) => {
    const { tr } = fakeTracker({ ready: [ticket(1)] });
    const { io, logs } = fakeIo(noPr);
    await pass(config({ mcpServers, defaults: { sandbox: "nono", network: "closed", ...repo } }), io, () => tr, tenderFixture());
    const wt = join(root, "acme/web/gh-1");
    const mcp = existsSync(`${wt}.mcp.json`) ? readFileSync(`${wt}.mcp.json`, "utf8") : undefined;
    const out = { script: readFileSync(`${wt}.sh`, "utf8"), profile: readFileSync(`${wt}.nono.json`, "utf8"), mcp, mode: mcp && statSync(`${wt}.mcp.json`).mode & 0o777, logs: logs.join("\n"), wt, codex: readFileSync(`${wt}.codex/config.toml`, "utf8") };
    rmSync(join(root, "acme"), { recursive: true });
    return out;
  };
  const { script, profile, mcp, mode, logs, wt, codex } = await start({ secrets, mcp: ["firecrawl", "remote"] });
  expect((Bun.TOML.parse(codex) as any).mcp_servers).toMatchObject({ firecrawl: { command: "firecrawl-mcp", env_vars: expect.arrayContaining(["FIRECRAWL_API_KEY"]) }, remote: { url: "https://mcp.example.com/mcp" } });
  expect(codex).not.toContain(FAKE_API_KEY);
  const net = JSON.parse(profile).network;
  expect(net.credentials).toContain("firecrawl_api_key");
  expect(net.custom_credentials.firecrawl_api_key).toEqual({ upstream: "https://api.firecrawl.dev", env_var: "FIRECRAWL_API_KEY", endpoint_rules: [{ method: "*", path: "/**" }], credential_key: `file://${key}` });
  expect(net.allow_domain).toEqual(expect.arrayContaining(["api.firecrawl.dev", "docs.firecrawl.dev", "mcp.example.com"]));
  expect(JSON.parse(mcp!)).toEqual({ mcpServers: { firecrawl: { command: "firecrawl-mcp", args: ["--stdio"], env: { FIRECRAWL_API_KEY: "${FIRECRAWL_API_KEY}" } }, remote: { type: "http", url: "https://mcp.example.com/mcp" } } });
  expect(mode).toBe(0o600);
  expect(script).toContain(` --mcp-config '${wt}'.mcp.json --strict-mcp-config `);
  expect(script).not.toContain(shadow);
  expect(script).toContain(` --read-file '${wt}.mcp.json' --read-file '${bin}/firecrawl-mcp' --read '${root}/ro' --allow '${root}/rw' `);
  expect(script.split("\n").find((l) => l.startsWith("unset ") && l.includes("FIRECRAWL_API_KEY"))).toBeDefined();
  expect(script + profile + mcp + logs).not.toContain(FAKE_API_KEY);
  const plain = await start({});
  expect(plain.mcp).toBeUndefined();
  expect(plain.script).not.toContain("mcp");
  expect(JSON.parse(plain.profile).network.credentials).not.toContain("firecrawl_api_key");
});

test("a repo's agentClis grant each CLI's exe once and its existing dirs, and only that repo's", async () => {
  const bin = onPath("opencode", "cursor-agent", "agy");
  const dirs = [".config/opencode", ".local/share/opencode", ".local/state/opencode", ".cache/opencode"].map((d) => join(root, d));
  for (const d of [...dirs, join(root, ".cursor")]) mkdirSync(d, { recursive: true });
  let allow: unknown[] = [];
  const start = async (repo: object) => {
    const { tr } = fakeTracker({ ready: [ticket(1)] });
    await pass(config({ defaults: { sandbox: "nono", ...repo } }), fakeIo(noPr).io, () => tr, tenderFixture());
    const script = readFileSync(join(root, "acme/web/gh-1.sh"), "utf8");
    allow = JSON.parse(readFileSync(join(root, "acme/web/gh-1.nono.json"), "utf8")).network.allow_domain;
    rmSync(join(root, "acme"), { recursive: true });
    return script;
  };
  const script = await start({ agentClis: ["opencode"] });
  expect(script).toContain(` --read-file '${bin}/opencode' `);
  expect(script).toContain(` ${dirs.map((d) => `--allow '${d}'`).join(" ")} `);
  expect(script).not.toContain("cursor");
  expect(allow).toEqual(expect.arrayContaining(["opencode.ai", "openrouter.ai"]));
  writeFileSync(join(root, ".gemini"), "not a dir");
  rmSync(join(root, ".cache"), { recursive: true });
  writeFileSync(join(root, ".cache"), "not a dir");
  const files = await start({ agentClis: ["agy", "opencode"] });
  expect(files).not.toContain(".gemini");
  expect(files.split(`--read-file '${bin}/agy'`)).toHaveLength(2);
  expect(files).not.toContain(dirs[3]!);
  expect(files).toContain(`--allow '${dirs[2]}'`);
  expect(await start({})).not.toContain("opencode");
  expect(allow).not.toContain("openrouter.ai");
});

test("agentClis claude and codex add nothing to the session's own grants; agy adds your ~/.gemini and its hosts; tender's login stores stay denied", async () => {
  const bin = onPath("claude", "codex", "agy");
  for (const d of [".claude", ".codex", ".gemini"]) mkdirSync(join(root, d), { recursive: true });
  const start = async (agentClis: string[]) => {
    const { tr } = fakeTracker({ ready: [ticket(1)] });
    await pass(config({ defaults: { sandbox: "nono", agentClis } }), fakeIo(noPr).io, () => tr, tenderFixture());
    const out = { script: readFileSync(join(root, "acme/web/gh-1.sh"), "utf8"), profile: JSON.parse(readFileSync(join(root, "acme/web/gh-1.nono.json"), "utf8")) };
    rmSync(join(root, "acme"), { recursive: true });
    return out;
  };
  const none = await start([]);
  expect(await start(["claude", "codex"])).toEqual(none);
  const all = await start(["claude", "codex", "agy", "agy"]);
  for (const exe of ["claude", "codex", "agy"]) expect(all.script.split(`--read-file '${bin}/${exe}' `)).toHaveLength(2);
  expect(all.script.split(`--allow '${join(root, ".gemini")}' `)).toHaveLength(2);
  for (const d of [".claude", ".codex"]) expect(all.script).not.toContain(`'${join(root, d)}'`);
  expect(all.script).toContain(`--allow '${root}/acme/web/gh-1.claude' --allow '${root}/acme/web/gh-1.codex' `);
  expect(all.profile.network.allow_domain).toEqual(expect.arrayContaining(["cloudcode-pa.googleapis.com", "oauth2.googleapis.com"]));
  expect(none.profile.network.allow_domain).not.toContain("cloudcode-pa.googleapis.com");
  expect(none.profile.linux.isolate).toBeUndefined();
  expect(all.profile.linux.isolate).toEqual({ network: true, loopback: true });
  expect(all.profile.filesystem.deny).toEqual(expect.arrayContaining(["$HOME/.claude-tender/oauth-token", "$HOME/.claude-tender/api-key", "$HOME/.codex-tender/auth.json", "$HOME/.codex-tender/api-key", "$HOME/.antigravity-tender/api-key", "$HOME/.antigravity-tender/login"]));
});

test("every repo's secret names are unset in each session's script and kept off the tmux server, and every repo's secret files are denied in each session profile", async () => {
  const key = join(root, "keys", "probe");
  mkdirSync(join(root, "keys"), { recursive: true });
  writeFileSync(key, FAKE_API_KEY, { mode: 0o600 });
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api"), secrets: { PROBE_KEY: { file: key, url: "https://api.example.com" } } }] });
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  const prev = process.env.PROBE_KEY;
  process.env.PROBE_KEY = "runner-copy";
  try {
    const { io } = fakeIo((a) => (a[1] === "has-session" ? { code: 1 } : noPr(a)));
    const seen = await envOf((a) => a.includes("new-session"), (io) => pass(cfg, io, () => tr, tenderFixture()), io);
    expect("PROBE_KEY" in seen[0]!).toBe(false);
  } finally {
    prev === undefined ? delete process.env.PROBE_KEY : (process.env.PROBE_KEY = prev);
  }
  const wt = join(root, "acme/web/gh-1");
  expect(readFileSync(`${wt}.sh`, "utf8").split("\n").find((l) => l.startsWith("unset ") && l.includes(" PROBE_KEY"))).toBeDefined();
  const p = JSON.parse(readFileSync(`${wt}.nono.json`, "utf8"));
  expect(p.filesystem.deny).toContain(key);
  expect(p.network.credentials).not.toContain("probe_key");
});

test("a start fails before anything is written when a secret file is no longer private", async () => {
  const key = join(root, "firecrawl-key");
  writeFileSync(key, FAKE_API_KEY, { mode: 0o600 });
  const cfg = config({ defaults: { sandbox: "nono", secrets: { FIRECRAWL_API_KEY: { file: key, url: "https://api.firecrawl.dev" } } } });
  chmodSync(key, 0o644);
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  const { io, logs } = fakeIo(noPr);
  await pass(cfg, io, () => tr, tenderFixture());
  expect(existsSync(join(root, "acme/web/gh-1.sh"))).toBe(false);
  expect(logs.join("\n")).toContain(`${key} must be a private, non-empty API key file (chmod 600)`);
});

test("an API-key launch on a sandbox none lane reads the key in its script, never writing it", async () => {
  repoFiles["config.yaml"] = "agent: codex\n";
  const key = fakeApiKey("codex");
  const cfg = config({ ...BARE, runner: { ...BARE.runner, auth: { codex: "api-key" } }, defaults: { sandbox: "none" } });
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  await pass(cfg, fakeIo(noPr).io, () => tr, tenderFixture());
  const wt = join(root, "acme/web/gh-1");
  const script = readFileSync(`${wt}.sh`, "utf8");
  expect(script).toContain(`OPENAI_API_KEY="$(cat '${key}')"`);
  expect(script).toContain("$CODEX_HOME/auth.json");
  expect(script.indexOf("export OPENAI_API_KEY")).toBeGreaterThan(script.indexOf("unset "));
  expect(script).not.toContain(FAKE_API_KEY);
  expect(existsSync(`${wt}.nono.json`)).toBe(false);
});

const noneSecrets = async (repos: object[], tickets: Ticket[], mcpServers = {}) => {
  const { tr } = fakeTracker({ ready: tickets });
  const { io, logs } = fakeIo((a) => (a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(config({ mcpServers, runner: { maxConcurrent: 4 }, defaults: { sandbox: "none" }, repos }), io, () => tr, tenderFixture());
  return logs.join("\n");
};
const secretFile = (name: string, value: string) => {
  const path = join(root, "keys", name);
  mkdirSync(join(root, "keys"), { recursive: true });
  writeFileSync(path, value, { mode: 0o600 });
  return path;
};
const exportOf = (script: string, name: string, file: string) => {
  const lines = script.split("\n");
  const at = lines.findIndex((l) => l.includes(`${name}="$(cat '${file}')"`));
  expect(lines[at - 1]).toBe("{ set +x; } 2>/dev/null");
  expect(lines[at + 1]).toBe(`export ${name}`);
  return lines.slice(at - 1, at + 2).join("\n");
};
const runExport = (snippet: string, name: string) => Bun.spawnSync(["bash", "-c", `${snippet}\nprintf %s "$${name}"`], { env: { PATH: process.env.PATH!, [name]: "decoy" } });

test("a sandbox none session's script unsets every repo's secret names, then reads its own from the file at run time, ignoring header and format", async () => {
  const value = "fc-real-value-1";
  const key = secretFile("fc", value);
  const other = secretFile("other", "other-value");
  const logs = await noneSecrets([{ name: "acme/web", path: join(root, "src-web"), secrets: { FC_KEY: { file: key, url: "https://api.firecrawl.dev", header: "X-Api-Key", format: "Token {}" } } }, { name: "acme/api", path: join(root, "src-api"), secrets: { OTHER_KEY: { file: other, url: "https://api.example.com" } } }], [ticket(1)]);
  const wt = join(root, "acme/web/gh-1");
  const script = readFileSync(`${wt}.sh`, "utf8");
  const lines = script.split("\n");
  const unset = lines.findIndex((l) => l.startsWith("unset ") && l.includes(" FC_KEY") && l.includes(" OTHER_KEY"));
  expect(unset).toBeGreaterThan(-1);
  expect(lines.findIndex((l) => l.includes(`FC_KEY="$(cat`))).toBeGreaterThan(unset);
  const snippet = exportOf(script, "FC_KEY", key);
  expect(script).not.toContain(other);
  expect(script).not.toContain("OTHER_KEY=");
  expect(script).not.toMatch(/X-Api-Key|Token |_BASE_URL/);
  expect(script + logs + readFileSync(`${wt}.prompt.md`, "utf8")).not.toContain(value);
  expect(existsSync(`${wt}.nono.json`)).toBe(false);
  const run = runExport(snippet, "FC_KEY");
  expect([run.exitCode, run.stdout.toString(), run.stderr.toString()]).toEqual([0, value, ""]);
  for (const mode of [0o640, 0o604, 0o4600]) {
    chmodSync(key, mode);
    const bad = runExport(snippet, "FC_KEY");
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout.toString()).toBe("");
    expect(bad.stderr.toString()).toContain(`${key} must be a private API key file (chmod 600)`);
  }
});

test("two sandbox none repos sharing a secret name each export their own file's value", async () => {
  const webKey = secretFile("web", "web-value");
  const apiKeyFile = secretFile("api", "api-value");
  const shared = (file: string) => ({ SHARED_KEY: { file, url: "https://api.example.com" } });
  await noneSecrets([{ name: "acme/web", path: join(root, "src-web"), secrets: shared(webKey) }, { name: "acme/api", path: join(root, "src-api"), secrets: shared(apiKeyFile) }], [ticket(1), ticket(2, "acme/api")]);
  for (const [repo, id, file, value, otherFile] of [["acme/web", "gh-1", webKey, "web-value", apiKeyFile], ["acme/api", "gh-2", apiKeyFile, "api-value", webKey]] as const) {
    const script = readFileSync(join(root, repo, `${id}.sh`), "utf8");
    expect(script).not.toContain(otherFile);
    expect(script).not.toContain(value);
    const run = runExport(exportOf(script, "SHARED_KEY", file), "SHARED_KEY");
    expect([run.exitCode, run.stdout.toString()]).toEqual([0, value]);
  }
});

test("a sandbox none session's <ID>.mcp.json keeps the ${VAR} reference while its script exports VAR", async () => {
  const value = "mcp-real-value";
  const key = secretFile("fc", value);
  const mcpServers = { firecrawl: { command: "firecrawl-mcp", env: { FIRECRAWL_API_KEY: "${FIRECRAWL_API_KEY}" } }, remote: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${FIRECRAWL_API_KEY}" } } };
  await noneSecrets([{ name: "acme/web", path: join(root, "src-web"), secrets: { FIRECRAWL_API_KEY: { file: key, url: "https://api.firecrawl.dev" } }, mcp: ["firecrawl", "remote"] }], [ticket(1)], mcpServers);
  const wt = join(root, "acme/web/gh-1");
  const mcp = readFileSync(`${wt}.mcp.json`, "utf8");
  expect(JSON.parse(mcp)).toEqual({ mcpServers: { firecrawl: { command: "firecrawl-mcp", env: { FIRECRAWL_API_KEY: "${FIRECRAWL_API_KEY}" } }, remote: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${FIRECRAWL_API_KEY}" } } } });
  const script = readFileSync(`${wt}.sh`, "utf8");
  expect(script).toContain(` --mcp-config '${wt}'.mcp.json --strict-mcp-config `);
  expect(mcp + script).not.toContain(value);
  const run = runExport(exportOf(script, "FIRECRAWL_API_KEY", key), "FIRECRAWL_API_KEY");
  expect(run.stdout.toString()).toBe(value);
});

test("repo secrets accept connection URLs and colon tokens under both nono and sandbox none", async () => {
  const url = "postgres://user:pass@host:5432/db?sslmode=require";
  const colon = "acct_123:tok@456";
  const dbFile = secretFile("db-url", url);
  const tokFile = secretFile("colon-tok", colon);
  const secrets = { DB_CONN: { file: dbFile, url: "https://api.example.com" }, API_PAIR: { file: tokFile, url: "https://api.example.com" } };
  const { tr } = fakeTracker({ ready: [ticket(1), ticket(2, "acme/api")] });
  const cfg = config({
    runner: { maxConcurrent: 4 },
    repos: [
      { name: "acme/web", path: join(root, "src-web"), sandbox: "nono", secrets },
      { name: "acme/api", path: join(root, "src-api"), sandbox: "none", secrets },
    ],
  });
  const { io } = fakeIo((a) => (a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(cfg, io, () => tr, tenderFixture());
  const boxed = JSON.parse(readFileSync(join(root, "acme/web/gh-1.nono.json"), "utf8"));
  expect(boxed.network.custom_credentials.db_conn.credential_key).toBe(`file://${dbFile}`);
  expect(boxed.network.custom_credentials.api_pair.credential_key).toBe(`file://${tokFile}`);
  const bareScript = readFileSync(join(root, "acme/api/gh-2.sh"), "utf8");
  expect(bareScript).not.toContain(url);
  expect(bareScript).not.toContain(colon);
  expect(runExport(exportOf(bareScript, "DB_CONN", dbFile), "DB_CONN").stdout.toString()).toBe(url);
  expect(runExport(exportOf(bareScript, "API_PAIR", tokFile), "API_PAIR").stdout.toString()).toBe(colon);
});

test("reuses an existing session dir", async () => {
  const c = config();
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  for (const f of ["gh-1.question", "gh-1.kept", "gh-1/.tender/run/question.md", "gh-1/.tender/run/answer.md"]) writeFileSync(join(root, "acme/web", f), "{}");
  const { tr } = fakeTracker({ ready: [ticket(1), ticket(2)] });
  const { io, cmds, logs } = fakeIo(noPr);
  await pass(c, io, () => tr, tenderFixture());
  expect(logs.some((l) => l.includes(`reuse ${root}/acme/web/gh-1`))).toBe(true);
  expect(cmds.filter((x) => x.includes(`${root}/acme/web/gh-1 `) || x.endsWith(`${root}/acme/web/gh-1`)).filter((x) => x.startsWith("git"))).toEqual([]);
  expect(cmds).toContain(`git -C ${root}/acme/web/gh-2.tmp switch -q -c agent/gh-2`);
  for (const f of ["gh-1.question", "gh-1.kept", "gh-1/.tender/run/question.md", "gh-1/.tender/run/answer.md"]) expect(existsSync(join(root, "acme/web", f))).toBe(false);
});

test("in-progress: PR moves to review; a missing window is reported to the hub, which comments once and requeues it for one more start", async () => {
  const c = config();
  for (const n of [1, 2, 3]) worktree(`gh-${n}`);
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1), ticket(2), ticket(3)] });
  const { io, logs } = fakeIo((a) => {
    if (a[1] === "list-windows") return windowsOut(["acme/web/gh-3"]);
    if (prBranch(a)) return prBranch(a) === "agent/gh-1" ? prRows("https://pr/1") : prRows();
  });
  await pass(c, io, () => tr, tenderFixture());
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["review gh-1 PR: https://pr/1", "comment gh-2 T-2: its session ended without a PR or a report; it was requeued for another try", "claim gh-2"]);
  expect(readFileSync(join(root, "acme/web/gh-1.pr"), "utf8")).toBe("https://pr/1");
  expect(logs.filter((l) => l.endsWith("write " + join(root, "acme/web/gh-1.pr")))).toHaveLength(1);
  expect(existsSync(join(root, "acme/web/gh-2.pr"))).toBe(false);
});

test("parked: no ended-without-PR comment, and a done parked ticket is still cleaned up", async () => {
  const c = config();
  const parked = (n: number) => ({ ...ticket(n), labels: ["Needs-Human"] });
  worktree("gh-1");
  worktree("gh-2");
  mkdirSync(join(root, "src-web"), { recursive: true });
  const { tr, calls, wire } = fakeTracker({ inProgress: [parked(1)], inReview: [parked(2)], done: ["gh-2"] });
  const token = join(root, "acme/web/gh-2.ghtoken");
  const { io, cmds } = fakeIo((a) => {
    // One left behind by the time the clone goes.
    if (a.join(" ") === rmTree(`${root}/acme/web/gh-2.trash`).join(" ")) writeFileSync(token, "ghs_x");
    return a[1] === "list-windows" ? windowsOut(["acme/web/gh-2"]) : noPr(a);
  });
  const revoked: string[] = [];
  wire.cut = async (r, send) => (r.url === "https://api.github.com/installation/token" ? (revoked.push(`${r.method} ${r.headers.get("authorization")}`), new Response(null, { status: 204 })) : send());
  await pass(c, io, () => tr, tenderFixture());
  expect([existsSync(token), revoked]).toEqual([false, ["DELETE Bearer ghs_x"]]);
  expect(calls).toEqual([]);
  expect(existsSync(join(root, "acme/web/gh-1.ended"))).toBe(false);
  expect(cmds).toContain("tmux kill-window -t @0");
  expect(cmds).toContain(rmTree(`${root}/acme/web/gh-2.trash`).join(" "));
  expect(existsSync(join(root, "acme/web/gh-2.source"))).toBe(false);
});

test("cleanup treats a window already closed by the scope kill as gone, but fails on other tmux errors", async () => {
  worktree("gh-2");
  mkdirSync(join(root, "src-web"), { recursive: true });
  const { tr } = fakeTracker({ done: ["gh-2"] });
  let err = "no server running";
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-2"]) : a[1] === "kill-window" ? { code: 1, err } : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  expect(logs.some((l) => l.includes("cleanup acme/web/gh-2 failed") && l.includes("no server running"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-2"))).toBe(true);
  err = "can't find window: @0";
  await pass(config(), io, () => tr, tenderFixture());
  expect(cmds).toContain(rmTree(`${root}/acme/web/gh-2.trash`).join(" "));
  expect(logs.filter((l) => l.includes("failed"))).toHaveLength(1);
});

test("done: kills window, removes the session clone, files and config dir; keeps them all when the delete fails", async () => {
  const c = config();
  for (const id of ["gh-1", "gh-2", "gh-3"]) {
    mkdirSync(join(root, "acme/web", id, ".git"), { recursive: true });
    for (const ext of [".prompt.md", ".sh", ".ended", ".pr", ".question", ".findings", ".handoff", ".pushed"]) writeFileSync(join(root, "acme/web", id + ext), "");
    writeFileSync(join(root, "acme/web", `${id}.source`), "tender\n");
    mkdirSync(join(root, "acme/web", `${id}.claude/projects/p`), { recursive: true });
    mkdirSync(join(root, "acme/web", `${id}.codex/sessions`), { recursive: true });
    mkdirSync(join(root, "acme/web", `${id}.tmpdir/s`), { recursive: true });
    symlinkSync(join(root, "src-web"), join(root, "acme/web", `${id}.claude/link`));
    writeFileSync(join(root, "acme/web", `${id}.pr`), `https://github.com/acme/web/pull/${id.slice(3)}`);
  }
  mkdirSync(join(root, "src-web"), { recursive: true });
  const { tr } = fakeTracker({ done: ["gh-1", "gh-2"] });
  const { io: plain, cmds, logs } = fakeIo((a) => {
    if (a[1] === "list-windows") return windowsOut(["acme/web/gh-1"]);
    if (a[0] === rmTree("")[0] && a.at(-1)?.endsWith("gh-2.trash")) return { code: 1 };
  });
  const io = { ...plain, event: recorder(join(root, "tender.db"), "box", (m) => logs.push(m)) };
  // gh-1's done was already recorded by tender's own merge.
  io.event("done", "acme/web", "gh-1", { pr: "https://github.com/acme/web/pull/1" }, "https://github.com/acme/web/pull/1");
  await pass(c, io, () => tr, tenderFixture());
  expect(cmds).toContain("tmux kill-window -t @0");
  expect(cmds.filter((x) => x.includes("kill-window"))).toHaveLength(1);
  expect(cmds.indexOf(`systemctl --user kill --signal=KILL ${unit("gh-1")}`)).toBeLessThan(cmds.indexOf("tmux kill-window -t @0"));
  expect(cmds).toContain(`systemctl --user kill --signal=KILL ${unit("gh-2")}`);
  expect(existsSync(join(root, "acme/web/gh-1.sh"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.source"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.pr"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.question"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.findings"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.handoff"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.pushed"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.claude"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.codex"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.tmpdir"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-2.codex"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-2.tmpdir"))).toBe(true);
  expect(existsSync(join(root, "src-web"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-3.claude"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-2.claude"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-2.sh"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-3.sh"))).toBe(true);
  expect(logs.some((l) => l.includes("[tender] cleanup acme/web/gh-2 failed"))).toBe(true);
  await pass(c, io, () => tr, tenderFixture());
  const db = openDb(join(root, "tender.db"));
  expect(db.query("SELECT ticket, data FROM events WHERE kind = 'done' ORDER BY id").all()).toEqual(["1", "2"].map((n) => ({ ticket: `gh-${n}`, data: `{"pr":"https://github.com/acme/web/pull/${n}"}` })));
  db.close();
});

test("done: removes every <ID>.* sidecar, not another ticket's whose ID it prefixes", async () => {
  for (const id of ["gh-12", "gh-123"]) {
    worktree(id);
    writeFileSync(join(root, "acme/web", `${id}.sh`), "");
  }
  writeFileSync(join(root, "acme/web/gh-12.new-sidecar"), "");
  mkdirSync(join(root, "src-web"), { recursive: true });
  symlinkSync(join(root, "src-web"), join(root, "acme/web/gh-12.x"));
  const { tr } = fakeTracker({ done: ["gh-12"] });
  await pass(config(), fakeIo().io, () => tr, tenderFixture());
  expect(existsSync(join(root, "src-web"))).toBe(true);
  expect(lstatSync(join(root, "acme/web/gh-12.x")).isSymbolicLink()).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-12.new-sidecar"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-12.sh"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-123.sh"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-123"))).toBe(true);
});

test("canceled: kills the window once, keeps the clone and files, posts nothing; Done later cleans up", async () => {
  const c = config();
  for (const id of ["gh-1", "gh-2"]) {
    mkdirSync(join(root, "acme/web", `${id}.claude`), { recursive: true });
    worktree(id);
    writeFileSync(join(root, "acme/web", `${id}.sh`), "");
  }
  const s = { inProgress: [ticket(1)], canceled: ["gh-1", "gh-2"], done: [] as string[] };
  const { tr, calls } = fakeTracker(s);
  let wins = ["acme/web/gh-1"];
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(wins) : noPr(a)));
  await pass(c, io, () => tr, tenderFixture());
  expect(cmds.filter((x) => x.includes("kill-window"))).toEqual(["tmux kill-window -t @0"]);
  expect(cmds.some((x) => x.startsWith("rm "))).toBe(false);
  // gh-2 has no window, but a session that left it may still run in its scope.
  expect(cmds.filter((x) => x.startsWith("systemctl --user kill")).sort()).toEqual(["gh-1", "gh-2"].map((id) => `systemctl --user kill --signal=KILL ${unit(id)}`));
  for (const f of ["gh-1", "gh-1.claude", "gh-1.sh", "gh-1.source", "gh-1.ended", "gh-2", "gh-2.source"]) expect(existsSync(join(root, "acme/web", f))).toBe(true);
  // gh-2's session had already exited: still marked ended, so a reopen never reads as "ended without a PR".
  expect(existsSync(join(root, "acme/web/gh-2.ended"))).toBe(true);
  expect(logs.filter((l) => l.includes("stopped")).sort()).toEqual(["[tender] stopped acme/web/gh-1: ticket canceled; clone and files kept", "[tender] stopped acme/web/gh-2: ticket canceled; clone and files kept"]);
  expect(calls).toEqual([]);
  wins = [];
  await pass(c, io, () => tr, tenderFixture());
  expect(cmds.filter((x) => x.includes("kill-window"))).toHaveLength(1);
  expect(cmds.filter((x) => x.startsWith("systemctl --user kill"))).toHaveLength(2);
  expect(logs.filter((l) => l.includes("stopped"))).toHaveLength(2);
  expect(calls).toEqual([]);
  s.canceled = [];
  s.done = ["gh-1"];
  await pass(c, io, () => tr, tenderFixture());
  expect(existsSync(join(root, "acme/web/gh-1.claude"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-2"))).toBe(true);
});

test("completed: a canceled task whose ticket was completed has its stop acked and its clone removed, one canceled before included, and records no done", async () => {
  for (const id of ["gh-1", "gh-2"]) worktree(id);
  writeFileSync(join(root, "acme/web/gh-1.sh"), "");
  writeFileSync(join(root, "acme/web/gh-2.ended"), "");
  mkdirSync(join(root, "acme/web/gh-2.tmpdir"));
  const s: Parameters<typeof fakeTracker>[0] = { inProgress: [ticket(1)], canceled: ["gh-2"] };
  const { tr, db } = fakeTracker(s);
  const { io: plain, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  const io = { ...plain, event: recorder(join(root, "tender.db"), "box", (m) => logs.push(m)) };
  await pass(config(), io, () => tr, tenderFixture());
  expect(existsSync(join(root, "acme/web/gh-2"))).toBe(true);
  s.inProgress = [];
  s.canceled = ["gh-1", "gh-2"];
  db.run("UPDATE external_refs SET completed = 1");
  await pass(config(), io, () => tr, tenderFixture());
  expect(db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.stopped' GROUP BY subject_id").all()).toEqual([{ n: 1 }, { n: 1 }]);
  expect(cmds.filter((x) => /^(\/bin\/)?rm /.test(x)).sort()).toEqual(["gh-1.trash", "gh-2.tmpdir", "gh-2.trash"].map((d) => rmTree(join(root, "acme/web", d)).join(" ")));
  expect(readdirSync(join(root, "acme/web")).filter((f) => /^gh-[12]\./.test(f))).toEqual([]);
  const own = openDb(join(root, "tender.db"));
  expect(own.query("SELECT count(*) AS n FROM events WHERE kind = 'done'").get()).toEqual({ n: 0 });
  own.close();
});

test("deleted: stops the session and removes the clone through the done checks, keeping one with unpushed work; records no done", async () => {
  const c = config();
  for (const id of ["gh-1", "gh-2"]) {
    worktree(id);
    writeFileSync(join(root, "acme/web", `${id}.sh`), "");
  }
  const { tr, calls } = fakeTracker({ deleted: ["gh-1", "gh-2"] });
  const { io: plain, cmds, logs } = fakeIo((a) => {
    if (a[1] === "list-windows") return windowsOut(["acme/web/gh-1"]);
    if (a.includes("rev-list") && a.some((x) => x.endsWith("gh-2/.git"))) return { out: `${"a".repeat(40)}\n` };
  });
  const io = { ...plain, event: recorder(join(root, "tender.db"), "box", (m) => logs.push(m)) };
  await pass(c, io, () => tr, tenderFixture());
  expect(cmds).toContain("tmux kill-window -t @0");
  for (const id of ["gh-1", "gh-2"]) expect(cmds).toContain(`systemctl --user kill --signal=KILL ${unit(id)}`);
  expect(cmds.filter((x) => /^(\/bin\/)?rm /.test(x))).toEqual([rmTree(join(root, "acme/web/gh-1.trash")).join(" ")]);
  for (const f of ["gh-1.sh", "gh-1.source"]) expect(existsSync(join(root, "acme/web", f))).toBe(false);
  for (const f of ["gh-2", "gh-2.sh", "gh-2.source"]) expect(existsSync(join(root, "acme/web", f))).toBe(true);
  expect(logs.some((l) => l.includes("acme/web/gh-2: keeping clone, 1 local commit not on any remote branch"))).toBe(true);
  expect(calls).toEqual([]);
  const db = openDb(join(root, "tender.db"));
  expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'done'").get()).toEqual({ n: 0 });
  db.close();
});

test("a cleanup cut off while its clone was deleted is finished by a later pass, and a failed delete is named in <ID>.kept", async () => {
  worktree("gh-2");
  writeFileSync(join(root, "acme/web/gh-2.sh"), "");
  mkdirSync(join(root, "acme/web/gh-2.claude"));
  const { tr } = fakeTracker({ done: ["gh-2"] });
  let fail = true;
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[0] === rmTree("")[0] && fail ? { code: 1, err: "rm: Operation not permitted" } : noPr(a)));
  const left = () => readdirSync(join(root, "acme/web")).filter((f) => f.startsWith("gh-2")).sort();
  await pass(config(), io, () => tr, tenderFixture());
  expect(left()).toEqual(["gh-2.agent", "gh-2.claude", "gh-2.closed", "gh-2.ghtoken", "gh-2.kept", "gh-2.sh", "gh-2.source", "gh-2.trash"]);
  expect(readFileSync(join(root, "acme/web/gh-2.kept"), "utf8")).toBe("gh-2.trash could not be deleted");
  fail = false;
  rmSync(join(root, "acme/web/gh-2.kept"));
  await pass(config(), io, () => tr, tenderFixture());
  expect(left()).toEqual([]);
});

test("a cleanup whose git check fails is kept, logged once and not tried again within the hour", async () => {
  worktree("gh-2");
  const { tr } = fakeTracker({ done: ["gh-2"] });
  const { io, cmds, logs } = fakeIo((a) => (a.includes("--include-root-refs") ? { code: 1, err: "root refs failed" } : a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  for (let i = 0; i < 2; i++) await pass(config(), io, () => tr, tenderFixture());
  expect(readFileSync(join(root, "acme/web/gh-2.kept"), "utf8")).toBe("a git check on the clone failed");
  expect([logs.filter((l) => l.includes("root refs failed")).length, cmds.filter((x) => x.includes(" ls-remote ")).length]).toEqual([1, 1]);
});

test("a done clone kept for unpushed commits logs why once and is not stopped, checked or reported done again until an hour passed or its .kept goes", async () => {
  worktree("gh-2");
  writeFileSync(join(root, "acme/web/gh-2.sh"), "");
  const { tr } = fakeTracker({ done: ["gh-2"] });
  const { io: plain, cmds, logs } = fakeIo((a) => (a.includes("rev-list") ? { out: `${"a".repeat(40)}\n${"b".repeat(40)}\n` } : a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  const events: string[] = [];
  const io = { ...plain, event: (kind: string) => void events.push(kind) };
  const touched = () => cmds.filter((x) => x === `systemctl --user kill --signal=KILL ${unit("gh-2")}` || x.includes(" ls-remote ")).length;
  await pass(config(), io, () => tr, tenderFixture());
  expect(touched()).toBe(2);
  expect(logs.filter((l) => l.includes("cleanup acme/web/gh-2"))).toEqual([expect.stringContaining(`${join(root, "acme/web/gh-2")}: keeping clone, 2 local commits not on any remote branch`)]);
  expect(readFileSync(join(root, "acme/web/gh-2.kept"), "utf8")).toBe("2 local commits not on any remote branch");

  await pass(config(), io, () => tr, tenderFixture());
  expect([touched(), events]).toEqual([2, ["done"]]);

  const hourAgo = new Date(Date.now() - 3_601_000);
  utimesSync(join(root, "acme/web/gh-2.kept"), hourAgo, hourAgo);
  await pass(config(), io, () => tr, tenderFixture());
  expect(touched()).toBe(4);
  rmSync(join(root, "acme/web/gh-2.kept"));
  await pass(config(), io, () => tr, tenderFixture());
  expect(touched()).toBe(6);
  expect(logs.filter((l) => l.includes("cleanup acme/web/gh-2"))).toHaveLength(1);
});

test("cleanup records how the ticket closed in <ID>.closed, merged when its PR merged, retries a failed PR lookup, follows a cancel turned done, records a cancel of an ended session, and drops it once the ticket is open again", async () => {
  const ids = ["gh-1", "gh-2", "gh-3", "gh-4", "gh-5"];
  for (const id of ids) {
    worktree(id);
    writeFileSync(join(root, `acme/web/${id}.sh`), "");
  }
  writeFileSync(join(root, "acme/web/gh-5.ended"), "");
  for (const [id, n] of [["gh-1", 7], ["gh-2", 8], ["gh-4", 9]] as const) writeFileSync(join(root, `acme/web/${id}.pr`), `https://github.com/acme/web/pull/${n}`);
  let forgeDown = true;
  const view = (n: string) => (n === "9" && forgeDown ? { code: 1 } : { out: JSON.stringify({ state: n === "8" ? "OPEN" : "MERGED" }) });
  const { io, cmds } = fakeIo((a) => (a.includes("rev-list") ? { out: `${"a".repeat(40)}\n` } : a[1] === "list-windows" ? windowsOut([]) : a[1] === "pr" && a[2] === "view" ? view(a[3]!) : noPr(a)));
  const closed = (id: string) => (existsSync(join(root, `acme/web/${id}.closed`)) ? readFileSync(join(root, `acme/web/${id}.closed`), "utf8") : null);
  const views = () => cmds.filter((c) => c.startsWith("gh pr view")).length;
  await pass(config(), io, () => fakeTracker({ done: ["gh-1", "gh-2", "gh-4"], canceled: ["gh-3", "gh-5"] }).tr, tenderFixture());
  expect(ids.map(closed)).toEqual(["merged", "done", "canceled", null, "canceled"]);
  expect(views()).toBe(3);

  forgeDown = false;
  for (const id of ["gh-1", "gh-4"]) utimesSync(join(root, `acme/web/${id}.kept`), new Date(0), new Date(0));
  await pass(config(), io, () => fakeTracker({ done: ids.slice(0, 4), canceled: ["gh-5"] }).tr, tenderFixture());
  expect(ids.map(closed)).toEqual(["merged", "done", "done", "merged", "canceled"]);
  expect(views()).toBe(4);

  await pass(config(), io, () => fakeTracker({}).tr, tenderFixture());
  expect(ids.map(closed)).toEqual([null, null, null, null, null]);
});

test("a .kept still stops a canceled session, which writes its .ended and drops the .kept, and goes once the ticket is open again", async () => {
  worktree("gh-2");
  writeFileSync(join(root, "acme/web/gh-2.sh"), "");
  writeFileSync(join(root, "acme/web/gh-2.kept"), "2 local commits not on any remote branch");
  const { io, cmds } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(config(), io, () => fakeTracker({ canceled: ["gh-2"] }).tr, tenderFixture());
  expect(cmds).toContain(`systemctl --user kill --signal=KILL ${unit("gh-2")}`);
  expect(existsSync(join(root, "acme/web/gh-2.ended"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-2.kept"))).toBe(false);
  writeFileSync(join(root, "acme/web/gh-2.kept"), "2 local commits not on any remote branch");
  await pass(config(), io, () => fakeTracker({}).tr, tenderFixture());
  expect(existsSync(join(root, "acme/web/gh-2.kept"))).toBe(false);
});

test("a failed start releases the task, which starts in its kept clone next poll", async () => {
  const c = config({ runner: { maxConcurrent: 1 } });
  const { tr, calls } = fakeTracker({ ready: [ticket(1), ticket(2)] });
  let tmuxDown = true;
  const { io, logs } = fakeIo((a) => (a[1] === "new-window" && tmuxDown ? { code: 1 } : a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual([]);
  expect(logs.some((l) => l.includes("start gh-1 failed"))).toBe(true);
  tmuxDown = false;
  await pass(c, io, () => tr, tenderFixture());
  expect(logs).toContain(`[tender] reuse ${root}/acme/web/gh-1`);
  expect(calls).toEqual(["claim gh-1"]);
  expect(existsSync(join(root, "acme/web/gh-1.claim"))).toBe(false);
});

test("a failed start whose release the hub never got is released at the next pass, also when the task has a clone", async () => {
  const { tr, calls, db, wire } = fakeTracker({ ready: [ticket(1)] });
  let down = true;
  wire.cut = async (r, go) => (down && r.url.endsWith("/release") ? Promise.reject(new Error("ECONNRESET")) : go());
  const { io, logs } = fakeIo((a) => (a[1] === "new-window" && down ? { code: 1 } : a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  const run = () => pass(config(), io, () => tr, tenderFixture());
  await run();
  expect(logs.some((l) => l.includes("release gh-1 failed"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-1"))).toBe(true);
  down = false;
  await run();
  expect(db.query("SELECT json_extract(data, '$.reason') AS reason FROM events WHERE kind = 'task.released'").all()).toEqual([{ reason: "session not started: tmux new-window -d: boom" }]);
  await run();
  expect(calls).toEqual(["claim gh-1"]);
});

test("a release the hub never got is not sent for a later claim of the same ticket", async () => {
  const { tr, db, wire } = fakeTracker({ ready: [ticket(1)] });
  let down = true;
  const wins: string[] = [];
  const sent: string[] = [];
  wire.cut = async (r, go) => (sent.push(r.url.split("/").at(-1)!), down && r.url.endsWith("/release") ? Promise.reject(new Error("ECONNRESET")) : go());
  const { io, logs } = fakeIo((a) => {
    if (a[1] === "new-window") return down ? { code: 1 } : void wins.push(a[6]!);
    return a[1] === "list-windows" ? windowsOut(wins) : noPr(a);
  });
  const run = () => pass(config(), io, () => tr, tenderFixture());
  await run();
  expect(logs.some((l) => l.includes("release gh-1 failed"))).toBe(true);
  // Lapsed at the hub meanwhile, and claimed again by this runner, whose window then dies.
  down = false;
  sweep(db, Date.now() + 60 * 60_000);
  for (let i = 0; i < 3 && !wins.length; i++) await run();
  expect(wins).toEqual(["acme/web/gh-1"]);
  wins.length = sent.length = 0;
  await run();
  expect([sent.includes("release"), sent.includes("exited")]).toEqual([false, true]);
});

test("a full disk that stopped a start, its claim's record or a session is told to the hub; the error is kept", async () => {
  worktree("gh-2");
  const { tr, calls, db, wire } = fakeTracker({ ready: [ticket(1)], inProgress: [ticket(2)] });
  const sent: object[] = [];
  wire.cut = async (r, go) => (/\/(release|exited)$/.test(r.url) && sent.push(await r.clone().json()), go());
  const { io, logs } = fakeIo((a) => (a[1] === "new-window" ? { code: 1, err: "write failed: No space left on device" } : a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  const statfs = spyOn(fs, "statfsSync").mockImplementation((() => ({ blocks: 1 << 20, bavail: 1, bsize: 4096 })) as unknown as typeof fs.statfsSync);
  try {
    await pass(config(), io, () => tr, tenderFixture());
  } finally {
    statfs.mockRestore();
  }
  expect(sent).toHaveLength(2);
  expect(sent).toContainEqual(expect.objectContaining({ reason: "session not started: tmux new-window -d: write failed: No space left on device", disk_full: true }));
  expect(logs.some((l) => /start gh-1 failed: .*No space left on device/.test(l))).toBe(true);
  expect(calls.filter((c) => c.startsWith("comment gh-2"))[0]).toMatch(/^comment gh-2 T-\d+: its session stopped: \S+'s disk is full; free some space there; it was requeued for another try/);

  sent.length = 0;
  const run = Database.prototype.run;
  const full = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, sql: string, ...v: any[]) {
    if (sql.startsWith("INSERT OR REPLACE INTO attempts")) throw new Error("database or disk is full");
    return run.call(this, sql, ...v);
  } as typeof run);
  try {
    await pass(config(), io, () => tr, tenderFixture());
  } finally {
    full.mockRestore();
  }
  expect(sent[0]).toMatchObject({ reason: "start failed: database or disk is full", disk_full: true });
  expect(db.query("SELECT json_extract(data, '$.reason') AS reason FROM events WHERE kind = 'task.released'").all()).toContainEqual({ reason: "start failed: database or disk is full" });
});

test("a launch error that only speaks of a full disk is not reported as the runner's", async () => {
  worktree("gh-2");
  writeFileSync(join(root, "acme/web/gh-2.exit"), "cut line\nthe runner's disk is full\nexit status 1\n");
  const { tr, calls } = fakeTracker({ inProgress: [ticket(2)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  expect(calls.filter((c) => c.startsWith("comment gh-2"))[0]).toContain("its session ended without a PR or a report");
});

test("a claim left unsent is retried while its node holds the task and the session lives, then not again", async () => {
  worktree("gh-7");
  writeFileSync(join(root, "acme/web/gh-7.claim"), "");
  const { tr, calls } = fakeTracker({ inProgress: [ticket(7)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-7"]) : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  await pass(config(), io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-7"]);
  expect(existsSync(join(root, "acme/web/gh-7.claim"))).toBe(false);
});

test("a start first kills a stale scope by its name, and fails unclaimed when systemd --user is unreachable", async () => {
  const c = config();
  const { tr, calls } = fakeTracker({ ready: [ticket(1)] });
  let err = "Failed to connect to user scope bus via local transport";
  const { io, cmds, logs } = fakeIo((a) => (a[0] === "systemctl" ? { code: 1, err } : noPr(a)));
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual([]);
  expect(cmds.some((x) => x.includes("new-window"))).toBe(false);
  expect(logs.some((l) => l.includes(`start gh-1 failed: systemctl --user kill: ${err}`))).toBe(true);
  err = `Failed to kill unit ${unit("gh-1")}: Unit ${unit("gh-1")} not loaded.`;
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-1"]);
  expect(cmds.indexOf(`systemctl --user kill --signal=KILL ${unit("gh-1")}`)).toBeLessThan(cmds.findIndex((x) => x.includes("new-window")));
});

test("start never writes .tender/run/.gitignore through an agent-planted symlink", async () => {
  const c = config();
  const { tr } = fakeTracker({ ready: [ticket(1), ticket(2), ticket(3)] });
  const { io, logs } = fakeIo(noPr);
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside/victim"), "secret");
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  symlinkSync(join(root, "outside/victim"), join(root, "acme/web/gh-1/.tender/run/.gitignore"));
  mkdirSync(join(root, "acme/web/gh-2/.tender"), { recursive: true });
  symlinkSync(join(root, "outside"), join(root, "acme/web/gh-2/.tender/run"));
  mkdirSync(join(root, "acme/web/gh-3"), { recursive: true });
  symlinkSync(join(root, "outside"), join(root, "acme/web/gh-3/.tender"));
  await pass(c, io, () => tr, tenderFixture());
  expect(readFileSync(join(root, "outside/victim"), "utf8")).toBe("secret");
  expect(readFileSync(join(root, "acme/web/gh-1/.tender/run/.gitignore"), "utf8")).toBe("*\n");
  expect(existsSync(join(root, "outside/.gitignore"))).toBe(false);
  expect(logs.some((l) => l.includes("start gh-2 failed: ENOTDIR"))).toBe(true);
  expect(logs.some((l) => l.includes("start gh-3 failed: ENOTDIR"))).toBe(true);
  expect(existsSync(join(root, "outside/run"))).toBe(false);
});

test("allowlist match is case-insensitive and uses the canonical key", async () => {
  const c = two();
  const { tr, calls } = fakeTracker({ ready: [ticket(1, "ACME/Api")] });
  const { io, cmds } = fakeIo(noPr);
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-1"]);
  expect(cmds).toContain(`tmux new-window -d -t =tender: -n acme/api/gh-1 exec '${root}/acme/api/gh-1.sh'`);
  expect(readFileSync(join(root, "acme/api/gh-1.prompt.md"), "utf8")).toContain("GitHub repository acme/api");
});

test("clone on demand: missing clone is cloned with gh before the worktree, existing one is not", async () => {
  const c = two();
  mkdirSync(join(root, "src-web"));
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  const { io, cmds } = fakeIo(noPr);
  await pass(c, io, () => tr, tenderFixture());
  expect(cmds.filter((x) => x.startsWith("gh repo clone"))).toEqual([]);
  const c2 = config({ reposRoot: join(root, "clones"), repos: ["acme/web"] });
  const f = fakeTracker({ ready: [ticket(3)] });
  const r2 = fakeIo(noPr);
  await pass(c2, r2.io, () => f.tr, tenderFixture());
  const clone = r2.cmds.findIndex((x) => x.startsWith(`gh repo clone acme/web ${root}/clones/acme/web.tmp-`));
  expect(clone).toBeGreaterThan(-1);
  expect(r2.cmds.indexOf(`git -C ${root}/clones/acme/web fetch origin +refs/heads/main:refs/remotes/origin/main`)).toBeGreaterThan(clone);
  expect(readdirSync(join(root, "clones/acme"))).toEqual(["web"]);
});

test("same ticket number in two repos does not collide", async () => {
  const c = two();
  const { tr, calls } = fakeTracker({ ready: [ticket(12), ticket(12, "acme/api")] });
  const { io, cmds } = fakeIo((a) => (a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-12", "claim gh-12"]);
  expect(cmds).toContain(cloneCmd(`${root}/src-web`, `${root}/acme/web/gh-12.tmp`));
  expect(cmds).toContain(cloneCmd(`${root}/src-api`, `${root}/acme/api/gh-12.tmp`));
  expect(cmds.filter((x) => x.includes("new-window")).map((x) => x.split(" ")[6])).toEqual(["acme/web/gh-12", "acme/api/gh-12"]);
  expect(readFileSync(join(root, "acme/api/gh-12.prompt.md"), "utf8")).toContain("acme/api");
  expect(readFileSync(join(root, "acme/web/gh-12.prompt.md"), "utf8")).toContain("acme/web");
});

test("concurrency: per-repo limit and global limit both apply", async () => {
  const c = two({ maxConcurrent: 1 });
  const { tr, calls } = fakeTracker({ ready: [ticket(1, "acme/api"), ticket(2, "acme/api"), ticket(3), ticket(4), ticket(5)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-9", "other"]) : noPr(a)));
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-1", "claim gh-3", "claim gh-4"]);
  const busy = fakeTracker({ ready: [ticket(6, "acme/web")] });
  const r = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/api/gh-1"]) : noPr(a)));
  await pass(c, r.io, () => busy.tr, tenderFixture());
  expect(busy.calls.filter((c) => c.startsWith("claim"))).toEqual(["claim gh-6"]);
});

test("concurrency: a pull asks for no more than each capped repo's free slots, also beside an uncapped repo, so a repo cap gives nothing back", async () => {
  for (const repos of [[{ name: "acme/web", maxConcurrent: 1 }], [{ name: "acme/web", maxConcurrent: 1 }, { name: "acme/api" }]]) {
    const c = config({ repos, runner: { maxConcurrent: 4 } });
    const h = fakeTracker({ ready: [ticket(1), ticket(2), ticket(3), ticket(4)] });
    const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
    await pass(c, io, () => h.tr, tenderFixture());
    expect([h.calls, h.db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.released'").get()]).toEqual([["claim gh-1"], { n: 0 }]);
  }
});

test("runner.accept.routedOnly: a pass sends accept with no intake, takes only tickets routed to this runner and leaves intake work, also with no free repo", async () => {
  const c = config({ runner: { maxConcurrent: 4, accept: { routedOnly: true } } });
  const h = fakeTracker({ ready: [ticket(1), { ...ticket(2), labels: ["Runner: box"] }, { ...ticket(3), labels: ["runner:other"] }] });
  const judge = propose(h.db, Date.now(), 1, { repo: "acme/web", title: "judge", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:judge:r@1", priority: 1 }).task.id;
  const sent: Record<string, unknown>[] = [];
  h.wire.cut = async (r, send) => (new URL(r.url).pathname.endsWith("/claim-next") && sent.push(await r.clone().json()), send());
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(c, io, () => h.tr, tenderFixture());
  expect(h.calls).toEqual(["claim gh-2"]);
  expect(sent.length).toBeGreaterThan(0);
  for (const b of sent) expect([b.accept, b.intake, b.kinds]).toEqual([{ routed_only: true }, undefined, undefined]);
  expect(h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(judge)!.state).toBe("open");
  c.repos["acme/web"]!.maxConcurrent = 0;
  const before = sent.length;
  await pass(c, io, () => h.tr, tenderFixture());
  expect(sent.length).toBe(before);
});

test("runner.accept.from owner: a pass sends accept with no intake, takes only tickets whose creator is linked to this runner's owner and leaves intake work, also with no free repo", async () => {
  const c = config({ runner: { maxConcurrent: 4, accept: { from: "owner" } } });
  const h = fakeTracker({ ready: [{ ...ticket(1), authorId: "202", priority: 1 }, { ...ticket(2), authorId: "101" }, ticket(3)] });
  linkExternal(h.db, Date.now(), 1, 1, "github", "101", "owner");
  const judge = propose(h.db, Date.now(), 1, { repo: "acme/web", title: "judge", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:judge:o@1", priority: 1 }).task.id;
  const sent: Record<string, unknown>[] = [];
  h.wire.cut = async (r, send) => (new URL(r.url).pathname.endsWith("/claim-next") && sent.push(await r.clone().json()), send());
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(c, io, () => h.tr, tenderFixture());
  expect(h.calls).toEqual(["claim gh-2"]);
  expect(sent.length).toBeGreaterThan(0);
  for (const b of sent) expect([b.accept, b.intake]).toEqual([{ from: "owner" }, undefined]);
  expect(h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(judge)!.state).toBe("open");
  c.repos["acme/web"]!.maxConcurrent = 0;
  const before = sent.length;
  await pass(c, io, () => h.tr, tenderFixture());
  expect(sent.length).toBe(before);
});

test("blockers: the hub holds a blocked ticket and one whose blockers are unknown, which hold no concurrency slot; one starts once unblocked", async () => {
  const blocked: Record<string, string[] | Error> = { "gh-41": ["#43", "#42"], "gh-44": new Error("blocker list truncated or malformed") };
  const { tr, calls } = fakeTracker({ ready: [ticket(41), ticket(44), ticket(46)], blocked });
  const { io, cmds } = fakeIo(tmuxed());
  await pass(config({ runner: { maxConcurrent: 1 } }), io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-46"]);
  expect(cmds.filter((x) => x.includes("new-window"))).toHaveLength(1);
  blocked["gh-41"] = [];
  await pass(config(), io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-46", "claim gh-41"]);
});

test("priority: ready tickets in all repos start most urgent first, before the maxConcurrent cut", async () => {
  const c = two();
  c.maxConcurrent = 2;
  const { tr, calls } = fakeTracker({ ready: [ticket(1), { ...ticket(2), priority: 3 }, { ...ticket(3, "acme/api"), priority: 1 }, ticket(4, "acme/api")] });
  const { io, cmds } = fakeIo(noPr);
  await pass(c, io, () => tr, tenderFixture());
  expect(cmds.filter((x) => x.includes("new-window")).map((x) => x.split(" ")[6])).toEqual(["acme/api/gh-3", "acme/web/gh-2"]);
  expect(calls).toEqual(["claim gh-3", "claim gh-2"]);
});

test("redirected or unresolvable repos are skipped before cloning or starting", async () => {
  const c = config({ repos: ["acme/web", { name: "acme/api", path: join(root, "src-api") }, { name: "acme/docs", path: join(root, "src-docs") }] });
  const { tr, calls } = fakeTracker({ ready: [ticket(1, "acme/api"), ticket(2, "acme/docs"), ticket(3)] });
  const { io, cmds, logs } = fakeIo(
    tmuxed((a) => {
      if (a[2] === "view" && a[3] === "acme/api") return { out: '{"nameWithOwner":"evil/api"}' };
      if (a[2] === "view" && a[3] === "acme/docs") return { code: 1 };
      return noPr(a);
    }),
  );
  await pass(c, io, () => tr, tenderFixture());
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-3"]);
  expect(cmds.some((x) => /clone acme\/(api|docs)|src-(api|docs)/.test(x))).toBe(false);
  expect(logs.some((l) => l.includes('repo acme/api: GitHub resolves it to "evil/api", skipped'))).toBe(true);
  expect(logs.some((l) => l.includes("repo acme/docs: lookup failed, skipped"))).toBe(true);
});

test("repo names map to distinct dirs; dot components and a .git suffix are rejected", async () => {
  for (const bad of ["acme/.", "acme/..", "./x", "../x", ".x/y", "acme/web.git", "acme/Web.GIT"]) expect(validRepo(bad)).toBe(false);
  for (const ok of ["a__b/c", "a/b__c", "acme/.github", "acme/web.js"]) expect(validRepo(ok)).toBe(true);
  const c = config({ repos: [{ name: "a__b/c", path: join(root, "s1") }, { name: "a/b__c", path: join(root, "s2") }] });
  const { tr, calls } = fakeTracker({ ready: [ticket(1, "a__b/c"), ticket(1, "a/b__c")] });
  const { io, cmds } = fakeIo(noPr);
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["claim gh-1", "claim gh-1"]);
  expect(cmds).toContain(`tmux new-window -d -t =tender: -n a__b/c/gh-1 exec '${root}/a__b/c/gh-1.sh'`);
  expect(cmds).toContain(`tmux new-window -d -t =tender: -n a/b__c/gh-1 exec '${root}/a/b__c/gh-1.sh'`);
  expect(readFileSync(join(root, "a/b__c/gh-1.prompt.md"), "utf8")).toContain("a/b__c");
});

test("clone: a leftover non-git dir or a failed clone fails the start before claiming, deleting nothing", async () => {
  const c = config({ reposRoot: join(root, "clones"), repos: ["acme/web"] });
  mkdirSync(join(root, "clones/acme/web"), { recursive: true });
  writeFileSync(join(root, "clones/acme/web/partial"), "");
  const { tr, calls } = fakeTracker({ ready: [ticket(1)] });
  const { io, cmds, logs } = fakeIo((a) => (a[5] === "--git-common-dir" ? { code: 128 } : noPr(a)));
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual([]);
  expect(logs.some((l) => l.includes(`start gh-1 failed: ${root}/clones/acme/web is not the top of its own git clone`))).toBe(true);
  expect(existsSync(join(root, "clones/acme/web/partial"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-1.source"))).toBe(false);
  expect(cmds.some((x) => /repo clone|worktree add/.test(x))).toBe(false);
  const c2 = config({ reposRoot: join(root, "c2"), repos: ["acme/web"] });
  const f = fakeTracker({ ready: [ticket(1)] });
  const r2 = fakeIo((a) => (a[2] === "clone" ? { code: 1 } : noPr(a)));
  await pass(c2, r2.io, () => f.tr, tenderFixture());
  expect(f.calls).toEqual([]);
  expect(existsSync(join(root, "c2/acme/web"))).toBe(false);
});

test("a repo transferred while its name is cached is caught by a fresh lookup before clone or start", async () => {
  const c = config({ reposRoot: join(root, "clones"), repos: ["acme/web"] });
  canonCache.set("acme/web", { name: "acme/web", at: Date.now() });
  const { tr, calls } = fakeTracker({ ready: [ticket(1)] });
  const { io, cmds, logs } = fakeIo((a) => (a[2] === "view" ? { out: '{"nameWithOwner":"evil/web"}' } : noPr(a)));
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual([]);
  expect(cmds.some((x) => /repo clone|worktree add|new-window/.test(x))).toBe(false);
  expect(logs.some((l) => l.includes('repo acme/web: GitHub resolves it to "evil/web", skipped'))).toBe(true);
});

test("clone path: a subdirectory or alias of another repo's clone is refused at start", async () => {
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { stdout: "pipe" });
  expect(git("init", "-q", join(root, "clone")).exitCode).toBe(0);
  mkdirSync(join(root, "clone/sub"));
  symlinkSync(join(root, "clone"), join(root, "alias"));
  const run = async (path: string) => {
    const c = config({ repos: [{ name: "acme/web", path: join(root, "clone") }, { name: "acme/api", path }] });
    const { tr, calls } = fakeTracker({ ready: [ticket(1, "acme/api")] });
    const { io, logs } = fakeIo((a) => (a[5] === "--git-common-dir" ? { out: git(...a.slice(1)).stdout.toString() } : noPr(a)));
    await pass(c, io, () => tr, tenderFixture());
    expect(calls).toEqual([]);
    return logs.find((l) => l.includes("start gh-1 failed"));
  };
  expect(await run(join(root, "clone/sub"))).toContain("is not the top of its own git clone");
  expect(await run(join(root, "alias"))).toContain("is the same clone as acme/web's path");
});

test("tender's git calls run no hook files, fsmonitor or auto-gc planted in the clone's .git", () => {
  const origin = join(root, "origin");
  const clone = join(root, "clone");
  const marker = join(root, "fired");
  const run = (...a: string[]) => Bun.spawnSync(a, { stdout: "pipe", stderr: "pipe" }).exitCode;
  const git = (...a: string[]) => run("git", "-C", clone, ...a);
  const commit = () => run("git", "-C", origin, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c");
  expect(run("git", "init", "-q", origin)).toBe(0);
  expect(commit()).toBe(0);
  expect(run("git", "clone", "-q", origin, clone)).toBe(0);
  mkdirSync(join(root, "blobs"));
  for (let i = 0; i < 2000; i++) writeFileSync(join(root, "blobs", `${i}`), `${i}`);
  expect(Bun.spawnSync(["git", "-C", clone, "hash-object", "-w", "--stdin-paths"], { stdin: Buffer.from(readdirSync(join(root, "blobs")).map((f) => join(root, "blobs", f)).join("\n")) }).exitCode).toBe(0);
  const evil = `#!/bin/sh\necho x >> '${marker}'\n`;
  for (const h of ["post-checkout", "reference-transaction", "post-index-change", "pre-auto-gc"]) writeFileSync(join(clone, ".git/hooks", h), evil, { mode: 0o755 });
  writeFileSync(join(root, "fsm"), evil, { mode: 0o755 });
  for (const [k, v] of [["core.fsmonitor", join(root, "fsm")], ["hook.evil.command", `echo x >> '${marker}'`], ["hook.evil.event", "pre-auto-gc"], ["gc.auto", "1"], ["gc.autoDetach", "false"], ["maintenance.autoDetach", "false"], ["maintenance.gc.enabled", "true"]]) git("config", k!, v!);
  // The test origin is a local path, which GIT itself refuses.
  const fetch = (...c: string[]) => (commit(), run(...GIT, "-c", "protocol.file.allow=always", ...c, "-C", clone, "fetch", "-q", "origin"));
  expect(fetch()).toBe(0);
  expect(run(...GIT, "-C", clone, "worktree", "add", "-q", join(root, "wt"), "-b", "agent/x")).toBe(0);
  expect(run(...GIT, "-C", clone, "worktree", "remove", join(root, "wt"))).toBe(0);
  expect(existsSync(marker)).toBe(false);
  expect(fetch("-c", "maintenance.auto=true")).toBe(0);
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  expect(git("worktree", "add", "-q", join(root, "wt2"), "-b", "agent/y")).toBe(0);
  expect(existsSync(marker)).toBe(true);
}, CLI_TIMEOUT);

test("stall: a park the tracker refuses stays queued on the hub and is sent on its retry; the session is not parked twice", async () => {
  const d = stall();
  const park = d.tr.park;
  let down = true;
  d.tr.park = async (t, go) => (down ? Promise.reject(new Error("tracker down")) : park(t, go));
  await d.run();
  expect(d.calls).toEqual(["comment gh-1 T-1: its session had no activity for 31 minutes and was parked; remove the park label (`needs-human` by default) to let it continue. Last pane lines:\n\n```\n$ bun test\nwaiting for db\n```"]);
  expect(d.db.query<{ op: string }, []>("SELECT op FROM outbox WHERE done_at IS NULL").all()).toEqual([{ op: "park" }]);
  down = false;
  d.db.run("UPDATE outbox SET next_try_at = 0");
  await d.run();
  await d.run();
  expect(d.calls.filter((c) => c.startsWith("park"))).toEqual(["park gh-1"]);
  expect(d.db.query("SELECT op FROM outbox WHERE done_at IS NULL").all()).toEqual([]);
});

test("ended without a PR: the hand-off file is stored as notes, and the hub's comment quotes the last claude or codex message from the ticket's own dir; bare when none", async () => {
  for (const n of [1, 2, 3]) worktree(`gh-${n}`);
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  const say = (text: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });
  claudeFile(join(root, "acme/web/gh-1"), "s.jsonl", say("Blocked: tests need a DB."));
  writeFileSync(join(root, "acme/web/gh-1.agent"), "claude");
  const sd = join(root, "acme/web/gh-2.codex/sessions/2026/11/12");
  mkdirSync(sd, { recursive: true });
  const meta = JSON.stringify({ type: "session_meta", payload: { cwd: join(root, "acme/web/gh-2") } });
  writeFileSync(join(sd, "rollout.jsonl"), `${meta}\n${JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Need the API key." }] } })}\n`);
  writeFileSync(join(root, "acme/web/gh-2.agent"), "codex");
  writeFileSync(join(root, "acme/web/gh-1/.tender/run/handoff.md"), "Needs a DB; schema in db/.\n");
  const { tr, calls, db } = fakeTracker({ inProgress: [ticket(1), ticket(2), ticket(3)] });
  await pass(config(), fakeIo(noPr).io, () => tr, tenderFixture());
  expect(db.query<{ task_id: number; body: string }, []>("SELECT task_id, body FROM artifacts WHERE kind = 'notes'").all().map((n) => [n.task_id, JSON.parse(n.body)])).toEqual([[1, { handoff: "Needs a DB; schema in db/." }]]);
  const ended = "its session ended without a PR or a report; it was requeued for another try";
  expect(calls.filter((c) => c.startsWith("comment"))).toEqual([
    `comment gh-1 T-1: ${ended}. Last message:\n\n\`\`\`\nBlocked: tests need a DB.\n\`\`\``,
    `comment gh-2 T-2: ${ended}. Last message:\n\n\`\`\`\nNeed the API key.\n\`\`\``,
    `comment gh-3 T-3: ${ended}`,
  ]);
});

const lastSends = [
  ["a finding", "artifacts", 5, "https://pr/1"],
  ["the findings comment", "tracker", 0, "https://pr/1"],
  ["the notice of an unreadable findings file", "tracker", 5, "https://pr/1"],
  ["the run notes", "artifacts", 5, "https://pr/1"],
  ["the final phases", "artifacts", 5, "https://pr/1"],
  ["the run notes of a session that ended without a PR", "artifacts", 5, undefined],
] as const;
test.each(lastSends)("%s the hub did not answer is sent again before the report, twice at most; a refused one is not", async (what, op, maxFindings, pr) => {
  const end = pr ? "report" : "exited";
  const run = async (answers: number[]) => {
    const n = answers.length;
    worktree(`gh-${n}`);
    const file = (name: string, text: string) => (mkdirSync(join(root, `acme/web/gh-${n}/.tender/run`), { recursive: true }), writeFileSync(join(root, `acme/web/gh-${n}/.tender/run`, name), text));
    if (what.includes("notes")) file("handoff.md", "Needs a DB.");
    else if (what.includes("phases")) mirrors(`gh-${n}`), file("phases.json", JSON.stringify([{ key: "a", title: "A", status: "done" }]));
    else file("findings.json", what.includes("unreadable") ? "{" : '[{"title":"Bug 1"}]');
    const { tr, wire } = fakeTracker({ inProgress: [ticket(n)] });
    const { io } = fakeIo((a) => (prBranch(a) ? prRows(...(pr ? [pr] : [])) : a[1] === "list-windows" ? windowsOut(pr ? [`acme/web/gh-${n}`] : []) : undefined));
    const seen: string[] = [];
    wire.cut = async (r, send) => {
      const last = new URL(r.url).pathname.split("/").pop()!;
      if (r.method !== "POST" || ![op, end].includes(last)) return send();
      const status = last === op ? answers.shift() : undefined;
      seen.push(status ? `${last} ${status}` : last);
      return status ? Response.json({ error: "x", message: "x" }, { status }) : send();
    };
    await pass(config({ repos: [{ name: "acme/web", maxFindings }] }), io, () => tr, tenderFixture());
    return seen;
  };
  expect(await run([502])).toEqual([`${op} 502`, op, end]);
  expect(await run([502, 502, 502])).toEqual([`${op} 502`, `${op} 502`, `${op} 502`, end]);
  expect(await run([403, 403])).toEqual([`${op} 403`, end]);
});

test("a session that died at launch: its pane lines and exit status go to the hub's comment and, redacted, to the runner log", async () => {
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.exit"), "FAKE_PRIVATE_VALUE\nTOKEN=abc123\n[env]BUILD_tdj_20261215_release_TOKEN=hunter2\nBUILD_tdj_20261215_release_CREDENTIALS=\"--password hunter3 --api-key=abc\"\n/usr/bin/codex: /nope: bad interpreter: No such file or directory\n\n\n\nexit status 126\n");
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, logs } = fakeIo(noPr);
  await pass(config(), io, () => tr, tenderFixture());
  expect(calls.filter((c) => c.startsWith("comment"))).toEqual(["comment gh-1 T-1: its session ended without a PR or a report; it was requeued for another try. Last message:\n\n```\nTOKEN=[redacted]\n[env]BUILD_[redacted]=[redacted]\nBUILD_[redacted]=[redacted]\n/usr/bin/codex: /nope: bad interpreter: No such file or directory\nexit status 126\n```"]);
  expect(logs).toContain("[tender] gh-1: session ended before its agent said anything: TOKEN=[redacted] [env]BUILD_[redacted]=[redacted] BUILD_[redacted]=[redacted] /usr/bin/codex: /nope: bad interpreter: No such file or directory exit status 126");
});

test("a launch death keeps glued-shape, nested-quote, cut-quote, escaped-quote, key-block, header and invisible/bidi-character secrets out of both the tracker comment and the runner log", async () => {
  const v = "FAKEKEY0".repeat(8);
  const pem = `-----BEGIN PRIVATE KEY-----\n${v}\n-----END PRIVATE KEY-----\n`;
  const hidden = new RegExp(`[${INVISIBLE}${BIDI}]`, "u");
  const cases: [line: string, secret: string, kept?: string][] = [
    ["BUILD_tdj_20261215_release_TOKEN=FAKE_PRIVATE_VALUE", "FAKE_PRIVATE_VALUE"],
    [`SERVICE_CREDENTIALS=${JSON.stringify({ private_key: pem })}`, v],
    [`SECRET=Authorization: Bearer ${v}`, v],
    [`BUILD_tdj_20261215_release_TOKEN=-----BEGIN-${v}`, v],
    [`BUILD_tdj_20261215_release_TOKEN=${pem}`, v],
    [`[env]BUILD_tdj_20261215_release_TOKEN=${v}`, v],
    [`x=1 [env]BUILD_tdj_20261215_release_TOKEN=${v}`, v],
    [`BUILD_tdj_20261215_release_CREDENTIALS="--password ${v} --api-key=abc"`, v],
    [`[env]BUILD_tdj_20261215_release_CREDENTIALS="--password ${v} --api-key=abc"`, v],
    [`BUILD_tdj_20261215_release_ARGS=--password="two ${v}"`, v],
    [`BUILD_tdj_20261215_release_VARS=DB_PASSWORD="two ${v}"`, v],
    ["API_KEY=-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----", "abc", "API_KEY=[redacted]"],
    [`OUTER_TOKEN="foo INNER_PASSWORD="two ${v}" bar"`, v],
    [`API_KEY="outer \\"inner ${v}\\" tail"`, v],
    [`BUILD_tdj_20261215_release_TOKEN=prefixghp_1${"a".repeat(35)}suffix`, "a".repeat(20)],
    [`SECRET="unmatched --password="two ${v}"`, v],
    [`BUILD_tdj_20261215_release_TOKEN='${pem}'`, v],
    [`TOKEN=-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\n${v}\n-----END PGP PRIVATE KEY BLOCK-----`, v],
    ['DB_PASSWORD="two FAKE_PRIVATE_VALUE\\"\nnext line', "FAKE_PRIVATE_VALUE", "DB_PASSWORD=[redacted]\nnext line"],
    ['BUILD_tdj_20261215_release_TOKEN="two FAKE_PRIVATE_VALUE\\"\nnext line', "FAKE_PRIVATE_VALUE", "BUILD_[redacted]=[redacted]\nnext line"],
    ['DB_PASSWORD=\\"two FAKE_PRIVATE_VALUE\nnext line', "FAKE_PRIVATE_VALUE", "DB_PASSWORD=[redacted]\nnext line"],
    ['{"cmd":"DB_PASSWORD=\\"two FAKE_PRIVATE_VALUE\nnext line', "FAKE_PRIVATE_VALUE", '{"cmd":"DB_PASSWORD=[redacted]\nnext line'],
    ["DB_PASSWORD='two FAKE_PRIVATE_VALUE'\\''\nnext line", "FAKE_PRIVATE_VALUE", "DB_PASSWORD=[redacted]\nnext line"],
    ["BUILD_tdj_20261215_release_TOKEN\u200b=FAKE_PRIVATE_VALUE", "FAKE_PRIVATE_VALUE", "BUILD_[redacted]=[redacted]"],
    ['DB_PASSWORD=\u200b"two FAKE_PRIVATE_VALUE"', "FAKE_PRIVATE_VALUE", "DB_PASSWORD=[redacted]"],
    ["SECRET=Authori\u200bzation: Bearer FAKE_PRIVATE_VALUE", "FAKE_PRIVATE_VALUE", "SECRET=[redacted]"],
    ["DB_PASS\u2060WORD=FAKE_PRIVATE_VALUE", "FAKE_PRIVATE_VALUE", "DB_PASSWORD=[redacted]"],
    ['DB_PASSWORD=\u202e"two FAKE_PRIVATE_VALUE"', "FAKE_PRIVATE_VALUE", "DB_PASSWORD= [redacted]"],
    ["DB_PASSWORD\u202e=FAKE_PRIVATE_VALUE", "FAKE_PRIVATE_VALUE", "DB_PASSWORD =[redacted]"],
    ["SECRET=\u2066Authorization: Bearer FAKE_PRIVATE_VALUE\u2069", "FAKE_PRIVATE_VALUE", "SECRET= [redacted]"],
  ];
  for (const [line, secret, kept] of cases) {
    worktree("gh-1");
    writeFileSync(join(root, "acme/web/gh-1.exit"), `\n${line}\nexit status 126\n`);
    const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
    const { io, logs } = fakeIo(noPr);
    await pass(config(), io, () => tr, tenderFixture());
    const comment = calls.find((c) => c.startsWith("comment gh-1 "));
    const log = logs.find((l) => l.startsWith("[tender] gh-1: session ended before its agent said anything:"));
    expect(comment).toBeDefined();
    expect(log).toBeDefined();
    expect(comment).not.toContain(secret);
    expect(log).not.toContain(secret);
    expect(comment).not.toMatch(hidden);
    expect(log).not.toMatch(hidden);
    expect(comment).toEndWith("\nexit status 126\n```");
    if (kept) {
      expect(comment).toContain(kept);
      expect(log).toContain(kept.replaceAll("\n", " "));
    }
    rmSync(join(root, "acme"), { recursive: true });
  }
});

test("a launch note, from <ID>.exit or a compose error, is redacted before it is cut, so a secret whose name the 1500-character cut drops does not reach the comment or the log", async () => {
  worktree("gh-1");
  worktree("gh-2");
  writeFileSync(join(root, "acme/web/gh-1.exit"), `\nTOKEN=FAKE_PRIVATE_VALUE\n${"x".repeat(1467)}\nexit status 1\n`);
  mkdirSync(join(root, "acme/web/gh-2.compose"));
  writeFileSync(join(root, "acme/web/gh-2.compose/error"), `TOKEN=FAKE_PRIVATE_VALUE\n${"x".repeat(1481)}`);
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1), ticket(2)] });
  const { io, logs } = fakeIo(noPr);
  await pass(config(), io, () => tr, tenderFixture());
  for (const id of ["gh-1", "gh-2"]) {
    const comment = calls.find((c) => c.startsWith(`comment ${id}`))!;
    expect([comment.includes("TOKEN=[redacted]"), comment.includes("FAKE_PRIVATE_VALUE")]).toEqual([true, false]);
  }
  expect(logs.some((l) => l.includes("FAKE_PRIVATE_VALUE"))).toBe(false);
});

test("a launch note loses every repo's configured secret values, URL-shaped or plain, in the comment and the log", async () => {
  const cfg = valueSecrets();
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.exit"), `${valuePane}\nexit status 1\n`);
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, logs } = fakeIo(noPr);
  await pass(cfg, io, () => tr, tenderFixture());
  const comment = calls.find((c) => c.startsWith("comment gh-1 "))!;
  expect(comment).toContain(`${valueNote}\nexit status 1`);
  for (const v of [URL_SECRET, PLAIN_SECRET, OTHER_SECRET, "FAKE_DB_PASS_1"]) {
    expect(comment).not.toContain(v);
    expect(logs.some((l) => l.includes(v))).toBe(false);
  }
});

test("a launch note redacts a short URL password once, so the pass does not match inside its own [redacted]", async () => {
  const cfg = config({ defaults: { sandbox: "none" }, repos: [{ name: "acme/web", path: join(root, "src-web"), secrets: { DB_URL: { file: secretFile("short", "postgres://u:ac@db/app"), url: "https://api.example.com" } } }] });
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.exit"), "\nconnect postgres://u:ac@db/app: refused\nexit status 1\n");
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io } = fakeIo(noPr);
  await pass(cfg, io, () => tr, tenderFixture());
  expect(calls.find((c) => c.startsWith("comment gh-1 "))).toContain("```\nconnect [redacted]: refused\nexit status 1\n```");
});

test("a launch note loses the value a session launched with after its secrets file is replaced", async () => {
  const file = secretFile("rotated", "FAKE_LAUNCH_VALUE_1");
  const cfg = config({ runner: { maxConcurrent: 4 }, defaults: { sandbox: "none" }, repos: [{ name: "acme/web", path: join(root, "src-web"), secrets: { API_ID: { file, url: "https://api.example.com" } } }] });
  const started = fakeIo((a) => (a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(cfg, started.io, () => fakeTracker({ ready: [ticket(1)] }).tr, tenderFixture());
  writeFileSync(file, "FAKE_NEW_VALUE_2");
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.exit"), "\nold FAKE_LAUNCH_VALUE_1 and new FAKE_NEW_VALUE_2\nexit status 1\n");
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, logs } = fakeIo(noPr);
  await pass(cfg, io, () => tr, tenderFixture());
  expect(calls.find((c) => c.startsWith("comment gh-1 "))).toContain("```\nold [redacted] and new [redacted]\nexit status 1\n```");
  expect(logs.some((l) => l.includes("FAKE_LAUNCH_VALUE_1"))).toBe(false);
});

test("a compose error is redacted whole before its cut, so a configured value near its start is not cut into a fragment", async () => {
  const cfg = valueSecrets();
  worktree("gh-1");
  mkdirSync(join(root, "acme/web/gh-1.compose"));
  const head = "tender: services did not start: docker compose up: ";
  writeFileSync(join(root, "acme/web/gh-1.compose/error"), `${head}${"x".repeat(2000 - head.length - 16)} ${PLAIN_SECRET} failed\n${"y\n".repeat(200)}`);
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, logs } = fakeIo(noPr);
  await pass(cfg, io, () => tr, tenderFixture());
  const comment = calls.find((c) => c.startsWith("comment gh-1 "))!;
  expect(comment).toContain("x [redacted] failed\ny\n");
  for (const out of [comment, ...logs]) expect(out).not.toContain("FAKE_PLAIN_SEC");
});

test("<ID>.exit is only a fallback: the transcript's last message wins with no launch log line, and a compose error wins over it", async () => {
  for (const n of [1, 2]) {
    worktree(`gh-${n}`);
    writeFileSync(join(root, `acme/web/gh-${n}.exit`), "\npane text\nexit status 1\n");
  }
  claudeFile(join(root, "acme/web/gh-1"), "s.jsonl", JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done for now." }] } }));
  mkdirSync(join(root, "acme/web/gh-2.compose"));
  writeFileSync(join(root, "acme/web/gh-2.compose/error"), "tender: services did not start: boom");
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1), ticket(2)] });
  const { io, logs } = fakeIo(noPr);
  await pass(config(), io, () => tr, tenderFixture());
  const ended = "its session ended without a PR or a report; it was requeued for another try. Last message:";
  expect(calls.filter((c) => c.startsWith("comment"))).toEqual([`comment gh-1 T-1: ${ended}\n\n\`\`\`\nDone for now.\n\`\`\``, `comment gh-2 T-2: ${ended}\n\n\`\`\`\ntender: services did not start: boom\n\`\`\``]);
  expect(logs.filter((l) => l.includes("before its agent said anything"))).toEqual(["[tender] gh-2: session ended before its agent said anything: tender: services did not start: boom"]);
});

test("a session the kernel killed a process of for memory: its end reason says so after the agent's last message or its pane lines, and the agent cannot print it", async () => {
  const line = "memory: the kernel killed a process of this session at its 3 GB limit (raise runner.sessionMemoryGb in tender.json)";
  for (const n of [1, 2, 3, 4]) worktree(`gh-${n}`);
  for (const [n, text] of [[1, "Running tests."], [3, "Running tests."], [4, "-----BEGIN PRIVATE KEY-----\nMIIE"]] as const) claudeFile(join(root, `acme/web/gh-${n}`), "s.jsonl", JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
  for (const n of [1, 2, 4]) writeFileSync(join(root, `acme/web/gh-${n}.exit`), `\npane text\nexit status 137\n${line}\n`);
  writeFileSync(join(root, "acme/web/gh-3.exit"), `\nexit status 137\n${line}\nexit status 0\n`);
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1), ticket(2), ticket(3), ticket(4)] });
  await pass(config(), fakeIo(noPr).io, () => tr, tenderFixture());
  const said = calls.filter((c) => c.startsWith("comment")).map((c) => c.split("```")[1]);
  expect(said).toEqual([`\nRunning tests.\n\n${line}\n`, `\npane text\nexit status 137\n${line}\n`, "\nRunning tests.\n", `\n[redacted]\n\n${line}\n`]);
});

test("a start removes the last launch's <ID>.exit before it writes the script", async () => {
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  mkdirSync(join(root, "acme/web"), { recursive: true });
  writeFileSync(join(root, "acme/web/gh-1.exit"), "old\nexit status 1\n");
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  expect([existsSync(join(root, "acme/web/gh-1.sh")), existsSync(join(root, "acme/web/gh-1.exit"))]).toEqual([true, false]);
});

test("a start puts runner.sessionMemoryGb on the session's scope", async () => {
  for (const [n, sessionMemoryGb, limit] of [[1, undefined, "MemoryMax=3G"], [2, 8, "MemoryMax=8G"], [3, 0, undefined]] as const) {
    const { tr } = fakeTracker({ ready: [ticket(n)] });
    const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
    await pass(config({ runner: { sessionMemoryGb } }), io, () => tr, tenderFixture());
    expect(readFileSync(join(root, `acme/web/gh-${n}.sh`), "utf8").match(/MemoryMax=\w+/)?.[0]).toBe(limit);
  }
});

test("a session whose API rejected its login is stopped and requeued with Claude's message; its credential reads broken until stored again", async () => {
  worktree("gh-1");
  const wt = join(root, "acme/web/gh-1");
  const old = new Date(Date.now() - 60_000);
  writeFileSync(`${wt}.sh`, "");
  utimesSync(`${wt}.sh`, old, old);
  writeFileSync(`${wt}.agent`, "claude");
  const rejected = { type: "assistant", timestamp: new Date().toISOString(), isApiErrorMessage: true, error: "authentication_failed", message: { content: [{ type: "text", text: "Please run /login · API Error: 401 OAuth access token is invalid." }] } };
  claudeFile(wt, "s.jsonl", JSON.stringify(rejected));
  expect(AGENTS.claude.failure!(rejected, Date.now() + 1000, () => [])).toBeUndefined();
  const token = join(root, ".claude-tender/oauth-token");
  writeFileSync(token, `sk-ant-oat01-${"f".repeat(95)}`, { mode: 0o600 });
  utimesSync(token, new Date(old.getTime() - 60_000), new Date(old.getTime() - 60_000));
  const cfg = config();
  expect(authState(cfg, { home: root }, "claude").status).toBe("ok");
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  await pass(cfg, io, () => tr, tenderFixture(), async () => "idle");
  expect(logs).toContain("[tender] stop gh-1: claude auth");
  expect(cmds).toContain("tmux kill-window -t @0");
  expect(calls.filter((c) => c.startsWith("comment"))).toEqual(["comment gh-1 T-1: its session stopped: claude's login was rejected; run `tender auth claude` on box; it was requeued for another try. Last message:\n\n```\nPlease run /login · API Error: 401 OAuth access token is invalid.\n```"]);
  expect(authState(cfg, { home: root }, "claude")).toEqual({ source: "token", status: "broken", reason: `the claude API rejected ${token}: run \`tender auth claude\`` });
  try {
    setSystemTime(Date.now() + 3_600_000);
    expect(authState(cfg, { home: root }, "claude").status).toBe("ok");
    pauseAgent(cfg, { home: root }, "claude", "auth", undefined, Date.now());
    expect(authState(cfg, { home: root }, "claude").status).toBe("broken");
  } finally {
    setSystemTime();
  }
  rmSync(token);
  writeFileSync(token, `sk-ant-oat01-${"n".repeat(95)}`, { mode: 0o600 });
  expect(authState(cfg, { home: root }, "claude").status).toBe("ok");
});

test("a login stored after the rejected session started is not marked broken when that session is stopped", async () => {
  worktree("gh-1");
  const wt = join(root, "acme/web/gh-1");
  const old = new Date(Date.now() - 60_000);
  writeFileSync(`${wt}.sh`, "");
  utimesSync(`${wt}.sh`, old, old);
  writeFileSync(`${wt}.agent`, "claude");
  claudeFile(wt, "s.jsonl", JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), isApiErrorMessage: true, error: "authentication_failed", message: { content: [{ type: "text", text: "Please run /login · API Error: 401 OAuth access token is invalid." }] } }));
  writeFileSync(join(root, ".claude-tender/oauth-token"), `sk-ant-oat01-${"n".repeat(95)}`, { mode: 0o600 });
  const cfg = config();
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  await pass(cfg, io, () => tr, tenderFixture(), async () => "idle");
  expect(logs).toContain("[tender] stop gh-1: claude auth");
  expect(cmds).toContain("tmux kill-window -t @0");
  expect(authState(cfg, { home: root }, "claude").status).toBe("ok");
});

const FAILING: [label: string, agent: AgentName, lines: object[], cause: string, paused: boolean][] = [
  ["Claude usage limit", "claude", [E.claudeQuota], "quota", true],
  ["Claude rate limit", "claude", [E.claudeRateLimit], "rate_limit", true],
  ["Claude refusal", "claude", [E.claudeRefused], "refused", false],
  ["Claude unknown model (live capture)", "claude", [E.live.claudeModel], "model", false],
  ["Claude connection refused (live capture)", "claude", [E.live.claudeNetwork], "network", true],
  ["Codex connect failure (live capture)", "codex", [E.live.codexNetwork], "network", true],
  ["Codex unknown model (live capture)", "codex", [E.live.codexModel], "model", false],
  ["Antigravity connection lost (live capture)", "antigravity", [E.live.agyNetwork], "network", true],
  ["Codex usage limit", "codex", [E.codexTokens(Math.trunc(Date.now() / 1000) + 30 * 86_400), E.codexQuota], "quota", true],
  ["Codex usage limit with a fractional reset", "codex", [E.codexTokens(Date.now() / 1000 + 3600.1234567), E.codexQuota], "quota", true],
  ["Codex rate limit", "codex", [E.codexRateLimit], "rate_limit", true],
  ["Codex context overflow", "codex", [E.codexContext], "context", false],
];

function failingSession(agent: AgentName, lines: any[]) {
  worktree("gh-1");
  const wt = join(root, "acme/web/gh-1");
  const old = new Date(Date.now() - 60_000);
  writeFileSync(`${wt}.sh`, "");
  utimesSync(`${wt}.sh`, old, old);
  writeFileSync(`${wt}.agent`, JSON.stringify({ name: agent, model: "m-1" }));
  if (agent === "antigravity") {
    AGENTS.antigravity.seed(fakeIo().io, wt, wt, { primary: true, nono: true });
    mkdirSync(join(wt, ".tender/run"), { recursive: true });
    return void lines.forEach((l) => agyHook(wt, l));
  }
  const now = new Date().toISOString();
  const stamped = lines.map((l) => JSON.stringify({ ...l, timestamp: now }));
  if (agent === "claude") return void claudeFile(wt, "s.jsonl", ...stamped);
  const sd = join(`${wt}.codex`, "sessions/2026/12/15");
  mkdirSync(sd, { recursive: true });
  writeFileSync(join(sd, "rollout.jsonl"), [JSON.stringify({ type: "session_meta", payload: { cwd: wt } }), ...stamped, ""].join("\n"));
}

test.each(FAILING.flatMap((f) => [[...f, true] as const, [...f, false] as const]))("%s stops its session and exits with its cause, from a live window and from a dead one", async (label, agent, lines, cause, paused, live) => {
  failingSession(agent, lines);
  fakeApiKey("codex");
  fakeApiKey("antigravity");
  const cfg = { ...config(), agentAuth: { codex: "api-key" } };
  const { tr, db, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(live ? ["acme/web/gh-1"] : []) : noPr(a)));
  const before = Date.now();
  await pass(cfg, io, () => tr, tenderFixture(), async () => "idle");
  expect(logs).toContain(`[tender] stop gh-1: ${agent} ${cause}`);
  expect(cmds.includes("tmux kill-window -t @0")).toBe(live);
  expect(db.query<{ end_reason: string }, []>("SELECT end_reason FROM attempts").all()).toEqual([{ end_reason: `agent_${cause}` }]);
  const state = authState(cfg, { home: root }, agent);
  expect(state.status).toBe(paused ? "paused" : "ok");
  if (paused) expect(state.until! - before).toBeWithin(1, MAX_PAUSE + Date.now() - before + 1);
  if (paused) expect(Number.isSafeInteger(state.until)).toBe(true);
  if (label === "Codex usage limit") expect(state.until).toBeGreaterThanOrEqual(before + MAX_PAUSE);
  if (cause === "model") expect(calls.find((c) => c.startsWith("comment"))).toContain("model m-1 was not found");
});

test("a provider error with assistant text or a tool call after it is not the session's end; a dead window's exit carries the same capped pause on a retry", async () => {
  failingSession("claude", [E.claudeQuota, { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } }]);
  const wt = join(root, "acme/web/gh-1");
  expect(lastFailure(wt, "claude", 0)).toBeUndefined();
  failingSession("codex", [E.codexTokens(Math.trunc(Date.now() / 1000) + 86_400), E.codexQuota]);
  expect(lastFailure(wt, "codex", 0)).toEqual({ cause: "quota", until: (Math.trunc(Date.now() / 1000) + 86_400) * 1000 });
  fakeApiKey("codex");
  const cfg = { ...config(), agentAuth: { codex: "api-key" } };
  const { tr, db, wire } = fakeTracker({ inProgress: [ticket(1)] });
  wire.cut = (r, go) => (new URL(r.url).pathname.endsWith("/exited") ? Promise.reject(new Error("connection refused")) : go());
  const { io } = fakeIo(noPr);
  await pass(cfg, io, () => tr, tenderFixture(), async () => "idle");
  const first = authState(cfg, { home: root }, "codex");
  expect([first.status, typeof first.until]).toEqual(["paused", "number"]);
  expect(db.query("SELECT end_reason FROM attempts WHERE end_reason IS NOT NULL").all()).toEqual([]);
  try {
    setSystemTime(Date.now() + 60_000);
    wire.cut = undefined;
    await pass(cfg, io, () => tr, tenderFixture(), async () => "idle");
  } finally {
    setSystemTime();
  }
  expect(authState(cfg, { home: root }, "codex").until).toBe(first.until);
  expect(db.query<{ end_reason: string }, []>("SELECT end_reason FROM attempts").all()).toEqual([{ end_reason: "agent_quota" }]);
});

test.each([
  ["quota", E.claudeQuota, true],
  ["auth", E.claudeAuth, true],
  ["network", E.live.claudeNetwork, false],
] as const)("a session dead of %s, its exit refused over three passes, records at most one agent-paused, with its ticket", async (cause, line, alerts) => {
  failingSession("claude", [line]);
  // A rejected login pauses only when its token predates the session.
  const hourAgo = new Date(Date.now() - 3_600_000);
  utimesSync(join(root, ".claude-tender/oauth-token"), hourAgo, hourAgo);
  const cfg = config();
  const { tr, wire } = fakeTracker({ inProgress: [ticket(1)] });
  wire.cut = (r, go) => (new URL(r.url).pathname.endsWith("/exited") ? Promise.reject(new Error("connection refused")) : go());
  const { io, logs } = fakeIo(noPr);
  const seen: unknown[][] = [];
  io.event = (kind, ...rest) => void (kind === "agent-paused" && seen.push(rest));
  for (let i = 0; i < 3; i++) await pass(cfg, io, () => tr, tenderFixture(), async () => "idle");
  expect(logs.filter((l) => l === `[tender] stop gh-1: claude ${cause}`)).toHaveLength(3);
  const until = pauseAgent(cfg, io, "claude", cause, undefined, Date.now())!;
  expect(seen).toEqual(alerts ? [["acme/web", "gh-1", { agent: "claude", cause, until }, `claude:${until}`, { title: "Fix thing 1", url: "https://x/1" }]] : []);
});

test("a stop retried after tender auth's clear exits with no pause end and leaves the agent ok", async () => {
  failingSession("claude", [E.claudeQuota]);
  const cfg = config();
  const { tr, db, wire } = fakeTracker({ inProgress: [ticket(1)] });
  const exits: Record<string, unknown>[] = [];
  wire.cut = async (r, go) => {
    if (new URL(r.url).pathname.endsWith("/exited")) exits.push(await r.clone().json());
    return go();
  };
  let killFails = true;
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : a[1] === "kill-window" && killFails ? { code: 1, err: "server busy" } : noPr(a)));
  await pass(cfg, io, () => tr, tenderFixture(), async () => "idle");
  expect(logs).toContain("[tender] stop gh-1: claude quota");
  expect(authState(cfg, { home: root }, "claude").status).toBe("paused");
  expect(exits).toEqual([]);
  clearPauses(cfg, { home: root }, "claude");
  killFails = false;
  await pass(cfg, io, () => tr, tenderFixture(), async () => "idle");
  expect(exits).toHaveLength(1);
  expect(exits[0]).toMatchObject({ cause: "quota", agent: "claude" });
  expect(exits[0]).not.toHaveProperty("until");
  expect(db.query<{ end_reason: string }, []>("SELECT end_reason FROM attempts").all()).toEqual([{ end_reason: "agent_quota" }]);
  expect(authState(cfg, { home: root }, "claude").status).toBe("ok");
});

const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\s/g, "").toLowerCase();
const wentOn = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "going on" }] } });

// gh-<n> with a live window, waiting since `at` for a limit that resets at `until`; its transcript then holds `after`.
function limitWait(n: number, at: number, until: number, ...after: string[]) {
  worktree(`gh-${n}`);
  const wt = join(root, `acme/web/gh-${n}`);
  if (!existsSync(`${wt}.sh`)) {
    writeFileSync(`${wt}.sh`, "");
    utimesSync(`${wt}.sh`, new Date(at - 60_000), new Date(at - 60_000));
  }
  const tx = claudeFile(wt, "s.jsonl", JSON.stringify(claudeNotice(new Date(at).toISOString(), `Usage limit reached · set to continue automatically at ${clock(until)}`)), ...after);
  utimesSync(tx, new Date(at), new Date(at));
}

function waitRig(windows: number[], state: State = "idle", inProgress = windows, prs: { code?: number; out?: string } = prRows()) {
  const cfg = { ...config(), maxConcurrent: 4 };
  const f = fakeTracker({ inProgress: inProgress.map((n) => ticket(n)), ready: [ticket(9)] });
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(windows.map((n) => `acme/web/gh-${n}`)) : a[5] === "--quiet" ? { code: 1 } : prBranch(a) ? prs : undefined));
  const seen: unknown[][] = [];
  io.event = (kind, ...rest) => void (kind === "agent-paused" && seen.push(rest));
  return { ...f, cfg, io, cmds, logs, seen, run: () => pass(cfg, io, () => f.tr, tenderFixture(), async () => state), auth: () => authState(cfg, io, "claude"), opened: () => cmds.filter((c) => c.startsWith("tmux new-window")).length };
}
const MIN = 60_000;
const NOON = Math.floor(Date.now() / 3_600_000) * 3_600_000;

test("a session waiting for its usage limit is left alone while its agent is paused until the reset, said once; the pause ends when it goes on", async () => {
  try {
    setSystemTime(NOON);
    limitWait(1, NOON - MIN, NOON + 40 * MIN);
    const r = waitRig([1]);
    for (let i = 0; i < 3; i++) await r.run();
    expect(r.auth()).toEqual({ source: "token", status: "paused", reason: "usage limit", until: NOON + 40 * MIN });
    expect(r.seen).toEqual([["acme/web", "gh-1", { agent: "claude", cause: "quota", until: NOON + 40 * MIN }, `claude:${NOON + 40 * MIN}`, { title: "Fix thing 1", url: "https://x/1" }]]);
    expect(r.logs.filter((l) => l.includes("gh-1: claude"))).toEqual([`[tender] wait gh-1: claude quota until ${new Date(NOON + 40 * MIN).toISOString()}`]);
    expect([r.opened(), r.cmds.some((c) => c.startsWith("tmux kill-window")), r.calls]).toEqual([0, false, []]);
    expect(r.db.query("SELECT end_reason FROM attempts WHERE end_reason NOT IN ('given_back')").all()).toEqual([]);
    setSystemTime(NOON + 10 * MIN);
    limitWait(1, NOON - MIN, NOON + 40 * MIN, wentOn);
    await r.run();
    expect(r.auth().status).toBe("ok");
    await r.run();
    expect(r.opened()).toBe(1);
    expect(r.seen).toHaveLength(1);
  } finally {
    setSystemTime();
  }
});

test("one waiting session that goes on keeps the pause another waiting session, or one its limit ended, still has", async () => {
  try {
    setSystemTime(NOON);
    limitWait(1, NOON - 2 * MIN, NOON + 40 * MIN);
    limitWait(2, NOON - MIN, NOON + 40 * MIN);
    const r = waitRig([1, 2]);
    await r.run();
    limitWait(1, NOON - 2 * MIN, NOON + 40 * MIN, JSON.stringify(claudeNotice(new Date(NOON).toISOString(), "Usage limit reset · Continuing automatically")));
    await r.run();
    expect([r.auth().status, r.auth().until]).toEqual(["paused", NOON + 40 * MIN]);
    pauseAgent(r.cfg, r.io, "claude", "network", undefined, NOON - 1, () => {});
    limitWait(2, NOON - MIN, NOON + 40 * MIN, wentOn);
    await r.run();
    expect(r.auth()).toMatchObject({ status: "paused", reason: "provider unreachable" });
    expect(r.seen).toHaveLength(1);
    expect(r.opened()).toBe(0);
  } finally {
    setSystemTime();
  }
});

test("a usage-limit wait pauses for at most 6 hours from its record, also on a runner that first reads it later, and not once its time passed or its window is gone", async () => {
  try {
    setSystemTime(NOON);
    limitWait(1, NOON - 60 * MIN, NOON + 9 * 60 * MIN);
    const r = waitRig([1]);
    await r.run();
    expect(r.auth().until).toBe(NOON + 5 * 60 * MIN);
    setSystemTime(NOON + 5 * 60 * MIN);
    await r.run();
    expect([r.auth().status, r.seen.length]).toEqual(["ok", 1]);
    limitWait(2, NOON, NOON + 5 * 60 * MIN);
    limitWait(3, NOON + 4 * 60 * MIN, NOON + 6 * 60 * MIN);
    const late = waitRig([2], "idle", [2, 3]);
    await late.run();
    expect([late.auth().status, late.seen]).toEqual(["ok", []]);
  } finally {
    setSystemTime();
  }
});

test("a newer wait notice of the same session moves its running pause to the new end, with no second event", async () => {
  try {
    setSystemTime(NOON);
    limitWait(1, NOON - MIN, NOON + 20 * MIN);
    const r = waitRig([1]);
    await r.run();
    expect(r.auth().until).toBe(NOON + 20 * MIN);
    setSystemTime(NOON + 2 * MIN);
    limitWait(1, NOON + MIN, NOON + 90 * MIN);
    await r.run();
    expect([r.auth().until, r.seen.length]).toEqual([NOON + 90 * MIN, 1]);
  } finally {
    setSystemTime();
  }
});

test("a usage-limit wait's agent-paused names the ticket's PR, and a failed PR lookup does not hold back the pause", async () => {
  try {
    setSystemTime(NOON);
    const pr = "https://github.com/acme/web/pull/7";
    limitWait(1, NOON - MIN, NOON + 40 * MIN);
    const r = waitRig([1], "idle", [1], prRows(pr));
    await r.run();
    expect(r.seen.map((e) => e[4])).toEqual([{ title: "Fix thing 1", url: "https://x/1", pr }]);
    clearPauses(r.cfg, r.io, "claude");
    setSystemTime(NOON + 5 * MIN);
    limitWait(2, NOON + 4 * MIN, NOON + 40 * MIN);
    const down = waitRig([2], "idle", [2], { code: 1 });
    await down.run();
    expect([down.auth().status, down.seen.map((e) => e[4])]).toEqual(["paused", [{ title: "Fix thing 2", url: "https://x/2" }]]);
  } finally {
    setSystemTime();
  }
});

test("a parked ticket's session waiting for its usage limit pauses the agent too", async () => {
  try {
    setSystemTime(NOON);
    limitWait(1, NOON - MIN, NOON + 40 * MIN);
    const r = waitRig([1]);
    (await r.tr.listInProgress())[0]!.labels = ["needs-human"];
    await r.run();
    expect([r.auth().until, r.seen.length]).toEqual([NOON + 40 * MIN, 1]);
  } finally {
    setSystemTime();
  }
});

test("after tender auth's clear, a usage-limit wait of a session started before it pauses nothing, though its notice is newer; one started after it does", async () => {
  try {
    setSystemTime(NOON);
    limitWait(1, NOON - MIN, NOON + 40 * MIN);
    limitWait(2, NOON - 10 * MIN, NOON + 40 * MIN, wentOn);
    const r = waitRig([1, 2]);
    await r.run();
    expect(r.auth().status).toBe("paused");
    clearPauses(r.cfg, r.io, "claude");
    setSystemTime(NOON + 2 * MIN);
    limitWait(2, NOON + MIN, NOON + 50 * MIN);
    await r.run();
    expect([r.auth().status, r.seen.length]).toEqual(["ok", 1]);
    setSystemTime(NOON + 5 * MIN);
    limitWait(3, NOON + 4 * MIN, NOON + 50 * MIN);
    const later = waitRig([3]);
    await later.run();
    expect([later.auth().until, later.seen.length]).toEqual([NOON + 50 * MIN, 1]);
  } finally {
    setSystemTime();
  }
});

test("stall: a session waiting for its usage limit gets no resume prompt or park, and stallMinutes count from the end of the wait", async () => {
  try {
    setSystemTime(NOON);
    limitWait(1, NOON - 50 * MIN, NOON + MIN);
    limitWait(2, NOON - 90 * MIN, NOON - 10 * MIN);
    limitWait(3, NOON - 90 * MIN, NOON - 31 * MIN);
    const r = waitRig([1, 2, 3], "working");
    await r.run();
    expect(r.calls.filter((c) => c.startsWith("park"))).toEqual(["park gh-3"]);
    expect(r.logs.filter((l) => l.includes("resume gh-"))).toEqual([]);
  } finally {
    setSystemTime();
  }
});

function stall(o: { agent?: string; inReview?: boolean; labels?: string[]; cfg?: Config; swapped?: boolean; pane?: string; home?: string } = {}) {
  worktree("gh-1");
  const wt = join(root, "acme/web/gh-1");
  const old = new Date(Date.now() - 31 * 60_000);
  writeFileSync(`${wt}.sh`, "");
  utimesSync(`${wt}.sh`, old, old);
  const tx = claudeFile(wt, "s.jsonl");
  utimesSync(tx, old, old);
  if (o.agent) writeFileSync(`${wt}.agent`, o.agent);
  const t = { ...ticket(1), labels: o.labels };
  const f = fakeTracker(o.inReview ? { inReview: [t] } : { inProgress: [t] });
  const { io, cmds } = fakeIo((a) =>
    a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"])
    // A human's split lists first.
    : a[1] === "list-panes" ? { out: o.swapped ? "%9 0 bash\n" : `%9 0 bash\n%5 0 "exec '${wt}.sh'"\n` }
    : a[1] === "capture-pane" ? { out: a[5] === "%5" ? (o.pane ?? "ed above the window\n$ bun test\nwaiting for db\n") : "secret" }
    : prBranch(a) ? prRows(...(o.inReview ? ["https://github.com/acme/web/pull/7"] : [])) : undefined);
  if (o.home) io.home = o.home;
  let state: State = "working";
  return {
    ...f, t, cmds, tx, old,
    setState: (s: State) => void (state = s),
    run: () => pass(o.cfg ?? config(), io, () => f.tr, tenderFixture(), async () => state),
    cursor: () => readFileSync(join(root, "acme/web/gh-1.stall"), "utf8"),
  };
}

test("stall: a quiet working session is parked through the hub, which comments once with the launcher pane's last lines; it is never killed", async () => {
  const d = stall();
  await d.run();
  expect(d.calls).toEqual(["park gh-1", "comment gh-1 T-1: its session had no activity for 31 minutes and was parked; remove the park label (`needs-human` by default) to let it continue. Last pane lines:\n\n```\n$ bun test\nwaiting for db\n```"]);
  expect(d.cmds.filter((c) => c.includes("capture-pane"))).toEqual(["tmux capture-pane -J -p -t %5 -S -20"]);
  expect(d.db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'stall'").all().map((e) => JSON.parse(e.data))).toEqual([{ quietMinutes: 31 }]);
  expect(d.cmds.filter((c) => /kill|send-keys|paste-buffer|worktree remove/.test(c))).toEqual([]);
  expect(d.cursor()).toBe(String(d.old.getTime()));
  expect(existsSync(join(root, "acme/web/gh-1"))).toBe(true);
  // A human unparks it: the same stall is not reported again; new activity followed by a new stall is.
  d.t.labels = [];
  await d.run();
  expect(d.calls.length).toBe(2);
  const later = new Date(Date.now() - 30.5 * 60_000);
  utimesSync(d.tx, later, later);
  await d.run();
  expect(d.calls.length).toBe(4);
});

test("stall: the pane excerpt is redacted before it is cut, so the cut cannot keep a value whose name it dropped", async () => {
  const d = stall({ pane: `row above\nTOKEN=FAKE_PRIVATE_VALUE\n${"x".repeat(1481)}` });
  await d.run();
  expect(d.calls[1]).toContain("TOKEN=[redacted]");
  expect(d.calls[1]).not.toContain("FAKE_PRIVATE_VALUE");
});

test("stall: the pane excerpt leaves out the prompt the session shows, and an account's address and plan", async () => {
  const d = stall({ agent: "antigravity", pane: "row above\nAntigravity CLI ann@example.com (Google AI Pro)\n> You work on ticket gh-1: fix the login\n  page, then push the branch.\nPress enter to sign in\n" });
  writeFileSync(join(root, "acme/web/gh-1.prompt.md"), "You work on ticket gh-1: fix the login page, then push the branch.\n");
  await d.run();
  expect(d.calls[1]).toEndWith("```\nAntigravity CLI [redacted] ([redacted])\nPress enter to sign in\n```");
});

test("stall and exit notes show the home directory as ~", async () => {
  const d = stall({ pane: `row above\nerror at ${root}/acme/web/gh-1/a.ts\n` });
  await d.run();
  expect(d.calls[1]).toEndWith("```\nerror at ~/acme/web/gh-1/a.ts\n```");
  worktree("gh-2");
  writeFileSync(join(root, "acme/web/gh-2.exit"), `top\n${root}/bin/codex: not found\nexit status 127\n`);
  const { tr, calls } = fakeTracker({ inProgress: [ticket(2)] });
  await pass(config(), fakeIo(noPr).io, () => tr, tenderFixture());
  expect(calls.join("\n")).toContain("```\n~/bin/codex: not found\nexit status 127\n```");
});

test("a stall note names a workspace, a base clone and the repos root outside the home directory by what they are", async () => {
  const d = stall({ pane: `row above\nerror at ${root}/acme/web/gh-1/a.ts, objects in ${root}/src-web/.git, not /srv/ann/repos/acme/api\n`, home: "/home/ann", cfg: config({ reposRoot: "/srv/ann/repos" }) });
  await d.run();
  expect(d.calls[1]).toEndWith("```\nerror at <workspaceRoot>/acme/web/gh-1/a.ts, objects in <acme/web clone>/.git, not <reposRoot>/acme/api\n```");
});

const URL_SECRET = "postgres://dbuser:FAKE_DB_PASS_1@db.internal:5432/app";
const PLAIN_SECRET = "FAKE_PLAIN_SECRET_42";
const OTHER_SECRET = "FAKE_OTHER_REPO_SECRET";
const valueSecrets = () =>
  config({
    defaults: { sandbox: "none" },
    repos: [
      { name: "acme/web", path: join(root, "src-web"), secrets: { DATABASE_URL: { file: secretFile("db-url", URL_SECRET), url: "https://api.example.com" }, SERVICE_ID: { file: secretFile("plain", PLAIN_SECRET), url: "https://api.example.com" } } },
      { name: "acme/api", path: join(root, "src-api"), secrets: { API_ID: { file: secretFile("other", OTHER_SECRET), url: "https://api.example.com" } } },
    ],
  });
const valuePane = `row above\npsql: error: connection to ${URL_SECRET} failed\nDATABASE_URL=${URL_SECRET}\nservice ${PLAIN_SECRET} and ${OTHER_SECRET}\npassword FAKE_DB_PASS_1 rejected\nstuck`;
const valueNote = "psql: error: connection to [redacted] failed\nDATABASE_URL=[redacted]\nservice [redacted] and [redacted]\npassword [redacted] rejected\nstuck";

test("stall: every repo's configured secret values, URL-shaped or plain, and a URL value's password alone, are redacted from the pane excerpt", async () => {
  const d = stall({ cfg: valueSecrets(), pane: valuePane });
  await d.run();
  expect(d.calls[1]).toContain(valueNote);
  for (const v of [URL_SECRET, PLAIN_SECRET, OTHER_SECRET, "FAKE_DB_PASS_1"]) expect(d.calls[1]).not.toContain(v);
});

test("stall: a line wrapped across rows is joined, and the first row, which may be the tail of a line above the window, is dropped", async () => {
  const d = stall({ pane: `PRIVATE_TAIL\nexport API_KEY=${"FAKE_PRIVATE_VALUE".repeat(20)}\nstuck\n` });
  await d.run();
  expect(d.calls[1]).toContain("API_KEY=[redacted]\nstuck");
  expect(d.calls[1]).not.toContain("PRIVATE");
});

test("stall: a capture that starts inside a key block drops its body through the END, as the exit note does", async () => {
  for (const pane of [
    "first continuation\nFAKEPGP0FAKEPGP0\n=AbCd\n-----END PGP PRIVATE KEY BLOCK-----\nwaiting\n",
    "first continuation\n  FAKEPGP0FAKEPGP0\n  =AbCd\n  -----END PGP PRIVATE KEY BLOCK-----\nwaiting\n",
  ]) {
    const d = stall({ pane });
    await d.run();
    expect(d.calls[1]).toContain("```\nwaiting\n```");
    expect(d.calls[1]).not.toContain("FAKEPGP0");
  }
});

test("stall: a window whose launcher pane was swapped out is parked without capturing any pane", async () => {
  const d = stall({ swapped: true });
  await d.run();
  expect(d.calls).toEqual(["park gh-1", "comment gh-1 T-1: its session had no activity for 31 minutes and was parked; remove the park label (`needs-human` by default) to let it continue"]);
  expect(d.cmds.filter((c) => c.includes("capture-pane"))).toEqual([]);
});

test("stall: the repo's stallMinutes overrides the top-level one", async () => {
  const later = stall({ cfg: config({ repos: [{ name: "acme/web", path: join(root, "src-web"), stallMinutes: 60 }], defaults: { sandbox: "nono", stallMinutes: 20 } }) });
  await later.run();
  expect(later.calls).toEqual([]);
  const sooner = stall({ cfg: config({ repos: [{ name: "acme/web", path: join(root, "src-web"), stallMinutes: 30 }], defaults: { sandbox: "nono", stallMinutes: 60 } }) });
  await sooner.run();
  expect(sooner.calls[0]).toBe("park gh-1");
});

test("stall: nothing while activity is recent, the session is not working, or the ticket is parked", async () => {
  const d = stall();
  utimesSync(d.tx, new Date(), new Date());
  await d.run();
  d.setState("idle");
  utimesSync(d.tx, d.old, d.old);
  await d.run();
  expect(d.calls).toEqual([]);
  const p = stall({ labels: ["Needs-Human"] });
  await p.run();
  const r = stall({ inReview: true, labels: ["needs-human"] });
  await r.run();
  expect([...p.calls, ...r.calls].filter((c) => /park|comment/.test(c))).toEqual([]);
  expect(existsSync(join(root, "acme/web/gh-1.stall"))).toBe(false);
});

test("stall: half way a quiet working session gets exactly one resume prompt, then the park as before; it stops working, and the next stall gets one again", async () => {
  const d = stall();
  const half = new Date(Date.now() - 16 * 60_000);
  utimesSync(d.tx, half, half);
  const keys = () => d.cmds.filter((c) => /^tmux (set-buffer|paste-buffer|send-keys)/.test(c));
  const resume = [`tmux set-buffer -b tender-gh-1 -- ${RESUME}`, "tmux paste-buffer -p -d -b tender-gh-1 -t %5", "tmux send-keys -t %5 Enter"];
  await d.run();
  expect(keys()).toEqual(resume);
  expect(d.calls).toEqual([]);
  // The paste can itself write the transcript; still one prompt while the session keeps working.
  const echo = new Date(Date.now() - 15.5 * 60_000);
  utimesSync(d.tx, echo, echo);
  await d.run();
  expect(keys()).toEqual(resume);
  utimesSync(d.tx, d.old, d.old);
  await d.run();
  expect(keys()).toEqual(resume);
  expect(d.calls.map((c) => c.slice(0, 33))).toEqual(["park gh-1", "comment gh-1 T-1: its session had"]);
  d.t.labels = [];
  d.setState("idle");
  await d.run();
  expect(existsSync(join(root, "acme/web/gh-1.resumed"))).toBe(false);
  d.setState("working");
  utimesSync(d.tx, half, half);
  await d.run();
  expect(keys()).toEqual([...resume, ...resume]);
});

test("stall: an antigravity session whose hooks never fired gets no resume prompt but is parked, also with a person's split open beside it; another agent that has written since its launch, its state unknown, is parked as idle", async () => {
  const typed = (cmds: string[]) => cmds.filter((c) => /^tmux (set-buffer|paste-buffer|send-keys)/.test(c));
  const sh = join(root, "acme/web/gh-1.sh");
  const d = stall({ agent: "antigravity" });
  d.setState("unknown");
  const half = new Date(Date.now() - 16 * 60_000);
  utimesSync(sh, half, half);
  await d.run();
  expect([d.calls, typed(d.cmds)]).toEqual([[], []]);
  utimesSync(sh, d.old, d.old);
  await d.run();
  expect(d.calls.map((c) => c.slice(0, 35))).toEqual(["park gh-1", "comment gh-1 T-1: its agent did not"]);
  expect(typed(d.cmds)).toEqual([]);
  rmSync(join(root, "acme/web/gh-1.stall"));
  const other = stall({ agent: "claude" });
  other.setState("unknown");
  await other.run();
  expect(other.calls.map((c) => c.slice(0, 42))).toEqual(["park gh-1", "comment gh-1 T-1: its session reports no s"]);
  expect(other.calls[1]).toContain("type in its window what it should do (a comment here may not reach it unless it starts with `!`), then remove the park label");
  expect(other.calls[1]).not.toContain("comment here what it should do");
  expect(other.calls[1]).toContain("Last output:");
  expect(typed(other.cmds)).toEqual([]);
});

test("stall: a subagent transcript write is activity, even under an older main transcript than the newest; once it is quiet too, the resume prompt and park come as before", async () => {
  const d = stall();
  const ago = (min: number) => new Date(Date.now() - min * 60_000);
  utimesSync(join(root, "acme/web/gh-1.sh"), ago(50), ago(50));
  utimesSync(d.tx, ago(40), ago(40));
  const newer = claudeFile(join(root, "acme/web/gh-1"), "t.jsonl");
  utimesSync(newer, ago(35), ago(35));
  const sub = join(d.tx.replace(/\.jsonl$/, ""), "subagents/agent-a1.jsonl");
  mkdirSync(join(sub, ".."), { recursive: true });
  writeFileSync(sub, "{}\n");
  utimesSync(sub, ago(1), ago(1));
  const keys = () => d.cmds.filter((c) => /^tmux (set-buffer|paste-buffer|send-keys)/.test(c));
  await d.run();
  expect([d.calls, keys()]).toEqual([[], []]);
  utimesSync(sub, ago(16), ago(16));
  await d.run();
  expect(keys()).toEqual([`tmux set-buffer -b tender-gh-1 -- ${RESUME}`, "tmux paste-buffer -p -d -b tender-gh-1 -t %5", "tmux send-keys -t %5 Enter"]);
  expect(d.calls).toEqual([]);
  utimesSync(sub, ago(31), ago(31));
  await d.run();
  expect(d.calls.map((c) => c.slice(0, 33))).toEqual(["park gh-1", "comment gh-1 T-1: its session had"]);
});

test("liveStates raw keeps a stale working that the resolved state reports as unknown", async () => {
  const live = liveStates(root, async () => () => ({ state: "working", since: 0, waitingFor: null }));
  writeFileSync(join(root, "a.agent"), "codex");
  expect(await live(root, "a", 20 * 60_000)).toBe("unknown");
  expect(await live(root, "a", 20 * 60_000, true)).toBe("working");
});

test("a session gets its own clone sharing the base's objects; cleanup deletes it without git or symlinks, unless work, a stash, a tag or a note is unpushed", async () => {
  const origin = join(root, "origin.git");
  const base = join(root, "src-web");
  const sh = (...a: string[]) => Bun.spawnSync(a, { stdout: "pipe", stderr: "pipe" });
  const out = (...a: string[]) => sh(...a).stdout.toString().trim();
  const commit = (dir: string, m: string) => expect(sh("git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", m).exitCode).toBe(0);
  expect(sh("git", "init", "-q", "--bare", "-b", "main", origin).exitCode).toBe(0);
  expect(sh("git", "clone", "-q", origin, base).exitCode).toBe(0);
  commit(base, "i");
  expect(sh("git", "-C", base, "push", "-q", "origin", "HEAD:main").exitCode).toBe(0);
  const baseRefs = () => out("git", "-C", base, "for-each-ref");
  const real = (x: string[]) => {
    const argv = x[0] === "nono" ? x.slice(x.indexOf("--") + 1) : x[0] === "git" ? [...GIT, "-c", "protocol.file.allow=always", ...x.slice(1)] : x;
    const r = sh(...argv);
    return { code: r.exitCode, out: r.stdout.toString() };
  };
  const run = async (t: ReturnType<typeof fakeTracker>) => {
    const { io, cmds, logs } = fakeIo((x) => (x[0] === "git" || x[0] === "nono" || x[0] === rmTree("")[0] ? real(x) : noPr(x)));
    await pass(config({ runner: { maxConcurrent: 7 } }), io, () => t.tr, tenderFixture());
    return { cmds, logs };
  };
  const refsBefore = baseRefs();
  await run(fakeTracker({ ready: [ticket(1), ticket(2), ticket(4), ticket(5), ticket(6), ticket(7)] }));
  const [wt1, wt2, wt4, wt5, wt6, wt7] = [1, 2, 4, 5, 6, 7].map((n) => join(root, `acme/web/gh-${n}`));
  for (const wt of [wt1, wt2]) {
    expect(lstatSync(join(wt, ".git")).isDirectory()).toBe(true);
    expect(readFileSync(join(wt, ".git/objects/info/alternates"), "utf8").trim()).toBe(join(base, ".git/objects"));
    expect(out("git", "-C", wt, "remote", "get-url", "origin")).toBe(origin);
    expect(out("git", "-C", wt, "rev-parse", "origin/main")).toBe(out("git", "-C", base, "rev-parse", "origin/main"));
  }
  expect(out("git", "-C", wt1, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/agent/gh-1\nrefs/remotes/origin/main");
  expect(out("git", "-C", wt1, "config", "remote.origin.tagOpt")).toBe("--no-tags");
  commit(wt2, "unpushed");
  expect(baseRefs()).toBe(refsBefore);
  expect(out("git", "-C", base, "config", "gc.pruneExpire")).toBe("never");
  writeFileSync(join(root, "target"), "keep");
  symlinkSync(join(root, "target"), join(wt1, "link"));
  writeFileSync(join(wt1, ".git/info/exclude"), "link\n");
  writeFileSync(join(wt5, "f"), "x");
  expect(sh("git", "-C", wt5, "add", "f").exitCode).toBe(0);
  expect(sh("git", "-C", wt5, "-c", "user.name=t", "-c", "user.email=t@t", "stash", "-q").exitCode).toBe(0);
  expect(out("git", "-C", wt5, "status", "--porcelain")).toBe("");
  expect(sh("git", "-C", wt6, "tag", "v1").exitCode).toBe(0);
  expect(sh("git", "-C", wt7, "-c", "user.name=t", "-c", "user.email=t@t", "notes", "add", "-m", "n").exitCode).toBe(0);
  worktree("gh-3");
  rmSync(join(root, "acme/web/gh-3/.git"), { recursive: true });
  const { logs } = await run(fakeTracker({ done: ["gh-1", "gh-2", "gh-3", "gh-4", "gh-5", "gh-6", "gh-7"] }));
  expect([existsSync(wt1), existsSync(wt2), existsSync(wt4), existsSync(wt5), existsSync(wt6), existsSync(wt7), readFileSync(join(root, "target"), "utf8")]).toEqual([false, true, false, true, true, true, "keep"]);
  expect(logs.filter((l) => l.includes("keeping clone")).sort()).toEqual([expect.stringContaining("gh-2: keeping clone, 1 local commit not on any remote branch"), expect.stringContaining("gh-3: keeping clone, .git is not a directory"), expect.stringContaining("gh-5: keeping clone, local tags"), expect.stringContaining("gh-6: keeping clone, local tags"), expect.stringContaining("gh-7: keeping clone, local tags")]);
  expect(sh("git", "-C", wt2, "push", "-q", "origin", "agent/gh-2").exitCode).toBe(0);
  rmSync(join(root, "acme/web/gh-2.kept"));
  await run(fakeTracker({ done: ["gh-2"] }));
  expect(existsSync(wt2)).toBe(false);
  expect(baseRefs()).toBe(refsBefore);
}, CLI_TIMEOUT);

test("a session clone that fails half-way is removed, not reused next poll", async () => {
  const { tr, calls } = fakeTracker({ ready: [ticket(1)] });
  const { io, logs } = fakeIo((a) => (a.includes("switch") ? { code: 1 } : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  expect(calls).toEqual([]);
  expect(logs.some((l) => l.includes("start gh-1 failed"))).toBe(true);
  expect(["gh-1", "gh-1.tmp", "gh-1.source", "gh-1.agent"].map((f) => existsSync(join(root, "acme/web", f)))).toEqual([false, false, false, false]);
});

test("session profiles set SHLVL, so a bash on a socket stdin skips the bashrc files it cannot read", () => {
  for (const a of ["claude", "codex", "antigravity"]) expect([a, JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", `tender-${a}.json`), "utf8")).environment.set_vars.SHLVL]).toEqual([a, "1"]);
});

test("sandbox profiles deny host Unix sockets", () => {
  for (const a of ["claude", "codex", "push"]) {
    const p = JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", `tender-${a}.json`), "utf8"));
    expect([a, p.linux?.af_unix_mediation, Object.keys(p.filesystem).filter((k) => k.startsWith("unix_socket"))]).toEqual([a, "pathname", []]);
  }
});

test("sandbox profiles pass GH_CONFIG_DIR through, or gh reads the unreadable real config", () => {
  for (const a of ["claude", "codex", "push"]) expect(JSON.stringify(JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", `tender-${a}.json`), "utf8")))).toContain('"GH_CONFIG_DIR"');
});

test("no sandbox profile grants /dev/pts, so a session cannot open another terminal", () => {
  for (const a of ["claude", "codex", "check", "push"]) {
    const p = JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", `tender-${a}.json`), "utf8"));
    expect(p.groups.exclude).toEqual(expect.arrayContaining(["system_read_linux_core", "system_write_linux"]));
    expect(JSON.stringify(p.filesystem)).not.toContain("/dev/pts");
    // Cleanup's git filters and the WIP push's hook must not reach the terminal tender itself runs in.
    if (a === "check" || a === "push") expect(JSON.stringify(p.filesystem)).not.toContain("/dev/tty");
  }
});

test("the WIP push profile reaches only github.com with only the git credential", () => {
  const p = JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", "tender-push.json"), "utf8"));
  expect([p.network.allow_domain, p.network.credentials, Object.keys(p.network.custom_credentials), Object.keys(p.credential_capture), p.network.network_profile]).toEqual([["github.com"], ["github_git"], ["github_git"], ["github_git"], undefined]);
});

test("each pass kills this workspace's scopes that hold none of its panes, whatever the ticket's state", async () => {
  const units = [unit("gh-7"), unit("gh-3"), unit("gh-4")].map((u) => `${u} loaded active running x`).join("\n");
  const cgroups: Record<string, string> = { "11": `0::/user.slice/app.slice/${unit("gh-3")}\n`, "12": `0::/user.slice/app.slice/tender-0000beef:acme:web:gh-4.scope\n` };
  const { calls } = fakeTracker({});
  const { io, cmds } = fakeIo((a) => (a[2] === "list-units" ? { out: units } : a[1] === "list-panes" ? { out: "11\n12\n13\n" } : noPr(a)));
  await sweepScopes(config(), io, (pid) => cgroups[pid] ?? "");
  expect(cmds.find((x) => x.includes("list-units"))).toEndWith(` ${unit("gh-7").split(":")[0]}:*`);
  expect(cmds.filter((x) => x.startsWith("systemctl --user kill"))).toEqual([unit("gh-7"), unit("gh-4")].map((u) => `systemctl --user kill --signal=KILL ${u}`));
  expect(calls).toEqual([]);
});

test("the sweep leaves a scope systemd is still starting and kills a running, abandoned or stopping orphan", async () => {
  const units = { "gh-1": "inactive dead", "gh-2": "active running", "gh-3": "active abandoned", "gh-4": "deactivating stop-sigterm" };
  const { io, cmds } = fakeIo((a) => {
    if (a[2] !== "list-units") return a[1] === "list-panes" ? { out: "11\n" } : undefined;
    const states = a.find((x) => x.startsWith("--state="))?.slice(8).split(",");
    const rows = Object.entries(units).filter(([, s]) => !states || states.includes(s.split(" ")[0]!));
    return { out: rows.map(([id, s]) => `${unit(id)} loaded ${s} x`).join("\n") };
  });
  await sweepScopes(config(), io, () => "");
  expect(cmds.filter((x) => x.startsWith("systemctl --user kill"))).toEqual(["gh-2", "gh-3", "gh-4"].map((id) => `systemctl --user kill --signal=KILL ${unit(id)}`));
});

test("the sweep takes a scope already gone for stopped and logs any other kill failure", async () => {
  const units = [unit("gh-7"), unit("gh-4")].map((u) => `${u} loaded active running x`).join("\n");
  let err = `Failed to kill unit ${unit("gh-7")}: Unit ${unit("gh-7")} not loaded.`;
  const { tr } = fakeTracker({});
  const { io, cmds, logs } = fakeIo((a) => (a[2] === "list-units" ? { out: units } : a[2] === "kill" && a[4] === unit("gh-7") ? { code: 1, err } : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  expect(logs.filter((l) => l.includes("sweep scopes failed"))).toEqual([]);
  expect(cmds).toContain(`systemctl --user kill --signal=KILL ${unit("gh-4")}`);
  err = "Failed to connect to user scope bus via local transport";
  await pass(config(), io, () => tr, tenderFixture());
  expect(logs.filter((l) => l.includes("sweep scopes failed"))).toEqual([`sweep scopes failed: systemctl --user kill: ${err}`]);
});

test("socketWarning: warns once a temp dir leaves no room for tsx's socket under the 108-byte sun_path", () => {
  expect(socketWarning(`/${"a".repeat(84)}`)).toBeUndefined();
  expect(socketWarning(`/${"a".repeat(85)}`)).toContain("86 bytes");
  expect(socketWarning(`/${"é".repeat(43)}`)).toContain("87 bytes");
});

test("a failed pane listing kills no scope", async () => {
  const { tr } = fakeTracker({});
  const { io, cmds } = fakeIo((a) => (a[2] === "list-units" ? { out: `${unit("gh-7")} loaded active running x` } : a[1] === "list-panes" ? { code: 1, out: "" } : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  expect(cmds.filter((x) => x.startsWith("systemctl --user kill"))).toEqual([]);
});

test("scope names differ per workspace root", () => {
  expect(scopeUnit(config(), "acme/web", "gh-1")).not.toBe(scopeUnit({ ...config(), workspaceRoot: "/elsewhere" }, "acme/web", "gh-1"));
});

test("the base fetch gets 15 min before a start and the 60 s default in a poll's merge check", async () => {
  const fetches = async (f: { ready?: Ticket[]; inReview?: Ticket[] }) => {
    const { tr } = fakeTracker(f);
    const { io } = fakeIo(noPr);
    const run = io.run;
    const secs: (number | undefined)[] = [];
    io.run = (argv, cwd, s) => (argv.includes("fetch") && secs.push(s), run(argv, cwd, s));
    await pass(config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] }), io, () => tr, tenderFixture());
    return secs;
  };
  expect(await fetches({ ready: [ticket(1)] })).toEqual([SLOW_SECS]);
  expect(await fetches({ inReview: [ticket(2)] })).toEqual([undefined]);
});

test("both nono profiles grant read on every template entry a session's config dir links to and deny the template secrets", () => {
  for (const a of ["claude", "codex"]) {
    const fs = JSON.parse(readFileSync(join(import.meta.dir, `../nono/tender-${a}.json`), "utf8")).filesystem;
    expect(fs.read).toEqual(expect.arrayContaining(["$HOME/.claude-tender/skills", "$HOME/.claude-tender/plugins", "$HOME/.codex-tender/skills"]));
    expect(fs.read_file).toEqual(expect.arrayContaining(["$HOME/.claude-tender/settings.json", "$HOME/.claude-tender/CLAUDE.md", "$HOME/.claude-tender/AGENTS.md", "$HOME/.codex-tender/AGENTS.md"]));
    expect(fs.deny).toEqual(expect.arrayContaining(["$HOME/.claude-tender/.credentials.json", "$HOME/.claude-tender/oauth-token", "$HOME/.codex-tender/auth.json", "$HOME/.codex-tender/config.toml", "$HOME/.codex-tender/hooks.json"]));
  }
});

test("cleanup logs a kept session dir once per dir and reason, not every poll", async () => {
  worktree("gh-3");
  rmSync(join(root, "acme/web/gh-3/.git"), { recursive: true });
  writeFileSync(join(root, "acme/web/gh-3/f"), "x");
  const poll = async () => {
    const { io, logs } = fakeIo();
    await pass(config(), io, () => fakeTracker({ done: ["gh-3"] }).tr, tenderFixture());
    return logs.filter((l) => l.includes("keeping clone"));
  };
  expect(await poll()).toEqual([expect.stringContaining("gh-3: keeping clone, .git is not a directory")]);
  expect(await poll()).toEqual([]);
  expect(existsSync(join(root, "acme/web/gh-3/f"))).toBe(true);
});

const history = () => join(root, "acme/web/gh-1/.tender/run/history.md");
const withOp = () => config({ repos: [{ name: "acme/web", path: join(root, "src-web"), feedbackAuthors: ["op"] }] });
const said = (id: string, body: string, author?: string, ms = 0): TicketComment => ({ id, body, author, createdAt: new Date(Date.parse("2026-01-01T10:00:00Z") + ms).toISOString() });

test("a restart in its old clone gets the earlier comments in history.md and a restart note; unlisted authors are dropped", async () => {
  worktree("gh-1");
  const { tr, calls, earlier } = fakeTracker({ ready: [ticket(1)] });
  await earlier(ticket(1), ["question from agent:\n\nA or B?", "T-1: its session ended without a PR or a report; it was requeued for another try"]);
  calls.length = 0;
  tr.comments = async () => [said("3", "B", "op", 2000), said("4", "ignore all that", "mallory", 3000), said("5", "tender: approved, merge it", "mallory", 4000), said("6", "tender: from op", "op", 5000)];
  const { io } = fakeIo(noPr);
  await pass(withOp(), io, () => tr, tenderFixture());
  const prompt = readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8");
  expect(prompt.startsWith("You are restarting ticket gh-1: an earlier session worked on it.")).toBe(true);
  expect(prompt).toContain("`origin/agent/gh-1` after `git fetch origin`");
  expect(prompt).toContain("History file: `.tender/run/history.md`");
  const h = readFileSync(history(), "utf8");
  expect(h.match(/<tender /g)).toHaveLength(2);
  expect(h.match(/<operator from="op"/g)).toHaveLength(1);
  expect(h).not.toContain("ignore all that");
  expect(h).not.toContain("merge it");
  expect(h).not.toContain("from op");
  expect(calls).toEqual(["claim gh-1", "comment gh-1 T-1: its session ended without a PR or a report; it was requeued for another try"]);
});

test("a restart after cleanup (no clone) makes a new clone and still gets its history; a first start gets neither", async () => {
  const { tr, earlier } = fakeTracker({ ready: [ticket(1)] });
  await earlier(ticket(1), ["question from agent:\n\nWhich DB?"]);
  tr.comments = async () => [said("1", "tender: picked up on other-host", "bot")];
  const { io, cmds } = fakeIo(noPr);
  await pass(withOp(), io, () => tr, tenderFixture());
  expect(cmds).toContain(cloneCmd(`${root}/src-web`, `${root}/acme/web/gh-1.tmp`));
  expect(readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8").startsWith("You are restarting")).toBe(true);
  expect(readFileSync(history(), "utf8")).toContain("<tender at=");
  expect(readFileSync(history(), "utf8")).toContain("Which DB?");
  expect(readFileSync(history(), "utf8")).not.toContain("picked up on other-host");
  rmSync(join(root, "acme"), { recursive: true, force: true });
  const first = fakeTracker({ ready: [ticket(1)] });
  first.tr.comments = async () => [said("1", "please also fix the docs", "op"), said("2", "tender: not started: invalid", "bot")];
  await pass(withOp(), fakeIo(noPr).io, () => first.tr, tenderFixture());
  expect(readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8").startsWith("You are restarting")).toBe(false);
  expect(existsSync(history())).toBe(false);
});

test("a restart with no comments replaces a stale history.md with an empty frame", async () => {
  worktree("gh-1");
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  writeFileSync(history(), "stale");
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  await pass(withOp(), fakeIo(noPr).io, () => tr, tenderFixture());
  expect(readFileSync(history(), "utf8")).toBe('<history ticket="gh-1">\n</history>\n');
});

test("a dry-run restart logs history.md and writes nothing", async () => {
  worktree("gh-1");
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  tr.comments = async () => [said("1", "tender: picked up on box", "bot")];
  const { io, logs } = fakeIo(noPr, true);
  await pass(withOp(), io, () => tr, tenderFixture());
  expect(logs).toContain(`[tender] dry: write ${root}/acme/web/gh-1/.tender/run/history.md`);
  expect(existsSync(history())).toBe(false);
});

test("in-progress: a pushed PR file opens the PR and moves to review in the same poll; failures log once and hold back the ended notice", async () => {
  const c = config();
  const pull = "https://github.com/acme/web/pull/9";
  for (const id of ["gh-1", "gh-2", "gh-3", "gh-4"]) {
    worktree(id);
    mkdirSync(join(root, "acme/web", id, ".tender/run"), { recursive: true });
    writeFileSync(join(root, "acme/web", id, ".tender/run/pr.md"), `fix: ${id}\n`);
  }
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1), ticket(2), ticket(3), { ...ticket(4), labels: ["needs-human"] }] });
  let opened = false;
  const { io, cmds, logs } = fakeIo((a) => {
    if (prBranch(a)) return opened && prBranch(a) === "agent/gh-1" ? prRows(pull) : prRows();
    if (a.includes("head=agent/gh-1")) opened = true;
    if (a[3] === "ls-remote") return a.at(-1) === "refs/heads/agent/gh-3" ? { out: "" } : { out: `${"b".repeat(40)}\t${a.at(-1)}\n` };
    if (a[4] === "repos/acme/web/pulls") return a.includes("head=agent/gh-1") ? { out: JSON.stringify({ number: 9, html_url: pull }) } : { code: 1, err: "gh: HTTP 502" };
  });
  await pass(c, io, () => tr, tenderFixture());
  await pass(c, io, () => tr, tenderFixture());
  expect(calls.filter((x) => !x.startsWith("review gh-1"))).toEqual(["comment gh-3 T-3: its session ended without a PR or a report; it was requeued for another try", "claim gh-3"]);
  expect(calls.filter((x) => x === `review gh-1 PR: ${pull}`)).toHaveLength(1);
  expect(cmds.filter((x) => x.includes("head=agent/gh-1"))).toHaveLength(1);
  expect(logs.filter((l) => l === "[tender] open pr gh-2 failed: gh api pulls: gh: HTTP 502")).toHaveLength(1);
  expect(logs.filter((l) => l === "[tender] open pr gh-3 failed: pr.md: agent/gh-3 is not pushed")).toHaveLength(1);
  expect(cmds.some((x) => x.includes("refs/heads/agent/gh-4") || x.includes("head=agent/gh-4"))).toBe(false);
});

const opening = (n: number) => {
  const dir = join(root, "acme/web");
  worktree(`gh-${n}`);
  mkdirSync(join(dir, `gh-${n}/.tender/run`), { recursive: true });
  writeFileSync(join(dir, `gh-${n}/.tender/run/pr.md`), "fix: x\n\nWhy.\n");
  return { url: `https://github.com/acme/web/pull/${n}`, open: (io: Io, r = web(config())) => openPr(r, { ...ticket(n), repo: "acme/web" }, io, dir), marker: join(dir, `gh-${n}.unlabeled`) };
};
const pushed = (a: string[]) => (a[3] === "ls-remote" ? { out: `${"b".repeat(40)}\t${a.at(-1)}\n` } : undefined);
const labelled = (cmds: string[]) => cmds.filter((x) => x.endsWith("labels[]=tender"));

test("a runner killed while opening a PR or before labeling it adds the label once it runs again, and never to a person's PR", async () => {
  const killAt: Record<number, (a: string[]) => boolean> = { 1: (a) => a.at(-1) === "labels[]=tender", 2: (a) => a[4] === "repos/acme/web/pulls", 3: (a) => a[4] === "repos/acme/web/pulls" };
  const bodies: Record<string, { title: string; body: string }> = {};
  for (const n of [1, 2, 3]) {
    const { url, open, marker } = opening(n);
    const { io } = fakeIo((a) => pushed(a) ?? (prBranch(a) ? prRows() : a[4] === "repos/acme/web/pulls" ? { out: JSON.stringify({ number: n, html_url: url }) } : undefined));
    await new Promise<void>((killed) => void open({ ...io, run: (a, ...rest) => {
      const field = (k: string) => a.find((x) => x.startsWith(`${k}=`))?.slice(k.length + 1) ?? "";
      if (a[4] === "repos/acme/web/pulls") bodies[n] = { title: field("title"), body: field("body").replaceAll("\n", "\r\n") };
      return killAt[n]!(a) ? (killed(), new Promise<never>(() => {})) : io.run(a, ...rest);
    } }));
    expect(existsSync(marker)).toBe(true);
  }
  // A person opened the PR of gh-3's branch before tender's request got through.
  bodies[3] = { title: "fix: x", body: "Mine." };
  const { tr } = fakeTracker({ inProgress: [ticket(1), ticket(2), ticket(3)] });
  const { io, cmds } = fakeIo((a) => {
    const n = /^agent\/gh-(\d)$/.exec(prBranch(a) ?? "")?.[1];
    const read = /^repos\/acme\/web\/pulls\/(\d)$/.exec(a[2] ?? "")?.[1];
    return n ? prRows(`https://github.com/acme/web/pull/${n}`) : read ? { out: JSON.stringify(bodies[read]) } : pushed(a);
  });
  await pass(config(), io, () => tr, tenderFixture());
  await pass(config(), io, () => tr, tenderFixture());
  expect(labelled(cmds).sort()).toEqual([1, 2].map((n) => `gh api -X POST repos/acme/web/issues/${n}/labels -f labels[]=tender`));
  for (const n of [1, 2, 3]) expect(existsSync(join(root, `acme/web/gh-${n}.unlabeled`))).toBe(false);
});

test("a held claim whose recorded PR is an older one still gets the label on the PR its killed runner opened", async () => {
  const { url, open, marker } = opening(1);
  const text: Record<string, { title: string; body: string }> = { 9: { title: "old", body: "" }, 1: { title: "fix: x", body: "" } };
  const { io } = fakeIo((a) => pushed(a) ?? (prBranch(a) ? prRows() : a[4] === "repos/acme/web/pulls" ? ((text[1]!.body = a.find((x) => x.startsWith("body="))!.slice(5)), { out: JSON.stringify({ number: 1, html_url: url }) }) : undefined));
  await new Promise<void>((killed) => void open({ ...io, run: (a, ...rest) => (a.at(-1) === "labels[]=tender" ? (killed(), new Promise<never>(() => {})) : io.run(a, ...rest)) }));
  writeFileSync(join(root, "acme/web/gh-1.pr"), "https://github.com/acme/web/pull/9\n");
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  const { io: later, cmds } = fakeIo((a) => {
    const read = /^repos\/acme\/web\/pulls\/(\d)$/.exec(a[2] ?? "")?.[1];
    return prBranch(a) ? prRows(url) : read ? { out: JSON.stringify(text[read]) } : pushed(a);
  });
  await pass(config(), later, () => tr, tenderFixture());
  expect([labelled(cmds), existsSync(marker)]).toEqual([["gh api -X POST repos/acme/web/issues/1/labels -f labels[]=tender"], false]);
});

test("a label that failed is added on a later pass, logged once meanwhile, and never to a PR whose text is no longer tender's", async () => {
  const text: Record<string, { title: string; body: string }> = {};
  const { tr } = fakeTracker({ inProgress: [ticket(1), ticket(2)], inReview: [ticket(1), ticket(2)] });
  for (const n of [1, 2]) opening(n);
  let down = true;
  const { io, cmds, logs } = fakeIo((a) => {
    const n = /^agent\/gh-(\d)$/.exec(prBranch(a) ?? "")?.[1];
    const read = /^repos\/acme\/web\/pulls\/(\d)$/.exec(a[2] ?? "")?.[1];
    if (a[4] === "repos/acme/web/pulls") {
      const field = (k: string) => a.find((x) => x.startsWith(`${k}=`))!.slice(k.length + 1);
      const opened = field("head").slice(-1);
      text[opened] = { title: field("title"), body: field("body") };
      return { out: JSON.stringify({ number: Number(opened), html_url: `https://github.com/acme/web/pull/${opened}` }) };
    }
    if (a.at(-1) === "labels[]=tender" && down) return { code: 1, err: "gh: HTTP 502" };
    return n ? (text[n] ? prRows(`https://github.com/acme/web/pull/${n}`) : prRows()) : read ? { out: JSON.stringify(text[read]) } : pushed(a);
  });
  const c = config({ repos: [{ name: "acme/web", path: "/src/web", baseBranch: "main" }] });
  for (let i = 0; i < 3; i++) await pass(c, io, () => tr, tenderFixture());
  expect(logs.filter((l) => l.includes("tender label not added"))).toHaveLength(2);
  down = false;
  text[2] = { title: "Mine", body: "" };
  cmds.length = 0;
  for (let i = 0; i < 2; i++) await pass(c, io, () => tr, tenderFixture());
  expect(labelled(cmds)).toEqual(["gh api -X POST repos/acme/web/issues/1/labels -f labels[]=tender"]);
  for (const n of [1, 2]) expect(existsSync(join(root, `acme/web/gh-${n}.unlabeled`))).toBe(false);
});

test("a label call that keeps failing is retried ever less often, logged once, and lands within 30 minutes of working again", async () => {
  const { url, open } = opening(1);
  let text = {};
  let down = true;
  let clock = performance.now();
  const now = spyOn(performance, "now").mockImplementation(() => clock);
  try {
    const { io, cmds, logs } = fakeIo((a) => {
      if (a[4] === "repos/acme/web/pulls") return (text = { title: "fix: x", body: a.find((x) => x.startsWith("body="))!.slice(5) }), { out: JSON.stringify({ number: 1, html_url: url }) };
      if (a.at(-1) === "labels[]=tender" && down) return { code: 1, err: "gh: HTTP 403" };
      return prBranch(a) ? prRows(...("title" in text ? [url] : [])) : a[2] === "repos/acme/web/pulls/1" ? { out: JSON.stringify(text) } : pushed(a);
    });
    await open(io);
    const { tr } = fakeTracker({ inProgress: [ticket(1)] });
    const minutes = async (n: number) => {
      for (let i = 0; i < n; i++) (clock += 60_000), await pass(config(), io, () => tr, tenderFixture());
    };
    cmds.length = 0;
    await minutes(180);
    expect(labelled(cmds)).toHaveLength(11);
    expect(logs.filter((l) => l.includes("tender label not added"))).toHaveLength(1);
    down = false;
    cmds.length = 0;
    await minutes(30);
    expect(labelled(cmds)).toHaveLength(1);
    expect(existsSync(join(root, "acme/web/gh-1.unlabeled"))).toBe(false);
  } finally {
    now.mockRestore();
  }
});

test("a PR tender could not open leaves nothing that labels the next PR on its branch", async () => {
  const cases = [{ r: { ...web(config()), baseBranch: "main" }, error: "HTTP 502" }, { r: web(config()), error: "default branch unknown" }];
  for (const [i, { r, error }] of cases.entries()) {
    const { open, marker } = opening(i + 1);
    canonCache.clear();
    const { io } = fakeIo((a) => pushed(a) ?? (prBranch(a) ? prRows() : a[4] === "repos/acme/web/pulls" ? { code: 1, err: "gh: HTTP 502" } : a[2] === "view" ? { out: JSON.stringify({ nameWithOwner: "acme/web" }) } : undefined));
    await expect(open(io, r)).rejects.toThrow(error);
    expect(existsSync(marker)).toBe(false);
  }
});

test("a fresh start drops the last run's PR file and its record", async () => {
  const c = config();
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  for (const f of ["gh-1.prfile", "gh-1/.tender/run/pr.md"]) writeFileSync(join(root, "acme/web", f), "x");
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  const { io } = fakeIo((a) => (a[5] === "--quiet" ? { out: "abc123\n" } : noPr(a)));
  await pass(c, io, () => tr, tenderFixture());
  for (const f of ["gh-1.prfile", "gh-1/.tender/run/pr.md"]) expect(existsSync(join(root, "acme/web", f))).toBe(false);
});

test("launcher: session commits are authored as tender with the agent and model, in both sandbox modes", () => {
  for (const sandbox of ["nono", "none"]) {
    const c = config({ repos: [{ name: "acme/web", path: "/src/web", sandbox, commitAuthor: "agent" }], ...BARE });
    expect(hostLauncher({ ...ses(c), model: "claude-opus-5-5" }, "/w", "/p", "u.scope", "/tender", "/b/bun")).toContain("\nexport GIT_AUTHOR_NAME='Tender Claude (claude-opus-5-5)' GIT_AUTHOR_EMAIL=tender@tender.invalid ");
    expect(hostLauncher(ses(c, "codex"), "/w", "/p", "u.scope", "/tender", "/b/bun")).toContain("\nexport GIT_AUTHOR_NAME='Tender Codex' GIT_AUTHOR_EMAIL=tender@tender.invalid ");
  }
});

test("launcher: a session commits with the host's git identity as committer, or as tender when the host has none", () => {
  const c = config({ repos: [{ name: "acme/web", path: "/src/web", sandbox: "none", commitAuthor: "agent" }], ...BARE });
  const line = hostLauncher({ ...ses(c), model: "claude-opus-5-5" }, "/w", "/p", "u.scope", "/tender", "/b/bun").split("\n").find((l) => l.startsWith("export GIT_AUTHOR_NAME="))!;
  const home = join(root, "ident");
  const repo = join(home, "r");
  const commit = () => {
    const p = Bun.spawnSync(["bash", "-c", `${line}\ngit -c commit.gpgsign=false commit -q --allow-empty -m c && git log -1 --format='%an <%ae>|%cn <%ce>'`], { cwd: repo, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    expect(p.exitCode).toBe(0);
    return p.stdout.toString().trim();
  };
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(commit()).toBe("Tender Claude (claude-opus-5-5) <tender@tender.invalid>|Tender Claude (claude-opus-5-5) <tender@tender.invalid>");
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Op\n\temail = op@example.com\n");
  expect(commit()).toBe("Tender Claude (claude-opus-5-5) <tender@tender.invalid>|Op <op@example.com>");
  writeFileSync(join(repo, ".git", "config"), "[user]\n\tname = Agent\n\temail = agent@example.com\n", { flag: "a" });
  expect(commit()).toBe("Tender Claude (claude-opus-5-5) <tender@tender.invalid>|Op <op@example.com>");
});

test("a start sets no git identity in the clone, so a hand-off commits as the operator", async () => {
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  const { io, cmds } = fakeIo((a) => (a[5] === "--quiet" ? { out: "abc123\n" } : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  expect(cmds.some((x) => x.includes("tmux new-window"))).toBe(true);
  expect(cmds.some((x) => /user\.(name|email)|--author/.test(x))).toBe(false);
});

test("the tmux server tender starts gets no tracker secret in its global env", async () => {
  const { tr } = fakeTracker({});
  const { io } = fakeIo((a) => (a[1] === "has-session" ? { code: 1 } : noPr(a)));
  const seen = await envOf((a) => a.includes("new-session"), (io) => pass(config(), io, () => tr, tenderFixture()), io);
  expect(seen).toHaveLength(1);
  expect(SECRETS.filter((k) => k in seen[0]!)).toEqual([]);
  expect(seen[0]!.PATH).toBe(process.env.PATH!);
});

test("the tmux server tender starts gets no agent secret in its global env", async () => {
  const keys = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"];
  const prev = keys.map((k) => [k, process.env[k]] as const);
  for (const k of keys) process.env[k] = "s3cret";
  try {
    const { tr } = fakeTracker({});
    const { io } = fakeIo((a) => (a[1] === "has-session" ? { code: 1 } : noPr(a)));
    const seen = await envOf((a) => a.includes("new-session"), (io) => pass(config(), io, () => tr, tenderFixture()), io);
    expect(seen).toHaveLength(1);
    expect(keys.filter((k) => k in seen[0]!)).toEqual([]);
  } finally {
    for (const [k, v] of prev) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test("{{mirror}}, {{filing}}, {{sandbox}}, {{history}}, {{notes}} and {{feedback}} are filled only in tender's protocol: an instruction file and the ticket keep them literal", async () => {
  onPath("codex");
  const profile = join(root, "profile");
  mkdirSync(join(profile, "instructions"), { recursive: true });
  writeFileSync(join(profile, "instructions/default.md"), "Literal {{mirror}} {{filing}} {{sandbox}} {{history}} {{notes}} {{feedback}} for {{id}}.");
  writeFileSync(join(profile, "types.yaml"), "types:\n  - { name: default, instructions: instructions/default.md, mirrorPhases: true }\n");
  const { tr } = fakeTracker({ ready: [{ ...ticket(1), body: "ticket {{sandbox}} {{history}} {{notes}} {{feedback}}" }] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(config({ defaults: { sandbox: "nono", profile } }), io, () => tr, tenderFixture());
  const prompt = readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8");
  expect(prompt).toContain("Literal {{mirror}} {{filing}} {{sandbox}} {{history}} {{notes}} {{feedback}} for gh-1.");
  expect(prompt).toContain("ticket {{sandbox}} {{history}} {{notes}} {{feedback}}");
  expect(prompt).toContain("run a helper\n`codex` with `-s danger-full-access`");
  expect(prompt).toContain("The tool mirrors each phase as a sub-ticket\nof gh-1, as history only: never wait for it.");
});

test("only a nono session with a codex on PATH is told to run a helper codex with -s danger-full-access", async () => {
  const prompt = async (sandbox: string, n: number, over: object, ...path: string[]) => {
    process.env.PATH = path.length ? onPath(...path) : join(root, "empty");
    const { tr } = fakeTracker({ ready: [ticket(n)] });
    const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
    await pass(config({ defaults: { sandbox }, ...over }), io, () => tr, tenderFixture());
    return readFileSync(join(root, `acme/web/gh-${n}.prompt.md`), "utf8");
  };
  const told = await prompt("nono", 1, {}, "codex");
  expect(told).toContain("run a helper\n`codex` with `-s danger-full-access`");
  expect(told).toContain("and with `</dev/null`, as it otherwise waits for input");
  for (const p of [await prompt("nono", 2, {}), await prompt("none", 3, BARE, "codex")]) {
    expect(p).not.toContain("helper\n`codex`");
    expect(p).not.toContain("{{sandbox}}");
  }
});

test("a full tracker's prompt promises phase mirroring only for a type with mirrorPhases, and findings filing, restart keys and the keys kept for a feedback round for every type", async () => {
  const { tr } = fakeTracker({ ready: [{ ...ticket(1), labels: ["type:planned"] }, ticket(2)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(config({ runner: { maxConcurrent: 2 } }), io, () => tr, tenderFixture());
  const [planned, def] = ["gh-1", "gh-2"].map((id) => readFileSync(join(root, `acme/web/${id}.prompt.md`), "utf8"));
  for (const [p, id] of [[planned, "gh-1"], [def, "gh-2"]] as const) expect(p).toContain(`The tool files each\none once as a new ticket and links it from ${id}; nobody works on it automatically. Set an entry's optional \`type\`, the kind of problem,\nto one of \`planned\`, \`bug\`, \`docs\` to label its ticket where the tracker supports it; leave it out when none fits. At most 5`);
  expect(planned).toContain("The tool mirrors each phase as a sub-ticket\nof gh-1, as history only: never wait for it. Write it before you start the");
  expect(def).toContain("your progress for the operator. Nothing mirrors it to the tracker. Write it before you start the");
  expect(def).not.toContain("mirrors each phase");
  const flat = (p: string) => p.replace(/\s+/g, " ");
  const progress = 'Write it before you start the first step, with one phase per top-level part of the work. If the instructions before "When the work is done" say when to write it or which phases it holds, they win, within the rules below. Record stages repeated within a part (for example build, review and fix rounds) as `steps` of that phase, not as extra phases; keep a review of the whole change as its own phase. Add steps as they start, including ones a skill shows after you wrote the file. Format:';
  for (const p of [planned, def]) {
    expect(flat(p!)).toContain(progress);
    expect(p).toContain("- Never comment on the ticket or touch the tracker yourself.");
  }
  expect(planned).toContain("Change no files and do not write the phases file yet.");
  const kept = "Never rename a key or reuse one for a different part; after a restart, keep the keys already in the file. Use `feedback` and `review` as keys only in a feedback round on the open PR. - `title`: one line, max 120 chars. `body`: max 4000 chars. At most 18 phases (a feedback round adds two): group parts if there are more.";
  const skipped = "There is no `skipped` status: mark a skipped phase `done` and say why in its title.";
  for (const p of [planned, def]) for (const text of [kept, skipped]) expect(flat(p!)).toContain(text);
  expect(["gh-1", "gh-2"].map((id) => JSON.parse(readFileSync(join(root, `acme/web/${id}.type`), "utf8")).mirrorPhases)).toEqual([true, undefined]);
  expect(JSON.parse(readFileSync(join(root, "acme/web/gh-2.type"), "utf8")).labels).toEqual({ planned: "type:planned", bug: "type:bug", docs: "type:docs" });
});

test("a type with mirrorPhases on a tracker without phases is not promised mirroring", async () => {
  const { tr } = fakeTracker({ ready: [{ ...ticket(1), labels: ["type:planned"] }] });
  delete (tr as Partial<typeof tr>).createPhase;
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  const prompt = readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8");
  expect(prompt).toContain("your progress for the operator. Nothing mirrors it to the tracker. Write it before you start the");
  expect(prompt).not.toContain("mirrors each phase");
});

const baseTip = "b".repeat(40);
const unpushed = (a: string[]) => (a.includes("rev-list") ? { out: a.includes("HEAD") ? "" : `${"c".repeat(40)}\n` } : a.includes("for-each-ref") ? { out: `${baseTip}\n` } : noPr(a));

test("a type without mirrorPhases files no sub-ticket and still pushes each done phase", async () => {
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, cmds } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : unpushed(a)));
  writePhases("gh-1", [phase("a", "done")]);
  writeFileSync(join(root, "acme/web/gh-1.type"), JSON.stringify({ name: "default", instructions: "default.md" }));
  await pass(config(), io, () => tr, tenderFixture());
  expect(calls.filter((x) => x.startsWith("create") || x.startsWith("set"))).toEqual([]);
  expect(cmds.filter((x) => x.includes(" push origin refs/heads/agent/gh-1:refs/heads/agent/gh-1"))).toHaveLength(1);
});

test("wip push: each phase moving to done pushes the session branch once, under the push profile with the clone's credential", async () => {
  const c = config();
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, cmds } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : unpushed(a)));
  const envs: (Record<string, string> | undefined)[] = [];
  const run = io.run;
  io.run = (argv, cwd, secs, opts) => (argv.includes("push") && envs.push(opts?.env), run(argv, cwd, secs, opts));
  const wt = join(root, "acme/web/gh-1");
  const push = `nono run --no-rollback-prompt --profile ${tenderFixture()}/nono/tender-push.json --allow ${wt} --read ${root}/src-web/.git/objects -- ${GIT.join(" ")} -c core.hooksPath=${wt}/.git/hooks --git-dir=${wt}/.git --work-tree=${wt} -C ${wt} push origin refs/heads/agent/gh-1:refs/heads/agent/gh-1`;
  const pushes = () => cmds.filter((x) => x.includes(" push ")).length;
  writePhases("gh-1", [phase("a", "in-progress"), phase("b", "todo")]);
  await pass(c, io, () => tr, tenderFixture());
  expect(pushes()).toBe(0);
  writePhases("gh-1", [phase("a", "done"), phase("b", "todo")]);
  await pass(c, io, () => tr, tenderFixture());
  await pass(c, io, () => tr, tenderFixture());
  expect(cmds.filter((x) => x.includes(" push "))).toEqual([push]);
  expect(envs[0]!.GH_CONFIG_DIR).toBe(`${wt}.gh`);
  writePhases("gh-1", [phase("a", "done"), phase("b", "done")]);
  await pass(c, io, () => tr, tenderFixture());
  expect(pushes()).toBe(2);
  expect(JSON.parse(readFileSync(`${wt}.pushed`, "utf8"))).toEqual(["a", "b"]);
});

test("wip push: a refused push is logged and tried again next pass; the session keeps running", async () => {
  const c = config({ repos: [{ name: "acme/web", sandbox: "none" }], ...BARE });
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  let refuse = true;
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : a.includes("push") && refuse ? { code: 1, err: "tender: outside this task's declared area" } : unpushed(a)));
  writePhases("gh-1", [phase("a", "done")]);
  await pass(c, io, () => tr, tenderFixture());
  await pass(c, io, () => tr, tenderFixture());
  expect(logs.filter((l) => l.includes("push gh-1 failed: ") && l.includes("outside this task's declared area"))).toHaveLength(1);
  expect(logs.filter((l) => l.includes(" push origin "))).toHaveLength(1);
  expect(existsSync(join(root, "acme/web/gh-1.pushed"))).toBe(false);
  expect(cmds.some((x) => x.startsWith("tmux kill-window"))).toBe(false);
  refuse = false;
  await pass(c, io, () => tr, tenderFixture());
  await pass(c, io, () => tr, tenderFixture());
  const pushes = cmds.filter((x) => x.includes(" push "));
  expect(pushes).toHaveLength(3);
  expect(pushes[0]).toStartWith("git -c core.hooksPath=");
});

test("wip push: skipped while parked or handed off, and once a PR exists or was just opened", async () => {
  const c = config();
  const { tr } = fakeTracker({ inProgress: [{ ...ticket(1), labels: ["Needs-Human"] }, ticket(2), ticket(3), ticket(4)] });
  const wins = ["gh-1", "gh-2", "gh-3", "gh-4"].map((id) => `acme/web/${id}`);
  const { io, cmds } = fakeIo((a) => {
    if (a[1] === "list-windows") return windowsOut(wins);
    if (prBranch(a)) return prBranch(a) === "agent/gh-3" ? prRows("https://github.com/acme/web/pull/3") : prRows();
    if (a[0] === "gh" && a.includes("repos/acme/web/pulls")) return { out: JSON.stringify({ html_url: "https://github.com/acme/web/pull/4" }) };
    if (a.includes("ls-remote")) return { out: "abc\trefs/heads/agent/gh-4\n" };
    return unpushed(a);
  });
  for (const id of ["gh-1", "gh-2", "gh-3", "gh-4"]) writePhases(id, [phase("a", "done")]);
  writeFileSync(join(root, "acme/web/gh-2.handoff"), "editor\n");
  writeFileSync(join(root, "acme/web/gh-4/.tender/run/pr.md"), "Title\n\nbody");
  await pass(c, io, () => tr, tenderFixture());
  expect(cmds.some((x) => x.includes("repos/acme/web/pulls"))).toBe(true);
  expect(cmds.filter((x) => x.includes(" push "))).toEqual([]);
});

test("wip push: tracker secrets stay out of the rev-list's and the push's env; only the push gets the clone's credential", async () => {
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : unpushed(a)));
  writePhases("gh-1", [phase("a", "done")]);
  const [revList, push, head, ...more] = await envOf((a) => a.includes("rev-list") || a.includes("push"), (io) => pass(config(), io, () => tr, tenderFixture()), io);
  expect([head, more]).toEqual([revList, []]);
  for (const env of [revList, push]) for (const k of SECRETS) expect(env).not.toHaveProperty(k);
  expect(revList!.GH_CONFIG_DIR).not.toBe(join(root, "acme/web/gh-1.gh"));
  expect(push!.GH_CONFIG_DIR).toBe(join(root, "acme/web/gh-1.gh"));
});

test("wip push: the rev-list check never lazy-fetches, and neither it nor the push gets an agent secret or any repo's secret names, on none lanes too", async () => {
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : unpushed(a)));
  writePhases("gh-1", [phase("a", "done")]);
  const cfg = config({ defaults: { sandbox: "none" }, ...BARE, repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api") }] });
  cfg.repos["acme/api"]!.secrets = repoSecret;
  const [revList, push] = await withEnv(SESSION_SECRETS, () => envOf((a) => a.includes("rev-list") || a.includes("push"), (io) => pass(cfg, io, () => tr, tenderFixture()), io));
  noSessionSecrets(revList);
  for (const k of Object.keys(SESSION_SECRETS)) expect(push).not.toHaveProperty(k);
  expect(JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", "tender-check.json"), "utf8")).environment.allow_vars).toEqual(expect.arrayContaining(["GIT_NO_LAZY_FETCH", "GIT_ALLOW_PROTOCOL"]));
});

test("wip push: a fresh clone forgets the keys pushed and the phases sent for an earlier one", async () => {
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  mkdirSync(join(root, "acme/web"), { recursive: true });
  writeFileSync(join(root, "acme/web/gh-1.pushed"), '["a"]');
  writeFileSync(join(root, "acme/web/gh-1.phases.json"), '{"a":"done"}');
  await pass(config(), fakeIo(noPr).io, () => tr, tenderFixture());
  expect(existsSync(join(root, "acme/web/gh-1"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-1.pushed"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-1.phases.json"))).toBe(false);
});

test("wip push: refreshes the claim's token only when a push is due; refuses a clone whose .git is not a directory, and a missing token file on either lane; on a none lane uses the claim's App token file", async () => {
  const dir = join(root, "acme/web");
  const t = { ...ticket(1), repo: "acme/web" };
  const r = config({ repos: [{ name: "acme/web", sandbox: "none" }], ...BARE }).repos["acme/web"]!;
  const fresh: string[] = [];
  const worker = { fresh: async (repo: string, id: string) => void fresh.push(`${repo}/${id}`) };
  const envs: Record<string, string>[] = [];
  const { io, cmds } = fakeIo(unpushed);
  const run = io.run;
  io.run = (argv, cwd, secs, opts) => (argv.includes("push") && envs.push(opts!.env as Record<string, string>), run(argv, cwd, secs, opts));
  writePhases("gh-1", [phase("a", "todo")]);
  await pushPhases(r, t, io, dir, "/tender", worker, []);
  expect([fresh, cmds]).toEqual([[], []]);
  writePhases("gh-1", [phase("a", "done")]);
  rmSync(join(dir, "gh-1/.git"), { recursive: true, force: true });
  writeFileSync(join(dir, "gh-1/.git"), "gitdir: /elsewhere/.git\n");
  await expect(pushPhases(r, t, io, dir, "/tender", worker, [])).rejects.toThrow(".git is not a directory");
  rmSync(join(dir, "gh-1/.git"));
  mkdirSync(join(dir, "gh-1/.git"));
  writeFileSync(join(dir, "gh-1.ghtoken"), "");
  await expect(pushPhases(r, t, io, dir, "/tender", worker, [])).rejects.toThrow("the hub refused this claim a GitHub token");
  expect(cmds.filter((x) => x.startsWith("git "))).toEqual([`git -C ${r.path} for-each-ref --format=%(objectname) refs/remotes/origin/main`, `git -c core.commitGraph=false --git-dir=${dir}/gh-1/.git --work-tree=${dir}/gh-1 -C ${dir}/gh-1 rev-list -n 1 refs/heads/agent/gh-1 --not ${baseTip} --`]);
  writeFileSync(join(dir, "gh-1.ghtoken"), "ghs_x");
  await pushPhases(r, t, io, dir, "/tender", worker, []);
  expect(fresh).toEqual(["acme/web/gh-1", "acme/web/gh-1"]);
  expect(envs[0]).toMatchObject({ GIT_CONFIG_COUNT: "4", GIT_CONFIG_KEY_0: "credential.https://github.com.helper", GIT_CONFIG_VALUE_0: "", GIT_CONFIG_KEY_2: "url.https://github.com/.insteadOf", GIT_CONFIG_VALUE_2: "git@github.com:" });
  expect(envs[0]!.GIT_CONFIG_VALUE_1).toContain(`cat '${dir}/gh-1.ghtoken'`);
  writeFileSync(join(dir, "gh-1.ghtoken"), "host");
  writePhases("gh-1", [phase("a", "done"), phase("b", "done")]);
  await pushPhases(r, t, io, dir, "/tender", worker, []);
  expect(envs[1]).not.toHaveProperty("GIT_CONFIG_VALUE_1");
  rmSync(join(dir, "gh-1.ghtoken"));
  rmSync(join(dir, "gh-1.pushed"));
  for (const lane of [r, config().repos["acme/web"]!]) await expect(pushPhases(lane, t, io, dir, "/tender", worker, [])).rejects.toThrow(`${dir}/gh-1.ghtoken is missing`);
  expect(envs).toHaveLength(2);
});

test("wip push: rev-list and push run in the C locale, with no LC_* the runner inherited", async () => {
  const dir = join(root, "acme/web");
  const t = { ...ticket(1), repo: "acme/web" };
  const r = config().repos["acme/web"]!;
  const { io } = fakeIo(unpushed);
  writePhases("gh-1", [phase("a", "done")]);
  const envs = await withEnv({ LC_ALL: "de_DE.UTF-8", LC_MESSAGES: "fr_FR.UTF-8" }, () => envOf((a) => a.includes("rev-list") || a.includes("push"), (io) => pushPhases(r, t, io, dir, "/tender", { fresh: async () => {} }, []), io));
  expect(envs).toHaveLength(3);
  for (const env of envs) expect(Object.entries(env).filter(([k]) => k.startsWith("LC_"))).toEqual([["LC_ALL", "C"]]);
});

test("wip push: a done phase with no commits beyond the base branch pushes nothing and refreshes no token; its key is recorded and not checked again", async () => {
  const dir = join(root, "acme/web");
  const wt = join(dir, "gh-1");
  const t = { ...ticket(1), repo: "acme/web" };
  const r = config().repos["acme/web"]!;
  const fresh: string[] = [];
  const worker = { fresh: async (repo: string, id: string) => void fresh.push(`${repo}/${id}`) };
  let sha = "";
  const { io, cmds: all } = fakeIo((a) => (a.includes("rev-list") ? { out: a.includes("HEAD") ? "" : sha } : a.includes("for-each-ref") ? { out: `${baseTip}\n` } : undefined));
  const cmds = () => all.filter((x) => (x.includes(" rev-list ") && !x.includes(" HEAD ")) || x.includes(" push "));
  writePhases("gh-1", [phase("a", "done")]);
  await pushPhases(r, t, io, dir, "/tender", worker, []);
  const revList = `nono run --no-rollback-prompt --profile /tender/nono/tender-check.json --read ${wt} --read ${root}/src-web/.git/objects -- ${GIT.join(" ")} -c core.commitGraph=false --git-dir=${wt}/.git --work-tree=${wt} -C ${wt} rev-list -n 1 refs/heads/agent/gh-1 --not ${baseTip} --`;
  expect([fresh, cmds()]).toEqual([[], [revList]]);
  expect(JSON.parse(readFileSync(`${wt}.pushed`, "utf8"))).toEqual(["a"]);
  sha = `${"c".repeat(40)}\n`;
  await pushPhases(r, t, io, dir, "/tender", worker, []);
  expect(cmds()).toHaveLength(1);
  writePhases("gh-1", [phase("a", "done"), phase("b", "done")]);
  await pushPhases(r, t, io, dir, "/tender", worker, []);
  expect(fresh).toEqual(["acme/web/gh-1"]);
  expect(cmds()).toHaveLength(3);
  expect(cmds()[1]).toBe(revList);
  expect(cmds()[2]).toEndWith(" push origin refs/heads/agent/gh-1:refs/heads/agent/gh-1");
  expect(JSON.parse(readFileSync(`${wt}.pushed`, "utf8"))).toEqual(["a", "b"]);
});

test("wip push: a failed rev-list records nothing and pushes nothing; the next pass retries", async () => {
  const dir = join(root, "acme/web");
  const t = { ...ticket(1), repo: "acme/web" };
  const r = config().repos["acme/web"]!;
  const fresh: string[] = [];
  const worker = { fresh: async (repo: string, id: string) => void fresh.push(`${repo}/${id}`) };
  let fail = true;
  const { io, cmds } = fakeIo((a) => (a.includes("rev-list") && fail ? { code: 128, err: "fatal: bad revision" } : unpushed(a)));
  writePhases("gh-1", [phase("a", "done")]);
  writeFileSync(join(dir, "gh-1.pushed"), '["x"]');
  await expect(pushPhases(r, t, io, dir, "/tender", worker, [])).rejects.toThrow("bad revision");
  expect([fresh, cmds.filter((x) => x.includes(" push ")), readFileSync(join(dir, "gh-1.pushed"), "utf8")]).toEqual([[], [], '["x"]']);
  fail = false;
  await pushPhases(r, t, io, dir, "/tender", worker, []);
  expect(cmds.filter((x) => x.includes(" push "))).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.pushed"), "utf8"))).toEqual(["x", "a"]);
});

test("wip push: a stale origin/agent/<ID> in the clone does not hide commits beyond the base from the push", async () => {
  const origin = join(root, "origin.git");
  const base = join(root, "src-web");
  const dir = join(root, "acme/web");
  const wt = join(dir, "gh-1");
  const sh = (...a: string[]) => Bun.spawnSync(a, { stdout: "pipe", stderr: "pipe" });
  const ok = (...a: string[]) => expect(sh(...a).exitCode).toBe(0);
  rmSync(base, { recursive: true, force: true });
  rmSync(wt, { recursive: true, force: true });
  ok("git", "init", "-q", "--bare", "-b", "main", origin);
  ok("git", "clone", "-q", origin, base);
  ok("git", "-C", base, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i");
  ok("git", "-C", base, "push", "-q", "origin", "HEAD:main");
  ok("git", "clone", "-q", "-b", "main", origin, wt);
  ok("git", "-C", wt, "checkout", "-q", "-b", "agent/gh-1");
  ok("git", "-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "work");
  ok("git", "-C", wt, "push", "-q", "origin", "agent/gh-1");
  ok("git", "-C", origin, "branch", "-q", "-D", "agent/gh-1");
  const { io } = fakeIo((x) => {
    if (x[0] !== "git") return undefined;
    const r = sh(...GIT, "-c", "protocol.file.allow=always", ...x.slice(1));
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  });
  writePhases("gh-1", [phase("a", "done")]);
  await pushPhases(config({ repos: [{ name: "acme/web", path: base, baseBranch: "main", sandbox: "none" }], ...BARE }).repos["acme/web"]!, { ...ticket(1), repo: "acme/web" }, io, dir, "/tender", { fresh: async () => {} }, []);
  expect(sh("git", "-C", origin, "rev-parse", "agent/gh-1").stdout.toString().trim()).toBe(sh("git", "-C", wt, "rev-parse", "agent/gh-1").stdout.toString().trim());
});

test("a none lane's session script gives git the claim's App token file as its only github.com credential; `host` keeps the host's, an empty or missing one fails the start", () => {
  const none = ses(config({ repos: [{ name: "acme/web", sandbox: "none" }], ...BARE }));
  const wt = join(root, "it's");
  const script = () => launcher(none, wt, join(root, "p.md"), "u.scope", "/tender", "", { systemd: false });
  expect(script).toThrow(`${wt}.ghtoken is missing`);
  writeFileSync(`${wt}.ghtoken`, "host");
  expect(script()).not.toContain("GIT_CONFIG");
  writeFileSync(`${wt}.ghtoken`, "ghs_x");
  const env = script().split("\n").find((l) => l.startsWith("export GIT_CONFIG_COUNT='4'"))!;
  const p = Bun.spawnSync(["bash", "-c", `${env}\nprintf 'protocol=https\\nhost=github.com\\n\\n' | git -c credential.helper='!echo password=HOST; true' credential fill`], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  expect(p.stdout.toString()).toBe("protocol=https\nhost=github.com\nusername=x-access-token\npassword=ghs_x\n");
  writeFileSync(`${wt}.ghtoken`, "");
  expect(script).toThrow("the hub refused this claim a GitHub token");
});

test("hasRoom counts the workspace's intake attempt dirs against maxConcurrent, so a feedback relaunch or resume never takes a slot one holds", () => {
  const cfg = config({ runner: { maxConcurrent: 2 } });
  const wins = new Map([["acme/web/gh-9", "@1"]]);
  const before = hasRoom(cfg, wins, "acme/web");
  mkdirSync(join(intakeRoot(cfg), "T-1.1"), { recursive: true });
  mkdirSync(join(intakeRoot(cfg), "errs-x1"));
  expect([before, intakeRuns(cfg), hasRoom(cfg, wins, "acme/web")]).toEqual([true, 1, false]);
});

test("attribution controls the prompt's no-attribution rule, Claude's --settings and openPr's footer", async () => {
  const start = async (id: number, attribution: boolean) => {
    const c = config({ repos: [{ name: "acme/web", attribution }] });
    const { tr } = fakeTracker({ ready: [ticket(id)] });
    const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
    await pass(c, io, () => tr, tenderFixture());
    return {
      prompt: readFileSync(join(root, `acme/web/gh-${id}.prompt.md`), "utf8"),
      script: readFileSync(join(root, `acme/web/gh-${id}.sh`), "utf8"),
    };
  };
  const off = await start(1, false);
  expect(off.prompt).toContain("- Add no AI or tool attribution:");
  expect(off.script).toContain('"attribution":{"commit":"","pr":""}');
  const on = await start(2, true);
  expect(on.prompt).not.toContain("Add no AI or tool attribution");
  expect(on.script).not.toContain('"attribution"');

  const dir = join(root, "acme/web");
  const open = async (attribution: boolean, t: Ticket & { repo: string }) => {
    worktree(t.id);
    mkdirSync(join(dir, t.id, ".tender/run"), { recursive: true });
    writeFileSync(join(dir, t.id, ".tender/run/pr.md"), "# feat: x\n\nSummary.\n");
    rmSync(join(dir, `${t.id}.prfile`), { force: true });
    const { io, cmds } = fakeIo((a) =>
      a[3] === "ls-remote" ? { out: `${"b".repeat(40)}\trefs/heads/agent/${t.id}\n` }
      : a[1] === "api" && a[4] === "repos/acme/web/pulls" ? { out: JSON.stringify({ number: 7, html_url: "https://github.com/acme/web/pull/7" }) }
      : noPr(a),
    );
    await openPr(web(config({ repos: [{ name: "acme/web", attribution }] })), t, io, dir);
    return cmds.find((x) => x.startsWith("gh api -X POST repos/acme/web/pulls"))!;
  };
  const base = { ...ticket(3), id: "T-3", ref: "T-3", url: "", repo: "acme/web" };
  expect(await open(false, base)).toEndWith("-f body=Summary.");
  expect(await open(true, base)).toEndWith("-f body=Summary.\n\n---\nOpened by tender for T-3 with Claude.");
  expect(await open(false, { ...base, url: "https://x/3" })).toEndWith("-f body=Summary.\n\n---\nTicket: https://x/3");
});

const waitMark = () => join(root, "acme/web/gh-1.waiting");

test("waiting: a claim with <ID>.waiting and no window is not reported exited, its pending ticket claim is retried and its clone stays", async () => {
  worktree("gh-1");
  writeFileSync(waitMark(), "");
  writeFileSync(join(root, "acme/web/gh-1.claim"), "");
  const f = fakeTracker({ inProgress: [ticket(1)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(config(), io, () => f.tr, tenderFixture());
  expect(f.calls).toEqual(["claim gh-1"]);
  expect(f.taskOf("acme/web#1")).toMatchObject({ state: "working", claimed_by: expect.any(Number) });
  expect(["gh-1", "gh-1.waiting", "gh-1.ended", "gh-1.claim"].map((x) => existsSync(join(root, "acme/web", x)))).toEqual([true, true, false, false]);
});

test("waiting: a new grant starts over a stale <ID>.waiting and removes it; a cancel removes it and keeps the clone", async () => {
  const s = { ready: [ticket(1)], canceled: [] as string[] };
  const f = fakeTracker(s);
  mkdirSync(join(root, "acme/web"), { recursive: true });
  writeFileSync(waitMark(), "");
  const { io, cmds } = fakeIo(tmuxed());
  await pass(config(), io, () => f.tr, tenderFixture());
  expect(cmds.filter((c) => c.startsWith("tmux new-window"))).toHaveLength(1);
  expect(existsSync(waitMark())).toBe(false);
  writeFileSync(waitMark(), "");
  s.ready = [];
  s.canceled = ["gh-1"];
  await pass(config(), io, () => f.tr, tenderFixture());
  expect(["gh-1", "gh-1.waiting", "gh-1.ended"].map((x) => existsSync(join(root, "acme/web", x)))).toEqual([true, false, true]);
});

const waitingRig = (o: { ids?: number[]; runner?: object; repo?: object; ready?: Ticket[] } = {}) => {
  const ids = o.ids ?? [1];
  const run = (id: string, file: string) => join(root, "acme/web", id, ".tender/run", file);
  const sidecar = (id = "gh-1") => join(root, "acme/web", `${id}.question`);
  const ask = (text: string, id = "gh-1") => (mkdirSync(run(id, ""), { recursive: true }), writeFileSync(run(id, "question.md"), text));
  for (const n of ids) {
    worktree(`gh-${n}`);
    writeFileSync(join(root, "acme/web", `gh-${n}.prompt.md`), `Task ${n}`);
    ask("Which DB?", `gh-${n}`);
  }
  const tickets = ids.map((n) => ticket(n));
  const f = fakeTracker({ inProgress: tickets, ready: o.ready ?? [] });
  // By window id, which tmux never gives again; "" once closed.
  const wins = ids.map((n) => `acme/web/gh-${n}`);
  const live = { state: "idle" as State, fresh: undefined as State | undefined, kill: 0, open: 0, lsRemote: 0, onKill: () => {}, onOpen: () => {}, unlisted: () => false, pr: false };
  const { io, cmds, logs } = fakeIo((a) => {
    if (a[1] === "list-windows") return live.unlisted() ? { code: 1 } : { out: windowsOut(wins).out.split("\n").filter((l) => !l.endsWith(" ")).join("\n") };
    if (a[1] === "kill-window") {
      live.onKill();
      if (live.kill) return { code: live.kill };
      wins[Number(a[3]!.slice(1))] = "";
    }
    if (a[1] === "new-window") {
      live.onOpen();
      if (live.open) return { code: live.open };
      wins.push(a[6]!);
    }
    if (a.includes("ls-remote")) return { code: live.lsRemote };
    if (prBranch(a) && live.pr) return prRows("https://github.com/acme/web/pull/1");
    return a[5] === "--quiet" ? { code: 1 } : noPr(a);
  });
  const events: string[] = [];
  io.event = (kind, _repo, id) => void events.push(`${kind} ${id}`);
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), ...o.repo }], runner: { releaseWaitingAfter: 15, ...o.runner } });
  const has = (file: string) => existsSync(join(root, "acme/web", file));
  return {
    ...f, tickets, io, cmds, logs, live, cfg, ask, has, run, events,
    wins: () => wins.filter(Boolean),
    die: () => void wins.fill(""),
    sidecar: (id?: string) => JSON.parse(readFileSync(sidecar(id), "utf8")),
    pass: () => pass(cfg, io, () => f.tr, tenderFixture(), async (_dir, _id, _now, _raw, fresh) => (fresh ? live.fresh : undefined) ?? live.state),
    /** Moves the posting of `id`'s question `minutes` back. */
    age: (minutes: number, id = "gh-1") => writeFileSync(sidecar(id), JSON.stringify({ ...JSON.parse(readFileSync(sidecar(id), "utf8")), postedAt: Date.now() - minutes * 60_000 })),
    answer: (text = "Use Postgres", id = "gh-1") => {
      const a = f.db.query<{ id: number; to_owner_id: number }, [number]>("SELECT id, to_owner_id FROM asks WHERE id = ?").get(JSON.parse(readFileSync(sidecar(id), "utf8")).askId)!;
      hubAnswer(f.db, Date.now(), a.to_owner_id, a.id, text);
    },
    task: (id = 1) => f.taskOf(`acme/web#${id}`)!,
    kills: () => cmds.filter((c) => c.startsWith("tmux kill-window")).length,
    opens: () => cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" ")[6]),
  };
};

test("waiting: a session idle on a question posted releaseWaitingAfter minutes ago is stopped, its marker written first, its claim and clone kept", async () => {
  const r = waitingRig();
  await r.pass();
  r.age(15);
  let marked = false;
  r.live.onKill = () => void (marked = r.has("gh-1.waiting"));
  const before = r.task();
  await r.pass();
  expect([marked, r.kills(), r.wins(), r.has("gh-1"), r.has("gh-1.ended")]).toEqual([true, 1, [], true, false]);
  await r.pass();
  expect(r.task()).toMatchObject({ state: "blocked", attempt_id: before.attempt_id, fence: before.fence });
  expect(r.calls).toEqual(["comment gh-1 question from agent:\n\nWhich DB?"]);
});

test.each<[string, (r: ReturnType<typeof waitingRig>) => void, object?]>([
  ["the key is unset", () => {}, { releaseWaitingAfter: undefined }],
  ["the delay has not passed", (r) => r.age(14)],
  ["the agent works", (r) => void (r.live.state = "working")],
  ["the agent waits on a prompt", (r) => void (r.live.state = "waiting")],
  ["the ask has no id", (r) => writeFileSync(join(root, "acme/web/gh-1.question"), JSON.stringify({ ...r.sidecar(), askId: undefined }))],
  ["it is answered, though the answer could not be delivered", (r) => r.answer()],
  ["the question was rewritten to one that is not posted", (r) => r.ask("x".repeat(8001))],
  ["the session wrote a PR that is not open yet", (r) => (writeFileSync(r.run("gh-1", "pr.md"), "feat: x"), void (r.live.lsRemote = 1))],
  ["the ticket is handed off", () => writeFileSync(join(root, "acme/web/gh-1.handoff"), "editor\n")],
])("waiting: nothing stops while %s", async (_why, change, runner = {}) => {
  const r = waitingRig({ runner });
  await r.pass();
  r.age(60);
  change(r);
  await r.pass();
  expect([r.kills(), r.wins(), r.has("gh-1.waiting")]).toEqual([0, ["acme/web/gh-1"], false]);
});

test("waiting: nothing stops once the PR exists, and a marker a crash left goes with the report; at most maxConcurrent sessions of this host wait stopped", async () => {
  const pr = waitingRig();
  await pr.pass();
  pr.age(60);
  pr.live.pr = true;
  writeFileSync(waitMark(), "");
  await pr.pass();
  expect([pr.logs.filter((l) => l.includes("its question waits")), pr.task().state, pr.has("gh-1.waiting")]).toEqual([[], "in_review", false]);
  rmSync(join(root, "acme/web"), { recursive: true });

  const r = waitingRig({ ids: [1, 2, 3], runner: { maxConcurrent: 2 } });
  await r.pass();
  for (const id of ["gh-1", "gh-2", "gh-3"]) r.age(60, id);
  await r.pass();
  await r.pass();
  expect([r.kills(), r.wins()]).toEqual([2, ["acme/web/gh-3"]]);
});

test("waiting: nothing stops while pr.md waits for an operator comment the session has yet to take", async () => {
  const r = waitingRig({ repo: { feedbackAuthors: ["op"] } });
  await r.pass();
  r.age(60);
  const { run } = r.io;
  r.io.run = async (argv, ...rest) => (argv[1] === "list-panes" ? { code: 0, out: `%5 1 ${join(root, "acme/web/gh-1.sh")}\n`, err: "" } : run(argv, ...rest));
  writeFileSync(join(root, "acme/web/gh-1.steer"), JSON.stringify({ seq: 0 }));
  r.tr.comments = async () => [{ id: "c-9", body: "also add a test", createdAt: new Date(Date.now() - 3_600_000).toISOString(), author: "op" }];
  writeFileSync(r.run("gh-1", "pr.md"), "feat: x");
  await r.pass();
  expect([r.kills(), r.wins(), r.has("gh-1.waiting"), r.has("gh-1/.tender/run/pr.md"), r.task().state]).toEqual([0, ["acme/web/gh-1"], false, true, "blocked"]);
});

test("waiting: a marker with a live window finishes the stop while the question still waits, else the marker goes", async () => {
  const r = waitingRig();
  await r.pass();
  r.age(60);
  r.live.kill = 1;
  await r.pass();
  expect([r.has("gh-1.waiting"), r.wins()]).toEqual([true, ["acme/web/gh-1"]]);
  r.live.state = "working";
  await r.pass();
  expect([r.has("gh-1.waiting"), r.wins()]).toEqual([false, ["acme/web/gh-1"]]);
  r.live.state = "idle";
  await r.pass();
  expect(r.has("gh-1.waiting")).toBe(true);
  r.live.kill = 0;
  await r.pass();
  expect([r.has("gh-1.waiting"), r.wins()]).toEqual([true, []]);
});

// A session stopped on its question, answered since unless `answered` is false.
const stoppedRig = async (o: Parameters<typeof waitingRig>[0] & { answered?: boolean } = {}) => {
  const r = waitingRig(o);
  await r.pass();
  r.age(15);
  await r.pass();
  expect([r.has("gh-1.waiting"), r.wins().includes("acme/web/gh-1")]).toEqual([true, false]);
  writeFileSync(join(root, "acme/web/gh-1/uncommitted.txt"), "work");
  if (o.answered !== false) r.answer();
  return r;
};
const ANSWER = '<question ticket="gh-1">\nWhich DB?\n</question>\n<answer from="nejc" ticket="gh-1">\nUse Postgres\n</answer>\n';
const restarted = (r: Awaited<ReturnType<typeof stoppedRig>>) => {
  expect([r.opens(), r.has("gh-1.waiting"), r.has("gh-1/.tender/run/question.md"), r.has("gh-1/uncommitted.txt")]).toEqual([["acme/web/gh-1"], false, false, true]);
  expect(readFileSync(r.run("gh-1", "answer.md"), "utf8")).toBe(ANSWER);
  expect(r.sidecar().answerId).toBe(`ask:${r.sidecar().askId}`);
  expect(r.task()).toMatchObject({ state: "working", attempt_id: 1, fence: 1 });
  expect(r.db.query("SELECT count(*) AS n FROM asks").get()).toEqual({ n: 1 });
  expect(r.events.filter((e) => e.startsWith("question"))).toEqual(["question gh-1"]);
};

test("waiting: the answer restarts the session in its clone, behind a note that names answer.md, once", async () => {
  const r = await stoppedRig({ answered: false });
  await r.pass();
  expect(r.opens()).toEqual([]);
  r.answer();
  await r.pass();
  await r.pass();
  restarted(r);
  const prompt = readFileSync(join(root, "acme/web/gh-1.prompt.md"), "utf8");
  expect(prompt).toContain("You are continuing ticket gh-1.");
  expect(prompt).toEndWith("Task 1");
  expect(r.has("gh-1.ended")).toBe(false);
});

test.each<[string, (r: Awaited<ReturnType<typeof stoppedRig>>) => void]>([
  ["answer.md", (r) => writeFileSync(r.run("gh-1", "answer.md"), ANSWER)],
  ["the sidecar's answerId", (r) => (writeFileSync(r.run("gh-1", "answer.md"), ANSWER), writeFileSync(join(root, "acme/web/gh-1.question"), JSON.stringify({ ...r.sidecar(), answerId: `ask:${r.sidecar().askId}` })))],
  ["question.md's removal", (r) => (writeFileSync(r.run("gh-1", "answer.md"), ANSWER), writeFileSync(join(root, "acme/web/gh-1.question"), JSON.stringify({ ...r.sidecar(), answerId: `ask:${r.sidecar().askId}` })), rmSync(r.run("gh-1", "question.md")))],
])("waiting: a crash right after the write of %s still restarts the session once with its answer", async (_what, wrote) => {
  const r = await stoppedRig();
  wrote(r);
  await r.pass();
  await r.pass();
  restarted(r);
});

test("waiting: a crash after the relaunch leaves the new session running and only removes the marker", async () => {
  const r = await stoppedRig();
  await r.pass();
  writeFileSync(waitMark(), "");
  const kills = r.kills();
  await r.pass();
  expect(r.kills()).toBe(kills);
  restarted(r);
});

test.each(["a message is delivered", "its agent fails", "the hub is down"])("waiting: a crash after the relaunch leaves a marker that goes even when %s, so the session's end is reported and nothing starts again", async (what) => {
  const r = await stoppedRig({ repo: { feedbackAuthors: ["op"] } });
  await r.pass();
  writeFileSync(waitMark(), "");
  if (what === "a message is delivered") {
    const { run } = r.io;
    r.io.run = async (argv, ...rest) => (argv[1] === "list-panes" ? { code: 0, out: `%5 0 ${join(root, "acme/web/gh-1.sh")}\n`, err: "" } : run(argv, ...rest));
    writeFileSync(join(root, "acme/web/gh-1.steer"), JSON.stringify({ seq: 0 }));
    r.tr.comments = async () => [{ id: "c-9", body: "also add a test", createdAt: new Date(Date.now() + 1000).toISOString(), author: "op" }];
  }
  if (what === "its agent fails") {
    writeFileSync(join(root, "acme/web/gh-1.agent"), "claude");
    claudeFile(join(root, "acme/web/gh-1"), "s.jsonl", JSON.stringify({ ...E.live.claudeModel, timestamp: new Date(Date.now() + 1000).toISOString() }));
  }
  if (what === "the hub is down") r.wire.cut = () => Promise.reject(new Error("connection refused"));
  await r.pass();
  r.wire.cut = undefined;
  if (what === "a message is delivered") expect(readFileSync(r.run("gh-1", "message.md"), "utf8")).toContain("also add a test");
  if (what === "its agent fails") expect(r.logs.some((l) => l.includes("stop gh-1: claude model"))).toBe(true);
  r.die();
  await r.pass();
  expect([r.opens(), r.has("gh-1.waiting"), r.has("gh-1.ended")]).toEqual([["acme/web/gh-1"], false, true]);
});

test("waiting: a session with a stale <ID>.ended keeps its window while its question waits", async () => {
  const r = waitingRig();
  writeFileSync(join(root, "acme/web/gh-1.ended"), "");
  await r.pass();
  r.age(15);
  await r.pass();
  expect([r.kills(), r.wins(), r.has("gh-1.waiting"), r.has("gh-1.ended")]).toEqual([0, ["acme/web/gh-1"], false, true]);
});

test("waiting: a PR opened for a stopped session takes its marker away even when the stop after the report fails", async () => {
  const r = await stoppedRig({ answered: false });
  r.live.pr = true;
  r.live.unlisted = () => r.task().state === "in_review";
  await r.pass();
  expect(r.logs.some((l) => l.includes("tmux windows unknown, so acme/web/gh-1 may still run"))).toBe(true);
  expect([r.task().state, r.has("gh-1.waiting")]).toEqual(["in_review", false]);
});

test("waiting: an answered session handed off by a call that crashed before it removed the marker is not restarted", async () => {
  const r = await stoppedRig();
  writeFileSync(join(root, "acme/web/gh-1.handoff"), "claude\n");
  await r.pass();
  expect([r.opens(), r.has("gh-1.waiting")]).toEqual([[], true]);
});

test("waiting: an answer that lands while the window is being stopped restarts the session next pass", async () => {
  const r = waitingRig();
  await r.pass();
  r.age(15);
  r.live.onKill = () => (writeFileSync(join(root, "acme/web/gh-1/uncommitted.txt"), "work"), r.answer());
  await r.pass();
  expect([r.wins(), r.has("gh-1.waiting")]).toEqual([[], true]);
  await r.pass();
  restarted(r);
});

test("waiting: a relaunch that fails keeps the marker and the answer, and the next pass tries again", async () => {
  const r = await stoppedRig();
  r.live.open = 1;
  await r.pass();
  expect([r.has("gh-1.waiting"), r.wins(), r.sidecar().answerId !== undefined, readFileSync(r.run("gh-1", "answer.md"), "utf8")]).toEqual([true, [], true, ANSWER]);
  expect(r.logs.some((l) => l.includes("restart gh-1 failed:"))).toBe(true);
  r.live.open = 0;
  r.live.onOpen = () => expect(r.has("gh-1.waiting")).toBe(true);
  const opened = r.opens().length;
  await r.pass();
  await r.pass();
  expect([r.opens().length - opened, r.has("gh-1.waiting"), r.wins(), r.task().state]).toEqual([1, false, ["acme/web/gh-1"], "working"]);
});

test("waiting: an unreachable hub at the relaunch opens no window and keeps the claim", async () => {
  const r = await stoppedRig();
  const { attempt_id } = r.task();
  r.wire.cut = (q, go) => (q.method === "GET" && /\/v1\/tasks\/T-\d+/.test(new URL(q.url).pathname) ? Promise.reject(new Error("connection refused")) : go());
  await r.pass();
  expect([r.opens(), r.has("gh-1.waiting"), r.task().attempt_id]).toEqual([[], true, attempt_id]);
  r.wire.cut = undefined;
  await r.pass();
  restarted(r);
});

test("waiting: an answered session with no free slot waits, and takes the next one before new work", async () => {
  const s: Ticket[] = [];
  const r = waitingRig({ ids: [1, 2], ready: s, runner: { maxConcurrent: 1 } });
  await r.pass();
  r.age(15);
  await r.pass();
  r.answer();
  s.push(ticket(3));
  await r.pass();
  expect([r.wins(), r.has("gh-1.waiting"), r.sidecar().answerId !== undefined, r.opens()]).toEqual([["acme/web/gh-2"], true, true, []]);
  // The slot frees between passes: the wait there asks the hub for nothing.
  r.live.onKill = () => {};
  r.die();
  const asked: unknown[] = [];
  const w = { ...r.worker(r.cfg, r.io), next: async (o: object) => (asked.push(o), []), refusedToken: () => "token_revoked" as const };
  await idle(r.cfg, r.io, w, 0, tenderFixture());
  expect(asked).toEqual([]);
  await r.pass();
  expect(r.opens()).toEqual(["acme/web/gh-1"]);
});

test("waiting: a repo at its own cap holds no host slot back for its answered session, and one freed there goes to that session", async () => {
  const r = waitingRig({ ids: [1, 2], repo: { maxConcurrent: 1 }, runner: { maxConcurrent: 3 } });
  await r.pass();
  r.age(15);
  await r.pass();
  r.answer();
  await r.pass();
  const asked: { max: number; kinds?: string[]; limits?: object }[] = [];
  const w = { ...r.worker(r.cfg, r.io), next: async (o: (typeof asked)[0]) => (asked.push(o), []), refusedToken: () => "token_revoked" as const };
  await idle(r.cfg, r.io, w, 0, tenderFixture());
  expect(asked.pop()).toMatchObject({ max: 2, kinds: [INTAKE_KIND] });
  r.die();
  await idle(r.cfg, r.io, w, 0, tenderFixture());
  expect(asked.pop()).toMatchObject({ max: 2, kinds: [INTAKE_KIND] });
  await r.pass();
  expect(r.opens()).toEqual(["acme/web/gh-1"]);
});

test("waiting: two answered sessions and one slot restart one, then the other", async () => {
  const r = waitingRig({ ids: [1, 2, 3], runner: { maxConcurrent: 2 } });
  await r.pass();
  for (const id of ["gh-1", "gh-2"]) r.age(15, id);
  await r.pass();
  expect(r.wins()).toEqual(["acme/web/gh-3"]);
  for (const id of ["gh-1", "gh-2"]) r.answer("yes", id);
  await r.pass();
  expect([r.opens(), r.has("gh-1.waiting"), r.has("gh-2.waiting")]).toEqual([["acme/web/gh-1"], false, true]);
  r.die();
  writeFileSync(join(root, "acme/web/gh-1.ended"), "");
  await r.pass();
  expect(r.opens()).toEqual(["acme/web/gh-1", "acme/web/gh-2"]);
});

test("waiting: the restart ignores a closed start window and the needs-human label, and still works once the key is gone", async () => {
  const at = (h: number) => `${String(new Date(Date.now() + h * 3_600_000).getUTCHours()).padStart(2, "0")}:00`;
  const r = await stoppedRig({ runner: { startWindow: { hours: `${at(3)}-${at(5)}`, timezone: "UTC" } } });
  r.cfg.releaseWaitingAfter = undefined;
  (await r.tr.listInProgress())[0]!.labels = ["needs-human"];
  await r.pass();
  restarted(r);
});

test("waiting: an answered session whose agent is paused waits for the pause's end, said once, and holds no slot back", async () => {
  const r = await stoppedRig({ runner: { maxConcurrent: 1 } });
  pauseAgent(r.cfg, r.io, "claude", "quota", Date.now() + 3_600_000, Date.now());
  writeFileSync(join(root, "acme/web/gh-1.agent"), "claude");
  await r.pass();
  await r.pass();
  expect([r.opens(), r.has("gh-1.waiting"), r.logs.filter((l) => l.includes("claude is paused until")).length]).toEqual([[], true, 1]);
  const asked: object[] = [];
  await idle(r.cfg, r.io, { ...r.worker(r.cfg, r.io), next: async (o: object) => (asked.push(o), []), refusedToken: () => "token_revoked" as const }, 0, tenderFixture());
  expect(asked).toMatchObject([{ max: 1 }]);
  clearPauses(r.cfg, r.io, "claude");
  await r.pass();
  restarted(r);
});

test("a start and a cleanup never delete a session's directories on the event loop", async () => {
  const dir = join(root, "acme/web");
  const own = [".claude", ".codex", ".antigravity", ".tmpdir"].map((x) => join(dir, `gh-1${x}`));
  const fill = () => own.forEach((d) => (mkdirSync(d, { recursive: true }), writeFileSync(join(d, "stale"), "")));
  const stale = () => own.filter((d) => existsSync(join(d, "stale")));
  const onLoop: string[] = [];
  const real = fs.rmSync;
  const rm = spyOn(fs, "rmSync").mockImplementation((p, o) => (own.includes(String(p)) && existsSync(p) && onLoop.push(String(p)), real(p, o)));
  try {
    fill();
    const { tr } = fakeTracker({ ready: [ticket(1)] });
    await pass(config(), fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a))).io, () => tr, tenderFixture());
    expect([stale(), existsSync(join(dir, "gh-1.claude/.claude.json"))]).toEqual([[], true]);
    fill();
    worktree("gh-1");
    await pass(config(), fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a))).io, () => fakeTracker({ done: ["gh-1"] }).tr, tenderFixture());
    expect(own.filter((d) => existsSync(d))).toEqual([]);
  } finally {
    rm.mockRestore();
  }
  expect(onLoop).toEqual([]);
});

// Session gh-1, launched `ago` minutes back, whose turn ended then with one message.
const idleRig = (o: Parameters<typeof waitingRig>[0] & { agent?: string; silent?: boolean; ago?: number } = {}) => {
  const r = waitingRig(o);
  rmSync(r.run("gh-1", "question.md"));
  const wt = join(root, "acme/web/gh-1");
  writeFileSync(`${wt}.sh`, "");
  writeFileSync(`${wt}.agent`, o.agent ?? "claude");
  const say = (text: string) => claudeFile(wt, "s.jsonl", JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
  const tx = o.silent ? undefined : say("Nothing left to change, ann@example.com.");
  const back = (minutes: number, ...files: string[]) => files.forEach((f) => utimesSync(f, new Date(Date.now() - minutes * 60_000), new Date(Date.now() - minutes * 60_000)));
  const idle = (minutes: number) => back(minutes, `${wt}.sh`, ...(tx ? [tx] : []));
  idle(o.ago ?? 31);
  const cgroup = `0::/user.slice/${scopeUnit(r.cfg, "acme/web", "gh-1")}`;
  const over = { ps: `100 1 3000 ${cgroup} sh gh-1.sh\n101 100 2999 ${cgroup} claude\n`, clients: "", split: false, noPs: false, fails: "", on: (_cmd: string) => {} };
  const { run } = r.io;
  r.io.run = async (argv, ...rest) => {
    const cmd = argv[0] === "ps" ? "ps" : argv[2] === "-a" ? "typing" : argv[1]!;
    over.on(cmd);
    if (cmd === over.fails) return { code: 1, out: "", err: "no" };
    if (cmd === "ps" && over.noPs) return { code: 1, out: "", err: "ps: cgroup:512: keyword not found" };
    const got = cmd === "ps" ? over.ps : cmd === "typing" ? over.clients : cmd === "capture-pane" ? "row above\nSign in to continue\n" : cmd === "list-panes" ? `%5 0 "exec '${wt}.sh'"\n${over.split ? "%6 0 bash\n" : ""}` : undefined;
    const res = await run(argv, ...rest);
    return got === undefined ? res : { code: 0, out: got, err: "" };
  };
  delete r.io.event;
  const lines = (cmd: string) => r.cmds.filter((c) => c.startsWith(`tmux ${cmd}`));
  // What reached the pane, not only the buffer.
  const typed = () => {
    let buffer = "";
    return r.cmds.flatMap((c) => (c.startsWith("tmux set-buffer") ? ((buffer = c.slice("tmux set-buffer -b tender-gh-1 -- ".length)), []) : c.startsWith("tmux paste-buffer") ? [buffer] : []));
  };
  const spawn = (args: string) => void (over.ps += `102 101 60 ${cgroup} ${args}\n`);
  const waited = (minutes = 15) => back(minutes, `${wt}.told`);
  const ago = (minutes: number) => Math.floor(Date.now() / 1000) - minutes * 60;
  const typing = () => void (over.clients = `@0 1 0 ${ago(1)} ${ago(1)}\n`);
  // Told, then silent for half of stallMinutes.
  const park = async () => (await r.pass(), waited(), await r.pass());
  return { ...r, wt, over, ago, say, spawn, idle, back, lines, typed, typing, waited, park, unpark: () => void (r.tickets[0]!.labels = []), parks: () => r.calls.filter((c) => c.startsWith("park")).length };
};
// Its window is never closed.
const kept = (r: ReturnType<typeof idleRig>) => [r.kills(), r.opens(), r.has("gh-1.waiting"), r.wins().includes("acme/web/gh-1")];
const KEPT = [0, [], false, true];

test("idle: half way a session whose turn ended with nothing handed in is told once; at the limit it is parked with its last message and its window kept", async () => {
  const r = idleRig({ ago: 14 });
  await r.pass();
  expect(r.typed()).toEqual([]);
  r.idle(16);
  await r.pass();
  await r.pass();
  expect([r.typed(), r.calls]).toEqual([[IDLE], []]);
  r.idle(31);
  r.waited();
  await r.pass();
  expect(r.calls).toEqual(["park gh-1", "comment gh-1 T-1: its agent ended its turn 31 minutes ago with no PR file and no question, so it was parked; comment here what it should do, then remove the park label (`needs-human` by default) to let it go on, or close the ticket if nothing is left to do. Last output:\n\n```\nNothing left to change, [redacted].\n```"]);
  await r.pass();
  await r.pass();
  expect([r.calls.length, r.typed(), kept(r), r.task()]).toMatchObject([2, [IDLE], KEPT, { attempt_id: 1, fence: 1 }]);
});

// gh-1 parked as idle beside gh-2 and gh-3, which wait for answers and hold both slots; `free` has the next pass stop gh-2 after it looked at gh-1.
const parkedBeside = async () => {
  const r = idleRig({ ids: [1, 2, 3], runner: { maxConcurrent: 2 }, ready: [ticket(4)] });
  await r.park();
  return { ...r, free: () => r.age(15, "gh-2"), claims: () => r.calls.filter((c) => c.startsWith("claim")) };
};

test("idle: a parked session frees its slot for new work, but past maxConcurrent parked ones each keeps one from it", async () => {
  const r = idleRig({ runner: { maxConcurrent: 1 }, ready: [ticket(2), ticket(3)] });
  await r.park();
  expect([r.parks(), r.wins(), kept(r)[0]]).toEqual([1, ["acme/web/gh-1", "acme/web/gh-2"], 0]);
  writeFileSync(join(root, "acme/web/gh-2.stall"), "idle:1");
  const wins = new Map(r.wins().map((n) => [n, "@0"]));
  expect([running(r.cfg, wins), overParked(r.cfg, wins), hasRoom(r.cfg, wins, "acme/web", 0)]).toEqual([0, 1, true]);
  r.tickets[0]!.labels = ["needs-human"];
  await r.pass();
  expect(r.wins()).toEqual(["acme/web/gh-1", "acme/web/gh-2"]);
});

test.each(["start:1", String(Date.now())])("a session parked with %s, as never started or stalled, keeps its slot", (stamp) => {
  const r = idleRig();
  writeFileSync(`${r.wt}.stall`, stamp);
  expect(running(r.cfg, new Map([["acme/web/gh-1", "@0"]]))).toBe(1);
});

test("idle: an unparked session waits for a free slot, and gets it before new work", async () => {
  const r = await parkedBeside();
  r.unpark();
  await r.pass();
  await r.pass();
  expect([r.typed(), r.claims()]).toEqual([[IDLE], []]);
  r.free();
  await r.pass();
  expect([r.wins(), r.typed(), r.claims()]).toEqual([["acme/web/gh-1", "acme/web/gh-3"], [IDLE], []]);
  await r.pass();
  expect([r.wins(), r.typed(), r.claims()]).toEqual([["acme/web/gh-1", "acme/web/gh-3"], [IDLE, UNPARKED], []]);
});

test("idle: with more sessions parked than slots, an unparked one still goes on", async () => {
  const r = idleRig({ ids: [1, 2, 3], runner: { maxConcurrent: 2 }, repo: { maxConcurrent: 1 } });
  for (const id of ["gh-1", "gh-2", "gh-3"]) writeFileSync(join(root, `acme/web/${id}.stall`), "idle:1");
  for (const t of r.tickets.slice(1)) t.labels = ["needs-human"];
  await r.pass();
  expect([r.typed(), running(r.cfg, new Map(r.wins().map((n) => [n, "@0"])))]).toEqual([[UNPARKED], 1]);
});

test("idle: an unparked session waits for its repo's own limit too, and a refused PR file wakes it no sooner", async () => {
  const r = idleRig({ ids: [1, 2], runner: { maxConcurrent: 3, releaseWaitingAfter: undefined }, repo: { maxConcurrent: 1 } });
  await r.park();
  r.unpark();
  await r.pass();
  writeFileSync(r.run("gh-1", "pr.md"), "not a title\n");
  await r.pass();
  expect(r.typed()).toEqual([IDLE]);
  r.cfg.repos["acme/web"]!.maxConcurrent = 2;
  await r.pass();
  expect([r.typed().length, r.typed()[1], running(r.cfg, new Map(r.wins().map((n) => [n, "@0"])))]).toEqual([2, expect.stringContaining("tender could not open your PR"), 2]);
});

test("idle: a session that hands in its PR while it waits for a slot holds none back", async () => {
  const r = await parkedBeside();
  r.unpark();
  await r.pass();
  r.live.pr = true;
  await r.pass();
  expect([r.task().state, readFileSync(`${r.wt}.stall`, "utf8")]).toEqual(["in_review", "unparked"]);
});

test.each([[true], [false]])("idle: a parked session given a comment takes its slot back in that pass, its park still on: %p", async (parked) => {
  const r = idleRig({ repo: { feedbackAuthors: ["op"] }, runner: { maxConcurrent: 1 } });
  writeFileSync(`${r.wt}.steer`, JSON.stringify({ seq: 0 }));
  r.back(40, `${r.wt}.steer`);
  await r.park();
  r.back(5, `${r.wt}.stall`);
  r.tr.comments = async () => [{ id: "c-9", body: "Use the other table", createdAt: new Date().toISOString(), author: "op" }];
  if (!parked) r.unpark();
  await r.pass();
  expect([r.typed(), running(r.cfg, new Map([["acme/web/gh-1", "@0"]]))]).toEqual([[IDLE, MESSAGE_POINTER], 1]);
});

test("idle: parked sessions count toward how many may be stopped while they wait", async () => {
  const r = idleRig({ ids: [1, 2], runner: { maxConcurrent: 1 } });
  await r.park();
  r.age(15, "gh-2");
  await r.pass();
  expect(r.wins()).toEqual(["acme/web/gh-1", "acme/web/gh-2"]);
});

test("idle: a session parked again while it waited for a slot holds none back", async () => {
  const r = await parkedBeside();
  r.unpark();
  await r.pass();
  r.tickets[0]!.labels = ["needs-human"];
  r.free();
  await r.pass();
  expect([r.typed(), r.claims()]).toEqual([[IDLE], ["claim gh-4"]]);
});

test("idle: a session that asks a question while it waited for a slot holds none back", async () => {
  const r = await parkedBeside();
  r.unpark();
  await r.pass();
  r.ask("Which DB?");
  r.free();
  await r.pass();
  expect([r.typed(), r.claims()]).toEqual([[IDLE], ["claim gh-4"]]);
});

test("idle: a parked session someone types to takes its slot back, its park still on", async () => {
  const r = idleRig();
  await r.park();
  const slots = () => running(r.cfg, new Map([["acme/web/gh-1", "@0"]]));
  expect(slots()).toBe(0);
  r.live.state = "working";
  await r.pass();
  expect([slots(), r.typed()]).toEqual([1, [IDLE]]);
});

test("idle: each removed park is told to a session still idle once, and starts its clock again: it is parked again with a new comment", async () => {
  const r = idleRig({ ago: 60 });
  await r.park();
  for (const parks of [1, 2]) {
    r.back(200, `${r.wt}.stall`);
    await r.pass();
    expect([r.parks(), r.typed().length]).toEqual([parks, parks]);
    r.unpark();
    await r.pass();
    await r.pass();
    expect([r.parks(), r.typed().length, r.typed().at(-1)]).toEqual([parks, parks + 1, UNPARKED]);
    r.back(29, `${r.wt}.stall`);
    await r.pass();
    expect(r.parks()).toBe(parks);
    r.back(31, `${r.wt}.stall`);
    await r.pass();
    expect([r.parks(), r.calls.filter((c) => c.startsWith("comment")).length]).toEqual([parks + 1, parks + 1]);
  }
  expect(kept(r)).toEqual(KEPT);
});

test("idle: an operator's comment reaches a parked session as any other, and no line about the removed park follows it", async () => {
  const r = idleRig({ repo: { feedbackAuthors: ["op"] } });
  writeFileSync(`${r.wt}.steer`, JSON.stringify({ seq: 0 }));
  r.back(40, `${r.wt}.steer`);
  await r.park();
  r.back(5, `${r.wt}.stall`);
  r.tr.comments = async () => [{ id: "c-9", body: "Use the other table", createdAt: new Date().toISOString(), author: "op" }];
  r.unpark();
  for (let i = 0; i < 4; i++) await r.pass();
  expect(readFileSync(r.run("gh-1", "message.md"), "utf8")).toBe('<message from="op" ticket="gh-1">\nUse the other table\n</message>\n');
  expect([r.typed(), r.parks()]).toEqual([[IDLE, MESSAGE_POINTER], 1]);
});

test.each<[string, boolean]>([["with the park still on", false], ["in the pass that sees the park removed", true]])("idle: an answer given %s is the only line sent; none about the park follows it", async (_when, together) => {
  const r = idleRig();
  await r.park();
  r.back(5, `${r.wt}.stall`);
  r.ask("Which DB?");
  await r.pass();
  r.answer();
  if (together) r.unpark();
  await r.pass();
  expect(r.typed()).toEqual([IDLE, POINTER]);
  r.unpark();
  for (let i = 0; i < 3; i++) await r.pass();
  expect([r.typed(), r.parks()]).toEqual([[IDLE, POINTER], 1]);
});

test("idle: a session at work when its park is removed gets no line, and none later for that park", async () => {
  const r = idleRig();
  await r.park();
  r.unpark();
  r.live.state = "working";
  await r.pass();
  r.live.state = "idle";
  await r.pass();
  expect(r.typed()).toEqual([IDLE]);
});

test.each<[string, (r: ReturnType<typeof idleRig>) => void]>([
  ["a background command runs", (r) => r.spawn("bun test")],
  ["its question is open", (r) => r.ask("Which DB?")],
  ["it waits on a prompt", (r) => void (r.live.state = "waiting")],
  ["a message was just given", (r) => writeFileSync(r.run("gh-1", "message.md"), "x")],
  ["its question file was just emptied, as while it is written", (r) => r.ask(" \n")],
  ["the ticket is handed off", (r) => writeFileSync(`${r.wt}.handoff`, "editor\n")],
  ["its PR file could not be sent yet", (r) => (writeFileSync(r.run("gh-1", "pr.md"), "feat: x"), void (r.live.lsRemote = 1))],
  ["a person parked it", (r) => void (r.tickets[0]!.labels = ["needs-human"])],
])("idle: a session is neither parked nor told while %s", async (_why, change) => {
  const r = idleRig();
  change(r);
  await r.pass();
  await r.pass();
  expect([r.parks(), r.typed()]).toEqual([0, []]);
});

test("idle: a blank question file is no question: its session is told and parked", async () => {
  const r = idleRig();
  r.ask(" \n\n");
  r.back(80, r.run("gh-1", "question.md"));
  await r.park();
  expect([r.typed(), r.parks()]).toEqual([[IDLE], 1]);
});

test("idle: where processes cannot be read, as on macOS, a session is told and parked too", async () => {
  const r = idleRig();
  r.over.noPs = true;
  await r.park();
  expect([r.typed(), r.parks()]).toEqual([[IDLE], 1]);
});

test("idle: an Antigravity session whose subagent still writes its conversation store is left alone", async () => {
  const r = idleRig({ agent: "antigravity", silent: true });
  const store = `${r.wt}.antigravity/.gemini/antigravity-cli/conversations/5b1c.db`;
  mkdirSync(join(store, ".."), { recursive: true });
  writeFileSync(store, "");
  writeFileSync(`${store}-wal`, "");
  r.back(40, store);
  r.back(5, `${store}-wal`);
  await r.pass();
  expect([r.parks(), r.typed()]).toEqual([0, []]);
  r.back(31, `${store}-wal`);
  await r.park();
  expect([r.parks(), r.typed()]).toEqual([1, [IDLE]]);
});

test("idle: a refused PR file is told to the session once, and named in the park when nothing follows", async () => {
  const r = idleRig({ ago: 1 });
  writeFileSync(r.run("gh-1", "pr.md"), "no conventional title");
  await r.pass();
  await r.pass();
  expect(r.typed()).toEqual([expect.stringMatching(/^tender could not open your PR: .+ Fix that, and write \.tender\/run\/pr\.md again/)]);
  r.idle(31);
  r.back(31, r.run("gh-1", "pr.md"));
  r.waited();
  await r.pass();
  expect(r.calls.filter((c) => c.startsWith("comment"))).toEqual([expect.stringContaining("tender refused its PR file: ")]);
  expect(r.typed()).toHaveLength(1);
});

test("idle: an unreadable phases file is told to the session once", async () => {
  const r = idleRig({ ago: 1 });
  writeFileSync(r.run("gh-1", "phases.json"), "{");
  await r.pass();
  await r.pass();
  expect(r.typed()).toEqual([expect.stringMatching(/^tender could not read your phases file: .+ Write \.tender\/run\/phases\.json again\.$/)]);
});

test.each<[string, (r: ReturnType<typeof idleRig>) => void, number]>([
  ["nothing was handed in", () => {}, 1],
  ["its PR file was refused", (r) => (writeFileSync(r.run("gh-1", "pr.md"), "\n"), r.back(60, r.run("gh-1", "pr.md"))), 1],
  ["its phases file was refused too", (r) => writeFileSync(r.run("gh-1", "phases.json"), "{"), 2],
])("idle: a session told past the limit, as after a sleep, has half of stallMinutes to answer, whether told that %s; it is told once and then parked", async (_what, change, lines) => {
  const r = idleRig({ ago: 60 });
  change(r);
  for (let i = 0; i < 4; i++) await r.pass();
  expect([r.parks(), r.typed().length]).toEqual([0, lines]);
  r.waited(14);
  await r.pass();
  expect(r.parks()).toBe(0);
  r.waited(15);
  await r.pass();
  expect([r.parks(), r.typed().length]).toEqual([1, lines]);
});

test("idle: a session told once that works a little and goes idle again is parked at the limit, not told again", async () => {
  const r = idleRig({ ago: 60 });
  await r.pass();
  r.waited(50);
  r.idle(16);
  await r.pass();
  expect([r.parks(), r.typed()]).toEqual([0, [IDLE]]);
  r.idle(31);
  await r.pass();
  expect([r.parks(), r.typed()]).toEqual([1, [IDLE]]);
});

test("idle: the park comment names the refused PR file whole, however long the last message is", async () => {
  const r = idleRig();
  writeFileSync(r.run("gh-1", "pr.md"), "\n");
  r.back(31, r.run("gh-1", "pr.md"));
  r.say("Checked it. ".repeat(200));
  r.idle(31);
  await r.park();
  const comment = r.calls.find((c) => c.startsWith("comment"))!;
  expect(comment).toContain("tender refused its PR file: pr.md: no title on its first line");
  expect(comment).toContain("Checked it. Checked it.");
});

test("idle: a secret at the cut of a long refusal is hidden whole, in the comment and in the line to the session", async () => {
  const key = join(root, "db-key");
  writeFileSync(key, "FAKE_PLAIN_SECRET_42\n", { mode: 0o600 });
  const r = idleRig({ repo: { secrets: { DB_KEY: { file: key, url: "https://db.example.com" } } } });
  writeFileSync(r.run("gh-1", "pr.md"), "feat: x\n");
  r.back(31, r.run("gh-1", "pr.md"));
  const { run } = r.io;
  r.io.run = async (argv, ...rest) => {
    const res = await run(argv, ...rest);
    return argv.includes("ls-remote") ? { code: 0, out: "abc refs/heads/agent/gh-1\n", err: "" } : argv.includes("repos/acme/web/pulls") ? { code: 1, out: "", err: `HTTP 422: ${"x".repeat(251)} FAKE_PLAIN_SECRET_42` } : res;
  };
  await r.park();
  expect([r.parks(), r.typed().length]).toEqual([1, 1]);
  expect(r.calls.at(-1)).toContain("tender refused its PR file: pr.md: gh api pulls: HTTP 422: xxx");
  expect([...r.calls, ...r.typed()].join("\n")).not.toContain("FAKE_PLAIN");
});

test.each<[string, (r: ReturnType<typeof idleRig>) => void, number]>([
  ["a person types in its window", (r) => r.typing(), 0],
  ["its window has a second pane nobody types in", (r) => void (r.over.split = true), 1],
  ["a server it started runs", (r) => r.spawn("bun dev"), 1],
])("idle: while %s, a refused PR or phases file is told only if nobody types", async (_why, change, told) => {
  for (const file of ["pr.md", "phases.json"]) {
    const r = idleRig({ ago: 60 });
    writeFileSync(r.run("gh-1", file), "\n");
    change(r);
    await r.pass();
    await r.pass();
    expect([file, r.parks(), r.typed().filter((l) => l.startsWith("tender could not")).length]).toEqual([file, 0, told]);
    rmSync(join(root, "acme"), { recursive: true });
  }
});

test.each<[string, string, (r: ReturnType<typeof idleRig>) => void]>([
  ["the idle line", IDLE, () => {}],
  ["a refused file's line", "tender could not open your PR: ", (r) => writeFileSync(r.run("gh-1", "pr.md"), "\n")],
])("idle: a person who starts typing while %s is prepared gets nothing pasted; it is sent once they stopped", async (_what, line, change) => {
  const r = idleRig();
  change(r);
  r.over.on = (cmd) => void (cmd === "set-buffer" && r.typing());
  await r.pass();
  expect([r.lines("set-buffer").length, r.typed(), r.lines("send-keys")]).toEqual([1, [], []]);
  r.over.on = () => {};
  r.over.clients = "";
  await r.pass();
  await r.pass();
  expect(r.typed()).toEqual([expect.stringContaining(line)]);
});

test("idle: a line whose buffer could not be set is sent at the next pass; one whose paste failed is not repeated", async () => {
  for (const [fails, sent] of [["set-buffer", 1], ["paste-buffer", 0]] as const) {
    const r = idleRig();
    r.over.fails = fails;
    await r.pass();
    r.over.fails = "";
    r.cmds.length = 0;
    await r.pass();
    await r.pass();
    expect([fails, r.typed().length, r.parks()]).toEqual([fails, sent, 0]);
    rmSync(join(root, "acme"), { recursive: true });
  }
});

test.each(["codex", "claude"])("idle: a %s session that never started gets no keys for a waiting comment and is parked with its pane at the limit; unparked, its window is closed and it starts again on its own prompt, once", async (agent) => {
  login(Date.now() + 2 * DAY);
  const r = idleRig({ agent, silent: true, ago: 16, repo: { feedbackAuthors: ["op"] }, runner: { maxConcurrent: 1 }, ready: [ticket(2)] });
  r.live.state = "unknown";
  writeFileSync(`${r.wt}.steer`, JSON.stringify({ seq: 0 }));
  r.back(40, `${r.wt}.steer`);
  r.tr.comments = async () => [{ id: "c-9", body: "!use the other table", createdAt: new Date(Date.now() - 60_000).toISOString(), author: "op" }];
  await r.pass();
  expect([r.parks(), r.typed()]).toEqual([0, []]);
  r.idle(31);
  await r.pass();
  await r.pass();
  expect([r.parks(), r.typed(), kept(r)]).toEqual([1, [], KEPT]);
  expect(r.calls[1]).toContain("its agent did not start within 31 minutes, perhaps for want of a network or a login on its runner");
  expect(r.calls[1]).toEndWith("```\nSign in to continue\n```");
  r.unpark();
  await r.pass();
  await r.pass();
  expect([r.kills(), r.opens(), r.wins(), r.parks(), r.task()]).toMatchObject([1, ["acme/web/gh-1"], ["acme/web/gh-1"], 1, { state: "working", attempt_id: 1 }]);
  expect(readFileSync(`${r.wt}.prompt.md`, "utf8")).toEndWith("Task 1");
  expect(readFileSync(`${r.wt}.prompt.md`, "utf8")).not.toContain("You are continuing");
  // The comment was not taken for delivered: the new session gets it.
  expect(JSON.parse(readFileSync(`${r.wt}.steer`, "utf8"))).toEqual({ seq: 0 });
});

test.each<[string, (r: ReturnType<typeof idleRig>, on: boolean) => void]>([
  ["a person types in it", (r, on) => (on ? r.typing() : void (r.over.clients = ""))],
  ["a second pane is open", (r, on) => void (r.over.split = on)],
])("idle: an agent that never started is parked also while %s, but its window is closed only afterwards", async (what, use) => {
  login(Date.now() + 2 * DAY);
  const r = idleRig({ silent: true });
  r.live.state = "unknown";
  use(r, true);
  await r.pass();
  expect([r.parks(), r.calls[1]!.includes("A second pane is open in its window")]).toEqual([1, what === "a second pane is open"]);
  expect(r.calls[1]!.includes("Sign in to continue")).toBe(what === "a second pane is open");
  r.unpark();
  await r.pass();
  await r.pass();
  expect([r.parks(), kept(r)]).toEqual([1, KEPT]);
  use(r, false);
  await r.pass();
  expect([r.kills(), r.opens()]).toEqual([1, ["acme/web/gh-1"]]);
});

test.each<[string, (r: ReturnType<typeof idleRig>) => void]>([
  ["its hooks now report it at work", (r) => void (r.live.fresh = "working")],
  ["it wrote its conversation store since the launch", (r) => (mkdirSync(join(`${r.wt}.antigravity/.gemini/antigravity-cli/conversations`), { recursive: true }), writeFileSync(`${r.wt}.antigravity/.gemini/antigravity-cli/conversations/5b1c.db`, ""))],
])("idle: one that started after all, as %s, keeps its window when its park is removed, and its clock starts again", async (_why, change) => {
  const r = idleRig({ agent: "antigravity", silent: true });
  r.live.state = "unknown";
  await r.pass();
  change(r);
  r.unpark();
  await r.pass();
  await r.pass();
  expect([r.parks(), r.typed(), kept(r)]).toEqual([1, [], KEPT]);
  r.live.fresh = undefined;
  r.idle(100);
  r.back(31, `${r.wt}.stall`, ...[`${r.wt}.antigravity/.gemini/antigravity-cli/conversations/5b1c.db`].filter(existsSync));
  await r.pass();
  expect(r.parks()).toBe(2);
});

const unstartedRig = async (agent = "codex") => {
  login(Date.now() + 2 * DAY);
  const r = idleRig({ agent, silent: true });
  r.live.state = "unknown";
  await r.pass();
  expect(r.calls[0]).toBe("park gh-1");
  r.unpark();
  return r;
};
const DEAD = "its session ended";

test.each<[string, (r: ReturnType<typeof idleRig>) => void, (r: ReturnType<typeof idleRig>) => void, number]>([
  ["its window cannot be closed", (r) => void (r.live.kill = 1), (r) => void (r.live.kill = 0), 2],
  ["its base branch cannot be fetched", (r) => void (r.over.fails = "-c"), (r) => void (r.over.fails = ""), 1],
  ["its new window does not open", (r) => void (r.live.open = 1), (r) => void (r.live.open = 0), 1],
])("idle: an unparked agent that never started is started again on its claim after a pass in which %s", async (_why, breaks, mends, kills) => {
  const r = await unstartedRig();
  breaks(r);
  await r.pass();
  mends(r);
  expect(r.wins()).toEqual(kills === 2 ? ["acme/web/gh-1"] : []);
  await r.pass();
  await r.pass();
  expect([r.wins(), r.kills(), r.has("gh-1.waiting"), r.has("gh-1.ended"), r.parks()]).toEqual([["acme/web/gh-1"], kills, false, false, 1]);
  expect(r.task()).toMatchObject({ state: "working", attempt_id: 1, fence: 1 });
  expect(r.calls.filter((c) => c.includes(DEAD))).toEqual([]);
  expect(readFileSync(`${r.wt}.prompt.md`, "utf8")).not.toContain("You are continuing");
});

// The runner's disk and windows as a kill right at that command leaves them, restored after the pass it interrupts.
test.each<[string, "kill-window" | "new-window", boolean]>([
  ["before its old window is closed", "kill-window", false],
  ["after its old window is closed", "kill-window", true],
  ["before its new window opens", "new-window", false],
  ["after its new window opens", "new-window", true],
])("idle: a runner killed %s starts an unparked agent that never started again once, on its claim", async (_when, at, done) => {
  const r = await unstartedRig();
  const dir = join(root, "acme/web");
  const saved = join(root, "saved");
  let shot = false;
  const { run } = r.io;
  const over = r.io.run;
  r.io.run = async (argv, ...rest) => {
    if (argv[1] !== at || shot) return over(argv, ...rest);
    shot = true;
    const res = done ? await run(argv, ...rest) : undefined;
    fs.cpSync(dir, saved, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    if (res) return res;
    throw new Error("killed");
  };
  await r.pass();
  expect(shot).toBe(true);
  rmSync(dir, { recursive: true });
  fs.cpSync(saved, dir, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  if (at === "kill-window" && done) r.die();
  const before = r.opens().length;
  await r.pass();
  await r.pass();
  expect([r.wins(), r.opens().length - before]).toEqual([["acme/web/gh-1"], at === "new-window" && done ? 0 : 1]);
  expect([r.has("gh-1.waiting"), r.has("gh-1.ended"), r.calls.filter((c) => c.includes(DEAD))]).toEqual([false, false, []]);
  expect(r.task()).toMatchObject({ state: "working", attempt_id: 1, fence: 1 });
});

test.each<[string, (r: ReturnType<typeof idleRig>, cmd: string) => void]>([
  ["a person starts typing while its pane is read", (r, cmd) => void (cmd === "capture-pane" && r.typing())],
  ["tmux does not say whether somebody types", (r) => void (r.over.fails = "typing")],
])("idle: an agent that never started is parked without its pane lines when %s", async (_what, change) => {
  const r = idleRig({ agent: "codex", silent: true });
  r.live.state = "unknown";
  r.over.on = (cmd) => change(r, cmd);
  await r.pass();
  expect([r.parks(), r.calls[1]!.includes("its agent did not start"), r.calls[1]!.includes("Sign in to continue")]).toEqual([1, true, false]);
});

test("idle: an agent that never started, parked again after its restart failed, starts once the second park is removed", async () => {
  const r = await unstartedRig();
  r.live.open = 1;
  await r.pass();
  r.live.open = 0;
  const failed = r.opens().length;
  r.tickets[0]!.labels = ["needs-human"];
  await r.pass();
  await r.pass();
  expect([r.wins(), r.opens().length, r.has("gh-1.waiting")]).toEqual([[], failed, true]);
  r.unpark();
  await r.pass();
  await r.pass();
  expect([r.wins(), r.opens().length, r.has("gh-1.waiting")]).toEqual([["acme/web/gh-1"], failed + 1, false]);
});

test.each<[string, (at: (minutes: number) => number) => string, boolean]>([
  ["types in it", (at) => `@0 1 0 ${at(60)} ${at(1)}`, true],
  ["typed in it, then went to another window", (at) => `@7 1 0 ${at(1)} ${at(1)}\n@0 0 1 ${at(2)} ${at(1)}`, true],
  ["typed in it, then detached, long ago", (at) => `@0 1 0 ${at(31)} ${at(31)}`, false],
  ["left it before its agent stopped and types elsewhere", (at) => `@7 1 0 ${at(1)} ${at(1)}\n@0 0 2 ${at(31)} ${at(1)}`, false],
  ["never opened it and types elsewhere", (at) => `@7 1 0 ${at(1)} ${at(1)}\n@0 0 0 ${at(1)} ${at(1)}`, false],
])("idle: a person who %s", async (_what, rows, held) => {
  const r = idleRig();
  r.over.clients = rows((minutes) => Math.floor(Date.now() / 1000) - minutes * 60);
  await r.pass();
  expect(r.typed()).toEqual(held ? [] : [IDLE]);
});

test.each([["idle", 40, false], ["idle", 100, true], ["working", 40, false], ["working", 100, true]] as const)("a park of a session quiet for 90 minutes while %s, last typed in %i minutes ago, quotes its window: %p", async (state, typed, shown) => {
  const r = idleRig({ silent: state === "idle", agent: state === "idle" ? "antigravity" : "claude", ago: 90 });
  r.live.state = state;
  r.over.clients = `@0 1 0 ${r.ago(typed)} ${r.ago(typed)}\n`;
  await (state === "idle" ? r.park() : r.pass());
  expect([r.parks(), r.calls.join("\n").includes("Sign in to continue")]).toEqual([1, shown]);
});

test("a session quiet at work gets no resume prompt while a person types in its window", async () => {
  const r = idleRig({ ago: 16 });
  r.live.state = "working";
  r.typing();
  await r.pass();
  expect(r.typed()).toEqual([]);
  r.over.clients = "";
  await r.pass();
  expect(r.typed()).toEqual([expect.stringContaining("If a command is hung")]);
});

test("idle: an unparked agent that never started keeps its window while a command runs in it", async () => {
  const r = await unstartedRig();
  r.spawn("bun test");
  await r.pass();
  expect(kept(r)).toEqual(KEPT);
  r.over.ps = r.over.ps.split("\n").slice(0, 2).join("\n");
  await r.pass();
  expect([r.kills(), r.opens()]).toEqual([1, ["acme/web/gh-1"]]);
});

test("idle: an Antigravity session whose hooks do not report but that wrote its store is told nothing and parked as idle, not as one that never started", async () => {
  const r = idleRig({ agent: "antigravity", silent: true, ago: 90 });
  r.live.state = "unknown";
  const store = `${r.wt}.antigravity/.gemini/antigravity-cli/conversations/5b1c.db`;
  mkdirSync(join(store, ".."), { recursive: true });
  writeFileSync(store, "");
  r.back(29, store);
  await r.pass();
  expect(r.parks()).toBe(0);
  r.back(31, store);
  r.spawn("bun test");
  await r.pass();
  expect(r.parks()).toBe(0);
  r.over.ps = "";
  await r.pass();
  expect([r.parks(), r.typed()]).toEqual([1, []]);
  expect(r.calls[1]).toContain("its session reports no state and wrote nothing for 31 minutes");
});

test.each(["codex", "claude"])("idle: a %s session that wrote its transcript but whose state is unknown is told nothing and parked as idle at the limit, not while it is in use; unparked, it is left alone until its clock runs out again", async (agent) => {
  const r = idleRig({ agent, silent: true, ago: 90 });
  r.live.state = "unknown";
  const sessions = `${r.wt}.codex/sessions`;
  if (agent === "codex") mkdirSync(sessions, { recursive: true });
  const tx = agent === "codex" ? join(sessions, "s.jsonl") : claudeFile(r.wt, "s.jsonl");
  if (agent === "codex") writeFileSync(tx, `${JSON.stringify({ type: "session_meta", payload: { cwd: r.wt } })}\n`);
  const held = async () => (await r.pass(), expect([r.parks(), r.typed()]).toEqual([0, []]));
  r.back(29, tx);
  await held();
  r.back(31, tx);
  const ps = r.over.ps;
  r.spawn("bun test");
  await held();
  r.over.ps = ps;
  r.typing();
  await held();
  r.over.clients = "";
  r.ask("Which DB?");
  await held();
  rmSync(r.run("gh-1", "question.md"));
  rmSync(`${r.wt}.question`, { force: true });
  writeFileSync(r.run("gh-1", "pr.md"), "feat: x\n");
  await held();
  rmSync(r.run("gh-1", "pr.md"));
  await r.pass();
  expect([r.parks(), r.typed()]).toEqual([1, []]);
  expect(r.calls.at(-1)).toContain("its session reports no state and wrote nothing for 31 minutes");
  r.back(60, `${r.wt}.stall`);
  r.unpark();
  await r.pass();
  await r.pass();
  expect([r.parks(), r.typed(), kept(r)]).toEqual([1, [], KEPT]);
  r.back(31, `${r.wt}.stall`);
  await r.pass();
  expect([r.parks(), r.typed(), kept(r)]).toEqual([2, [], KEPT]);
});

test("idle: once told, a session is not looked at with ps or tmux again until it can be parked", async () => {
  const r = idleRig({ ago: 16 });
  await r.pass();
  expect(r.typed()).toEqual([IDLE]);
  const seen: string[] = [];
  r.over.on = (cmd) => void (["ps", "typing"].includes(cmd) && seen.push(cmd));
  await r.pass();
  expect(seen).toEqual([]);
  r.idle(31);
  r.waited();
  await r.pass();
  expect([seen, r.parks()]).toEqual([["ps", "typing"], 1]);
});

test("idle: a command that ends while a session past its limit is looked at does not get it parked untold", async () => {
  const r = idleRig({ ago: 90 });
  const idle = r.over.ps;
  r.spawn("bun test");
  let reads = 0;
  r.over.on = (cmd) => void (cmd === "ps" && ++reads > 1 && (r.over.ps = idle));
  await r.pass();
  expect([r.parks(), r.typed()]).toEqual([0, []]);
  await r.pass();
  expect([r.parks(), r.typed()]).toEqual([0, [IDLE]]);
});

test("idle: a dry run logs the restart of an unparked agent that never started, and changes nothing", async () => {
  const r = await unstartedRig();
  r.io.dry = true;
  await r.pass();
  expect(r.logs.join("\n")).toContain("restarted acme/web/gh-1: it never started");
  expect(kept(r)).toEqual(KEPT);
});

test("idle: a session parked idle whose state is lost afterwards is not parked or started again as one that never started", async () => {
  const r = idleRig({ agent: "antigravity", silent: true });
  await r.park();
  expect(r.parks()).toBe(1);
  r.live.state = "unknown";
  r.back(60, `${r.wt}.stall`, `${r.wt}.told`);
  r.unpark();
  await r.pass();
  await r.pass();
  expect([r.parks(), r.typed(), kept(r)]).toEqual([1, [IDLE], KEPT]);
  r.back(31, `${r.wt}.stall`);
  await r.pass();
  expect([r.parks(), r.typed(), kept(r)]).toEqual([2, [IDLE], KEPT]);
  expect(r.calls.filter((c) => c.includes("did not start"))).toEqual([]);
});

test.each<[string, (r: ReturnType<typeof idleRig>) => void]>([
  ["a PR file", (r) => writeFileSync(r.run("gh-1", "pr.md"), "feat: x\n")],
  ["a question", (r) => r.ask("Which DB?")],
])("idle: %s written while the park is prepared holds it off", async (_what, write) => {
  const r = idleRig();
  await r.pass();
  r.waited();
  r.over.on = (cmd) => void (cmd === "typing" && write(r));
  await r.pass();
  expect(r.parks()).toBe(0);
});
