import type { Row } from "../src/ui/status";
import { afterEach, beforeEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_TOKEN, claudeDir } from "../src/session/agents";
import { CREDENTIALS } from "../src/session/claude-auth";
import { parseConfig } from "../src/config/config";
import { canonCache, labelCache } from "../src/github";
import { hatchCache } from "../src/review/merge";
import { configCache } from "../src/config/repo-config";
import { type Adapter, register, type SourceBase } from "../src/trackers";
import { INTAKE, PHASES, type Config, type FullTracker, type GitHubSource, type Io, type LinearSource, type Ticket, type TicketComment, type Tracker } from "../src/types";
import { TENDER_DIR, GIT, hasLabel } from "../src/util";

export let root: string;
/** What the fake git serves as `.tender/<name>` at `origin/<base>`; reset per test. */
export let repoFiles: Record<string, string> = {};
export let baseSha = "a".repeat(40);
export const setBaseSha = (sha: string) => void (baseSha = sha);
// Called per test file: bun shares this module across files, so top-level hooks would only bind to the first.
/** A Claude session record for this test process, as Claude writes it under `<dir>/sessions`. */
export function session(dir: string, o: object) {
  const stat = readFileSync("/proc/self/stat", "utf8");
  const procStart = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, procStart, kind: "interactive", startedAt: 1, ...o }));
}

export function useTempRoot() {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tender-test-"));
    mkdirSync(join(root, ".claude-tender"));
    writeFileSync(join(root, CLAUDE_TOKEN), "tok");
    mkdirSync(join(root, ".claude"));
    writeFileSync(join(root, CREDENTIALS), JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, refreshTokenExpiresAt: Date.now() + 7 * 86_400_000, scopes: ["user:inference"] } }));
    canonCache.clear();
    labelCache.clear();
    configCache.clear();
    hatchCache.clear();
    repoFiles = {};
    baseSha = "a".repeat(40);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
}

export const gh = (c: Config = config()) => c.sources[0] as GitHubSource;
export const lin = (c: Config, i = 0) => c.sources[i] as LinearSource;
export const src = (over: object = {}) => ({ name: "web", tracker: "github", ...over });
export const raw = (over: object = {}) => ({
  host: "box",
  workspaceRoot: root,
  defaults: { sandbox: "nono" },
  repos: [{ name: "acme/web", path: join(root, "src-web") }],
  sources: [src()],
  ...over,
});
export const config = (over: object = {}): Config => parseConfig(raw(over), TENDER_DIR);
export const web = (c: Config) => c.repos["acme/web"]!;
export const ticket = (n: number, repo = "acme/web"): Ticket => ({ id: `gh-${n}`, ref: String(n), title: `Fix thing ${n}`, body: "body; rm -rf ~ $(whoami)", url: `https://x/${n}`, repo });

