import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { combine, parseRepoConfig } from "../src/config/repo-config";
import type { Worker } from "../src/node/worker";
import { type Poll, reviewRound } from "../src/review/round";
import type { Ticket } from "../src/types";
import { config, fakeIo, fakeTracker, root, ticket, useTempRoot, web, windowsOut, worktree } from "./helpers";

useTempRoot();

const URL = "https://github.com/acme/web/pull/7";
const ok = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" };
const facts = (over: object = {}): object => ({
  number: 7, url: URL, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", additions: 1, deletions: 0, changedFiles: 1,
  statusCheckRollup: [ok], labels: [], headRefOid: "a", reviewDecision: "", mergeStateStatus: "CLEAN", reviews: [], comments: [], ...over,
});
const nit = facts({ comments: [{ id: "c1", author: { login: "op" }, body: "nit", createdAt: new Date(Date.now() - 600_000).toISOString() }] });

// One In Review ticket whose PR views come from `views` in order, then `pr`; `live` adds an idle session window with its pane.
function rig(o: { autoMerge?: string; readyToMerge?: boolean; live?: boolean; worker?: boolean; win?: string; noPr?: boolean; yaml?: string } = {}) {
  worktree("gh-1");
  if (o.live) {
    writeFileSync(join(root, "acme/web/gh-1.agent"), "codex");
    mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  }
  const t: Ticket & { repo: string } = { ...ticket(1), repo: "acme/web", readyToMerge: o.readyToMerge };
  const f = fakeTracker({ inReview: [t], readyToMerge: true });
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
  const poll: Poll = { cfg, io, tr: f.tr, wins, state: async () => "idle", sessions, room: () => true, tenderDir: "/tender", worker: o.worker ? ({ inbox: () => ({ list: () => s.inbox, drop: (n: number) => void (s.inbox = s.inbox.filter((m) => m.seq > n)) }) } as unknown as Worker) : undefined };
  const marker = () => (existsSync(join(root, "acme/web/gh-1.ready")) ? readFileSync(join(root, "acme/web/gh-1.ready"), "utf8") : undefined);
  return { s, t, calls: f.calls, cmds, marker, run: () => reviewRound(poll, t, false) };
}

test("round: feedback delivered before a park is owed, so the ticket moves back once unparked", async () => {
  const d = rig({ live: true, readyToMerge: true });
  writeFileSync(join(root, "acme/web/gh-1.ready"), "a");
  d.s.pr = nit;
  d.s.parked = true;
  await d.run();
  expect(d.cmds.some((c) => c.includes("paste-buffer"))).toBe(true);
  expect(d.marker()).toBe("a owed");
  expect(d.calls).toEqual([]);
  d.s.parked = false;
  await d.run();
  expect(d.calls).toEqual([`review gh-1 back in review, new feedback: ${URL}`]);
});

test("round: a policy hold on a node host is not promoted, and an unblocked PR is", async () => {
  const held = rig({ autoMerge: "all", worker: true });
  held.s.pr = facts({ reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED" });
  await held.run();
  expect(held.calls).toEqual([]);
  expect(held.cmds.some((c) => c.includes("/files"))).toBe(false);
  const clean = rig({ autoMerge: "all", worker: true });
  await clean.run();
  expect(clean.calls).toEqual([`ready gh-1 ready to merge: ${URL}`]);
});

test("round: a node host's policy hold whose files resolve to off is promoted for a human", async () => {
  const d = rig({ autoMerge: "all", worker: true, yaml: "trust:\n  - paths: [docs/**]\n    autoMerge: off\n" });
  d.s.pr = facts({ reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED" });
  d.s.files = JSON.stringify({ filename: "docs/a.md", status: "modified", additions: 1, deletions: 0 });
  await d.run();
  expect(d.cmds.some((c) => c.includes("/files"))).toBe(true);
  expect(d.calls).toEqual([`ready gh-1 ready to merge: ${URL}`]);
});

test("round: the view taken before the merge verdict's comment is re-read before the Ready to merge move", async () => {
  // A window relaunched this pass has no tmux id yet, so feedback views nothing.
  const d = rig({ autoMerge: "all", readyToMerge: true, win: "new" });
  writeFileSync(join(root, "acme/web/gh-1.ready"), "a");
  d.s.views = [facts({ isDraft: true })];
  d.s.pr = facts({ headRefOid: "b" });
  await d.run();
  expect(d.calls[0]).toStartWith("comment gh-1 not auto-merged");
  expect(d.calls.at(-1)).toBe(`review gh-1 back in review, new commits: ${URL}`);
});

test("round: on a node host no local merge verdict or merge call is made", async () => {
  const local = rig({ autoMerge: "all" });
  await local.run();
  expect(local.cmds.some((c) => c.startsWith("gh pr merge"))).toBe(true);
  const d = rig({ autoMerge: "all", worker: true });
  await d.run();
  expect(existsSync(join(root, "acme/web/gh-1.merge"))).toBe(false);
  expect(d.cmds.some((c) => c.startsWith("gh pr merge"))).toBe(false);
  expect(d.calls).toEqual([`ready gh-1 ready to merge: ${URL}`]);
});

test("round: a node host's unparked ticket with no PR yet ends the round quietly", async () => {
  const d = rig({ autoMerge: "all", worker: true, noPr: true });
  await d.run();
  expect(d.calls).toEqual([]);
});

test("round: a node host delivers hub messages a pass after its feedback, and never merges", async () => {
  const d = rig({ autoMerge: "all", worker: true, live: true });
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
