import { expect, test } from "bun:test";
import { parseE2e, reset } from "../scripts/e2e-reset";
import { fakeIo } from "./helpers";

const cfg = parseE2e({ repos: ["e2e/web", "e2e/api"], seeds: [{ repo: "e2e/web", issue: 1, labels: ["agent"] }] });
const ALLOW = ["e2e/web", "e2e/api"];

const github = (argv: string[]) =>
  argv[2] === "list" ? { out: JSON.stringify([{ number: 3, headRefName: "agent/gh-1", labels: [] }, { number: 4, headRefName: "fix", labels: [{ name: "tender" }] }, { number: 5, headRefName: "person", labels: [] }]) }
  : argv[3] === "repos/e2e/web/git/matching-refs/heads/agent/" ? { out: "refs/heads/agent/gh-1\nrefs/heads/agent/gh-2\n" }
  : argv[1] === "api" ? { out: "" }
  : argv[2] === "view" ? { out: JSON.stringify({ state: "CLOSED", labels: [{ name: "in-review" }, { name: "needs-human" }] }) }
  : undefined;

test("refuses a repo or Linear team not on the allow-list before any call", async () => {
  for (const [c, allow] of [
    [cfg, ["e2e/web"]],
    [cfg, []],
    [parseE2e({ repos: [], seeds: [{ linear: "ENG-1", labels: [] }] }), ["linear:E2E"]],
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
  expect(cmds.filter((c) => !/ (list|view) |matching-refs/.test(c))).toEqual([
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
  expect(cmds.every((c) => / (list|view) |matching-refs/.test(c))).toBe(true);
  expect(logs).toContain("dry: gh pr close 3 --repo e2e/web");
  expect(logs).toContain("dry: gh issue reopen 1 --repo e2e/web");
});

test("a Linear seed gets its state and only its labels", async () => {
  const key = process.env.LINEAR_API_KEY;
  process.env.LINEAR_API_KEY = "test";
  const bodies: any[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body));
    bodies.push(b);
    const data = b.query.includes("issue(id") ? { issue: { id: "uuid-1", team: { key: "E2E" } } }
      : b.query.includes("workflowStates") ? { workflowStates: { nodes: [{ id: "s-todo", name: "Todo" }, { id: "s-done", name: "Done" }] } }
      : b.query.includes("issueLabels") ? { issueLabels: { nodes: [{ id: `l-${b.variables.n}` }] } }
      : { issueUpdate: { success: true } };
    return Response.json({ data });
  }) as any;
  await reset(parseE2e({ repos: [], seeds: [{ linear: "E2E-7", labels: ["agent"] }] }), ["linear:E2E"], io).finally(() => (key === undefined ? delete process.env.LINEAR_API_KEY : (process.env.LINEAR_API_KEY = key)));
  expect(bodies.at(-1).variables).toEqual({ id: "uuid-1", i: { stateId: "s-todo", labelIds: ["l-agent"] } });
});

test("parseE2e rejects a malformed config", () => {
  for (const raw of [{}, { repos: ["a/b"] }, { repos: [], seeds: [{ repo: "a/b", issue: 0, labels: [] }] }, { repos: [], seeds: [{ linear: "e2e-1", labels: [] }] }]) expect(() => parseE2e(raw)).toThrow("config:");
});