export function fakeTracker(s: { ready?: Ticket[]; inProgress?: Ticket[]; inReview?: Ticket[]; done?: string[]; canceled?: string[]; deleted?: string[]; globalIds?: boolean; readyToMerge?: boolean; markers?: Record<string, string>; views?: Record<string, { title?: string; body?: string; labels?: string[]; open?: boolean }>; blocked?: Record<string, string[] | Error>; comments?: Record<string, TicketComment[]> }) {
  const calls: string[] = [];
  const subs: { ref: string; title: string; body?: string }[] = [];
  const asked: string[] = [];
  const tr: FullTracker = {
    globalIds: s.globalIds ?? false,
    restartHint: () => "remove the in-progress label",
    describe: () => "fake",
    listReady: async () => s.ready ?? [],
    listInProgress: async () => s.inProgress ?? [],
    listInReview: async () => s.inReview ?? [],
    closed: async (id, repo) => {
      const has = (l?: string[]) => (l ?? []).some((d) => d === id || d === `${repo}#${id}`);
      return has(s.canceled) ? "canceled" : has(s.deleted) ? "deleted" : has(s.done) ? "done" : undefined;
    },
    claim: async (t) => void calls.push(`claim ${t.id}`),
    toReview: async (t, note, go) => {
      await go?.();
      calls.push(`review ${t.id} ${note}`);
      for (const x of s.inReview ?? []) if (x.id === t.id) x.readyToMerge = undefined;
    },
    ...(s.readyToMerge && {
      toReadyToMerge: async (t: Ticket, note: string) => {
        calls.push(`ready ${t.id} ${note}`);
        for (const x of s.inReview ?? []) if (x.id === t.id) x.readyToMerge = true;
      },
    }),
    done: async (t) => void calls.push(`done ${t.id}`),
    park: async (t, go) => {
      await go?.();
      calls.push(`park ${t.id}`);
      for (const x of [...(s.inProgress ?? []), ...(s.inReview ?? [])]) if (x.id === t.id) x.labels = [...(x.labels ?? []), "needs-human"];
    },
    parked: async (t) => [...(s.inProgress ?? []), ...(s.inReview ?? [])].some((x) => x.id === t.id && hasLabel(x.labels, "needs-human")),
    comment: async (t, b) => {
      calls.push(`comment ${t.id} ${b}`);
      if (s.comments) (s.comments[t.id] ??= []).push({ id: `c-${calls.length}`, body: b, createdAt: new Date().toISOString(), author: "tender" });
    },
    comments: async (t) => s.comments?.[t.id] ?? [],
    ownComments: (t, since) => tr.comments(t, since),
    createPhase: async (t, title, body) => (calls.push(`create ${t.id} ${title}`), subs.push({ ref: `sub-${calls.length}`, title, body }), `sub-${calls.length}`),
    createTicket: async (t, title, body) => (calls.push(`file ${t.id} ${title} | ${body}`), `https://x/acme/web/issues/${calls.length}`),
    fileTicket: async (target, title, body, labels) => (calls.push(`intake ${target.repo} ${title} [${labels}] | ${body}`), `https://github.com/${target.repo}/issues/${100 + calls.length}`),
    findMarker: async (_target, m) => s.markers?.[m],
    reopen: async (t) => void calls.push(`reopen ${t.id}`),
    view: async (t) => ({ title: `Ticket ${t.id}`, body: "body", labels: [], open: true, ...s.views?.[t.id] }),
    blockers: async (t) => {
      asked.push(t.id);
      const b = s.blocked?.[`${t.repo}#${t.id}`] ?? s.blocked?.[t.id] ?? [];
      if (b instanceof Error) throw b;
      return b;
    },
    addLabels: async (t, labels) => void calls.push(`label ${t.id} [${labels}]`),
    listPhases: async () => subs.map((x) => ({ body: "", ...x })),
    setPhase: async (_t, ref, st) => void calls.push(`set ${ref} ${st}`),
  };
  return { tr, calls, subs, asked };
}

const OPTIONAL: string[] = [...PHASES, ...INTAKE, "ownComments", "createTicket", "blockers", "toReadyToMerge", "linkPr"];
/** `tr` with every optional capability removed: a tracker that implements only the required core. */
export const requiredOnly = (tr: Tracker): Tracker => Object.fromEntries(Object.entries(tr).filter(([k]) => !OPTIONAL.includes(k))) as unknown as Tracker;

export type OddSource = SourceBase & { space: string };
const oddRef = (n: string, repo?: string): Ticket => ({ id: `odd-${n}`, ref: `r${n}`, externalId: `ODD-${n}`, title: "", body: "", url: `https://odd.example/t?key=ODD-${n}`, repo });
export const oddTicket = (n: number, repo = "acme/web"): Ticket => ({ ...oddRef(String(n), repo), title: `Odd ${n}`, body: "odd body" });
/** A tracker shaped like none of the built-ins: local id `odd-7`, external id `ODD-7`, ref `r7`, URL `https://odd.example/t?key=ODD-7`, escaping `NEEDLE`, and no optional capabilities beyond parsing, making and URL recovery. */
export function oddAdapter(tr: Tracker = requiredOnly(fakeTracker({}).tr)): Adapter<OddSource> {
  return {
    apiVersion: 1,
    system: "odd",
    parse: (raw, at, check) => (check(typeof raw.space === "string" && raw.space, `${at}.space: non-empty string`), { space: raw.space as string }),
    parseRepo: (raw, at, check) => (check(typeof (raw as any)?.space === "string", `${at}.space: string`), { spaceKey: String((raw as any)?.space).toUpperCase() }),
    make: () => tr,
    ticket: (_s, externalId) => {
      const n = /^ODD-(\d+)$/.exec(externalId)?.[1];
      return n ? oddRef(n) : undefined;
    },
    ownsId: (id) => /^odd-\d+$/i.test(id),
    fromUrl: (_s, url, repo) => {
      const n = /^https:\/\/odd\.example\/t\?key=ODD-(\d+)$/.exec(url)?.[1];
      return n ? oddRef(n, repo) : undefined;
    },
    label: (t) => t.id.toUpperCase(),
    escape: (text) => text.replaceAll("NEEDLE", "[odd escaped]"),
    secretEnv: ["ODD_TOKEN", "ODDHOOK_KEY"],
  };
}
/** Runs `f` with the odd adapter registered, making `tr`. */
export async function withOdd<T>(f: () => T | Promise<T>, tr?: Tracker): Promise<T> {
  const off = register(oddAdapter(tr));
  try {
    return await f();
  } finally {
    off();
  }
}

