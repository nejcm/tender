import { expect, test } from "bun:test";
import { allowedRepo } from "../src/config/config";
import { linear, linearTicket, linearUserId, type ProjectClaim, projectRepo } from "../src/trackers/linear";
import { ticketRepo } from "../src/trackers/shared";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { projectMap } from "../src/local";
import { watches } from "../src/trackers";
import { config, fakeIo, hubMirror, lin, noPr, phase, root, setBaseSha, src, ticket, two, useTempRoot, windowsOut, withLinearKey } from "./helpers";
import { Kept } from "../src/util";
import type { Config, Io, Tracker } from "../src/types";

useTempRoot();

test("linear adapter: phases become child issues that are never picked up as work", async () => {
  const c = config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } });
  const states = [
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
    { id: "s-done", name: "Done" },
  ].map((s) => ({ ...s, team: { id: "team-1" } }));
  const issues: any[] = [{ id: "u-1", identifier: "ENG-1", title: "t", description: "", url: "u", state: "In Progress", labels: ["agent", "repo:acme/web"] }];
  const mutations: any[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: states } } });
    if (query.includes("children")) return Response.json({ data: { issue: { children: { nodes: issues.filter((i) => i.parentId === variables.id) } } } });
    if (query.includes("issueCreate")) {
      mutations.push(variables.i);
      const n = issues.length + 1;
      issues.push({ id: `u-${n}`, identifier: `ENG-${n}`, title: variables.i.title, description: "", url: "u", state: "Todo", labels: [], parentId: variables.i.parentId });
      return Response.json({ data: { issueCreate: { issue: { id: `u-${n}` } } } });
    }
    if (query.includes("issueUpdate")) {
      mutations.push(variables);
      issues.find((i) => i.id === variables.id).state = states.find((s) => s.id === variables.i.stateId)!.name;
      return Response.json({ data: { issueUpdate: { success: true } } });
    }
    return Response.json({ data: { viewer: { id: "me" } } });
  }) as any;
  const phases = (final?: true) => ({ phases: [phase("a", "in-progress"), phase("b", "done"), phase("c", "todo")], ...(final && { final }) });
  await withLinearKey(async () => {
    const tr = linear(lin(c), io);
    const post = hubMirror(tr, { id: "ENG-1", ref: "u-1", externalId: "ENG-1", title: "t", body: "", url: "u", labels: ["agent", "repo:acme/web"], repo: "acme/web" }, "linear", "ENG-1");
    await post(phases());
    await post(phases());
    await post(phases(true));
  });
  expect(mutations).toEqual([
    { teamId: "team-1", parentId: "u-1", stateId: "s-todo", title: "ENG-1: Do a", description: "b\n\ntender-phase: a" },
    { id: "u-2", i: { stateId: "s-prog" } },
    { teamId: "team-1", parentId: "u-1", stateId: "s-todo", title: "ENG-1: Do b", description: "b\n\ntender-phase: b" },
    { id: "u-3", i: { stateId: "s-prog" } },
    { teamId: "team-1", parentId: "u-1", stateId: "s-todo", title: "ENG-1: Do c", description: "b\n\ntender-phase: c" },
    { id: "u-3", i: { stateId: "s-done" } },
  ]);
});

test("linear repo resolution: label, then the first repo: line of the description", () => {
  expect(ticketRepo(["agent", "Repo:acme/web"], "repo: acme/api")).toBe("acme/web");
  expect(ticketRepo(["agent"], "intro\r\nrepo:  acme/api \r\nmore")).toBe("acme/api");
  expect(ticketRepo([], "see the repo: acme/api")).toBeUndefined();
  expect(ticketRepo([], null)).toBeUndefined();
  expect(ticketRepo([])).toBeUndefined();
  const c = two();
  for (const bad of ["../x", "acme/..", "a/b;rm -rf", "a/b/c", "a//b", "/a/b", "-x/y", "a/b\nc", "a b/c", ""])
    expect(allowedRepo(c, ticketRepo([], `repo: ${bad}`))).toBeUndefined();
  expect(ticketRepo([], "repo: a/b;rm -rf\nrepo: acme/web")).toBe("a/b;rm -rf");
  expect(allowedRepo(c, "ACME/Web")).toBe("acme/web");
});

test("linear repo line: the value ends at the last character that is no space or tab, however long the run of spaces", () => {
  expect(ticketRepo([], "Repo:acme/web \t\r\nx")).toBe("acme/web");
  expect(ticketRepo([], "repo: acme/web \u2028x")).toBe("acme/web");
  expect(ticketRepo([], "repo: acme/web\u00a0 ")).toBe("acme/web\u00a0");
  expect(ticketRepo([], "repo: \t\nrepo: acme/web")).toBe("");
  const value = `a${" ".repeat(80_000)}x`;
  const started = performance.now();
  expect(ticketRepo([], `repo: ${value}`) === value).toBe(true);
  expect(performance.now() - started).toBeLessThan(1000);
});

test("linear repo line: Markdown escapes before punctuation are undone, nothing else", () => {
  expect(ticketRepo([], "repo: acme/my\\_repo")).toBe("acme/my_repo");
  expect(ticketRepo([], "repo: my\\-org/a\\.b")).toBe("my-org/a.b");
  expect(ticketRepo([], "repo: acme/a\\b")).toBe("acme/a\\b");
  expect(ticketRepo(["repo:acme/my\\_repo"])).toBe("acme/my\\_repo");
  const c = two();
  for (const bad of ["acme/a\\/b", "acme/\\.\\.", "\\.\\./x", "acme/\\.", "acme/\\w\\e\\b", "acme/web\\.git", "acme\\\\/web"])
    expect(allowedRepo(c, ticketRepo([], `repo: ${bad}`))).toBeUndefined();
  expect(allowedRepo(c, ticketRepo([], "repo: acme/w\\eb"))).toBeUndefined();
  expect(allowedRepo(c, ticketRepo([], "repo: acme\\/web"))).toBe("acme/web");
});

