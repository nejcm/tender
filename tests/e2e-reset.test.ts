import { expect, test } from "bun:test";
import { parseE2e, reset } from "../scripts/e2e-reset";
import { fakeIo } from "./helpers";

const cfg = parseE2e({ repos: ["e2e/web", "e2e/api"], seeds: [{ repo: "e2e/web", issue: 1, labels: ["agent"] }] });
const ALLOW = ["e2e/web", "e2e/api"];

const WRITES = { "repo view": 1, "pr close": 1, "issue reopen": 1, "issue edit": 1, "api -X": 1 };
const pulls = [{ number: 3, head: "agent/gh-1", labels: [] }, { number: 4, head: "fix", labels: ["tender"] }, { number: 5, head: "person", labels: [] }];
const github = (argv: string[]) =>
  argv[2] === "--paginate" && argv[3]?.includes("/pulls?") ? { out: pulls.map((p) => JSON.stringify(p)).join("\n") + "\n" }
  : argv[2] === "--paginate" && argv[3] === "repos/e2e/web/git/matching-refs/heads/agent/" ? { out: "refs/heads/agent/gh-1\nrefs/heads/agent/gh-2\n" }
  : argv[2] === "--paginate" && argv[3]?.includes("/matching-refs/") ? { out: "" }
  : argv[1] === "issue" && argv[2] === "view" ? { out: JSON.stringify({ state: "CLOSED", labels: [{ name: "in-review" }, { name: "needs-human" }] }) }
  : `${argv[1]} ${argv[2]}` in WRITES ? undefined
  : { code: 1, err: `unexpected ${argv.join(" ")}` };
const reads = / (view|--paginate) /;

test("refuses a repo or Linear team not on the allow-list before any call", async () => {
  for (const [c, allow] of [
    [cfg, ["e2e/web"]],
    [cfg, []],
    [parseE2e({ repos: [], seeds: [{ linear: "ENG-1", labels: [] }] }), ["linear:E2E"]],
    [parseE2e({ repos: [], seeds: [{ repo: "real/app", issue: 1, labels: [] }] }), ["e2e/web"]],
  ] as const) {
    const { io, cmds } = fakeIo(github);
    io.fetch = (() => Promise.reject(new Error("fetched"))) as any;
    await expect(reset(c, [...allow], io)).rejects.toThrow("refusing: not on TENDER_E2E_ALLOW");
    expect(cmds).toEqual([]);
  }
});

test("closes tender's PRs, deletes agent branches and resets seed issues", async () => {
  const { io, cmds } = fakeIo(github);
  await reset(cfg, ALLOW, io);
  expect(cmds.filter((c) => !reads.test(c))).toEqual([
    "gh pr close 3 --repo e2e/web",
    "gh pr close 4 --repo e2e/web",
    "gh api -X DELETE repos/e2e/web/git/refs/heads/agent/gh-1",
    "gh api -X DELETE repos/e2e/web/git/refs/heads/agent/gh-2",
    "gh pr close 3 --repo e2e/api",
    "gh pr close 4 --repo e2e/api",
    "gh issue reopen 1 --repo e2e/web",
    "gh issue edit 1 --repo e2e/web --remove-label in-review --remove-label needs-human --add-label agent",
  ]);
});

test("a dry run only reads and prints what it would do", async () => {
  const { io, cmds, logs } = fakeIo(github, true);
  await reset(cfg, ALLOW, io);
  expect(cmds.every((c) => reads.test(c))).toBe(true);
  expect(logs).toContain("dry: gh pr close 3 --repo e2e/web");
  expect(logs).toContain("dry: gh issue reopen 1 --repo e2e/web");
});

test("refuses a repo GitHub resolves to another name before any write", async () => {
  const { io, cmds } = fakeIo((argv) => (argv[1] === "repo" && argv[3] === "e2e/api" ? { out: JSON.stringify({ nameWithOwner: "real/api" }) } : github(argv)));
  await expect(reset(cfg, ALLOW, io)).rejects.toThrow("refusing: e2e/api resolves to real/api");
  expect(cmds).toEqual(["gh repo view e2e/web --json nameWithOwner,defaultBranchRef", "gh repo view e2e/api --json nameWithOwner,defaultBranchRef"]);
});