export function fakeIo(respond: (argv: string[]) => { code?: number; out?: string; err?: string } | undefined = () => undefined, dry = false) {
  const cmds: string[] = [];
  const logs: string[] = [];
  const io: Io = {
    dry,
    home: root,
    fetch: (() => Promise.reject(new Error("no network"))) as any,
    log: (m) => logs.push(m),
    run: async (full) => {
      if (full[0] === "git" && full.slice(0, GIT.length).join("\0") !== GIT.join("\0")) throw new Error(`git without the GIT prefix: ${full.join(" ")}`);
      const argv = full[0] === "git" ? ["git", ...full.slice(GIT.length)] : full;
      cmds.push(argv.join(" "));
      const r =
        respond(argv) ??
        (argv[1] === "repo" && argv[2] === "view" ? { out: JSON.stringify({ nameWithOwner: argv[3], defaultBranchRef: { name: "main" } }) } : gitTree(argv) ?? (argv[5] === "--git-common-dir" ? { out: join(realpathSync(argv[2]!), ".git") + "\n" } : argv[4] === "get-url" ? { out: "https://github.com/acme/web.git\n" } : {}));
      if (argv[1] === "repo" && argv[2] === "clone" && !r.code) mkdirSync(argv[4]!, { recursive: true });
      if (argv[0] === "git" && argv[5] === "clone" && !r.code) mkdirSync(join(argv.at(-1)!, ".git"), { recursive: true });
      return { code: r.code ?? 0, out: r.out ?? "", err: r.err ?? (r.code ? "boom" : "") };
    },
  };
  return { io, cmds, logs };
}

const oid = (name: string) => Buffer.from(name).toString("hex").padEnd(40, "0");
function gitTree(argv: string[]): { code?: number; out?: string; err?: string } | undefined {
  if (argv[0] !== "git") return;
  if (argv[3] === "rev-parse" && argv.at(-1)?.endsWith("^{commit}")) return { out: `${baseSha}\n` };
  if (argv[3] === "ls-tree" && argv[4] !== "-r") return { out: Object.keys(repoFiles).length ? `040000 tree ${oid(".tender")}\t.tender\0` : "" };
  if (argv[3] === "ls-tree") return { out: Object.entries(repoFiles).map(([n, t]) => `100644 blob ${oid(n)} ${Buffer.byteLength(t)}\t.tender/${n}\0`).join("") };
  if (argv[3] === "cat-file") return { out: Object.entries(repoFiles).find(([n]) => oid(n) === argv[5])?.[1] };
}

export async function withLinearKey<T>(fn: () => Promise<T>) {
  const prev = process.env.LINEAR_API_KEY;
  process.env.LINEAR_API_KEY = "k";
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = prev;
  }
}

export const worktree = (id: string, source = "web", repo = "acme/web") => {
  mkdirSync(join(root, repo, id), { recursive: true });
  if (!existsSync(join(root, repo, id, ".git"))) mkdirSync(join(root, repo, id, ".git"));
  writeFileSync(join(root, repo, `${id}.source`), source);
  if (!existsSync(join(root, repo, `${id}.agent`))) writeFileSync(join(root, repo, `${id}.agent`), "claude");
};
export const claudeFile = (wt: string, name: string, ...lines: string[]) => {
  const cd = claudeDir(wt);
  mkdirSync(cd, { recursive: true });
  writeFileSync(join(cd, name), [JSON.stringify({ type: "user", cwd: wt }), ...lines, ""].join("\n"));
  return join(cd, name);
};
export const writePhases = (id: string, phases: unknown) => {
  worktree(id);
  mkdirSync(join(root, "acme/web", id, ".tender/run"), { recursive: true });
  writeFileSync(join(root, "acme/web", id, ".tender/run/phases.json"), typeof phases === "string" ? phases : JSON.stringify(phases));
};
export const phase = (key: string, status: unknown, over: object = {}) => ({ key, title: `Do ${key}`, body: "b", status, ...over });

// Activity defaults to now: a window with recent output, so never idle.
export const windowsOut = (names: string[], at = Math.floor(Date.now() / 1000)) => ({ out: names.map((n, i) => `@${i} ${at} ${n}`).join("\n") });
export const noPr = (argv: string[]) => (argv[1] === "pr" ? { out: "[]" } : undefined);

