import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { validRepo } from "./config/config";
import { OUTCOMES } from "./hub/tasks";
import { AGENT_NAMES, DEVICE_AUTH, EXPIRES, type AgentName } from "./agents";
import { toolNames } from "./handoff/registry";
import { MESSAGE_KINDS, NATIVE_ID } from "./protocol";
import { DEFAULT_DAYS } from "./stats";
import { clean, COMPILED, TENDER_DIR } from "./util";

const AUTH_USAGE = `auth ${AGENT_NAMES.join(" | ")} | auth ${DEVICE_AUTH.join(" | ")} --device-auth | auth --env [${AGENT_NAMES.join(" | ")}]`;
const USAGE = `usage: ${COMPILED ? "tender" : "bun tender.ts"} <command> [--config tender.json] [--no-plugins]
  runner run
  runner tail <ID | owner/repo/ID> [-n 20] [--no-follow]
  runner open <ID | owner/repo/ID> [--tool ${toolNames().join("|")}] [--exec]
  runner resume <ID | owner/repo/ID>
  runner doctor
  runner notify-test
  ${AUTH_USAGE}
  auth ${EXPIRES.join(" | ")} --expires <YYYY-MM-DD>
  status [--all] [--json]
  watch [--interval 2] [--plain]
  intake [owner/repo:rule | host:rule | host:owner/repo:rule | rule] [--dry-run]
  prs [--dry-run]
  stats [--days 90] [--by type|agent] [--json]
  check [path] [--config tender.json]
  hub serve | owner-token <name> | revoke-owner <name> | link <name> <tracker> <user> owner|allowlisted|other | backup | restore <file>
  agent new <name> [--owner <name>] [--force] [--interactive] [--repos <owner/repo,…>] [--kinds <kind,…>] [--labels <label,…>]
  agent revoke <name>
  pool new <name> --max <n> [--owner <name>] [--repos <owner/repo,…>] [--kinds <kind,…>] [--labels <label,…>]
  pool ls
  pool revoke <name> [<instance>]
  join (<code> | --pool) [--hub <url>]
  task new <owner/repo> <title> [--body <text> | --body-file <path>] [--ticket <n|KEY-n|T-n>] [--ref <system:id>] [--for me] [--areas <name,…>] [--paths <glob,…>]
  task ls [--state <state>] [--repo <owner/repo>] [--for me] [--open]
  task show | cancel | reopen | park | unpark <T-12 | ENG-12 | system:id>
  task claim <T-12 | ENG-12 | system:id> [--areas <name,…>] [--paths <glob,…>]
  task renew <task> --attempt <n> --fence <n>
  task report <task> working|in_review|failed --attempt <n> --fence <n> [--pr <url>]
  task status [<task>] <text>
  msg [<task>] question|finding|handoff|status <body> [--reply-to <message id>] [--mention holder,owner]
  msg ls [<task>]
  feed [--after <event id>] [--task <T-12 | ENG-12 | system:id>] [--no-follow]
  asks [answer <id> <answer> | release <id> | refuse <id>]
  inbox [--after <n>]
  team [--json]
  why <T-12 | ENG-12 | system:id> [--json]
  node
  private
  share
  hook ${AGENT_NAMES.join(" | ")} [--print]
  hook install ${AGENT_NAMES.join(" | ")}
  service run | intake | prs | hub | node | backup [--print]
  --version
  --help, or <command> --help`;
