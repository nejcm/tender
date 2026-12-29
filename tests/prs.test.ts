import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenPr } from "../src/forges/forge";
import { agentTicket, classify, nativeEnds, prs } from "../src/prs";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { cancel, propose } from "../src/hub/tasks";
import type { Tracker } from "../src/types";
import { config, fakeIo, fakeTracker, raw, root, src, useTempRoot, windowsOut } from "./helpers";
import { parseConfig } from "../src/config/config";

useTempRoot();

const NOW = Date.parse("2026-06-01T00:00:00Z");
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const pr = (n: number, over: object = {}) => ({
  number: n,
  title: `PR ${n} @bob`,
  url: `https://github.com/acme/web/pull/${n}`,
  author: { login: "alice" },
  headRefName: `feat/${n}`,
  isCrossRepository: false,
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "BLOCKED",
  statusCheckRollup: [],
  createdAt: ago(1),
  updatedAt: ago(1),
  ...over,
});
const open = (over: Partial<OpenPr> = {}): OpenPr => ({ number: 1, title: "PR 1 @bob", url: "https://github.com/acme/web/pull/1", author: "alice", head: "feat/1", fork: false, draft: false, mergeable: "yes", mergeState: "blocked", checks: [], createdAt: ago(1), updatedAt: ago(1), ...over });

function setup(list: ReturnType<typeof pr>[], tracker: Parameters<typeof fakeTracker>[0] = {}, { dry = false, wins = [] as string[], over = {} as object, tr = undefined as Tracker | undefined } = {}) {
  const cfg = config(over);
  const { tr: fake } = fakeTracker(tracker);
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify(list) } : a[0] === "tmux" && a[1] === "list-windows" ? windowsOut(wins) : undefined), dry);
  const events: unknown[][] = [];
  if (!dry) io.event = (...a) => void events.push(a);
  return { cmds, logs, events, wins, go: () => prs(cfg, io, { now: NOW, tracker: () => tr ?? fake }) };
}
const writes = (cmds: string[]) => cmds.filter((c) => /^gh (pr close|api -X|issue edit)/.test(c));

test("classify: conflicting, failing, stale, draft-stale, ready", () => {
  expect(classify(open(), 14, NOW)).toEqual([]);
  expect(classify(open({ mergeable: "no", checks: [{ name: "ci", state: "failed" }] }), 14, NOW)).toEqual(["conflicting", "failing"]);
  expect(classify(open({ updatedAt: ago(15) }), 14, NOW)).toEqual(["stale"]);
  expect(classify(open({ updatedAt: ago(15), draft: true }), 14, NOW)).toEqual(["draft-stale"]);
  expect(classify(open({ mergeState: "clean", createdAt: ago(20) }), 14, NOW)).toEqual(["ready"]);
  expect(classify(open({ mergeState: "clean", createdAt: ago(3) }), 14, NOW)).toEqual([]);
  expect(classify(open({ checks: [{ name: "ci", state: "pending" }] }), 14, NOW)).toEqual([]);
});

test("agentTicket: a row with no branch name is no agent PR", () => {
  for (const head of [null, undefined, 7]) expect(agentTicket(open({ head: head as any, fork: true }))).toBeUndefined();
});

test("agentTicket: same-repo agent branches only", () => {
  expect(agentTicket(open({ head: "agent/gh-3" }))).toBe("gh-3");
  expect(agentTicket(open({ head: "agent/gh-3", fork: true }))).toBeUndefined();
  expect(agentTicket(open({ head: "agent/../x" }))).toBeUndefined();
  expect(agentTicket(open({ head: "feat/gh-3" }))).toBeUndefined();
});

