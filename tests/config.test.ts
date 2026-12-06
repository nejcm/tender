import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { feedbackWarnings, parseConfig } from "../src/config/config";
import { defaultProfile } from "../src/config/profile";
import type { Config } from "../src/types";
import { TENDER_DIR } from "../src/util";
import { config, NODE, raw, root, src, useTempRoot, web, withOdd } from "./helpers";

useTempRoot();

test("config: defaults applied and errors listed", () => {
  const c = config();
  expect(c.pollIntervalMs).toBe(60000);
  expect(c.tmuxSession).toBe("tender");
  expect(c.maxConcurrent).toBe(2);
  expect(c.stallMinutes).toBe(30);
  for (const v of [0, 1.5, "30"]) expect(() => config({ stallMinutes: v })).toThrow("stallMinutes: positive integer");
  expect(c.reposRoot).toMatch(/\/agent-repos$/);
  expect(c.sources[0]).toEqual({ name: "web", tracker: "github", readyLabel: "agent", needsHumanLabel: "needs-human", inProgressLabel: "in-progress", inReviewLabel: "in-review", readyToMergeLabel: "ready-to-merge" });
  expect(config({ sources: [src({ tracker: "linear", team: "ENG" })] }).sources[0]).toEqual({ name: "web", tracker: "linear", readyLabel: "agent", needsHumanLabel: "needs-human", team: "ENG", todo: "Todo", inProgress: "In Progress", inReview: "In Review", done: ["Done"] });
  expect(web(c)).toEqual({ key: "acme/web", path: join(root, "src-web"), baseBranch: undefined, sandbox: "nono", maxConcurrent: undefined, autoMerge: "off", criticalPaths: [], feedbackAuthors: [], stallMinutes: 30, feedbackRounds: 3, profile: defaultProfile() });
  const c2 = config({ reposRoot: "/r", repos: ["acme/web", { name: "acme/api", maxConcurrent: 1, baseBranch: "dev" }] });
  expect(web(c2).path).toBe("/r/acme/web");
  expect(c2.repos["acme/api"]).toMatchObject({ path: "/r/acme/api", sandbox: "nono", maxConcurrent: 1, baseBranch: "dev" });
  const err = (raw: object) => {
    try {
      parseConfig(raw, root);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  const e1 = err({ host: "a b", maxConcurrent: 0, sources: [{ name: "Bad Name", tracker: "gitlab" }] });
  for (const k of ["host:", "maxConcurrent:", "repos:", ".name:", ".tracker:"]) expect(e1).toContain(k);
  const e2 = err(raw({ defaults: {}, repos: [{ name: "acme/web", sandbox: "vm" }, "../x", { name: "-x/y" }, "a/b/c", { path: "/p" }, 7] }));
  for (const k of [`repos[0] (acme/web).sandbox: "nono" | "none" (here or in defaults)`, `repos[1]: must be "owner/name"`, `repos[2].name: must be "owner/name"`, `repos[3]: must be`, `repos[4].name: must be`, `repos[5]: array of`])
    expect(e2).toContain(k);
  expect(err(raw({ repos: [{ name: "acme/web", path: "/a" }, { name: "ACME/Web", path: "/b" }] }))).toContain("unique ignoring case");
  expect(err(raw({ repos: [{ name: "acme/web", path: "/a" }, { name: "acme/api", path: "/a" }] }))).toContain("paths must be unique");
  expect(err(raw({ repos: [] }))).toContain("repos: non-empty array");
  expect(err(raw({ sources: [src({ tracker: "linear" })] }))).toMatch(/team/);
  for (const tracker of ["gitlab", ["github"], { toString: null }, "toString"]) expect(err(raw({ host: "a b", sources: [src({ tracker })] }))).toContain(`sources[0] (web).tracker: "github" | "linear"`);
  const e3 = err(raw({ sources: [src({ name: "gh", team: "ENG", done: ["Done"], bogus: 1 }), src({ name: "lin", tracker: "linear", team: "ENG", inProgressLabel: "x" })] }));
  for (const k of ["sources[0] (gh).team: not a github source key", "sources[0] (gh).done: not a github source key", "sources[0] (gh).bogus: not a github source key", "sources[1] (lin).inProgressLabel: not a linear source key"]) expect(e3).toContain(k);
  expect(err(raw({ defaultHost: true }))).toContain("defaultHost: unknown key");
});

test("sandbox none only on a host with a node and no hub: a host running a hub keeps its store and tokens from sessions", () => {
  expect(() => config({ defaults: { sandbox: "none" } })).toThrow('repos[0] (acme/web).sandbox: "none" needs a "node" section and no "hub" one');
  expect(() => config({ repos: [{ name: "acme/web", path: join(root, "src-web"), sandbox: "none" }] })).toThrow('needs a "node" section and no "hub" one');
  expect(() => config({ defaults: { sandbox: "none" }, node: NODE, hub: {} })).toThrow('needs a "node" section and no "hub" one');
  expect(web(config({ defaults: { sandbox: "none" }, node: NODE })).sandbox).toBe("none");
});

test("a base clone inside a repo's workspace dir is rejected, also through a symlink", () => {
  const msg = "repos[0] (acme/web).path: must be outside every repo's <workspaceRoot>/<owner>/<name>";
  for (const p of ["acme/web", "acme/web/gh-12.base", "acme/api/x"]) expect(() => config({ repos: [{ name: "acme/web", path: join(root, p) }, { name: "acme/api", path: "/b" }] })).toThrow(msg);
  mkdirSync(join(root, "acme/web/gh-12.base"), { recursive: true });
  symlinkSync(join(root, "acme/web/gh-12.base"), join(root, "alias"));
  expect(() => config({ repos: [{ name: "acme/web", path: join(root, "alias") }] })).toThrow(msg);
  symlinkSync(root, join(root, "ws-alias"));
  expect(() => config({ repos: [{ name: "acme/web", path: join(root, "ws-alias/acme/web/gh-12.claude") }] })).toThrow(msg);
  expect(web(config({ repos: [{ name: "acme/web", path: join(root, "acme/other") }] })).path).toBe(join(root, "acme/other"));
  expect(web(config()).path).toBe(join(root, "src-web"));
});

test.skipIf(process.getuid?.() === 0)("a repo path that cannot be resolved for a reason other than missing segments is rejected", () => {
  mkdirSync(join(root, "locked/x"), { recursive: true });
  chmodSync(join(root, "locked"), 0);
  try {
    expect(() => config({ repos: [{ name: "acme/web", path: join(root, "locked/x/clone") }] })).toThrow("repos[0] (acme/web).path: cannot resolve: EACCES");
  } finally {
    chmodSync(join(root, "locked"), 0o755);
  }
});

test("example config validates", () => {
  const raw = JSON.parse(readFileSync(join(TENDER_DIR, "tender.example.json"), "utf8"));
  expect(parseConfig(raw, TENDER_DIR).sources.length).toBeGreaterThan(0);
});

test("config: repo overrides of the wrong type are rejected, not replaced by defaults", () => {
  for (const [k, v] of [["path", 42], ["path", ""], ["path", null], ["baseBranch", 42]] as const)
    expect(() => config({ repos: [{ name: "acme/web", [k]: v }] })).toThrow(`repos[0] (acme/web).${k}: non-empty string`);
  expect(() => config({ defaults: { sandbox: "nono", baseBranch: 1 } })).toThrow(".baseBranch: non-empty string");
  for (const b of ["a..b", "-x", "a b"]) expect(() => config({ repos: [{ name: "acme/web", baseBranch: b }] })).toThrow(".baseBranch: invalid");
});

test("config: stallMinutes per repo entry, else defaults, else the top level; feedback.maxRounds 1-10, default 3", () => {
  const c = config({ stallMinutes: 45, defaults: { sandbox: "nono", stallMinutes: 20, feedback: { maxRounds: 2 } }, repos: [{ name: "acme/web", path: "/a", stallMinutes: 5, feedback: { maxRounds: 10 } }, { name: "acme/api", path: "/b" }] });
  expect(c.repos["acme/web"]).toMatchObject({ stallMinutes: 5, feedbackRounds: 10 });
  expect(c.repos["acme/api"]).toMatchObject({ stallMinutes: 20, feedbackRounds: 2 });
  expect(web(config({ stallMinutes: 45 }))).toMatchObject({ stallMinutes: 45, feedbackRounds: 3 });
  for (const v of [0, 1.5, "5"]) expect(() => config({ repos: [{ name: "acme/web", stallMinutes: v }] })).toThrow("repos[0] (acme/web).stallMinutes: positive integer");
  for (const f of [3, { maxRounds: 0 }, { maxRounds: 11 }, { maxRounds: 2, x: 1 }, {}]) expect(() => config({ repos: [{ name: "acme/web", feedback: f }] })).toThrow("repos[0] (acme/web).feedback: { maxRounds: integer 1-10 }");
});

test("config: a profile at the top level, in defaults or on a repo entry, each validated once; tender's own by default", () => {
  const mk = (name: string, types = "types:\n  - { name: default, instructions: instructions/d.md }\n") => {
    mkdirSync(join(root, name, "instructions"), { recursive: true });
    writeFileSync(join(root, name, "instructions/d.md"), "D");
    writeFileSync(join(root, name, "types.yaml"), types);
    return join(root, name);
  };
  const [a, b] = [mk("a"), mk("b")];
  expect(config().profile).toBe(defaultProfile());
  const c = parseConfig(raw({ profile: a, repos: [{ name: "acme/web", path: "/w", profile: "b" }, { name: "acme/api", path: "/x" }] }), root);
  expect([c.profile.dir, c.repos["acme/web"]!.profile.dir, c.repos["acme/api"]!.profile]).toEqual([a, b, c.profile]);
  expect(parseConfig(raw({ defaults: { sandbox: "nono", profile: b } }), root).repos["acme/web"]!.profile.dir).toBe(b);
  expect(() => config({ profile: join(root, "none") })).toThrow(`profile: profile ${join(root, "none")}: ENOENT`);
  expect(() => config({ profile: "" })).toThrow("profile: non-empty string, a profile directory");
  const bad = mk("bad", "types:\n  - { name: default, instructions: instructions/d.md }\n  - { name: x, match: { labels: [x] }, instructions: instructions/nope.md, size: 1 }\n");
  let msg = "";
  try {
    config({ repos: [{ name: "acme/web", path: "/w", profile: bad }] });
  } catch (e) {
    msg = (e as Error).message;
  }
  expect(msg).toBe(`invalid config:\n  repos[0] (acme/web).profile: profile ${bad} is invalid:\n  types[1] (x).size: unknown key\n  types[1] (x).instructions: "instructions/nope.md" is not a .md file in the profile ${bad}\n  types: default must be the last type`);
  expect(() => config({ profile: mk("none-default", "types:\n  - { name: x, match: { labels: [x] }, instructions: instructions/d.md }\n") })).toThrow("types: default must be the last type");
  expect(() => config({ profile: mk("not-list", "types: x\n") })).toThrow("types: list of at most 50 types");
  expect(() => config({ profile: mk("extra", "types: []\nsteps: []\n") })).toThrow("types.yaml: mapping with types");
});

test("config: unknown keys at the top level, in defaults and in repos entries are rejected", () => {
  expect(() => config({ pollIntervalMS: 5000 })).toThrow("pollIntervalMS: unknown key");
  expect(() => config({ defaults: { sandbox: "nono", feedbackAuthor: ["x"] } })).toThrow("defaults.feedbackAuthor: unknown key");
  expect(() => config({ repos: [{ name: "acme/web", criticalpaths: ["x/**"] }] })).toThrow("repos[0] (acme/web).criticalpaths: unknown key");
});

test("config: values the name regexes would coerce from a non-string are rejected", () => {
  for (const v of [3, ["tender"]]) expect(() => config({ tmuxSession: v })).toThrow("tmuxSession: [a-z0-9-]");
  expect(() => config({ sources: [src({ name: ["web"] })] })).toThrow("sources[0].name: required");
  expect(() => config({ sources: [src({ tracker: "linear", team: 42 })] })).toThrow("team: Linear team key");
  for (const k of ["workspaceRoot", "reposRoot"]) expect(() => config({ [k]: 5 })).toThrow(`${k}: non-empty string`);
});

test("config: host criticalPaths from defaults or per repo, validated", () => {
  expect(web(config({ defaults: { sandbox: "nono", criticalPaths: ["x/**"] } })).criticalPaths).toEqual(["x/**"]);
  for (const v of ["x", [""], null, ["./x/**"], ["{a,b}"]]) expect(() => config({ repos: [{ name: "acme/web", criticalPaths: v }] })).toThrow("repos[0] (acme/web).criticalPaths: array of non-empty glob strings");
});

test("config: autoMerge ceiling from defaults or per repo, validated", () => {
  expect(web(config()).autoMerge).toBe("off");
  const c = config({ defaults: { sandbox: "nono", autoMerge: "intelligent" }, repos: ["acme/web", { name: "acme/api", autoMerge: "shadow" }] });
  expect(web(c).autoMerge).toBe("intelligent");
  expect(c.repos["acme/api"]!.autoMerge).toBe("shadow");
  expect(() => config({ repos: [{ name: "acme/web", autoMerge: "yes" }] })).toThrow(`repos[0] (acme/web).autoMerge: "off" | "shadow" | "intelligent" | "all"`);
  expect(() => config({ repos: [{ name: "acme/web", autoMerge: null }] })).toThrow(`autoMerge: "off" | "shadow" | "intelligent" | "all"`);
});

test("config: feedbackAuthors defaults to [], from defaults or per repo, validated", () => {
  expect(web(config()).feedbackAuthors).toEqual([]);
  const c = config({ defaults: { sandbox: "nono", feedbackAuthors: ["lead"] }, repos: ["acme/web", { name: "acme/api", feedbackAuthors: ["octocat", "a@b.c"] }] });
  expect(web(c).feedbackAuthors).toEqual(["lead"]);
  expect(c.repos["acme/api"]!.feedbackAuthors).toEqual(["octocat", "a@b.c"]);
  for (const v of ["octocat", [1], [""], {}]) expect(() => config({ repos: [{ name: "acme/web", feedbackAuthors: v }] })).toThrow(`repos[0] (acme/web).feedbackAuthors: array of non-empty strings`);
});

test("config: one warning per repo with empty feedbackAuthors, never matching run.sh's failure grep", () => {
  const c = config({ repos: ["acme/web", { name: "acme/api", feedbackAuthors: ["octocat"] }] });
  const w = feedbackWarnings(c);
  expect(w).toEqual(["acme/web: feedbackAuthors is empty: PR comments are never delivered, and ticket comments only from users `tender hub link` maps"]);
  expect(w[0]).not.toMatch(/ failed[:,]| unavailable/);
  expect(feedbackWarnings({ ...c, node: {} } as Config)).toEqual(["acme/web: feedbackAuthors is empty: PR comments are never delivered, and ticket comments only from users `tender hub link` maps"]);
  expect(feedbackWarnings(config({ defaults: { sandbox: "nono", feedbackAuthors: ["lead"] } }))).toEqual([]);
});

test("config: two jira sources on different sites are refused; one site is fine", () => {
  const jira = (name: string, site: string, project = "ENG") => src({ name, tracker: "jira", site, project });
  expect(() => config({ sources: [jira("a", "https://a.atlassian.net"), jira("b", "https://b.atlassian.net", "OPS")] })).toThrow("sources: a, b are on different jira sites (https://a.atlassian.net, https://b.atlassian.net); hub refs carry no site yet, so use one");
  expect(config({ sources: [jira("a", "https://a.atlassian.net"), jira("b", "https://a.atlassian.net", "OPS")] }).sources).toHaveLength(2);
  expect(config({ sources: [jira("a", "https://acme.atlassian.net"), jira("b", "https://ACME.atlassian.net", "OPS")] }).sources).toHaveLength(2);
});

test("config: a source's tracker is checked against the registry, so a registered adapter's system parses through its own parse", async () => {
  expect(() => config({ sources: [src({ tracker: "odd", space: "S" })] })).toThrow(`sources[0] (web).tracker: "github" | "linear" | "jira"`);
  expect(() => config({ hub: { mention: { odd: "@me" } } })).toThrow("hub.mention");
  await withOdd(() => {
    expect(() => config({ sources: [src({ tracker: "gitlab" })] })).toThrow(`sources[0] (web).tracker: "github" | "linear" | "jira" | "plane" | "clickup" | "odd"`);
    expect(config({ sources: [src({ tracker: "odd", space: "S" })] }).sources[0]).toEqual({ name: "web", tracker: "odd", readyLabel: "agent", needsHumanLabel: "needs-human", space: "S" });
    expect(() => config({ sources: [src({ tracker: "odd" })] })).toThrow("sources[0] (web).space: non-empty string");
    expect(config({ hub: { mention: { odd: "@me" } } }).hub?.mention).toEqual({ odd: "@me" });
  });
});

test("config: tender names the hub's own tasks, so no source may take it as name, tracker or mention", () => {
  expect(() => config({ sources: [src({ name: "tender" })] })).toThrow(`sources[0] (tender).name: "tender" names the hub's own tasks`);
  expect(() => config({ sources: [src({ tracker: "tender" })] })).toThrow(`sources[0] (web).tracker: "github" | "linear" | "jira"`);
  expect(() => config({ hub: { mention: { tender: "@me" } } })).toThrow("hub.mention: object of github, linear, jira, plane, clickup to");
});

test("config: no node and no sources is a local hub when repos are set; sources must be an array, and neither repos nor node still fails", () => {
  const c = config({ sources: [] });
  expect([c.sources, c.node]).toEqual([[], undefined]);
  expect(() => config({ sources: {} })).toThrow("sources: array");
  expect(() => config({ sources: "web" })).toThrow("sources: array");
  expect(() => config({ repos: [], sources: [] })).toThrow("sources: non-empty array required, or repos to run hub tasks on a local hub");
});

test("config: a local hub's host names its agent, with or without sources, so it must be a valid agent name; a node host keeps the wider host rule", () => {
  expect(() => config({ host: "_x", sources: [] })).toThrow("host: on a local hub it names the run's agent");
  expect(() => config({ host: "x".repeat(65), sources: [] })).toThrow("host: on a local hub it names the run's agent");
  expect(() => config({ host: "_x" })).toThrow("host: on a local hub it names the run's agent");
  expect(config({ host: "Box.1_a", sources: [] }).host).toBe("Box.1_a");
  expect(config({ host: "_x", node: { hub: "http://h:1", token: "file:node.token" } }).host).toBe("_x");
});

test("config: sshAliases lists host names, kept as given", () => {
  expect(config({ sshAliases: ["github-work", "gh.home"] }).sshAliases).toEqual(["github-work", "gh.home"]);
  expect(config({}).sshAliases).toBeUndefined();
  for (const v of ["github-work", [""], ["git@github-work"], ["a b"], [1]]) expect(() => config({ sshAliases: v })).toThrow("sshAliases: array of SSH host aliases");
});