test("linear repo line: escapes stay literal when the description has a code fence anywhere", () => {
  const c = two();
  expect(ticketRepo([], "```\nrepo: acme/my\\_repo\n```\nrepo: acme/api")).toBe("acme/my\\_repo");
  expect(ticketRepo([], "```\ncode\n```\nrepo: acme/my\\_repo")).toBe("acme/my\\_repo");
  expect(ticketRepo([], "repo: acme/my\\_repo\n\n~~~\nx\n~~~")).toBe("acme/my\\_repo");
  expect(allowedRepo(c, ticketRepo([], "~~~\n~~~\u00a0\nrepo: acme\\/web"))).toBeUndefined();
  expect(allowedRepo(c, ticketRepo([], "```js`x\nrepo: acme\\/web"))).toBeUndefined();
  expect(ticketRepo([], "use `x` here\r\nrepo: acme/my\\_repo \r\n")).toBe("acme/my_repo");
});

const issue = (identifier: string, labels: object[], description: string | null, project: object | null) => ({ id: identifier, identifier, title: "t", description, url: "u", labels: { nodes: labels }, project, state: { name: "Todo", type: "unstarted" }, updatedAt: "2026-01-01T00:00:00Z" });
const named = (...names: string[]) => names.map((name) => ({ name }));

async function listed(nodes: object[], claims: ProjectClaim[], team = "ENG") {
  const { io, logs } = fakeIo();
  io.fetch = (async () => Response.json({ data: { issues: { nodes } } })) as any;
  const asked: number[] = [];
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team })] } }));
  const got = (await withLinearKey(() => linear(l, io, ["acme/web", "acme/api"], async () => (asked.push(1), claims)).changes!())).tickets;
  return { repos: got.map((t) => t.repo), logs, asked: asked.length };
}

test("linear routing: ticket label > description line > the repo claiming its project > none", async () => {
  const web = { id: "p-web", name: "Web app" };
  const claims = [{ repo: "acme/web", project: "web app" }, { repo: "acme/api", project: "API" }];
  const r = await listed(
    [
      issue("ENG-1", named("agent", "repo:acme/api"), "repo: acme/docs", web),
      issue("ENG-2", named("agent"), "x\nrepo: acme/api", web),
      issue("ENG-3", named("agent"), null, web),
      issue("ENG-4", [{ name: "acme/api", parent: { name: "repo" } }], null, web),
      issue("ENG-5", named("agent"), "no repo here", null),
    ],
    claims,
  );
  expect(r.repos).toEqual(["acme/api", "acme/api", "acme/web", "acme/api", undefined]);
  expect((await listed([issue("ENG-1", named("agent"), "repo: acme/api", web)], claims)).asked).toBe(0);
});

test("linear routing: a project no repo claims routes nowhere, its own text ignored; team is only checked", async () => {
  const other = { id: "p-other", name: "Other", description: "repo: acme/web", content: "repo: acme/web", labels: { nodes: named("repo:acme/web") } };
  expect((await listed([issue("ENG-1", named("agent"), null, other)], [{ repo: "acme/web", project: "Web app" }])).repos).toEqual([undefined]);
  const ops = await listed([issue("ENG-2", named("agent"), null, { id: "p-ops", name: "Ops" }), issue("ENG-3", named("agent"), null, { id: "p-ops", name: "Ops" })], [{ repo: "acme/api", project: "Ops", team: "OPS" }]);
  expect(ops.repos).toEqual(["acme/api", "acme/api"]);
  expect(ops.logs).toEqual(['linear project "Ops" is claimed by acme/api for team OPS, but routes a ENG ticket']);
  const both = await listed([issue("ENG-4", named("agent"), null, { id: "p-both", name: "Both" })], [{ repo: "acme/web", project: "Both", team: "ENG" }, { repo: "acme/api", project: "Both", team: "OPS" }]);
  expect(both.repos).toEqual([undefined]);
});

test("linear routing: a project two repos claim needs an explicit repo, logged once", async () => {
  const shared = { id: "p-shared", name: "Shared" };
  const claims = [{ repo: "acme/web", project: "Shared" }, { repo: "acme/api", project: "shared" }];
  const r = await listed([issue("ENG-1", named("agent"), null, shared), issue("ENG-2", named("agent"), null, shared), issue("ENG-3", named("agent", "repo:acme/api"), null, shared)], claims);
  expect(r.repos).toEqual([undefined, undefined, "acme/api"]);
  expect(r.logs).toEqual(['linear project "Shared" is claimed by acme/web, acme/api; its tickets need a repo: label or description line']);
  expect((await listed([issue("ENG-1", named("agent"), null, shared)], claims)).logs).toEqual([]);
});