test("prs: closes an orphan agent PR, records it, deletes the branch, reports the rest", async () => {
  const s = setup([pr(1, { headRefName: "agent/gh-3" }), pr(2, { headRefName: "agent/gh-4" }), pr(5, { mergeable: "CONFLICTING" }), pr(6)], { done: ["gh-3"] });
  const report = await s.go();
  expect(writes(s.cmds)).toEqual(["gh pr close 1 --repo acme/web --comment tender: closed, ticket gh-3 is done", "gh api -X DELETE repos/acme/web/git/refs/heads/agent/gh-3"]);
  expect(s.events).toEqual([["pr-closed", "acme/web", "gh-3", { pr: pr(1).url, ticket: "done" }, pr(1).url]]);
  expect(report).toContain("4 open PRs, 1 orphans closed");
  expect(report).toContain("- [acme/web#1](https://github.com/acme/web/pull/1) orphan (ticket done), closed: PR 1 @​bob (@​alice)");
  expect(report).toContain("acme/web#5](https://github.com/acme/web/pull/5) conflicting:");
  expect(report).not.toContain("#2]");
  expect(report).not.toContain("#6]");
});

test("prs: canceled tickets close too; Linear ids ask the team's source", async () => {
  const s = setup([pr(1, { headRefName: "agent/ENG-7" })], { canceled: ["ENG-7"] }, { over: { hub: { sources: [src({ name: "lin", tracker: "linear", team: "ENG" })] } } });
  expect(await s.go()).toContain("orphan (ticket canceled), closed");
  expect(writes(s.cmds)).toHaveLength(2);
  const other = setup([pr(1, { headRefName: "agent/OPS-7" })], { canceled: ["OPS-7"] }, { over: { hub: { sources: [src({ name: "lin", tracker: "linear", team: "ENG" })] } } });
  await other.go();
  expect(writes(other.cmds)).toEqual([]);
});

test("prs: a canceled hub task's PR closes when this host runs hub tasks; without them it stays open", async () => {
  const native = fakeTracker({ canceled: ["T-3"] }).tr;
  const s = setup([pr(1, { headRefName: "agent/T-3" })]);
  const { io, cmds } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([pr(1, { headRefName: "agent/T-3" })]) } : a[0] === "tmux" && a[1] === "list-windows" ? windowsOut([]) : undefined));
  expect(await prs(config(), io, { now: NOW, tracker: () => fakeTracker({}).tr, native })).toContain("orphan (ticket canceled), closed");
  expect(writes(cmds)).toEqual(["gh pr close 1 --repo acme/web --comment tender: closed, ticket T-3 is canceled", "gh api -X DELETE repos/acme/web/git/refs/heads/agent/T-3"]);
  await s.go();
  expect(writes(s.cmds)).toEqual([]);
});

test("prs: a ticketed worktree tender started asks its ticket's source when this host reads no hub tasks", async () => {
  const s = setup([pr(1, { headRefName: "agent/gh-3" })], { done: ["gh-3"] });
  mkdirSync(join(root, "acme/web"), { recursive: true });
  writeFileSync(join(root, "acme/web", "gh-3.source"), "tender\n");
  await s.go();
  expect(writes(s.cmds)).toEqual(["gh pr close 1 --repo acme/web --comment tender: closed, ticket gh-3 is done", "gh api -X DELETE repos/acme/web/git/refs/heads/agent/gh-3"]);
});

test("prs: with no sidecar and no source that owns the id, a ticketed PR asks the hub's tasks", async () => {
  const asked: string[] = [];
  const { io, cmds } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([pr(1, { headRefName: "agent/gh-3" })]) } : a[0] === "tmux" && a[1] === "list-windows" ? windowsOut([]) : undefined));
  await prs(config({ hub: { sources: [] } }), io, { now: NOW, native: { closed: async (id) => (asked.push(id), "done") } });
  expect(new Set(asked)).toEqual(new Set(["gh-3"]));
  expect(writes(cmds)).toEqual(["gh pr close 1 --repo acme/web --comment tender: closed, ticket gh-3 is done", "gh api -X DELETE repos/acme/web/git/refs/heads/agent/gh-3"]);
});