test("closes a PR listed past the first page", async () => {
  const many = [...Array.from({ length: 150 }, (_, i) => ({ number: 100 + i, head: `feature-${i}`, labels: [] })), { number: 999, head: "agent/gh-9", labels: [] }];
  const { io, cmds } = fakeIo((argv) => (argv[2] === "--paginate" && argv[3]?.includes("/pulls?") ? { out: many.map((p) => JSON.stringify(p)).join("\n") } : github(argv)));
  await reset(parseE2e({ repos: ["e2e/api"], seeds: [] }), ALLOW, io);
  expect(cmds.filter((c) => c.startsWith("gh pr close"))).toEqual(["gh pr close 999 --repo e2e/api"]);
});

test("reads every repo's PRs and branches before the first write", async () => {
  const { io, cmds } = fakeIo((argv) => (argv[3] === "repos/e2e/api/pulls?state=open&per_page=100" ? { code: 1, err: "HTTP 502" } : github(argv)));
  await expect(reset(cfg, ALLOW, io)).rejects.toThrow("HTTP 502");
  expect(cmds.filter((c) => !reads.test(c))).toEqual([]);
});

test("label names compare in any case, as GitHub's do", async () => {
  const { io, cmds } = fakeIo((argv) => (argv[1] === "issue" && argv[2] === "view" ? { out: JSON.stringify({ state: "OPEN", labels: [{ name: "agent" }] }) } : github(argv)));
  await reset(parseE2e({ repos: [], seeds: [{ repo: "e2e/web", issue: 1, labels: ["Agent"] }] }), ALLOW, io);
  expect(cmds.filter((c) => !reads.test(c))).toEqual([]);
});

test("a failed seed write stops before the next seed", async () => {
  const { io, cmds } = fakeIo((argv) => (argv[1] === "issue" && argv[2] === "edit" && argv[3] === "1" ? { code: 1, err: "HTTP 500" } : github(argv)));
  await expect(reset(parseE2e({ repos: [], seeds: [{ repo: "e2e/web", issue: 1, labels: ["agent"] }, { repo: "e2e/web", issue: 2, labels: ["agent"] }] }), ALLOW, io)).rejects.toThrow("HTTP 500");
  expect(cmds.some((c) => / 2 --repo/.test(c))).toBe(false);
});

const linear = (over: Record<string, any> = {}) => {
  const bodies: any[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body));
    bodies.push(b);
    const kind = ["issue(id", "workflowStates", "issueLabels", "issueUpdate"].find((k) => b.query.includes(k));
    if (!kind) return Response.json({ errors: [{ message: "unexpected query" }] });
    const data = over[kind]?.(b) ?? {
      "issue(id": { issue: { id: "uuid-1", team: { key: "E2E" } } },
      workflowStates: { workflowStates: { nodes: b.variables.s === "Todo" ? [{ id: "s-todo" }] : [] } },
      issueLabels: { issueLabels: { nodes: [{ id: `l-${b.variables.n}`, parent: null }], pageInfo: { hasNextPage: false } } },
      issueUpdate: { issueUpdate: { success: true } },
    }[kind];
    return Response.json({ data });
  }) as any;
  return { bodies, fetch };
};

const withKey = async (fn: () => Promise<unknown>) => {
  const key = process.env.LINEAR_API_KEY;
  process.env.LINEAR_API_KEY = "test";
  try {
    return await fn();
  } finally {
    key === undefined ? delete process.env.LINEAR_API_KEY : (process.env.LINEAR_API_KEY = key);
  }
};

const seed = parseE2e({ repos: [], seeds: [{ linear: "E2E-7", labels: ["agent"] }] });