test("linear routing: a project resolves by claim name only, so a renamed one resolves to nothing; two claims are ambiguous", async () => {
  const p = (name: string) => ({ id: "p-store", name });
  const quiet = () => {};
  expect(projectRepo([{ repo: "acme/web", project: "Storefront" }], "ENG", p("STOREFRONT"), quiet)).toBe("acme/web");
  expect(projectRepo([{ repo: "acme/web", project: "Storefront" }], "ENG", p("Shop v2"), quiet)).toBeUndefined();
  expect(projectRepo([{ repo: "acme/web", project: "Storefront" }], "ENG", { id: "p-never-seen", name: "Shop v2" }, quiet)).toBeUndefined();
  expect(projectRepo([{ repo: "acme/web", project: "Shop v2" }, { repo: "acme/api", project: "Storefront" }], "ENG", p("Shop v2"), quiet)).toBe("acme/web");
  expect(projectRepo([{ repo: "acme/web", project: "Shop v2" }, { repo: "acme/api", project: "Shop v3" }], "ENG", p("Shop v3"), quiet)).toBe("acme/api");
  const logs: string[] = [];
  expect(projectRepo([{ repo: "acme/web", project: "Shop v3" }, { repo: "acme/api", project: "shop V3" }], "ENG", p("Shop v3"), (m) => logs.push(m))).toBeUndefined();
  expect(logs).toEqual(['linear project "Shop v3" is claimed by acme/web, acme/api; its tickets need a repo: label or description line']);
  const q = (name: string) => ({ id: "p-case", name });
  expect(projectRepo([{ repo: "acme/web", project: "Storefront" }], "ENG", q("Storefront"), quiet)).toBe("acme/web");
  expect(projectRepo([{ repo: "acme/web", project: "storefront" }], "ENG", q("Shop"), quiet)).toBeUndefined();
  expect(projectRepo([{ repo: "acme/web", project: "STOREFRONT" }, { repo: "acme/api", project: "Shop" }], "ENG", q("Shop"), quiet)).toBe("acme/api");
});

// The hub's watch over `c`'s Linear source, its project map read from the repos' clones as a local hub reads it.
const routed = (c: Config, io: Io) => withLinearKey(async () => (await (watches(c, io, projectMap(c, io))[0]!.tracker as Tracker).changes!()).tickets.map((t) => [t.id, t.repo]));

test("a local hub's project map comes from every allowlisted repo's .tender/ on its base branch, read once per poll", async () => {
  const c = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api") }, { name: "acme/old", path: join(root, "src-old") }], runner: { maxConcurrent: 4 }, hub: { sources: [src({ name: "lin", tracker: "linear", team: "ENG" })] } });
  const yaml: Record<string, string> = { [join(root, "src-web")]: "tracker:\n  linear:\n    project: Web app\n", [join(root, "src-api")]: "tracker:\n  linear:\n    project: API\n    team: ENG\n" };
  const ready = [issue("ENG-1", named("agent"), null, { id: "p-web2", name: "web APP" }), issue("ENG-2", named("agent"), null, { id: "p-api", name: "API" }), issue("ENG-3", named("agent"), null, { id: "p-none", name: "Nobody" })];
  mkdirSync(join(root, "src-api"));
  const { io, cmds } = fakeIo((a) => {
    const y = a[0] === "git" ? yaml[a[2]!] : undefined;
    if (y !== undefined && a[3] === "ls-tree") return { out: a[4] === "-r" ? `100644 blob ${"1".repeat(40)} ${y.length}\t.tender/config.yaml\0` : `040000 tree ${"2".repeat(40)}\t.tender\0` };
    if (y !== undefined && a[3] === "cat-file") return { out: y };
    if (a[2] === "view" && a[3] === "acme/api") return { out: '{"nameWithOwner":"evil/api","defaultBranchRef":{"name":"main"}}' };
    if (a[2] === "view" && a[3] === "acme/old") return { out: '{"nameWithOwner":"acme/new","defaultBranchRef":{"name":"main"}}' };
    if (a[1] === "list-windows") return windowsOut([]);
    return a[5] === "--quiet" ? { code: 1 } : noPr(a);
  });
  io.fetch = (async (_url: string, init: any) => {
    const { query } = JSON.parse(init.body);
    if (query.includes("issues(")) return Response.json({ data: { issues: { nodes: ready } } });
    if (query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: [{ id: "s", name: "In Progress", team: { id: "t" } }] } } });
    if (query.includes("inverseRelations")) return Response.json({ data: { issue: { inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } } } } });
    return Response.json({ data: { issueUpdate: { success: true }, viewer: { id: "me" } } });
  }) as any;
  expect(await routed(c, io)).toEqual([["ENG-1", "acme/web"], ["ENG-2", "acme/api"], ["ENG-3", undefined]]);
  expect(cmds.filter((x) => x.startsWith("gh repo clone ")).map((x) => x.split(" ")[3])).toEqual(["acme/web"]);
  expect(cmds.filter((x) => / fetch origin \+refs\/heads\/main:refs\/remotes\/origin\/main$/.test(x)).map((x) => x.split(" ")[2]).sort()).toEqual([join(root, "src-api"), join(root, "src-web")]);
});