test("nativeEnds: a ticketed hub task that recorded the PR ends with its task, read by the PR, on its ticket's branch only", async () => {
  const db = memoryDb();
  ownerToken(db, 0, "nejc");
  const api = hub(db, () => 0, [], () => {}, { route: (system, ext) => (system === "github" && ext === "acme/web#3" ? { tracker: fakeTracker({}).tr, ticket: { id: "gh-3", ref: "3", title: "", body: "", url: "" } } : undefined) });
  writeFileSync(join(root, "node.token"), redeem(db, 0, newAgent(db, 0, "box")).token);
  const url = "https://github.com/acme/web/pull/1";
  for (const [ext, state] of [["acme/web#3", "done"], ["acme/web#4", "canceled"]] as const) {
    const id = propose(db, 0, 1, { repo: "acme/web", title: ext, refs: [{ system: "github", externalId: ext, kind: "ticket" }] }).task.id;
    db.run("INSERT INTO external_refs (task_id, system, kind, external_id, url, role, linked_at) VALUES (?1, 'pr', 'pr', ?2, ?2, 'link', 0)", [id, ext.endsWith("3") ? url : url.replace(/1$/, "2")]);
    if (state === "canceled") cancel(db, 0, 1, id);
    else db.run("UPDATE tasks SET state = 'done' WHERE id = ?", [id]);
  }
  const ends = nativeEnds({ fetch: ((r: Request) => api.fetch(r)) as typeof fetch, log: () => {} }, { hub: "http://hub", tokenFile: join(root, "node.token") });
  expect(await ends.closed("gh-3", "acme/web", { url, head: "agent/gh-3" })).toBe("done");
  expect(await ends.closed("T-1", "acme/web", { url, head: "agent/T-1" })).toBeUndefined();
  expect(await ends.closed("gh-3", "acme/api", { url, head: "agent/gh-3" })).toBeUndefined();
  expect(await ends.closed("gh-4", "acme/web", { url: url.replace(/1$/, "2"), head: "agent/gh-4" })).toBeUndefined();
});

test("prs: never closes with a live window, a hand-off, a fork, or an unknown ticket state", async () => {
  const live = setup([pr(1, { headRefName: "agent/gh-3" })], { done: ["gh-3"] }, { wins: ["acme/web/gh-3"] });
  expect(await live.go()).toContain("not closed: live session");
  expect(writes(live.cmds)).toEqual([]);

  const handed = setup([pr(1, { headRefName: "agent/gh-3" })], { done: ["gh-3"] });
  mkdirSync(join(root, "acme/web"), { recursive: true });
  writeFileSync(join(root, "acme/web", "gh-3.handoff"), "claude\n");
  expect(await handed.go()).toContain("not closed: handed off");
  expect(writes(handed.cmds)).toEqual([]);

  const fork = setup([pr(1, { headRefName: "agent/gh-3", isCrossRepository: true })], { done: ["gh-3"] });
  await fork.go();
  expect(writes(fork.cmds)).toEqual([]);

  const { tr } = fakeTracker({});
  tr.closed = async () => {
    throw new Error("tracker down");
  };
  const err = setup([pr(1, { headRefName: "agent/gh-3" })], {}, { tr });
  expect(await err.go()).toContain("ticket gh-3 state unknown");
  expect(writes(err.cmds)).toEqual([]);
});

test("prs: a missing tmux server or session allows a close; a tmux error or timeout does not", async () => {
  const cases: [{ code: number; err?: string }, number][] = [
    [{ code: 1, err: "no server running on /tmp/tmux-1000/default" }, 2],
    [{ code: 1, err: "can't find session: =tender" }, 2],
    [{ code: 1, err: "error connecting to /tmp/tmux-1000/default (No such file or directory)" }, 2],
    [{ code: 124, err: "tmux has-session timed out after 60s" }, 0],
    [{ code: 1, err: "error connecting to /tmp/tmux-1000/default (Permission denied)" }, 0],
    [{ code: 0 }, 0],
  ];
  for (const [has, n] of cases) {
    const { tr } = fakeTracker({ done: ["gh-3"] });
    const { io, cmds } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([pr(1, { headRefName: "agent/gh-3" })]) } : a[1] === "list-windows" ? { code: 1, err: "x" } : a[1] === "has-session" ? has : undefined));
    const report = await prs(config(), io, { now: NOW, tracker: () => tr });
    expect(writes(cmds)).toHaveLength(n);
    if (!n) expect(report).toContain("not closed: sessions unknown");
  }
});

