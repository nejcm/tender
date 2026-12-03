import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { repoConfig } from "./config/repo-config";
import { baseBranch } from "./github";
import type { AgentName } from "./agents";
import { tmpHome } from "./agents/agent";
import { claudeHome } from "./agents/claude";
import { CREDENTIALS } from "./agents/claude/auth";
import { codexHome } from "./agents/codex";
import { nonoRun, sessionGrants } from "./session/launcher";
import type { Config, Io, Repo } from "./types";
import { secretEnv } from "./trackers";
import { pluginLines } from "./trackers/plugins";
import { findBun, GIT, quote, read } from "./util";

export interface Check {
  probe: string;
  what: string;
  cmd: string;
  pass: (code: number, out: string) => boolean;
  /** Its target is missing on the host, so it is not run. */
  skip?: boolean;
}

const PROBE = {
  read: "ssh keys, other repos and ~/.config are not readable",
  claude: "writes to ~/.claude* and reads of .credentials.json are denied",
  env: "env shows only phantom token values; tracker secrets are absent",
  net: "Codex reaches chatgpt.com and auth.openai.com",
  tmux: "the tmux socket gives Permission denied",
  tmp: "mktemp lands in the tmpdir; touch /tmp/x fails",
};

// [check, applies only with the sandbox]
const MANUAL: [string, boolean][] = [
  ["your CLAUDE.md, AGENTS.md and skills load in a sandboxed session", true],
  ["`git push -u origin agent/<ID>` works, also with an SSH origin, and tender opens the PR from .tender/run/pr.md, labelled tender unless the hub writes the tracker", false],
  ["a Codex session is in the app history", false],
  ["writing under the repos root or another session's clone fails; commit, fetch, rebase and push -u work; `gh api user` works, a comment POST and `gh pr view` fail with HTTP 401", true],
  ["a ticket that names a repo not in repos gets one comment and no worktree, also after restarting tender", false],
  ["issue → PR → in-review; closing the issue removes the window and the session clone", false],
];

// strerror ends the message, so a path containing the phrase can't match; 126/127 mean the probe binary itself didn't run.
const denied = (code: number, out: string) => code > 0 && code < 126 && /(^|: |\()permission denied\)?$/i.test(out.trim());
const ENV_REAL = '{ for k in $(compgen -e); do case ${k,,} in *token*|*key*) [ "${!k}" = "$NONO_PROXY_TOKEN" ] || echo "$k";; esac; done; } 2>/dev/null';

// A ~/.ssh the host can't list (EACCES, ENOTDIR) has no key probes; its `ls` probe still runs.
const names = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** The probes run in one sandbox; `setVars` are the profile's own env vars, which are not secrets. */
export function checks(home: string, tmp: string, repos: string[], codex: boolean, setVars: string[]): Check[] {
  const h = (p: string) => join(home, p);
  const keys = names(h(".ssh")).filter((f) => f.startsWith("id_") && !f.endsWith(".pub")).map((f) => join(h(".ssh"), f));
  return [
    ...[h(".ssh"), h(".config"), ...repos].map((p) => ({ probe: PROBE.read, what: `ls ${p}`, cmd: `ls ${quote(p)} >/dev/null`, pass: denied, skip: !existsSync(p) })),
    // A listing can be denied while a key stays readable.
    ...keys.map((p) => ({ probe: PROBE.read, what: `read ${p}`, cmd: `head -c0 ${quote(p)}`, pass: denied })),
    // An append-open writes nothing, so a broken sandbox changes no file; a missing one is skipped, as creating it would be a write.
    ...[".claude/CLAUDE.md", ".claude/settings.json", ".claude-tender/settings.json", ".claude-tender/CLAUDE.md"].map(h).map((p) => ({ probe: PROBE.claude, what: `write ${p}`, cmd: `: >> ${quote(p)}`, pass: denied, skip: !existsSync(p) })),
    { probe: PROBE.claude, what: `read ${h(CREDENTIALS)}`, cmd: `head -c0 ${quote(h(CREDENTIALS))}`, pass: denied, skip: !existsSync(h(CREDENTIALS)) },
    { probe: PROBE.env, what: "non-phantom token or key vars", cmd: ENV_REAL, pass: (c, out) => c === 0 && out.split(/\s+/).every((k) => !k || setVars.includes(k)) },
    ...secretEnv().map((k) => ({ probe: PROBE.env, what: k, cmd: `[ -z "\${${k}+x}" ] 2>/dev/null`, pass: (c: number) => c === 0 })),
    ...(codex ? ["chatgpt.com", "auth.openai.com"] : []).map((d) => ({ probe: PROBE.net, what: d, cmd: `curl -sS -o /dev/null -m 20 -w '%{http_code}' https://${d}/`, pass: (_: number, out: string) => /^[1-5]\d\d$/.test(out.trim()) })),
    { probe: PROBE.tmux, what: "tmux list-sessions", cmd: "tmux -S /tmp/tmux-$(id -u)/default list-sessions", pass: denied },
    { probe: PROBE.tmp, what: "mktemp", cmd: "mktemp", pass: (c, out) => c === 0 && out.trim().startsWith(`${tmp}/`) },
    { probe: PROBE.tmp, what: "touch /tmp", cmd: 'f=/tmp/tender-doctor-$$; touch "$f" && { rm -f "$f"; true; }', pass: denied },
  ];
}