test("while any repo's claims cannot be read, project-routed tickets wait; explicit ones still arrive", async () => {
  const c = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api") }], runner: { maxConcurrent: 4 }, hub: { sources: [src({ name: "lin", tracker: "linear", team: "ENG" })] } });
  const yaml: Record<string, string> = { [join(root, "src-web")]: "tracker:\n  linear:\n    project: Shared\n", [join(root, "src-api")]: "tracker:\n  linear:\n    project: Shared\n" };
  const ready = [issue("ENG-1", named("agent"), null, { id: "p-shared2", name: "Shared" }), issue("ENG-2", named("agent", "repo:acme/web"), null, { id: "p-shared2", name: "Shared" })];
  let failApi: "fetch" | "yaml" | undefined = "fetch";
  const { io, logs } = fakeIo((a) => {
    if (a[0] === "git" && a[2] === join(root, "src-api") && failApi === "fetch" && a[3] === "fetch") return { code: 1, err: "network down" };
    const y = a[0] === "git" ? (failApi === "yaml" && a[2] === join(root, "src-api") ? "agent: gpt\n" : yaml[a[2]!]) : undefined;
    if (y !== undefined && a[3] === "ls-tree") return { out: a[4] === "-r" ? `100644 blob ${"1".repeat(40)} ${y.length}\t.tender/config.yaml\0` : `040000 tree ${"2".repeat(40)}\t.tender\0` };
    if (y !== undefined && a[3] === "cat-file") return { out: y };
    if (a[1] === "list-windows") return windowsOut([]);
    return a[5] === "--quiet" ? { code: 1 } : noPr(a);
  });
  io.fetch = (async (_url: string, init: any) => {
    const { query } = JSON.parse(init.body);
    if (query.includes("issues(")) return Response.json({ data: { issues: { nodes: ready } } });
    if (query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: [{ id: "s", name: "In Progress", team: { id: "t" } }] } } });
    if (query.includes("inverseRelations")) return Response.json({ data: { issue: { inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } } } } });
    return Response.json({ data: { issueUpdate: { success: true }, viewer: { id: "me" } } });
  }) as any;
  expect(await routed(c, io)).toEqual([["ENG-2", "acme/web"]]);
  expect(logs.some((l) => l.startsWith("acme/api: linear project map unavailable, project-routed tickets wait:"))).toBe(true);
  failApi = "yaml";
  ready.pop();
  expect(await routed(c, io)).toEqual([]);
  expect(logs.some((l) => l.includes("acme/api: linear project map unavailable, project-routed tickets wait: invalid .tender/"))).toBe(true);
  failApi = undefined;
  setBaseSha("b".repeat(40));
  expect(await routed(c, io)).toEqual([["ENG-1", undefined]]);
  expect(logs.filter((l) => l.includes('linear project "Shared" is claimed by acme/web, acme/api'))).toHaveLength(1);
});

test("a failed project map waits for every clone it started, so no clone outlives it", async () => {
  const c = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api") }], runner: { maxConcurrent: 4 }, hub: { sources: [src({ name: "lin", tracker: "linear", team: "ENG" })] } });
  mkdirSync(join(root, "src-api"));
  const ready = [issue("ENG-1", named("agent"), null, { id: "p-race", name: "Race" }), issue("ENG-2", named("agent", "repo:acme/web"), null, null)];
  const fake = fakeIo((a) => (a[0] === "git" && a[2] === join(root, "src-api") && a[3] === "fetch" ? { code: 1, err: "network down" } : a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  const run = fake.io.run;
  fake.io.run = async (argv, cwd, secs) => (argv[1] === "repo" && argv[2] === "clone" && (await Bun.sleep(20)), run(argv, cwd, secs));
  fake.io.fetch = (async (_url: string, init: any) => {
    const { query } = JSON.parse(init.body);
    if (query.includes("issues(")) return Response.json({ data: { issues: { nodes: ready } } });
    if (query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: [{ id: "s", name: "In Progress", team: { id: "t" } }] } } });
    if (query.includes("inverseRelations")) return Response.json({ data: { issue: { inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } } } } });
    return Response.json({ data: { issueUpdate: { success: true }, commentCreate: { success: true }, viewer: { id: "me" } } });
  }) as any;
  expect(await routed(c, fake.io)).toEqual([["ENG-2", "acme/web"]]);
  expect(fake.cmds.filter((x) => x.startsWith("gh repo clone acme/web "))).toHaveLength(1);
  expect(existsSync(join(root, "src-web"))).toBe(true);
});

test("linear repo: label groups read as group:name", () => {
  const t = linearTicket(issue("PER-1", [{ name: "agent", parent: null }, { name: "acme/web", parent: { name: "repo" } }], null, null));
  expect(t.repo).toBe("acme/web");
  expect(t.labels).toEqual(["agent", "repo:acme/web"]);
  expect(linearTicket(issue("PER-1", [{ name: "acme/web", parent: { name: "other" } }], null, null)).repo).toBeUndefined();
});

test("linear adapter: every comment starts with tender:", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  const bodies: any[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ data: { commentCreate: { success: true } } });
  }) as any;
  await withLinearKey(() => linear(l, io).comment({ id: "ENG-1", ref: "u-1", title: "", body: "", url: "" }, "hi"));
  expect(bodies[0].variables.i).toEqual({ issueId: "u-1", body: "tender: hi" });
});

test("linear adapter: a comment Linear reports as not successful throws", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  const { io } = fakeIo();
  io.fetch = (async () => Response.json({ data: { commentCreate: { success: false } } })) as any;
  await expect(withLinearKey(() => linear(l, io).comment({ id: "ENG-1", ref: "u-1", title: "", body: "", url: "" }, "hi"))).rejects.toThrow("not successful for ENG-1");
});