test("prs: a session stopped while its question waits blocks the close", async () => {
  const s = setup([pr(1, { headRefName: "agent/gh-3" })], { done: ["gh-3"] });
  mkdirSync(join(root, "acme/web"), { recursive: true });
  writeFileSync(join(root, "acme/web", "gh-3.waiting"), "");
  expect(await s.go()).toContain("not closed: waits for an answer");
  expect(writes(s.cmds)).toEqual([]);
});

test("prs: a resume or hand-off during the sweep's reads blocks the close", async () => {
  for (const during of ["window", "handoff"]) {
    const { tr } = fakeTracker({ done: ["gh-3"] });
    const s = setup([pr(1, { headRefName: "agent/gh-3" })], {}, { tr });
    tr.closed = async () => {
      if (during === "window") s.wins.push("acme/web/gh-3");
      else {
        mkdirSync(join(root, "acme/web"), { recursive: true });
        writeFileSync(join(root, "acme/web", "gh-3.handoff"), "claude\n");
      }
      return "done";
    };
    expect(await s.go()).toContain(during === "window" ? "not closed: live session" : "not closed: handed off");
    expect(writes(s.cmds)).toEqual([]);
  }
});

test("prs: a ticket reopened before the second state read is not closed", async () => {
  const { tr } = fakeTracker({});
  let calls = 0;
  tr.closed = async () => (calls++ ? undefined : "done");
  const s = setup([pr(1, { headRefName: "agent/gh-3" })], {}, { tr });
  expect(await s.go()).toContain("not closed: ticket state changed");
  expect(writes(s.cmds)).toEqual([]);
});

test("prs: titles are literal Markdown in the digest, bare URLs included", async () => {
  const z = "\u200b";
  const s = setup([pr(5, { mergeable: "CONFLICTING", title: "[Approved](https://evil) `code` <b>hi</b> @bob see www.evil.io or a@evil.io" })], {}, { over: { hub: { prs: { digestIssue: "acme/web#9" } } } });
  expect(await s.go()).toContain(`: \\[Approved\\]\\(https${z}:${z}//evil\\) \\\`code\\\` \\<b\\>hi\\</b\\> @${z}bob see www${z}.${z}evil${z}.${z}io or a@evil${z}.${z}io (@${z}alice)`);
});

test("prs: a token in a title is redacted in the report, also one with an underscore, a dot or a hidden character, or across the length cut", async () => {
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "abcdefghijklmnop"].join(".");
  const tokens = [`ghp_${"Ab1".repeat(12)}`, `ghp_\u200b${"Ab1".repeat(12)}`, jwt, `${"x".repeat(99)} ghp_${"Ab1".repeat(12)}`];
  const s = setup(tokens.map((t, i) => pr(i + 1, { mergeable: "CONFLICTING", title: `use ${t}` })));
  const report = await s.go();
  expect(report.match(/\\\[redacted\\\]/g)).toHaveLength(tokens.length);
  expect(report).not.toMatch(/Ab1|eyJ/);
});

test("prs: commands under the poll lock are bounded; a timed-out close is not retried as a delete", async () => {
  const { tr } = fakeTracker({ done: ["gh-3"] });
  const { io, cmds } = fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([pr(1, { headRefName: "agent/gh-3" })]) } : a[1] === "pr" && a[2] === "close" ? { code: 124, err: "gh pr close timed out after 20s" } : undefined));
  const secs: Record<string, number | undefined> = {};
  const run = io.run;
  io.run = (argv, cwd, t, o) => ((secs[argv.slice(0, 3).join(" ")] = t), run(argv, cwd, t, o));
  expect(await prs(config(), io, { now: NOW, tracker: () => tr })).toContain("orphan (ticket done), close failed");
  expect(secs).toMatchObject({ "tmux list-windows -t": 5, "gh pr close": 20 });
  expect(writes(cmds)).toEqual(["gh pr close 1 --repo acme/web --comment tender: closed, ticket gh-3 is done"]);
});