export const usageOf = (cmd?: string) => {
  const [head, ...lines] = USAGE.split("\n");
  const own = cmd === undefined ? [] : lines.filter((l) => l.split(" ")[2] === cmd);
  return [head, ...(own.length ? own : lines)].join("\n");
};
export const VALUED = ["--config", "--interval", "-n", "--tool", "--days", "--by", "--owner", "--body", "--body-file", "--ticket", "--ref", "--state", "--repo", "--attempt", "--fence", "--pr", "--after", "--for", "--task", "--areas", "--paths", "--hub", "--max", "--repos", "--kinds", "--labels", "--reply-to", "--mention", "--expires"];
export const CMD_FLAGS: Record<string, string[]> = {
  runner: [],
  "runner tail": ["-n", "--no-follow"],
  "runner open": ["--tool", "--exec"],
  auth: ["--env", "--device-auth", "--expires"],
  status: ["--all", "--json"],
  watch: ["--interval", "--plain"],
  intake: ["--dry-run"],
  prs: ["--dry-run"],
  stats: ["--days", "--by", "--json"],
  check: [],
  hub: [],
  agent: ["--owner", "--force", "--interactive", "--repos", "--kinds", "--labels"],
  "agent revoke": [],
  pool: [],
  "pool new": ["--owner", "--max", "--repos", "--kinds", "--labels"],
  join: ["--hub", "--pool"],
  task: [],
  "task new": ["--body", "--body-file", "--ticket", "--ref", "--for", "--areas", "--paths"],
  "task claim": ["--areas", "--paths"],
  "task ls": ["--state", "--repo", "--for", "--open"],
  "task renew": ["--attempt", "--fence"],
  "task report": ["--attempt", "--fence", "--pr"],
  "task status": [],
  feed: ["--after", "--task", "--no-follow"],
  asks: [],
  inbox: ["--after"],
  team: ["--json"],
  why: ["--json"],
  msg: ["--reply-to", "--mention"],
  "msg ls": [],
  node: [],
  private: [],
  share: [],
  hook: ["--print"],
  "hook install": [],
  service: ["--print"],
};
const TASK = ["<task>"];
export const SUBCOMMANDS: Record<string, Record<string, string[]>> = {
  runner: { run: [], tail: ["<ID>"], open: ["<ID>"], resume: ["<ID>"], doctor: [], "notify-test": [] },
  auth: Object.fromEntries(AGENT_NAMES.map((n) => [n, []])),
  hub: { serve: [], "owner-token": ["<name>"], "revoke-owner": ["<name>"], link: ["<name>", "<tracker>", "<user>", "<trust>"], backup: [], restore: ["<file>"] },
  agent: { new: ["<name>"], revoke: ["<name>"] },
  pool: { new: ["<name>"], ls: [], revoke: ["<name>"] },
  task: { new: ["<owner/repo>", "<title>"], ls: [], show: TASK, claim: TASK, cancel: TASK, reopen: TASK, park: TASK, unpark: TASK, renew: TASK, report: [...TASK, "<outcome>"], status: ["<text>"] },
  hook: { ...Object.fromEntries(AGENT_NAMES.map((n) => [n, []])), install: ["<cli>"] },
  asks: { answer: ["<id>", "<answer>"], release: ["<id>"], refuse: ["<id>"] },
  service: { run: [], intake: [], prs: [], hub: [], node: [], backup: [] },
};
export const flagsFor = (cmd: string, sub?: string) => CMD_FLAGS[`${cmd} ${sub}`] ?? CMD_FLAGS[cmd];
const FLAGS = ["--config", "--no-plugins", ...Object.values(CMD_FLAGS).flat()];
const TARGETED: Record<string, string> = { join: "a <code>", why: "a <task>" };
// `setInterval` fires at once past 2 ** 31 - 1 ms.
const MAX_INTERVAL = Math.floor((2 ** 31 - 1) / 1000);
const TRUSTS = ["owner", "allowlisted", "other"];
export const USER_CONFIG = ".config/tender/tender.json";
// A tracker plugin may print any word as a ticket's ID, so only the hub can tell a wrong one.
const isTask = (s: string) => /^\S+$/.test(s) || /^[a-z][a-z0-9_-]{0,31}:.+$/.test(s);
const A_TASK = "a task is T-<n>, its ticket's ID as status shows it (ENG-12, or owner/repo/ENG-12) or <system>:<external id>";
const count = (v: string | undefined, min: number, max = Number.MAX_SAFE_INTEGER) => v === undefined || (/^\d+$/.test(v) && Number(v) >= min && Number(v) <= max);

export const same = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

// A config names commands to run and where tokens go, so ./tender.json counts only in tender's own checkout; the tender.ts check rules out the directory above a copied binary.
// Plugins load, and operator intake rules run, only for a config named with --config or the user config, never for a found one; --no-plugins carries the plugin rule into generated commands, whose --config selects the config for intake.
export const configPath = (vals: Map<string, string>, cwd = ".", tenderDir = TENDER_DIR) => {
  const configured = vals.has("--config");
  const user = join(homedir(), USER_CONFIG);
  const here = join(cwd, "tender.json");
  const present = !configured && existsSync(here);
  const found = present && existsSync(join(tenderDir, "tender.ts")) && same(cwd, tenderDir);
  return { path: resolve(vals.get("--config") ?? (found ? here : user)), configured, found, plugins: !found && !vals.has("--no-plugins"), ignored: present && !found && !same(here, user) };
};