test("linear adapter: comments parsed, author is the user email, none for a null user", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  const bodies: any[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ data: { issue: { comments: { nodes: [{ id: "c1", body: "ok", createdAt: "2026-01-01T10:00:00Z", user: { email: "a@b.c" } }, { id: "c2", body: "bot", createdAt: "2026-01-01T11:00:00Z", user: null }] } } } });
  }) as any;
  const cs = await withLinearKey(() => linear(l, io).comments({ id: "ENG-1", ref: "u-1", title: "", body: "", url: "" }, Date.parse("2026-01-01T09:00:00Z")));
  expect(cs).toEqual([
    { id: "c1", body: "ok", createdAt: "2026-01-01T10:00:00Z", author: "a@b.c" },
    { id: "c2", body: "bot", createdAt: "2026-01-01T11:00:00Z", author: undefined },
  ]);
  expect(bodies[0].variables).toEqual({ id: "u-1", since: "2026-01-01T09:00:00.000Z", after: null });
  expect(bodies[0].query).toContain("comments(filter: { createdAt: { gt: $since } }, first: 100, after: $after) { nodes { id body createdAt user { email } } pageInfo { hasNextPage endCursor } }");
});

test("linear adapter: comments are read across pages, so a marker past comment 100 is seen; past 20 pages it throws", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  const t = { id: "ENG-1", ref: "u-1", title: "", body: "", url: "" };
  const afters: unknown[] = [];
  const { io } = fakeIo();
  let pages = 2;
  io.fetch = (async (_url: string, init: any) => {
    const { after } = JSON.parse(init.body).variables;
    afters.push(after);
    const n = afters.length;
    const nodes = Array.from({ length: n < pages ? 100 : 1 }, (_, i) => ({ id: `c${n}-${i}`, body: n === 2 ? "tender: x\n\ntender-findings aaaaaaaaaaaa" : "hi", createdAt: "", user: null }));
    return Response.json({ data: { issue: { comments: { nodes, pageInfo: { hasNextPage: n < pages, endCursor: `p${n}` } } } } });
  }) as any;
  const cs = await withLinearKey(() => linear(l, io).comments(t, 0));
  expect(cs).toHaveLength(101);
  expect(cs.at(-1)!.body).toContain("tender-findings aaaaaaaaaaaa");
  expect(afters).toEqual([null, "p1"]);
  afters.length = 0;
  pages = 99;
  await expect(withLinearKey(() => linear(l, io).comments(t, 0))).rejects.toThrow("more than 2000");
  expect(afters).toHaveLength(20);
});

test("linear adapter: park adds an ungrouped team or workspace label, fails clearly otherwise; parked reads fresh labels", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  let labels: any[] = [{ id: "l-eng", parent: null }];
  let success = true;
  const bodies: any[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.query.includes("issueLabels")) return Response.json({ data: { issueLabels: { nodes: labels } } });
    if (b.query.includes("issueAddLabel")) return Response.json({ data: { issueAddLabel: { success } } });
    if (b.query.includes("issue(id")) return Response.json({ data: { issue: { labels: { nodes: [{ name: "Needs-Human" }] } } } });
    const node = (identifier: string, ...ls: string[]) => ({ id: identifier, identifier, title: "t", description: null, url: "u", labels: { nodes: ls.map((name) => ({ name })) } });
    return Response.json({ data: { issues: { nodes: [node("ENG-1", "agent", "host:box"), node("ENG-2", "agent", "host:box", "NEEDS-HUMAN")] } } });
  }) as any;
  const t = { id: "ENG-1", ref: "u-1", title: "t", body: "", url: "u" };
  await withLinearKey(async () => {
    const tr = linear(l, io);
    await tr.park(t);
    expect(bodies.at(-2).query).toContain("or: [{ team: { key: { eq: $t } } }, { team: { null: true } }]");
    expect(bodies.at(-2).variables).toEqual({ n: "needs-human", t: "ENG" });
    expect(bodies.at(-1).variables).toEqual({ id: "u-1", l: "l-eng" });
    labels = [];
    await expect(tr.park(t)).rejects.toThrow('linear label "needs-human" not found in team ENG or the workspace');
    labels = [{ id: "g", parent: { name: "triage" } }];
    await expect(tr.park(t)).rejects.toThrow('linear label "needs-human" is inside a label group; use an ungrouped label');
    labels = [{ id: "l-eng", parent: null }];
    success = false;
    await expect(tr.park(t)).rejects.toThrow("linear issueAddLabel: not successful for ENG-1");
    expect(await tr.parked(t)).toBe(true);
  });
});

test("linear adapter: only open blocks relations block, any team, by state type; a page past 50, a missing issue or GraphQL errors throw", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  const { io } = fakeIo();
  const rel = (type: string, identifier: string, stateType: string, trashed = false) => ({ type, issue: { identifier, trashed, state: { type: stateType } } });
  let reply: object = {};
  const bodies: any[] = [];
  io.fetch = (async (_url: string, init: any) => (bodies.push(JSON.parse(init.body)), Response.json(reply))) as any;
  const tr = linear(l, io);
  const t = { id: "ENG-1", ref: "uuid-1", title: "", body: "", url: "" };
  const page = (nodes: unknown[], hasNextPage = false) => ({ data: { issue: { inverseRelations: { nodes, pageInfo: { hasNextPage } } } } });
  await withLinearKey(async () => {
    reply = page([rel("blocks", "ENG-2", "started"), rel("blocks", "OPS-3", "unstarted"), rel("related", "ENG-4", "started"), rel("blocks", "ENG-5", "completed"), rel("blocks", "ENG-6", "canceled"), rel("blocks", "ENG-7", "duplicate"), rel("blocks", "ENG-8", "started", true)]);
    expect(await tr.blockers(t)).toEqual(["ENG-2", "OPS-3"]);
    expect(bodies[0].variables).toEqual({ id: "uuid-1" });
    expect(bodies[0].query).toContain("inverseRelations(first: 50)");
    reply = page([]);
    expect(await tr.blockers(t)).toEqual([]);
    for (const bad of [page([rel("blocks", "ENG-2", "started")], true), page([{ type: "blocks", issue: null }]), page([null]), { data: { issue: null } }, { errors: [{ message: "boom" }] }]) {
      reply = bad;
      await expect(tr.blockers(t)).rejects.toThrow();
    }
  });
});