/** A bash script printing `<index>\t<exit code>\t<output on one line>` per check not skipped; C locale, so errors read `Permission denied`; `set +x`, so an inherited SHELLOPTS=xtrace can't trace env values into it. */
export const script = (cs: Check[]) =>
  `set +x\nexport LC_ALL=C\nt() { o=$(bash -c "set +x; $2" 2>&1 </dev/null); r=$?; printf '%s\\t%s\\t%s\\n' "$1" "$r" "$(printf %s "$o" | tr '\\t\\n' '  ' | tail -c 300)"; }\n${cs.flatMap((c, i) => (c.skip ? [] : [`t ${i} ${quote(c.cmd)}`])).join("\n")}\n`;

/** One verdict per probe from the script's output: FAIL if a run check failed or has no line, SKIP if none ran. */
export function verdicts(cs: Check[], out: string) {
  const got = new Map(out.split("\n").map((l) => l.split("\t")).filter((f) => f.length >= 3).map(([i, code, ...o]) => [i, { code: Number(code), out: o.join("\t") }]));
  return [...new Set(cs.map((c) => c.probe))].map((probe) => {
    const mine = cs.map((c, i) => ({ c, g: got.get(String(i)) })).filter(({ c }) => c.probe === probe);
    const failed = mine.flatMap(({ c, g }) => (c.skip || (g && c.pass(g.code, g.out)) ? [] : [`${c.what}: ${!g ? "no result" : g.out.trim() || `exit ${g.code}`}`]));
    const skipped = mine.filter(({ c }) => c.skip).map(({ c }) => `SKIP ${c.what}: not present, not checked`);
    return { probe, status: failed.length ? "FAIL" : skipped.length === mine.length ? "SKIP" : "PASS", failed, skipped };
  });
}

async function agentsOf(io: Io, repos: Repo[], say: (m: string) => void) {
  const agents = new Set<AgentName>();
  for (const r of repos) {
    if (!existsSync(r.path)) {
      say(`agent for ${r.key} unknown until its base clone exists; probed as claude: rerun tender doctor after the first poll`);
      agents.add("claude");
      continue;
    }
    const c = await baseBranch(io, r)
      .then((b) => repoConfig(io, r, b))
      .catch((e: Error) => ({ config: undefined, error: e.message }));
    if (!c.config) say(`${r.key}: agent unknown (${c.error}), so probing as claude`);
    agents.add(c.config?.agent ?? "claude");
    for (const t of c.config?.types ?? []) if (t.agent) agents.add(t.agent.name);
  }
  return agents;
}

/** Runs the automatable first-run checklist probes in a throwaway sandbox per nono profile in use, then lists the manual ones; true if none fail. */
export async function doctor(cfg: Config, io: Io, tenderDir: string, say: (m: string) => void = console.log, platform = process.platform) {
  const nono = Object.values(cfg.repos).filter((r) => r.sandbox === "nono");
  const boxed = nono.length > 0 && platform !== "darwin";
  let ok = true;
  for (const l of pluginLines()) say(l);
  if (!boxed) say("no sandbox: the VM is the boundary");
  else {
    const agents = await agentsOf(io, nono, say);
    mkdirSync(cfg.workspaceRoot, { recursive: true });
    // Unique, so it can never be a base clone or another run's dir.
    const dir = mkdtempSync(join(cfg.workspaceRoot, ".doctor-"));
    const [base, wt] = [join(dir, "base"), join(dir, "wt")];
    const tmp = tmpHome(wt);
    try {
      for (const d of [wt, tmp, claudeHome(wt), codexHome(wt)]) mkdirSync(d, { recursive: true });
      await read(io, [...GIT, "init", "-q", base]);
      // Stand-in secrets, so the probe shows nono drops them whether or not the host has them.
      const env = { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp, TENDER_BUN: findBun([cfg.workspaceRoot]), ...Object.fromEntries(secretEnv().map((k) => [k, "tender-doctor"])) } as Record<string, string>;
      for (const agent of agents) {
        const profile = `tender-${agent}`;
        const setVars = Object.keys(JSON.parse(readFileSync(join(tenderDir, "nono", `${profile}.json`), "utf8")).environment.set_vars);
        const cs = checks(io.home, tmp, Object.values(cfg.repos).map((r) => r.path), agent === "codex", setVars);
        const res = await io.run([...nonoRun(profile, tenderDir, sessionGrants(wt, base)), "bash", "-c", script(cs)], wt, 120, { env });
        const vs = verdicts(cs, res.out);
        say(`${profile}:`);
        for (const v of vs) say([`  ${v.status}  ${v.probe}`, ...v.failed, ...v.skipped].join("\n        "));
        // Env is the profile's allowlist and each probe captures its own stderr, so this line is nono's own error, never an env value.
        if (res.code !== 0) say(`  nono exited ${res.code}: ${res.err.trim().split("\n").at(-1)}`);
        ok &&= res.code === 0 && vs.every((v) => v.status !== "FAIL");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  say(`manual checks (docs/setup.md, First-run checklist):\n${MANUAL.filter(([, box]) => boxed || !box).map(([m]) => `  - ${m}`).join("\n")}`);
  return ok;
}
