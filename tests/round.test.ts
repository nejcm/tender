import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { combine, parseRepoConfig } from "../src/config/repo-config";
import type { Worker } from "../src/node/worker";
import { type Poll, reviewRound } from "../src/review/round";
import type { Ticket } from "../src/types";
import { config, fakeIo, fakeTracker, root, ticket, useTempRoot, web, windowsOut, worktree, tenderFixture } from "./helpers";

useTempRoot();

const URL = "https://github.com/acme/web/pull/7";
const ok = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" };
const facts = (over: object = {}): object => ({
  number: 7, url: URL, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", additions: 1, deletions: 0, changedFiles: 1,
  statusCheckRollup: [ok], labels: [], headRefOid: "a", reviewDecision: "", mergeStateStatus: "CLEAN", reviews: [], comments: [], ...over,
});
const nit = facts({ comments: [{ id: "c1", author: { login: "op" }, body: "nit", createdAt: new Date(Date.now() - 600_000).toISOString() }] });

// One In Review ticket on a node host whose PR views come from `views` in order, then `pr`; `live` adds an idle session window with its pane.
function rig(o: { autoMerge?: string; live?: boolean; win?: string; noPr?: boolean; yaml?: string } = {}) {
  worktree("gh-1");
  if (o.live) {
    writeFileSync(join(root, "acme/web/gh-1.agent"), "codex");
    mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  }
  const t: Ticket & { repo: string } = { ...ticket(1), repo: "acme/web" };
  const f = fakeTracker({ inReview: [t] });
  const s = { parked: false, pr: facts(), views: [] as object[], files: "[]", inbox: [] as { seq: number; text: string }[] };
  f.tr.parked = async () => s.parked;
  const { io, cmds } = fakeIo((a) =>
    a[1] === "list-panes" ? { out: `%5 0 ${join(root, "acme/web/gh-1")}.sh\n` }
    : a[1] === "list-windows" ? windowsOut(o.live ? ["acme/web/gh-1"] : [], Math.floor(Date.now() / 1000) - 600)
    : a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify(o.noPr ? [] : [{ url: URL, state: "OPEN" }]) }
    : a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(s.views.shift() ?? s.pr) }
    : a[1] === "api" ? { out: a[3]?.includes("/files") ? s.files : "[]" } : undefined);
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: o.autoMerge ?? "off", feedbackAuthors: ["op"] }] });
  const sessions = new Map([["acme/web", Promise.resolve(combine(web(cfg), "main", parseRepoConfig(o.yaml ? [{ name: "config.yaml", regular: true, size: o.yaml.length, text: o.yaml }] : [])))]]);
  const wins = new Map(o.live || o.win ? [["acme/web/gh-1", o.win ?? "@0"]] : []);
  const poll: Poll = { cfg, io, tr: f.tr, wins, state: async () => "idle", sessions, room: () => true, tenderDir: tenderFixture(), worker: { inbox: () => ({ list: () => s.inbox, drop: (n: number) => void (s.inbox = s.inbox.filter((m) => m.seq > n)) }) } as unknown as Worker };
  return { s, t, calls: f.calls, cmds, run: (parked = false) => reviewRound(poll, t, parked) };
}

test("round: no local merge verdict or merge call is made, and no tracker move", async () => {
  const d = rig({ autoMerge: "all" });
  await d.run();
  expect(existsSync(join(root, "acme/web/gh-1.merge"))).toBe(false);
  expect(d.cmds.some((c) => c.startsWith("gh pr merge"))).toBe(false);
  expect(d.calls).toEqual([]);
});

test("round: a parked ticket gets no feedback", async () => {
  const d = rig({ live: true });
  d.s.pr = nit;
  await d.run(true);
  expect(d.cmds.some((c) => c.includes("paste-buffer"))).toBe(false);
  await d.run();
  expect(d.cmds.some((c) => c.includes("paste-buffer"))).toBe(true);
});

test("round: an unparked ticket with no PR yet ends the round quietly", async () => {
  const d = rig({ autoMerge: "all", noPr: true });
  await d.run();
  expect(d.calls).toEqual([]);
});

test("round: hub messages are delivered a pass after its feedback, and never merged", async () => {
  const d = rig({ autoMerge: "all", live: true });
  const message = join(root, "acme/web/gh-1/.tender/run/message.md");
  d.s.pr = nit;
  d.s.inbox = [{ seq: 1, text: "bounced" }];
  await d.run();
  expect(d.cmds.some((c) => c.includes("paste-buffer"))).toBe(true);
  expect(existsSync(message)).toBe(false);
  await d.run();
  expect(readFileSync(message, "utf8")).toBe("bounced\n");
  expect(d.s.inbox).toEqual([]);
  expect(d.cmds.some((c) => c.startsWith("gh pr merge"))).toBe(false);
});