export const two = (over: object = {}) =>
  config({ maxConcurrent: 4, repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api"), ...over }], sources: [src({ name: "gh" }), src({ name: "lin", tracker: "linear", team: "ENG" })] });

export const statusRow = (over: Partial<Row> = {}): Row => ({
  id: "PER-1",
  repo: "acme/web",
  agent: "claude",
  type: null,
  session: "running",
  state: "working",
  stateSince: null,
  waitingFor: null,
  startedAt: null,
  runtimeMs: 3_600_000,
  idleMs: 5_000,
  phases: { done: 1, total: 3, items: [{ key: "a", title: "Do a", status: "done" }, { key: "b", title: "Do b", status: "in-progress" }, { key: "c", title: "Do c", status: "todo" }] },
  pr: "https://github.com/acme/web/pull/4",
  merge: null,
  ready: false,
  parked: null,
  transcript: null,
  window: "@1",
  ...over,
});

/** The tracker secret names, spelled out so tests do not mirror `TRACKER_SECRETS`. */
export const SECRETS = ["LINEAR_API_KEY", "JIRA_EMAIL", "JIRA_API_TOKEN", "GITHUB_WEBHOOK_SECRET", "LINEAR_WEBHOOK_SECRET", "PLANE_API_KEY", "PLANE_WEBHOOK_SECRET"];

/** Runs `fn` with every tracker secret set in tender's own env; returns the env each matching command was given. */
export async function envOf(match: (argv: string[]) => boolean, fn: (io: Io) => Promise<unknown>, io: Io) {
  const prev = SECRETS.map((k) => [k, process.env[k]] as const);
  for (const k of SECRETS) process.env[k] = "s3cret";
  const seen: Record<string, string>[] = [];
  const run = io.run;
  io.run = (argv, cwd, secs, opts) => (match(argv) && seen.push({ ...(opts?.env ?? (process.env as Record<string, string>)) }), run(argv, cwd, secs, opts));
  try {
    await fn(io);
  } finally {
    for (const [k, v] of prev) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  return seen;
}

export const PLANE = "https://plane.acme.test";
export const PLANE_PID = "00000000-0000-4000-8000-0000000000aa";
export const PLANE_BOT = "00000000-0000-4000-8000-0000000000b0";
const planeUuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export type PlaneItem = { seq: number; name?: string; description_html?: string; labels?: string[]; assignees?: string[]; state?: string; priority?: string; updated_at?: string; project?: string; blockedBy?: number[] };
export type PlaneNote = { id: string; comment_html: string; created_at: string; actor: string };
const PLANE_STATES = [["Backlog", "backlog"], ["Todo", "unstarted"], ["In Progress", "started"], ["In Review", "started"], ["Ready to merge", "started"], ["Done", "completed"], ["Cancelled", "cancelled"]].map(([name, group], i) => ({ id: `st-${i}`, name: name!, group: group! }));

/** A Plane v1 API as v1.5.1 answers it, over `items` (labels and states by name), with every request in `reqs`. */
export function planeWorld(items: PlaneItem[], notes: Record<number, PlaneNote[]> = {}, users: Record<string, string> = { [PLANE_BOT]: "tender" }) {
  const reqs: { method: string; path: string; body?: any }[] = [];
  const { io, logs } = fakeIo();
  const state = { down: false };
  const labels = new Map([["agent", "lb-agent"], ["needs-human", "lb-needs-human"]]);
  const links: Record<number, string[]> = {};
  const nameOf = (id: string) => [...labels].find(([, v]) => v === id)?.[0] ?? id;
  const st = (name = "Todo") => PLANE_STATES.find((s) => s.name === name)!;
  const user = (id: string) => ({ id, display_name: users[id] ?? id });
  const bean = (i: PlaneItem, expand: string[]) => ({
    id: planeUuid(i.seq),
    sequence_id: i.seq,
    name: i.name ?? `Fix ${i.seq}`,
    description_html: i.description_html ?? "<p>repo: acme/web</p>",
    priority: i.priority ?? "medium",
    updated_at: i.updated_at ?? "2026-11-28T10:00:00.000000Z",
    state: expand.includes("state") ? st(i.state) : st(i.state).id,
    labels: (i.labels ?? ["agent"]).map((n) => (expand.includes("labels") ? { id: labels.get(n) ?? n, name: n } : (labels.get(n) ?? n))),
    assignees: (i.assignees ?? []).map((a) => (expand.includes("assignees") ? user(a) : a)),
    project: expand.includes("project") ? { id: i.project ?? PLANE_PID, identifier: i.project ? "OPS" : "ENG" } : (i.project ?? PLANE_PID),
  });
  const page = (all: object[], q: URLSearchParams) => {
    const per = Number(q.get("per_page") ?? 1000);
    const at = Number((q.get("cursor") ?? `${per}:0:0`).split(":")[1]);
    const results = all.slice(at * per, (at + 1) * per);
    return Response.json({ next_cursor: `${per}:${at + 1}:0`, next_page_results: all.length > (at + 1) * per, count: results.length, total_count: all.length, results });
  };
  const notFound = () => Response.json({ error: "The requested resource does not exist." }, { status: 404 });
  io.fetch = (async (url: string, init: any) => {
    const [path = "", query = ""] = url.replace(`${PLANE}/api/v1/`, "").split("?");
    const q = new URLSearchParams(query);
    const expand = (q.get("expand") ?? "").split(",");
    const body = init.body && JSON.parse(init.body);
    reqs.push({ method: init.method, path: query ? `${path}?${query}` : path, ...(body && { body }) });
    if (init.headers["X-API-Key"] !== "pk") return Response.json({ detail: "Given API token is not valid" }, { status: 401 });
    if (state.down) return Response.json({ error: "down" }, { status: 503 });
    if (path === "users/me/") return Response.json(user(PLANE_BOT));
    if (path === "workspaces/acme/projects/") return page([{ id: PLANE_PID, identifier: "ENG" }], q);
    const pp = `workspaces/acme/projects/${PLANE_PID}/`;
    if (path === `${pp}states/`) return page(PLANE_STATES, q);
    if (path === `${pp}labels/` && init.method === "GET") return page([...labels].map(([name, id]) => ({ id, name })), q);
    if (path === `${pp}labels/`) return Response.json({ error: "You don't have the required permissions." }, { status: 403 });
    if (path === `${pp}work-items/` && init.method === "GET") return page([...items].sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "")).map((i) => bean(i, expand)), q);
    if (path === `${pp}work-items/`) {
      const i: PlaneItem = { seq: 100 + items.length, name: body.name, description_html: body.description_html, labels: (body.labels ?? []).map(nameOf), state: "Backlog" };
      items.push(i);
      return Response.json(bean(i, []), { status: 201 });
    }
    const byKey = /^workspaces\/acme\/work-items\/ENG-(\d+)\/$/.exec(path)?.[1];
    const [, pid, id, rest = ""] = /^workspaces\/acme\/projects\/([\w-]+)\/work-items\/([\w-]+)\/(.*)$/.exec(path) ?? [];
    const i = items.find((x) => (byKey ? x.seq === Number(byKey) : planeUuid(x.seq) === id && (x.project ?? PLANE_PID) === pid));
    if (!byKey && !id) return Response.json({ error: "Page not found." }, { status: 404 });
    if (!i || i.state === "archived") return notFound();
    if (rest === "" && init.method === "GET") return Response.json(bean(i, expand));
    if (rest === "" && init.method === "PATCH") {
      if (body.state) i.state = PLANE_STATES.find((s) => s.id === body.state)!.name;
      if (body.labels) i.labels = body.labels.map(nameOf);
      if (body.assignees) i.assignees = body.assignees;
      return Response.json(bean(i, []));
    }
    if (rest === "comments/" && init.method === "POST") {
      (notes[i.seq] ??= []).unshift({ id: `cm-${reqs.length}`, comment_html: body.comment_html, created_at: "2026-11-28T10:00:00.000000Z", actor: PLANE_BOT });
      return Response.json({ id: notes[i.seq]![0]!.id }, { status: 201 });
    }
    if (rest === "comments/") return page((notes[i.seq] ?? []).map((c) => ({ ...c, actor: expand.includes("actor") ? user(c.actor) : c.actor, created_by: c.actor })), q);
    if (rest === "links/" && init.method === "GET") return page((links[i.seq] ?? []).map((u, n) => ({ id: `ln-${n}`, url: u })), q);
    if (rest === "links/") {
      if (links[i.seq]?.includes(body.url)) return Response.json({ error: "URL already exists for this Issue" }, { status: 400 });
      (links[i.seq] ??= []).push(body.url);
      return Response.json({ id: "ln" }, { status: 201 });
    }
    if (rest === "relations/") return Response.json({ blocking: [], blocked_by: (i.blockedBy ?? []).map((n) => ({ project_id: items.find((x) => x.seq === n)?.project ?? PLANE_PID, issue_id: planeUuid(n) })), duplicate: [], relates_to: [] });
    return Response.json({ error: `unexpected ${init.method} ${path}` }, { status: 400 });
  }) as any;
  return { io, logs, reqs, state, links, uuid: planeUuid, writes: () => reqs.filter((r) => r.method !== "GET").length };
}