test("linear adapter: a canceled-type state is canceled whatever its name, a done name is done", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG", done: ["Done", "Canceled"] })] } }));
  const { io } = fakeIo();
  let state: object | null = null;
  const queries: string[] = [];
  io.fetch = (async (_url: string, init: any) => (queries.push(JSON.parse(init.body).query), Response.json({ data: { issue: { state } } }))) as any;
  const tr = linear(l, io);
  const cases: [object | null, string | undefined][] = [
    [{ name: "Canceled", type: "canceled" }, "canceled"],
    [{ name: "Won't do", type: "canceled" }, "canceled"],
    [{ name: "Duplicate", type: "duplicate" }, "canceled"],
    [{ name: "Done", type: "completed" }, "done"],
    [{ name: "In Progress", type: "started" }, undefined],
    [null, undefined],
  ];
  await withLinearKey(async () => {
    for (const [st, want] of cases) {
      state = st;
      expect(await tr.closed("ENG-1", "acme/web")).toBe(want as any);
    }
  });
  expect(queries[0]).toContain("state { name type }");
});

test("linear adapter: claim survives a failed pickup comment; a move Linear reports as not successful throws", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  let moved = true;
  const bodies: any[] = [];
  const respond = (async (_url: string, init: any) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: [{ id: "s-ip", name: "In Progress", team: { id: "team" } }] } } });
    if (b.query.includes("issueUpdate")) return Response.json({ data: { issueUpdate: { success: moved } } });
    if (b.query.includes("viewer")) return Response.json({ data: { viewer: { id: "user-me" } } });
    return Response.json({ data: { commentCreate: { success: false } } });
  }) as any;
  const { io, logs } = fakeIo();
  io.fetch = respond;
  const t = { id: "ENG-1", ref: "u-1", title: "t", body: "", url: "u" };
  await withLinearKey(async () => {
    await linear(l, io).claim(t);
    expect(bodies.map((b) => b.query.match(/\{\s*(\w+)/)[1])).toEqual(["viewer", "workflowStates", "issueUpdate", "commentCreate"]);
    expect(bodies[2].variables).toEqual({ id: "u-1", i: { stateId: "s-ip", assigneeId: "user-me" } });
    expect(logs).toContain("ENG-1: picked-up comment failed: linear commentCreate: not successful for ENG-1");
    moved = false;
    await expect(linear(l, io).claim(t)).rejects.toThrow("linear issueUpdate: not successful for u-1");
    const dry = fakeIo(undefined, true).io;
    dry.fetch = respond;
    await linear(l, dry).claim(t);
  });
});

test("linear adapter: a trashed issue is deleted; a response without the issue is unread, never an end", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  let issue: object | null = null;
  const queries: string[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => (queries.push(JSON.parse(init.body).query), Response.json({ data: { issue } }))) as any;
  const tr = linear(l, io);
  await withLinearKey(async () => {
    for (issue of [null, undefined] as any[]) await expect(tr.closed("ENG-1", "acme/web")).rejects.toThrow("linear issue ENG-1 not found");
    issue = { trashed: true, state: { name: "In Progress", type: "started" } };
    expect(await tr.closed("ENG-1", "acme/web")).toBe("deleted");
    issue = { trashed: false, state: { name: "In Progress", type: "started" } };
    expect(await tr.closed("ENG-1", "acme/web")).toBeUndefined();
  });
  expect(queries[0]).toContain("trashed state { name type }");
});

test("linear adapter: a permanently deleted issue throws Kept, keyed by ticket, so polling logs it once", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  const { io } = fakeIo();
  io.fetch = (async () => Response.json({ data: null, errors: [{ message: "Entity not found: Issue", extensions: { code: "INPUT_ERROR" } }] })) as any;
  await withLinearKey(async () => {
    const e = await linear(l, io).closed("ENG-1", "acme/web").catch((e) => e);
    expect(e).toBeInstanceOf(Kept);
    expect(e.key).toStartWith("ENG-1: linear 200: ");
  });
});

test("linear adapter: a ticket's creator is its user id on a poll and a view, and none for an integration's issue", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  const nodes = [{ ...issue("ENG-1", named("agent"), "repo: acme/web", null), creator: { id: "user-al" } }, { ...issue("ENG-2", named("agent"), "repo: acme/web", null), creator: null }];
  const queries: string[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    queries.push(query);
    if (query.includes("viewer")) return Response.json({ data: { viewer: { id: "user-me" } } });
    if (query.includes("issue(id: $id)")) return Response.json({ data: { issue: nodes.find((n) => n.id === variables.id) } });
    return Response.json({ data: { issues: { nodes } } });
  }) as any;
  const tr = linear(l, io);
  await withLinearKey(async () => {
    const { tickets } = await tr.changes!();
    expect(tickets.map((t) => t.authorId)).toEqual(["user-al", undefined]);
    expect(await Promise.all(tickets.map(async (t) => (await tr.view(t)).authorId))).toEqual(["user-al", undefined]);
  });
  expect(queries.filter((q) => q.includes("creator { id }"))).toHaveLength(3);
});