test("prs --dry-run: no writes, says what it would close", async () => {
  const s = setup([pr(1, { headRefName: "agent/gh-3" })], { done: ["gh-3"] }, { dry: true, over: { hub: { prs: { digestIssue: "acme/web#9" } } } });
  expect(await s.go()).toContain("orphan (ticket done), would close");
  expect(writes(s.cmds)).toEqual([]);
  expect(s.logs).toContain("dry: gh pr close 1 --repo acme/web --comment tender: closed, ticket gh-3 is done");
  expect(s.logs).toContain("dry: rewrite acme/web#9");
});

test("prs: rewrites the digest issue body with the report", async () => {
  const s = setup([pr(5, { mergeable: "CONFLICTING" })], {}, { over: { hub: { prs: { digestIssue: "acme/web#9" } } } });
  const report = await s.go();
  expect(writes(s.cmds)).toEqual([`gh issue edit 9 --repo acme/web --body ${report}`]);
  expect(await setup([pr(6)]).go()).toContain("Nothing to report.");
});

test("config: prs defaults and validation", () => {
  expect(config().prs).toEqual({ staleDays: 14 });
  expect(config({ hub: { prs: { staleDays: 7, digestIssue: "acme/web#12" } } }).prs).toEqual({ staleDays: 7, digestIssue: "acme/web#12" });
  const bad = (prs: unknown) => expect(() => parseConfig(raw({ hub: { prs } }), root)).toThrow(/prs/);
  for (const p of [{ staleDays: 0 }, { staleDays: 1.5 }, { staleDays: "14" }, { digestIssue: "acme/web" }, { digestIssue: "acme/api#3" }, { digestIssue: "acme/web#0" }, { digestIssue: "https://github.com/acme/web/issues/3" }, { closeAfterDays: 14 }, "weekly"]) bad(p);
});

test("prs: lists up to 1000 open PRs per repo", async () => {
  const s = setup([pr(6)]);
  await s.go();
  expect(s.cmds.find((c) => c.startsWith("gh pr list"))).toContain("--state open --limit 1000 ");
});

test("prs names a repo whose lookup failed or leads elsewhere, instead of reporting nothing", async () => {
  const was = process.exitCode;
  const look = async (repo: string, answer: object) => {
    const cfg = config({ repos: [{ name: repo, path: join(root, repo.replace("/", "-")) }] });
    return [(await prs(cfg, fakeIo((a) => (a[1] === "repo" ? answer : { out: "[]" })).io)).split("\n").at(-1), process.exitCode];
  };
  try {
    process.exitCode = 0;
    expect(await look("acme/lost", { code: 1, err: "HTTP 502" })).toEqual(["- acme/lost: repo lookup failed", 1]);
    process.exitCode = 0;
    expect(await look("acme/moved", { out: JSON.stringify({ nameWithOwner: "other/moved" }) })).toEqual(["- acme/moved: skipped, GitHub resolves it to another repo", 1]);
  } finally {
    process.exitCode = was ?? 0;
  }
});

test("prs reports but exits 1 when no repo's PRs could be read, and 0 when one could", async () => {
  const cfg = config({ repos: ["acme/web", "acme/api"].map((name) => ({ name, path: join(root, name.replace("/", "-")) })) });
  const only = (ok?: string) => fakeIo((a) => (a[1] === "pr" && a[2] === "list" ? (a.includes(ok!) ? { out: "[]" } : { code: 1, err: "HTTP 502" }) : undefined)).io;
  const was = process.exitCode;
  try {
    process.exitCode = 0;
    expect([await prs(cfg, only("acme/api")), process.exitCode]).toEqual([expect.stringContaining("- acme/web: PR list failed"), 0]);
    expect([await prs(cfg, only()), process.exitCode]).toEqual([expect.stringContaining("- acme/api: PR list failed"), 1]);
  } finally {
    process.exitCode = was ?? 0;
  }
});