function scan(argv: string[]) {
  const pos: string[] = [];
  let bad: string | undefined;
  let help = false;
  const vals = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith("-")) pos.push(a);
    else if (a === "--help" || a === "-h") help = true;
    // Its name only: an inline value may be a secret.
    else if (!FLAGS.includes(a)) {
      const name = a.replace(/=.*/s, "");
      bad ??= FLAGS.includes(name) ? `use \`${name}${VALUED.includes(name) ? " <value>" : ""}\`; \`=\` values are not supported` : `unknown flag ${name}${/^--?[\w-]+$/.test(name) ? "" : "; put -- before text that starts with a dash"}`;
    }
    else if (!VALUED.includes(a)) vals.set(a, "");
    else if (!argv[i + 1] || FLAGS.includes(argv[i + 1]!.replace(/=.*/s, ""))) bad ??= `${a} needs a value`;
    else vals.set(a, argv[++i]!);
  }
  return { pos, vals, help, bad };
}
/** The command `argv` names, also when its arguments are refused. */
export const commandOf = (argv: string[]) => scan(argv).pos[0];

export function parseArgs(argv: string[]) {
  const { pos, vals, help, bad } = scan(argv);
  const [cmd, id, ...extra] = pos;
  const fail = (error: string) => ({ error: clean(error, 1000) });
  // Before any diagnostic that echoes an argument: on join anything like a pool secret, elsewhere an issued one.
  if (argv.some((a) => (cmd === "join" ? /(^|=)tdp_/ : /(^|=)tdp_[\w-]{32}$/).test(a))) return fail("a pool secret is never an argument: pass it in TENDER_POOL_SECRET or on stdin to tender join --pool");
  if (cmd === "help") return { help: true as const, cmd: id };
  // `CMD_FLAGS` also keys the subcommands, as "task ls".
  if (cmd !== undefined && (cmd.includes(" ") || !Object.hasOwn(CMD_FLAGS, cmd))) return fail(`unknown command ${cmd}`);
  if (help) return { help, cmd };
  if (bad) return fail(bad);
  if (!cmd) return fail("missing <command>");
  // Never echoes an operand: one may be a secret.
  if (cmd === "auth" && (pos.length > 2 || (id === undefined ? !vals.has("--env") : !Object.hasOwn(SUBCOMMANDS.auth!, id)))) return fail(`usage: ${AUTH_USAGE}`);
  if (cmd === "auth" && vals.has("--device-auth") && (!DEVICE_AUTH.includes(id as AgentName) || vals.has("--env"))) return fail(`--device-auth takes only \`auth ${DEVICE_AUTH.join(" | ")}\`, without --env`);
  if (cmd === "auth" && vals.has("--expires") && (!EXPIRES.includes(id as AgentName) || vals.has("--env"))) return fail(`--expires takes only \`auth ${EXPIRES.join(" | ")}\`, without --env, which reads the end date from env`);
  // A bare `asks` lists them.
  const subs = (cmd === "asks" && id === undefined) || cmd === "auth" ? undefined : SUBCOMMANDS[cmd];
  const want = subs && id !== undefined && Object.hasOwn(subs, id) ? subs[id]! : undefined;
  const allowed = flagsFor(cmd, id)!;
  const wrong = [...vals.keys()].find((f) => !allowed.includes(f) && f !== "--config" && f !== "--no-plugins");
  if (wrong) return fail(`${want || CMD_FLAGS[`${cmd} ${id}`] ? `${cmd} ${id}` : cmd} does not take ${wrong}`);
  if (cmd === "join" && vals.has("--pool") && id !== undefined) return fail("join --pool reads the pool secret from TENDER_POOL_SECRET or stdin, never an argument");
  if (TARGETED[cmd] && id === undefined && !(cmd === "join" && vals.has("--pool"))) return fail(`${cmd} needs ${TARGETED[cmd]}`);
  if (subs && (!want || extra.length < want.length)) return fail(`usage: ${want ? [cmd, id, ...want].join(" ") : Object.entries(subs).map(([s, a]) => [cmd, s, ...a].join(" ")).join(" | ")}`);
  const stray = want ? extra[want.length + ((cmd === "task" && id === "status") || (cmd === "pool" && id === "revoke") ? 1 : 0)] : cmd === "msg" || cmd === "auth" ? undefined : cmd === "check" || cmd === "intake" || TARGETED[cmd] ? extra[0] : id;
  if (stray !== undefined) return fail(`unexpected argument ${stray}`);
  if (cmd === "task") {
    const [target, outcome] = extra;
    if (id === "new" && (!validRepo(target) || !outcome!.trim())) return fail("usage: task new <owner/repo> <title>");
    if (want![0] === "<task>" && !isTask(target!)) return fail(`${target}: ${A_TASK}`);
    if (id === "report" && !Object.hasOwn(OUTCOMES, outcome!)) return fail(`outcome must be one of ${Object.keys(OUTCOMES).join(", ")}`);
    if (id === "status" && extra.length === 2 && !isTask(target!)) return fail(`${target}: ${A_TASK}`);
    if (id === "status" && (!extra.at(-1)!.trim() || (extra.length === 1 && NATIVE_ID.test(target!.toUpperCase())))) return fail("usage: task status [<task>] <text>");
    const ref = vals.get("--ref");
    if (ref !== undefined && !/^[a-z][a-z0-9_-]{0,31}:./.test(ref)) return fail("--ref must be <system>:<external id>, e.g. github:acme/web#12");
    if ((id === "renew" || id === "report") && !(vals.has("--attempt") && vals.has("--fence"))) return fail(`task ${id} needs --attempt and --fence`);
    if (!count(vals.get("--attempt"), 1) || !count(vals.get("--fence"), 1)) return fail("--attempt and --fence must be positive integers");
  }
  if (cmd === "asks" && id !== undefined && !/^\d+$/.test(extra[0]!)) return fail(`${extra[0]}: an ask id is a number`);
  if (cmd === "why" && !isTask(id!)) return fail(`${id}: ${A_TASK}`);
  if (cmd === "msg") {
    const all = pos.slice(id === "ls" ? 2 : 1);
    const max = id === "ls" ? 1 : 3;
    if (all.length < max - 1 || all.length > max || (id !== "ls" && all.length === 2 && !(MESSAGE_KINDS as readonly string[]).includes(all[0]!))) return fail("usage: msg [<task>] <kind> <body> | msg ls [<task>]");
    if (all.length === max && !isTask(all[0]!)) return fail(`${all[0]}: ${A_TASK}`);
  }
  if (cmd === "pool" && id === "new" && !(vals.has("--max") && count(vals.get("--max"), 1))) return fail("pool new needs --max <n>, 1 or more");
  if (!count(vals.get("--reply-to"), 1)) return fail("--reply-to must be a message id");
  const repos = vals.get("--repos")?.split(",");
  if (repos && !repos.every(validRepo)) return fail("--repos must be owner/repo,… with no spaces");
  for (const f of ["--kinds", "--labels"]) {
    const xs = vals.get(f)?.split(",").map((x) => x.trim());
    if (xs?.some((x) => !x)) return fail(`${f} must be a comma-separated list with no empty entries`);
    if (xs) vals.set(f, xs.join(","));
  }
  if (cmd === "hook" && id === "install" && !(AGENT_NAMES as readonly string[]).includes(extra[0]!)) return fail(`usage: hook install ${AGENT_NAMES.join(" | ")}`);
  if (cmd === "hub" && id === "link") {
    const trust = extra[3];
    if (!TRUSTS.includes(trust!)) return fail(`trust must be one of ${TRUSTS.join(", ")}`);
  }
  if (!count(vals.get("--after"), 0)) return fail(`--after must be ${cmd === "inbox" ? "a page offset" : "an event id"}, 0 or more`);
  if (vals.has("--for") && vals.get("--for") !== "me") return fail("--for takes me");
  if (vals.has("--task") && !isTask(vals.get("--task")!)) return fail(`${vals.get("--task")}: ${A_TASK}`);
  const tool = vals.get("--tool");
  if (tool !== undefined && !toolNames().includes(tool)) return fail(`--tool must be one of ${toolNames().join(", ")}`);
  const interval = Number(vals.get("--interval") ?? 2);
  if (!/^\d+(\.\d+)?$/.test(vals.get("--interval") ?? "2") || interval < 1 || interval > MAX_INTERVAL) return fail(`--interval must be a number of seconds from 1 to ${MAX_INTERVAL}`);
  const n = Number(vals.get("-n") ?? 20);
  if (!count(vals.get("-n"), 1, 10_000)) return fail("-n must be an integer from 1 to 10000");
  const days = Number(vals.get("--days") ?? DEFAULT_DAYS);
  if (!count(vals.get("--days"), 1, 3650)) return fail("--days must be an integer from 1 to 3650");
  if (vals.has("--by") && !["type", "agent"].includes(vals.get("--by")!)) return fail("--by takes type or agent");
  return { cmd, id, interval, n, days, tool, name: subs ? extra[0] : undefined, args: extra, opts: Object.fromEntries(vals), owner: vals.get("--owner"), ...configPath(vals) };
}