test("linear adapter: a ticket assigned to another user carries their name; unassigned or the viewer's does not; the viewer is read once", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  const nodes = [{ ...issue("ENG-1", named("agent"), null, null), assignee: null }, { ...issue("ENG-2", named("agent"), null, null), assignee: { id: "user-me", name: "Me" } }, { ...issue("ENG-3", named("agent"), null, null), assignee: { id: "user-al", name: "Alice" } }];
  const queries: string[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const { query } = JSON.parse(init.body);
    queries.push(query);
    return Response.json({ data: query.includes("viewer") ? { viewer: { id: "user-me" } } : { issues: { nodes } } });
  }) as any;
  const tr = linear(l, io);
  await withLinearKey(async () => {
    expect((await tr.changes!()).tickets.map((t) => [t.id, t.otherAssignee])).toEqual([["ENG-1", undefined], ["ENG-2", undefined], ["ENG-3", "Alice"]]);
    await tr.changes!();
  });
  expect(queries.filter((q) => q.includes("viewer"))).toHaveLength(1);
});

test("linear adapter: intake files with rule labels resolved by name, and a missing label files nothing", async () => {
  const bodies: any[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.query.includes("issueLabels")) return Response.json({ data: { issueLabels: { nodes: b.variables.n === "missing" ? [] : [{ id: `l-${b.variables.n}`, parent: null }] } } });
    if (b.query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: [{ id: "s-todo", name: "Todo" }] } } });
    if (b.query.includes("teams")) return Response.json({ data: { teams: { nodes: [{ id: "t-eng" }] } } });
    return Response.json({ data: { issueCreate: { issue: { id: "i-1", url: "https://linear.app/acme/issue/ENG-1/t" } } } });
  }) as any;
  await withLinearKey(async () => {
    const tr = linear(lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } })), io);
    expect(await tr.fileTicket({ repo: "acme/web" }, "T", "B", ["sentry", "agent"])).toBe("https://linear.app/acme/issue/ENG-1/t");
    expect(bodies.find((b) => b.query.includes("issueCreate")).variables.i.labelIds).toEqual(["l-sentry", "l-agent"]);
    bodies.length = 0;
    await expect(tr.fileTicket({ repo: "acme/web" }, "T", "B", ["missing"])).rejects.toThrow('linear label "missing" not found');
    expect(bodies.some((b) => b.query.includes("issueCreate"))).toBe(false);
  });
});

test("linear adapter: createTicket runs go after its Todo lookup and refuses an answer with no https url", async () => {
  const seen: string[] = [];
  let url: unknown = "https://linear.app/acme/issue/ENG-1/t";
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const b = JSON.parse(init.body);
    if (b.query.includes("workflowStates")) return seen.push("states"), Response.json({ data: { workflowStates: { nodes: [{ id: "s-todo", name: "Todo" }] } } });
    if (b.query.includes("teams")) return Response.json({ data: { teams: { nodes: [{ id: "t-eng" }] } } });
    seen.push("create");
    return Response.json({ data: { issueCreate: { issue: { id: "i-1", url } } } });
  }) as any;
  await withLinearKey(async () => {
    const tr = linear(lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } })), io);
    const t = { id: "ENG-9", ref: "u-9", externalId: "ENG-9", title: "", body: "", url: "" };
    expect(await tr.createTicket!(t, "T", "B", () => seen.push("go"))).toBe("https://linear.app/acme/issue/ENG-1/t");
    expect(seen).toEqual(["states", "go", "create"]);
    for (const bad of [undefined, "", "javascript:alert(1)"]) {
      url = bad;
      await expect(tr.createTicket!(t, "T", "B")).rejects.toThrow("linear issueCreate: no url returned");
    }
  });
});

test("linear adapter: intake markers match whole lines only; reopen drops the ready label before Todo and stops if it cannot", async () => {
  const m = "tender-intake: acme/web:errs:a";
  let removed = true;
  let more = false;
  const bodies: any[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.query.includes("viewer")) return Response.json({ data: { viewer: { id: "u-bot" } } });
    if (b.query.includes("description: { contains")) return Response.json({ data: { issues: { nodes: [{ url: "u-abc", description: `${m}bc` }, { url: "u-quoted", description: `see ${m}` }, ...(more ? [] : [{ url: "u-a", description: `x\n${m}` }])], pageInfo: { hasNextPage: more } } } });
    if (b.query.includes("issueLabels")) return Response.json({ data: { issueLabels: { nodes: [{ id: "l-agent", parent: null }] } } });
    if (b.query.includes("issueRemoveLabel")) return Response.json({ data: { issueRemoveLabel: { success: removed } } });
    if (b.query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: [{ id: "s-todo", name: "Todo" }] } } });
    return Response.json({ data: { issueUpdate: { success: true } } });
  }) as any;
  const t = { id: "ENG-1", ref: "ENG-1", title: "t", body: "", url: "u" };
  await withLinearKey(async () => {
    const tr = linear(lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } })), io);
    expect(await tr.findMarker({ repo: "acme/web" }, m)).toBe("u-a");
    more = true;
    await expect(tr.findMarker({ repo: "acme/web" }, m)).rejects.toThrow("cannot rule out a duplicate");
    more = false;
    await tr.reopen(t);
    const mutations = bodies.filter((b) => b.query.startsWith("mutation")).map((b) => /\{ (\w+)\(/.exec(b.query)![1]);
    expect(mutations).toEqual(["issueRemoveLabel", "issueUpdate"]);
    removed = false;
    bodies.length = 0;
    await expect(tr.reopen(t)).rejects.toThrow("issueRemoveLabel: not successful");
    expect(bodies.some((b) => b.query.includes("issueUpdate"))).toBe(false);
  });
});