test("a Linear seed without LINEAR_API_KEY stops before any call", async () => {
  const { io, cmds } = fakeIo(github);
  const key = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  try {
    await expect(reset(parseE2e({ ...cfg, seeds: [...cfg.seeds, ...seed.seeds] }), [...ALLOW, "linear:E2E"], io)).rejects.toThrow("LINEAR_API_KEY not set");
  } finally {
    if (key !== undefined) process.env.LINEAR_API_KEY = key;
  }
  expect(cmds).toEqual([]);
});

test("a Linear seed gets its state and only its labels", async () => {
  const { io } = fakeIo();
  const l = linear();
  io.fetch = l.fetch;
  await withKey(() => reset(seed, ["linear:E2E"], io));
  expect(l.bodies.at(-1).variables).toEqual({ id: "uuid-1", i: { stateId: "s-todo", labelIds: ["l-agent"] } });
});

test("a mixed dry run sends no GitHub write and no Linear mutation", async () => {
  const { io, cmds, logs } = fakeIo(github, true);
  const l = linear();
  io.fetch = l.fetch;
  await withKey(() => reset(parseE2e({ ...cfg, seeds: [...cfg.seeds, ...seed.seeds] }), [...ALLOW, "linear:E2E"], io));
  expect(cmds.every((c) => reads.test(c))).toBe(true);
  expect(l.bodies.some((b) => b.query.includes("mutation"))).toBe(false);
  expect(logs).toContain("dry: linear E2E-7: state Todo, labels agent");
});

test("a Linear seed stops before its update on a bad lookup or a failed update", async () => {
  for (const [over, msg] of [
    [{ "issue(id": () => ({ issue: { id: "uuid-1", team: { key: "ENG" } } }) }, "not found in team E2E"],
    [{ workflowStates: () => ({ workflowStates: { nodes: [] } }) }, 'linear state "Todo": 0 found'],
    [{ issueLabels: () => ({ issueLabels: { nodes: [{ id: "l-1", parent: { name: "Group" } }], pageInfo: { hasNextPage: false } } }) }, "(grouped)"],
    [{ issueLabels: () => ({ issueLabels: { nodes: [{ id: "l-1", parent: null }], pageInfo: { hasNextPage: true } } }) }, "need exactly one ungrouped"],
    [{ issueUpdate: () => ({ issueUpdate: { success: false } }) }, "not successful"],
  ] as const) {
    const { io } = fakeIo();
    const l = linear(over);
    io.fetch = l.fetch;
    await expect(withKey(() => reset(seed, ["linear:E2E"], io))).rejects.toThrow(msg);
    if (!("issueUpdate" in over)) expect(l.bodies.some((b) => b.query.includes("mutation"))).toBe(false);
  }
});

test("a Linear HTTP error stops before the next seed", async () => {
  const { io } = fakeIo();
  const bodies: any[] = [];
  io.fetch = (async (_url: string, init: RequestInit) => (bodies.push(JSON.parse(String(init.body))), new Response("down", { status: 500 }))) as any;
  await expect(withKey(() => reset(parseE2e({ repos: [], seeds: [{ linear: "E2E-7", labels: [] }, { linear: "E2E-8", labels: [] }] }), ["linear:E2E"], io))).rejects.toThrow("linear 500");
  expect(bodies.map((b) => b.variables.id)).toEqual(["E2E-7"]);
});

test("parseE2e rejects a malformed config", () => {
  for (const raw of [{}, { repos: ["a/b"] }, { repos: [], seeds: [{ repo: "a/b", issue: 0, labels: [] }] }, { repos: [], seeds: [{ linear: "e2e-1", labels: [] }] }, { repos: [], seeds: [{ linear: ["E2E-1"], labels: [] }] }, { repos: [], seeds: [{ repo: "a/b", issue: 1, linear: "E2E-1", labels: [] }] }, { repos: ["a/b/c"], seeds: [] }]) expect(() => parseE2e(raw)).toThrow("config:");
});