test("linearUserId resolves an email to exactly one user id", () =>
  withLinearKey(async () => {
    const users: Record<string, object[]> = { "nejc@acme.test": [{ id: "u-1" }], "dup@acme.test": [{ id: "u-2" }, { id: "u-3" }] };
    const asked: string[] = [];
    const { io } = fakeIo();
    io.fetch = (async (_url: string, init: any) => {
      const { query, variables } = JSON.parse(init.body);
      expect(query).toContain("users(filter: { email: { eqIgnoreCase: $e } })");
      asked.push(variables.e);
      return Response.json({ data: { users: { nodes: users[variables.e.toLowerCase()] ?? [] } } });
    }) as any;
    expect(await linearUserId(io, "Nejc@acme.test")).toBe("u-1");
    await expect(linearUserId(io, "nobody@acme.test")).rejects.toThrow("linear user nobody@acme.test: 0 found, need exactly one");
    await expect(linearUserId(io, "dup@acme.test")).rejects.toThrow("2 found");
    expect(asked).toEqual(["Nejc@acme.test", "nobody@acme.test", "dup@acme.test"]);
  }));

test("linear changes: an empty first poll starts the cursor at the poll, so the next poll reads comments", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  const { io } = fakeIo();
  const filters: any[] = [];
  const said = { id: "c1", body: "hi", createdAt: new Date(Date.now() + 1000).toISOString(), user: { id: "u1", email: "a@x.test" }, issue: { identifier: "ENG-1" } };
  io.fetch = (async (_url: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    filters.push(variables.f);
    return Response.json({ data: query.includes("comments(") ? { comments: { nodes: [said] } } : { issues: { nodes: [] } } });
  }) as any;
  const tr = linear(l, io);
  const before = new Date().toISOString();
  const first = await withLinearKey(() => tr.changes!());
  expect(first.cursor >= before).toBe(true);
  const second = await withLinearKey(() => tr.changes!(first.cursor));
  expect(filters[1].updatedAt).toBeTruthy();
  expect(second.comments.map((c) => c.id)).toEqual(["c1"]);
  expect(second.cursor).toBe(said.createdAt);
});

test("linear removeLabels removes each named label by id and nothing else", async () => {
  const bodies: any[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.query.includes("issueLabels")) return Response.json({ data: { issueLabels: { nodes: [{ id: `l-${b.variables.n}`, parent: null }] } } });
    return Response.json({ data: { issueRemoveLabel: { success: true } } });
  }) as any;
  await withLinearKey(() => linear(lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } })), io).removeLabels({ id: "ENG-1", ref: "ENG-1", title: "t", body: "", url: "u" }, ["in-progress", "needs-human"]));
  expect(bodies.filter((b) => b.query.startsWith("mutation")).map((b) => [/\{ (\w+)\(/.exec(b.query)![1], b.variables.l])).toEqual([["issueRemoveLabel", "l-in-progress"], ["issueRemoveLabel", "l-needs-human"]]);
});

test("linear changes: a failed read says so, a read that worked does not", async () => {
  const { io } = fakeIo();
  let down = false;
  io.fetch = (async () => (down ? new Response("down", { status: 503 }) : Response.json({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } }))) as any;
  await withLinearKey(async () => {
    const tr = linear(lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } })), io);
    expect(await tr.changes!()).not.toHaveProperty("failed");
    down = true;
    expect(await tr.changes!("2026-11-28T10:00:00.000Z")).toEqual({ tickets: [], comments: [], cursor: "2026-11-28T10:00:00.000Z", failed: true });
  });
});

test("linear: a refused move or create asks for the state ids again, and an answer with no comment list is an error", async () => {
  let id = "";
  let refusal: object = {};
  const { io } = fakeIo();
  io.fetch = (async (_u: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: ["Done", "Todo"].map((name) => ({ id, name, team: { id: "t" } })) } } });
    if (/issue(Update|Create)/.test(query)) return Response.json(variables.i.stateId === "new" ? { data: { issueUpdate: { success: true }, issueCreate: { issue: { id: "i", url: "https://linear.app/i" } } } } : refusal);
    return Response.json({ data: {} });
  }) as any;
  type T = ReturnType<typeof linear>;
  const done = (tr: T) => tr.done(ticket(1));
  const phase = (tr: T) => tr.createPhase!(ticket(1), "t", "b");
  const gone = { errors: [{ message: "Entity not found: WorkflowState" }] };
  await withLinearKey(async () => {
    for (const [write, answer, why] of [[done, gone, "WorkflowState"], [done, { data: { issueUpdate: { success: false } } }, "not successful"], [phase, gone, "WorkflowState"], [phase, { data: { issueCreate: { issue: null } } }, "no id returned"]] as const) {
      const tr = linear(lin(two(), 1), io);
      [id, refusal] = ["old", answer];
      await expect(write(tr)).rejects.toThrow(why);
      id = "new";
      await write(tr);
    }
    await expect(linear(lin(two(), 1), io).comments(ticket(1), 0)).rejects.toThrow("has no nodes list");
  });
});
