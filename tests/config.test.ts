import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { attributionOf, feedbackWarnings, loadConfig, maxFindingsOf, noneWarnings, parseConfig } from "../src/config/config";
import { defaultProfile } from "../src/config/profile";
import { parseRepoConfig } from "../src/config/repo-config";
import type { Config } from "../src/types";
import { TENDER_DIR } from "../src/util";
import { register } from "../src/trackers/registry";
import { BARE, config, NODE, oddAdapter, raw, root, src, useTempRoot, web, withOdd } from "./helpers";

useTempRoot();

test("config: defaults applied and errors listed", () => {
  const c = config();
  expect(c.pollIntervalMs).toBe(60000);
  expect(c.tmuxSession).toBe("tender");
  expect(c.maxConcurrent).toBe(2);
  for (const v of [0, 1.5, "30"]) expect(() => config({ defaults: { sandbox: "nono", stallMinutes: v } })).toThrow("stallMinutes: positive integer");
  expect(config({ reposRoot: undefined }).reposRoot).toMatch(/\/\.tender\/repos$/);
  expect(c.sources[0]).toEqual({ name: "web", tracker: "github", readyLabel: "agent", needsHumanLabel: "needs-human", inProgressLabel: "in-progress", inReviewLabel: "in-review", readyToMergeLabel: "ready-to-merge" });
  expect(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }).sources[0]).toEqual({ name: "web", tracker: "linear", readyLabel: "agent", needsHumanLabel: "needs-human", team: "ENG", todo: "Todo", inProgress: "In Progress", inReview: "In Review", done: ["Done"] });
  expect(web(c)).toEqual({ key: "acme/web", path: join(root, "src-web"), baseBranch: undefined, sandbox: "nono", maxConcurrent: undefined, autoMerge: "off", criticalPaths: [], skills: [], feedbackAuthors: [], stallMinutes: 30, feedbackRounds: 3, commitAuthor: "host", attribution: false, maxFindings: 5, network: "curated", secrets: {}, mcp: [], agentClis: [], profile: defaultProfile() });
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
  const e1 = err({ host: "a b", runner: { maxConcurrent: 0 }, hub: { sources: [{ name: "Bad Name", tracker: "gitlab" }] } });
  for (const k of ["host:", "runner.maxConcurrent:", "repos:", "hub.sources[0] (Bad Name).name:", ".tracker:"]) expect(e1).toContain(k);
  const e2 = err(raw({ defaults: {}, repos: [{ name: "acme/web", sandbox: "vm" }, "../x", { name: "-x/y" }, "a/b/c", { path: "/p" }, 7] }));
  for (const k of [`repos[0] (acme/web).sandbox: "nono" | "none" (here or in defaults)`, `repos[1]: must be "owner/name"`, `repos[2].name: must be "owner/name"`, `repos[3]: must be`, `repos[4].name: must be`, `repos[5]: array of`])
    expect(e2).toContain(k);
  expect(err(raw({ repos: [{ name: "acme/web", path: "/a" }, { name: "ACME/Web", path: "/b" }] }))).toContain("unique ignoring case");
  expect(err(raw({ repos: [{ name: "acme/web", path: "/a" }, { name: "acme/api", path: "/a" }] }))).toContain("paths must be unique");
  expect(err(raw({ repos: [] }))).toContain("repos: non-empty array");
  expect(err(raw({ hub: { sources: [src({ tracker: "linear" })] } }))).toMatch(/team/);
  for (const tracker of ["gitlab", ["github"], { toString: null }, "toString"]) expect(err(raw({ host: "a b", hub: { sources: [src({ tracker })] } }))).toContain(`sources[0] (web).tracker: "github" | "linear"`);
  const e3 = err(raw({ hub: { sources: [src({ name: "gh", team: "ENG", done: ["Done"], bogus: 1 }), src({ name: "lin", tracker: "linear", team: "ENG", inProgressLabel: "x" })] } }));
  for (const k of ["sources[0] (gh).team: not a github source key", "sources[0] (gh).done: not a github source key", "sources[0] (gh).bogus: not a github source key", "sources[1] (lin).inProgressLabel: not a linear source key"]) expect(e3).toContain(k);
  expect(err(raw({ defaultHost: true }))).toContain("defaultHost: unknown top-level key");
});

test("sandbox none loads on any host shape and any runner.maxConcurrent; other sandbox values are refused", () => {
  const two = [{ name: "acme/web", path: "/a" }, { name: "acme/api", path: "/b", sandbox: "none" }];
  for (const [over, max] of [
    [{ defaults: { sandbox: "none" }, runner: { maxConcurrent: 3 } }, 3],
    [{ defaults: { sandbox: "none" }, runner: { ...NODE, maxConcurrent: 2 } }, 2],
    [{ defaults: { sandbox: "none" }, hub: undefined, runner: { ...NODE, maxConcurrent: 4 } }, 4],
    [{ repos: two, runner: { maxConcurrent: 3 } }, 3],
  ] as const) {
    const c = config(over);
    expect(c.maxConcurrent).toBe(max);
    expect(Object.values(c.repos).some((r) => r.sandbox === "none")).toBe(true);
  }
  expect(config({ repos: two, runner: { maxConcurrent: 3 } }).repos["acme/web"]!.sandbox).toBe("nono");
  for (const sandbox of ["vm", "None", ""]) expect(() => config({ defaults: { sandbox }, runner: { maxConcurrent: 2 } })).toThrow('defaults.sandbox: "nono" | "none" (here or in defaults)');
});

test("noneWarnings: empty without a none repo; names the none repos and what this host holds and the nono repos on a mixed host", () => {
  expect(noneWarnings(config())).toEqual([]);
  const reach = (held: string) => `WARN sandbox "none" (acme/web): sessions, intake scripts and the judge run as you with no sandbox: they can read and write what your user can, ${held}every .env key (intake rule secrets included), other sessions' <ID>.ghtoken, your gh login included`;
  const store = "the hub store with owner.token and node.token, ";
  const trust = 'WARN sandbox "none": the PR gate and feedback trust are advisory there: with your gh login and any owner token this host holds, a session can comment, answer and act as owner as you; ticket, PR comment and feedback authors can steer it, so keep branch protection on and feedbackAuthors and ready labels to people you trust';
  const ignored = 'WARN sandbox "none": network, agentClis and intake rules\' network and loopback are ignored there';
  const hubStore = "the hub store, ";
  const token = "this runner's hub token file (runner.token), ";
  expect(noneWarnings(config({ defaults: { sandbox: "none" } }))).toEqual([reach(store), trust, ignored]);
  expect(noneWarnings(config({ defaults: { sandbox: "none" }, ...BARE }))).toEqual([reach(token), trust, ignored]);
  expect(noneWarnings(config({ defaults: { sandbox: "none" }, runner: NODE }))).toEqual([reach(hubStore + token), trust, ignored]);
  const key = join(root, "app.pem");
  writeFileSync(key, "k", { mode: 0o600 });
  expect(noneWarnings(config({ defaults: { sandbox: "none" }, hub: { githubApp: { id: 1, key: `file:${key}` } } }))).toEqual([reach(`${store}the GitHub App key, `), trust, ignored]);
  const mixed = noneWarnings(config({ repos: [{ name: "acme/web", path: "/a" }, { name: "acme/api", path: "/b", sandbox: "none" }, { name: "acme/cli", path: "/c" }] }));
  expect(mixed[0]).toStartWith('WARN sandbox "none" (acme/api): ');
  expect(mixed.at(-1)).toBe('WARN sandbox "none": its sessions can read the clones and secrets files of this host\'s nono repos (acme/web, acme/cli)');
});

test("config: runner.notifyOn takes the default kinds and merged; an unknown kind is refused by name", () => {
  expect(config().notifyOn).toBeUndefined();
  const all = ["park", "question", "ready-to-merge", "agent-paused", "merged"];
  expect(config({ runner: { notifyOn: all } }).notifyOn as string[]).toEqual(all);
  for (const notifyOn of [["stall"], "merged", [1]]) expect(() => config({ runner: { notifyOn } })).toThrow(`runner.notifyOn: array of ${all.join(", ")}`);
});

test("config: runner.notifyQuestion is off unless true", () => {
  expect(config().notifyQuestion).toBeUndefined();
  expect(config({ runner: { notifyQuestion: false } }).notifyQuestion).toBeUndefined();
  expect(config({ runner: { notifyQuestion: true } }).notifyQuestion).toBe(true);
  expect(() => config({ runner: { notifyQuestion: "yes" } })).toThrow("runner.notifyQuestion: true or false");
});

test("config: runner.startWindow defaults to every day in the host's zone; a bad part is refused by name", () => {
  expect(config().startWindow).toBeUndefined();
  const hours = "22:00-07:30";
  const days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  const window = (startWindow: unknown) => () => config({ runner: { startWindow } }).startWindow;
  expect(window({ hours })()).toEqual({ opens: "22:00", closes: "07:30", days, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  expect(window({ hours, days: ["fri"], timezone: "Europe/Ljubljana" })()).toEqual({ opens: "22:00", closes: "07:30", days: ["fri"], timezone: "Europe/Ljubljana" });
  for (const bad of [undefined, null, 22, [hours], "", "22-07", "22:00", "9:00-17:00", "24:00-07:00", "22:00-07:60", "22:00-24:00", "09:00-09:00"]) expect(window({ hours: bad })).toThrow("runner.startWindow.hours: ");
  for (const bad of [null, "mon", [], ["Mon"], ["mon", 1]]) expect(window({ hours, days: bad })).toThrow("runner.startWindow.days: ");
  for (const bad of [null, 1, "", ["UTC"], "Mars/Phobos"]) expect(window({ hours, timezone: bad })).toThrow("runner.startWindow.timezone: ");
  expect(window("22:00-07:00")).toThrow("runner.startWindow: object with hours, days, timezone");
  expect(window({ hours, tz: "UTC" })).toThrow("runner.startWindow.tz: not a runner.startWindow key");
});

test("config: runner.releaseWaitingAfter is unset by default and takes whole minutes only", () => {
  expect(config().releaseWaitingAfter).toBeUndefined();
  expect(config({ runner: { releaseWaitingAfter: 15 } }).releaseWaitingAfter).toBe(15);
  for (const bad of [0, -1, 1.5, "15", null, true]) expect(() => config({ runner: { releaseWaitingAfter: bad } })).toThrow("runner.releaseWaitingAfter: positive integer, in minutes");
});

test("config: runner.sessionMemoryGb is 3 by default, whole GB, and 0 for no limit", () => {
  expect(config().sessionMemoryGb).toBe(3);
  for (const n of [0, 8]) expect(config({ runner: { sessionMemoryGb: n } }).sessionMemoryGb).toBe(n);
  for (const bad of [-1, 1.5, "3", null, false]) expect(() => config({ runner: { sessionMemoryGb: bad } })).toThrow("runner.sessionMemoryGb: positive integer, or 0 for no limit");
});

test("config: runner.intakeSecrets lists env var names per rule of a repo spelled as in repos; any other key or name is refused", () => {
  const load = (intakeSecrets: unknown) => () => config({ runner: { intakeSecrets } }).intakeSecrets;
  expect(config().intakeSecrets).toBeUndefined();
  const listed = { "acme/web:errs": ["SENTRY_TOKEN", "PG_INTAKE_URL"], "acme/web:scan": [] };
  expect(load(listed)()).toEqual(listed);
  for (const bad of [null, [], "SENTRY_TOKEN"]) expect(load(bad)).toThrow('runner.intakeSecrets: object of "owner/name:rule" to');
  for (const key of ["errs", "acme/web", "acme/web:", "acme/web:Errs", "acme/api:errs", "Acme/Web:errs", "host:acme/web:errs", "constructor", "constructor:errs", "__proto__"]) expect(load({ [key]: [] })).toThrow(`runner.intakeSecrets.${key}: not "owner/name:rule"`);
  for (const bad of [null, "SENTRY_TOKEN", [1], ["sentry_token"], ["constructor"], ["GH_TOKEN"], ["LINEAR_API_KEY"], ["PATH"]]) expect(load({ "acme/web:errs": bad })).toThrow("runner.intakeSecrets.acme/web:errs: array of env var names");
});

test("config: each key belongs to one section, and a key outside its section's shape is named with its path", () => {
  const err = (over: object) => {
    try {
      config(over);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  expect(err({ maxConcurrent: 2 })).toContain("maxConcurrent: unknown top-level key; it belongs in runner");
  expect(err({ sources: [] })).toContain("sources: unknown top-level key; it belongs in hub");
  expect(err({ node: NODE })).toContain("node: unknown top-level key");
  expect(err({ profile: "x" })).toContain("profile: unknown top-level key; it belongs in defaults");
  expect(err({ sshAliases: [] })).toContain("sshAliases: unknown top-level key; it belongs in dev");
  expect(err({ runner: { sources: [] } })).toContain("runner.sources: not a runner key; it belongs in hub");
  expect(err({ hub: { maxConcurrent: 1 } })).toContain("hub.maxConcurrent: not a hub key; it belongs in runner");
  expect(err({ hub: { repos: [] } })).toContain("hub.repos: not a hub key; it is a top-level key");
  expect(err({ dev: { notify: ["x"] } })).toContain("dev.notify: not a dev key; it belongs in runner");
  expect(err({ hub: { hub: "http://h" } })).toContain("hub.hub: not a hub key; it belongs in runner or dev");
  expect(err({ defaults: { sandbox: "nono", listen: "x" } })).toContain("defaults.listen: unknown key; it belongs in hub");
  expect(err({ repos: [{ name: "acme/web", tmuxSession: "x" }] })).toContain("repos[0] (acme/web).tmuxSession: unknown key; it belongs in runner");
  for (const s of ["hub", "runner", "dev"]) expect(() => parseConfig({ ...raw(), [s]: [] }, root)).toThrow(`${s}: object`);
  expect(err({ hub: undefined, runner: undefined })).toContain('needs a "hub", "runner" or "dev" section');
});

test("config: a runner with no hub URL runs the in-process hub, built from the hub section", () => {
  const c = config({ hub: { sources: [], limits: { hopLimit: 2 } } });
  expect([c.runner, c.node, c.sources, c.hub?.hopLimit]).toEqual([true, undefined, [], 2]);
  expect(() => config({ hub: undefined })).toThrow('runner.hub: required without a "hub" section');
  expect(() => config({ runner: { hub: "http://h:1" } })).toThrow('runner.token: "file:<path>"');
  expect(() => config({ runner: { token: "file:t" } })).toThrow("runner.hub: the hub's URL");
  expect(config({ hub: undefined, runner: NODE }).node).toEqual({ hub: "http://hub", tokenFile: join(TENDER_DIR, "node.token") });
  expect(config({ hub: undefined, runner: undefined, dev: NODE }).runner).toBeUndefined();
});

test("config: a developer machine names its hub in dev unless a runner section does", () => {
  const c = config({ repos: undefined, hub: undefined, runner: undefined, dev: { ...NODE, share: { "acme/web": "explicit" } } });
  expect([c.repos, c.runner, c.hub, c.node]).toEqual([{}, undefined, undefined, { hub: "http://hub", tokenFile: join(TENDER_DIR, "node.token"), share: { "acme/web": "explicit" } }]);
  expect(c.profile).toEqual({ dir: "", types: [] });
  expect(() => config({ repos: undefined, hub: undefined, runner: undefined, dev: {} })).toThrow('dev.hub: required without a "hub" section');
  expect(config({ runner: undefined, dev: {} }).node).toBeUndefined();
  expect(() => config({ runner: NODE, dev: NODE })).toThrow("dev.hub and dev.token: this host's runner section names its hub");
  expect(() => config({ dev: { token: "file:t" } })).toThrow("dev.hub and dev.token: this host's runner section names its hub");
  expect(config({ runner: NODE, dev: { share: { "acme/web": "explicit" } } }).node?.share).toEqual({ "acme/web": "explicit" });
  expect(() => config({ dev: { share: { "acme/web": "explicit" } } })).toThrow("dev.share: needs a hub URL in runner.hub");
  expect(() => config({ hub: undefined, runner: undefined, dev: { ...NODE, share: { "acme/web": "yes" } } })).toThrow('dev.share: object of "owner/repo" to');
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

test("a base clone or hub store inside <workspaceRoot>/.intake, where runners keep intake attempts, is rejected", () => {
  expect(() => config({ repos: [{ name: "acme/web", path: join(root, ".intake/web") }] })).toThrow("repos[0] (acme/web).path: must be outside <workspaceRoot>/.intake");
  expect(() => config({ hub: { db: join(root, ".intake/hub.db") } })).toThrow("hub.db: must be outside <workspaceRoot>/.intake");
  expect(config({ hub: { db: join(root, "intake/hub.db") } }).hub!.db).toBe(join(root, "intake/hub.db"));
  mkdirSync(join(root, ".intake/T-1.1"), { recursive: true });
  symlinkSync(join(root, ".intake/T-1.1"), join(root, "store"));
  expect(() => config({ hub: { db: join(root, "store/hub.db") } })).toThrow("hub.db: must be outside <workspaceRoot>/.intake");
  symlinkSync(".intake/T-1.1/hub.db", join(root, "tender.db"));
  symlinkSync(join(root, "gone/hub.db"), join(root, "explicit.db"));
  symlinkSync(join(root, ".intake/T-1.1"), join(root, "gone"));
  const missing = ": a symlink on its path has a missing target; create the target or use a real path";
  for (const c of [{}, { hub: {} }]) expect(() => config(c)).toThrow(`<workspaceRoot>/tender.db${missing}`);
  expect(() => config({ hub: { db: join(root, "explicit.db") } })).toThrow(`hub.db${missing}`);
  // Followed from the physical dir, `..` leads elsewhere than the path's spelling.
  mkdirSync(join(root, "data/worker/.intake/T-1.1"), { recursive: true });
  mkdirSync(join(root, "srv"));
  symlinkSync(join(root, "data/worker"), join(root, "srv/ws"));
  symlinkSync("../worker/.intake/T-1.1/hub.db", join(root, "data/worker/tender.db"));
  expect(() => config({ workspaceRoot: join(root, "srv/ws") })).toThrow(`<workspaceRoot>/tender.db${missing}`);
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
  const parsed = parseConfig(raw, TENDER_DIR);
  expect(parsed.sources.length).toBeGreaterThan(0);
  expect(Object.values(parsed.repos).map((r) => r.sandbox)).toEqual(Object.values(parsed.repos).map(() => "nono"));
  const none = { ...raw, defaults: { ...raw.defaults, sandbox: "none" }, repos: [{ name: "acme/web", feedbackAuthors: [] }], hub: { ...raw.hub, sources: [] } };
  expect(web(parseConfig(none, TENDER_DIR)).sandbox).toBe("none");
});

test("config: repo overrides of the wrong type are rejected, not replaced by defaults", () => {
  for (const [k, v] of [["path", 42], ["path", ""], ["path", null], ["baseBranch", 42]] as const)
    expect(() => config({ repos: [{ name: "acme/web", [k]: v }] })).toThrow(`repos[0] (acme/web).${k}: non-empty string`);
  expect(() => config({ defaults: { sandbox: "nono", baseBranch: 1 } })).toThrow(".baseBranch: non-empty string");
  for (const b of ["a..b", "-x", "a b"]) expect(() => config({ repos: [{ name: "acme/web", baseBranch: b }] })).toThrow(".baseBranch: invalid");
});

test("config: stallMinutes per repo entry, else defaults, else 30; feedback.maxRounds 1-10, default 3", () => {
  const c = config({ defaults: { sandbox: "nono", stallMinutes: 20, feedback: { maxRounds: 2 } }, repos: [{ name: "acme/web", path: "/a", stallMinutes: 5, feedback: { maxRounds: 10 } }, { name: "acme/api", path: "/b" }] });
  expect(c.repos["acme/web"]).toMatchObject({ stallMinutes: 5, feedbackRounds: 10 });
  expect(c.repos["acme/api"]).toMatchObject({ stallMinutes: 20, feedbackRounds: 2 });
  expect(web(config({ defaults: { sandbox: "nono", stallMinutes: 45 } }))).toMatchObject({ stallMinutes: 45, feedbackRounds: 3 });
  expect(web(config())).toMatchObject({ stallMinutes: 30 });
  for (const v of [0, 1.5, "5"]) expect(() => config({ repos: [{ name: "acme/web", stallMinutes: v }] })).toThrow("repos[0] (acme/web).stallMinutes: positive integer");
  for (const f of [3, { maxRounds: 0 }, { maxRounds: 11 }, { maxRounds: 2, x: 1 }, {}]) expect(() => config({ repos: [{ name: "acme/web", feedback: f }] })).toThrow("repos[0] (acme/web).feedback: { maxRounds: integer 1-10 }");
});

test("config: commitAuthor per repo entry, else defaults, else host; any other value names the key", () => {
  expect(web(config())).toMatchObject({ commitAuthor: "host" });
  expect(web(config({ defaults: { sandbox: "nono", commitAuthor: "agent" } }))).toMatchObject({ commitAuthor: "agent" });
  expect(web(config({ defaults: { sandbox: "nono", commitAuthor: "agent" }, repos: [{ name: "acme/web", commitAuthor: "host" }] }))).toMatchObject({ commitAuthor: "host" });
  expect(() => config({ defaults: { sandbox: "nono", commitAuthor: "bot" } })).toThrow('defaults.commitAuthor: "host" | "agent"');
  for (const v of ["bot", null]) expect(() => config({ repos: [{ name: "acme/web", commitAuthor: v }] })).toThrow('repos[0] (acme/web).commitAuthor: "host" | "agent"');
});

test("config: attribution per repo entry, else defaults, else false; any non-boolean names the key", () => {
  expect(web(config())).toMatchObject({ attribution: false });
  expect(web(config({ defaults: { sandbox: "nono", attribution: true } }))).toMatchObject({ attribution: true });
  expect(web(config({ defaults: { sandbox: "nono", attribution: true }, repos: [{ name: "acme/web", attribution: false }] }))).toMatchObject({ attribution: false });
  expect(web(config({ repos: [{ name: "acme/web", attribution: true }] }))).toMatchObject({ attribution: true });
  for (const v of ["true", 1, null, {}]) {
    expect(() => config({ defaults: { sandbox: "nono", attribution: v } })).toThrow("defaults.attribution: true or false");
    expect(() => config({ repos: [{ name: "acme/web", attribution: v }] })).toThrow("repos[0] (acme/web).attribution: true or false");
  }
});

test("attributionOf resolves configured repos ignoring case and returns false for unknown or invalid repos", () => {
  const c = config({ repos: [{ name: "acme/web", path: "/a", attribution: true }, { name: "acme/api", path: "/b" }] });
  const attr = attributionOf(c);
  expect(attr("acme/web")).toBe(true);
  expect(attr("ACME/Web")).toBe(true);
  expect(attr("acme/api")).toBe(false);
  expect(attr("other/repo")).toBe(false);
  expect(attr("../bad")).toBe(false);
  for (const k of ["__proto__", "constructor", "toString"]) expect(attr(k)).toBe(false);
});

test("config: maxFindings per repo entry, else defaults, else 5; anything but an integer 0-20 names the key", () => {
  expect(web(config())).toMatchObject({ maxFindings: 5 });
  expect(web(config({ defaults: { sandbox: "nono", maxFindings: 0 } }))).toMatchObject({ maxFindings: 0 });
  expect(web(config({ defaults: { sandbox: "nono", maxFindings: 0 }, repos: [{ name: "acme/web", maxFindings: 20 }] }))).toMatchObject({ maxFindings: 20 });
  for (const v of [-1, 21, 1.5, "5", false, null]) expect(() => config({ repos: [{ name: "acme/web", maxFindings: v }] })).toThrow("repos[0] (acme/web).maxFindings: integer 0-20");
  const max = maxFindingsOf(config({ repos: [{ name: "acme/web", path: "/a", maxFindings: 0 }, { name: "acme/api", path: "/b" }] }));
  expect(["acme/web", "ACME/Web", "acme/api", "other/repo"].map(max)).toEqual([0, 0, 5, 5]);
});

test("config: network per repo entry, else defaults, else curated; hosts follow nono's wildcard rules", () => {
  expect(web(config())).toMatchObject({ network: "curated" });
  expect(web(config({ defaults: { sandbox: "nono", network: "closed" } }))).toMatchObject({ network: "closed" });
  expect(web(config({ defaults: { sandbox: "nono", network: "closed" }, repos: [{ name: "acme/web", network: "open" }] }))).toMatchObject({ network: "open" });
  const hosts = ["docs.example.com", "*.npmjs.org", "jenkins.*.ci.example.com", "a.*.*.example.com", "intranet", "example.*", "*.com", "10.0.0.1"];
  expect(web(config({ defaults: { sandbox: "nono", network: "closed" }, repos: [{ name: "acme/web", network: hosts }] }))).toMatchObject({ network: hosts });
  for (const v of [[], ["api*.x.com"], ["*.*"], ["*"], ["*.*.example.com"], ["*.foo.*.example.com"], ["**.x.com"], ["*example.com"], ["a..com"], ["Example.com"], ["https://example.com"], ["example.com:443"], "all", null]) expect(() => config({ repos: [{ name: "acme/web", network: v }] })).toThrow("repos[0] (acme/web).network: ");
  expect(() => config({ defaults: { sandbox: "nono", network: ["*.*"] } })).toThrow("defaults.network: ");
});

test("config: mcpServers on the host, secrets and mcp per repo; files private, urls https, names and ${VAR} references checked", () => {
  const key = join(root, "fc-key");
  writeFileSync(key, "k", { mode: 0o600 });
  const fc = { file: key, url: "https://api.firecrawl.dev" };
  const mcpServers = { firecrawl: { command: "firecrawl-mcp", env: { FIRECRAWL_API_KEY: "${FIRECRAWL_API_KEY}" }, read: ["~/ro"] }, remote: { url: "https://mcp.example.com/mcp", headers: { "X-Team": "a" } } };
  const ok = config({ mcpServers, defaults: { sandbox: "nono", secrets: { FIRECRAWL_API_KEY: fc } }, repos: [{ name: "acme/web", mcp: ["firecrawl", "remote"] }] });
  expect(web(ok)).toMatchObject({ secrets: { FIRECRAWL_API_KEY: fc }, mcp: ["firecrawl", "remote"] });
  expect(ok.mcpServers.firecrawl!.read).toEqual([join(homedir(), "ro")]);
  expect(web(config())).toMatchObject({ secrets: {}, mcp: [] });
  expect(config().mcpServers).toEqual({});
  const bad = (over: object, msg: string) => expect(() => config(over)).toThrow(msg);
  bad({ mcpServers: { firecrawl: mcpServers.firecrawl }, repos: [{ name: "acme/web", mcp: ["firecrawl"] }] }, "repos[0] (acme/web).mcp: firecrawl uses ${FIRECRAWL_API_KEY}, which is not a name in repos[0] (acme/web).secrets");
  bad({ repos: [{ name: "acme/web", mcp: ["nope"] }] }, "repos[0] (acme/web).mcp: array of names in mcpServers");
  for (const v of [{}, { command: "x", url: "https://a.b" }, { url: "http://a.b" }, { url: "https://a.b", env: {} }, { command: "x", args: [1] }, { command: "x", headers: {} }]) bad({ mcpServers: { s: v } }, "mcpServers.s: { command, args?, env? } or { url: \"https://…\", headers? }");
  bad({ mcpServers: { s: { command: "x", type: "stdio" } } }, "mcpServers.s.type: not a mcpServers.s key");
  bad({ mcpServers: { s: { command: "x", domains: ["*.*"] } } }, "mcpServers.s.domains: ");
  bad({ mcpServers: { "a b": { command: "x" } } }, "mcpServers.a b: name of 1-64");
  for (const k of ["ANTHROPIC_API_KEY", "GITHUB", "PATH", "lower", "NONO_X", "LC", "LC_FOO"]) bad({ repos: [{ name: "acme/web", secrets: { [k]: fc } }] }, `repos[0] (acme/web).secrets.${k}: an env var name`);
  for (const k of ["UID", "EUID", "PPID", "SHELLOPTS", "BASHOPTS", "BASH_ENV", "RANDOM", "SECONDS", "IFS", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "GIT_TRACE", "GIT_TRACE_CURL", "GIT_CURL_VERBOSE", "GIT_SSH_COMMAND", "GIT_TOKEN", "GH_DEBUG", "TMUX", "TMUX_PANE", "NODE_OPTIONS", "ENV", "PYTHONSTARTUP", "PYTHONPATH", "PERL5OPT", "RUBYOPT", "PROMPT_COMMAND", "PS4", "XDG_STATE_HOME", "ALL_PROXY"]) for (const sandbox of ["nono", "none"]) bad({ repos: [{ name: "acme/web", sandbox, secrets: { [k]: fc } }] }, `repos[0] (acme/web).secrets.${k}: an env var name`);
  expect(web(config({ repos: [{ name: "acme/web", sandbox: "none", secrets: { UIDS: fc, MY_UID: fc } }] })).secrets).toEqual({ UIDS: fc, MY_UID: fc });
  for (const k of ["PWD", "OLDPWD", "PIPESTATUS", "COMP_WORDBREAKS"]) for (const sandbox of ["nono", "none"]) bad({ repos: [{ name: "acme/web", sandbox, secrets: { [k]: fc } }] }, `repos[0] (acme/web).secrets.${k}: an env var name`);
  for (const k of ["GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "HTTPS_PROXY", "SSL_CERT_FILE", "BROWSER"]) bad({ repos: [{ name: "acme/web", secrets: { FC: fc, [k]: fc } }] }, `repos[0] (acme/web).secrets.${k}: an env var name`);
  bad({ repos: [{ name: "acme/web", secrets: { FC: fc, FC_BASE_URL: fc } }] }, "repos[0] (acme/web).secrets.FC_BASE_URL: nono sets it to the local proxy URL of the FC secret's route");
  bad({ defaults: { sandbox: "nono", secrets: { FC: fc, FC_BASE_URL: fc } }, repos: ["acme/web"] }, "repos[0] (acme/web).secrets.FC_BASE_URL: nono sets it");
  expect(web(config({ defaults: { sandbox: "nono", secrets: { FC: fc, FC_BASE_URL: fc } }, repos: [{ name: "acme/web", secrets: { FC_BASE_URL: fc } }] })).secrets).toEqual({ FC_BASE_URL: fc });
  expect(web(config({ repos: [{ name: "acme/web", secrets: { FC_BASE_URL: fc, GC: fc } }] })).secrets).toEqual({ FC_BASE_URL: fc, GC: fc });
  expect(web(config({ repos: [{ name: "acme/web", sandbox: "none", secrets: { FC: fc, FC_BASE_URL: fc } }] })).secrets).toEqual({ FC: fc, FC_BASE_URL: fc });
  expect(web(config({ defaults: { sandbox: "none", secrets: { FC: fc, FC_BASE_URL: fc } } })).secrets).toEqual({ FC: fc, FC_BASE_URL: fc });
  for (const v of [{ file: key }, { ...fc, url: "http://api.firecrawl.dev" }, { ...fc, format: "Bearer" }, { ...fc, header: "a b" }, { ...fc, extra: 1 }]) bad({ repos: [{ name: "acme/web", secrets: { FC: v } }] }, "repos[0] (acme/web).secrets.FC: { file, url");
  bad({ repos: [{ name: "acme/web", secrets: { FC: { ...fc, file: join(root, "none") } } }] }, `repos[0] (acme/web).secrets.FC.file: ${join(root, "none")} does not exist`);
  chmodSync(key, 0o640);
  bad({ repos: [{ name: "acme/web", secrets: { FC: fc } }] }, `repos[0] (acme/web).secrets.FC.file: ${key} must be a regular file of mode 600`);
  chmodSync(key, 0o600);
  symlinkSync(key, join(root, "fc-link"));
  bad({ repos: [{ name: "acme/web", secrets: { FC: { ...fc, file: join(root, "fc-link") } } }] }, "of mode 600 (chmod 600), not a link");
  const formatted = { ...fc, header: "X-Api-Key", format: "Token {}" };
  for (const over of [{}, BARE]) expect(web(config({ ...over, repos: [{ name: "acme/web", sandbox: "none", secrets: { FC: formatted } }] })).secrets).toEqual({ FC: formatted });
  for (const v of [{ ...fc, url: "http://api.firecrawl.dev" }, { file: key }, { ...fc, format: "Bearer" }]) bad({ repos: [{ name: "acme/web", sandbox: "none", secrets: { FC: v } }] }, "repos[0] (acme/web).secrets.FC: { file, url");
  chmodSync(key, 0o640);
  bad({ repos: [{ name: "acme/web", sandbox: "none", secrets: { FC: fc } }] }, `repos[0] (acme/web).secrets.FC.file: ${key} must be a regular file of mode 600`);
  chmodSync(key, 0o600);
  for (const url of ["https://*/mcp", "https://%2a/mcp", "https://*.example.com/mcp"]) {
    bad({ mcpServers: { s: { url } } }, "mcpServers.s: { command, args?, env? } or { url: ");
    bad({ repos: [{ name: "acme/web", secrets: { FC: { ...fc, url } } }] }, "repos[0] (acme/web).secrets.FC: { file, url");
  }
  for (const env of [{ FIRECRAWL_API_KEY: "the-key-itself" }, { FIRECRAWL_API_KEY: "${FIRECRAWL_API_KEY:-the-key}" }, { OTHER: "${FIRECRAWL_API_KEY:-x}" }]) expect(() => config({ mcpServers: { firecrawl: { command: "firecrawl-mcp", env } }, defaults: { sandbox: "nono", secrets: { FIRECRAWL_API_KEY: fc } }, repos: [{ name: "acme/web", mcp: ["firecrawl"] }] })).toThrow("repos[0] (acme/web).mcp: firecrawl");
  for (const mode of [0o4600, 0o400, 0o700, 0o200]) {
    chmodSync(key, mode);
    bad({ repos: [{ name: "acme/web", secrets: { FC: fc } }] }, "must be a regular file of mode 600");
  }
  chmodSync(key, 0o600);
  for (const over of [{}, BARE]) {
    const mixed = config({ ...over, repos: [{ name: "acme/web", secrets: { FC: fc } }, { name: "acme/api", path: "/b", sandbox: "none", secrets: { FC: fc } }] });
    expect([mixed.repos["acme/web"]!.sandbox, mixed.repos["acme/api"]!.sandbox]).toEqual(["nono", "none"]);
    expect(mixed.repos["acme/api"]!.secrets).toEqual({ FC: fc });
  }
  expect(config({ defaults: { sandbox: "none" }, repos: [{ name: "acme/web", sandbox: "nono", secrets: { FC: fc } }, { name: "acme/api", path: "/b" }] }).repos["acme/web"]!.secrets).toEqual({ FC: fc });
  expect(web(config({ mcpServers, defaults: { sandbox: "nono", mcp: ["firecrawl"] }, repos: [{ name: "acme/web", secrets: { FIRECRAWL_API_KEY: fc } }] })).mcp).toEqual(["firecrawl"]);
  bad({ mcpServers, defaults: { sandbox: "nono", mcp: ["firecrawl"] } }, "repos[0] (acme/web).mcp: firecrawl uses ${FIRECRAWL_API_KEY}");
});

test("config: an MCP server named __proto__ is an ordinary name a repo can pick", () => {
  const c = config({ mcpServers: JSON.parse('{"__proto__": {"command": "x"}}'), repos: [{ name: "acme/web", mcp: ["__proto__"] }] });
  expect(web(c).mcp).toEqual(["__proto__"]);
  expect(Object.hasOwn(c.mcpServers, "__proto__") && c.mcpServers["__proto__"]).toEqual({ command: "x" });
});

test("config: agentClis takes names from the fixed table; an MCP server takes a secret reference only where every agent can pass it", () => {
  expect(web(config({ defaults: { sandbox: "nono", agentClis: ["opencode", "cursor-agent", "agy", "claude", "codex"] } })).agentClis).toEqual(["opencode", "cursor-agent", "agy", "claude", "codex"]);
  for (const v of [["agent"], "opencode", [1]]) expect(() => config({ defaults: { sandbox: "nono", agentClis: v } })).toThrow('defaults.agentClis: array of "claude", "codex", "cursor-agent", "opencode", "agy"');
  const ok = { command: "x", env: { K: "${K}", MODE: "fast" } };
  const http = { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${K}", "X-Key": "${K}", "X-Team": "a" } };
  expect(Object.keys(config({ mcpServers: { ok, http } }).mcpServers)).toEqual(["ok", "http"]);
  for (const s of [{ command: "x", env: { OTHER: "${K}" } }, { command: "x", args: ["--key", "${K}"] }, { command: "${K}" }, { url: "https://mcp.example.com/mcp", headers: { "X-Key": "Token ${K}" } }, { url: "https://mcp.example.com/mcp", headers: { "X-Key": "Bearer ${K}" } }, { command: "x", read: ["/${K}"] }, { command: "x", env: { "${K}": "plain" } }, { url: "https://mcp.example.com/mcp", headers: { "${K}": "a" } }]) {
    expect(() => config({ mcpServers: { s } })).toThrow('mcpServers.s: "${NAME}" only as the whole value of env.NAME or of a header, or as "Bearer ${NAME}" in headers.Authorization');
  }
});

test("config: a profile in defaults or on a repo entry, each validated once; tender's own by default", () => {
  const mk = (name: string, types = "types:\n  - { name: default, instructions: instructions/d.md }\n") => {
    mkdirSync(join(root, name, "instructions"), { recursive: true });
    writeFileSync(join(root, name, "instructions/d.md"), "D");
    writeFileSync(join(root, name, "types.yaml"), types);
    return join(root, name);
  };
  const [a, b] = [mk("a"), mk("b")];
  expect(config().profile).toBe(defaultProfile());
  const c = parseConfig(raw({ repos: [{ name: "acme/web", path: "/w", profile: "b" }, { name: "acme/api", path: "/x" }], defaults: { sandbox: "nono", profile: a } }), root);
  expect([c.profile.dir, c.repos["acme/web"]!.profile.dir, c.repos["acme/api"]!.profile]).toEqual([a, b, c.profile]);
  expect(parseConfig(raw({ defaults: { sandbox: "nono", profile: b } }), root).repos["acme/web"]!.profile.dir).toBe(b);
  expect(() => config({ defaults: { sandbox: "nono", profile: join(root, "none") } })).toThrow(`profile: profile ${join(root, "none")}: ENOENT`);
  expect(() => config({ defaults: { sandbox: "nono", profile: "" } })).toThrow("profile: non-empty string, a profile directory");
  const bad = mk("bad", "types:\n  - { name: default, instructions: instructions/d.md }\n  - { name: x, match: { labels: [x] }, instructions: instructions/nope.md, size: 1 }\n");
  let msg = "";
  try {
    config({ repos: [{ name: "acme/web", path: "/w", profile: bad }] });
  } catch (e) {
    msg = (e as Error).message;
  }
  expect(msg).toBe(`invalid config:\n  repos[0] (acme/web).profile: profile ${bad} is invalid:\n  types[1] (x).size: unknown key\n  types[1] (x).instructions: "instructions/nope.md" is not a .md file in the profile ${bad}\n  types: default must be the last type`);
  expect(() => config({ defaults: { sandbox: "nono", profile: mk("none-default", "types:\n  - { name: x, match: { labels: [x] }, instructions: instructions/d.md }\n") } })).toThrow("types: default must be the last type");
  expect(() => config({ defaults: { sandbox: "nono", profile: mk("not-list", "types: x\n") } })).toThrow("types: list of at most 50 types");
  expect(() => config({ defaults: { sandbox: "nono", profile: mk("extra", "types: []\nsteps: []\n") } })).toThrow("types.yaml: mapping with types");
});

test("config: unknown keys at the top level, in defaults and in repos entries are rejected", () => {
  expect(() => config({ pollIntervalMS: 5000 })).toThrow("pollIntervalMS: unknown top-level key");
  expect(() => config({ defaults: { sandbox: "nono", feedbackAuthor: ["x"] } })).toThrow("defaults.feedbackAuthor: unknown key");
  expect(() => config({ repos: [{ name: "acme/web", criticalpaths: ["x/**"] }] })).toThrow("repos[0] (acme/web).criticalpaths: unknown key");
});

test("config: values the name regexes would coerce from a non-string are rejected", () => {
  for (const v of [3, ["tender"]]) expect(() => config({ runner: { tmuxSession: v } })).toThrow("tmuxSession: [a-z0-9-]");
  expect(() => config({ hub: { sources: [src({ name: ["web"] })] } })).toThrow("sources[0].name: required");
  expect(() => config({ hub: { sources: [src({ tracker: "linear", team: 42 })] } })).toThrow("team: Linear team key");
  for (const k of ["workspaceRoot", "reposRoot"]) expect(() => config({ [k]: 5 })).toThrow(`${k}: non-empty string`);
});

test("config: host criticalPaths from defaults or per repo, validated", () => {
  expect(web(config({ defaults: { sandbox: "nono", criticalPaths: ["x/**"] } })).criticalPaths).toEqual(["x/**"]);
  for (const v of ["x", [""], null, ["./x/**"], ["{a,b}"], ["a".repeat(257)]]) expect(() => config({ repos: [{ name: "acme/web", criticalPaths: v }] })).toThrow("repos[0] (acme/web).criticalPaths: array of non-empty glob strings");
});

test("config: host skills allowlist defaults to [], from defaults or per repo, validated; refused in repo config", () => {
  expect(web(config()).skills).toEqual([]);
  const c = config({ defaults: { sandbox: "nono", skills: ["tdd", "ns:code_review-1"] }, repos: ["acme/web", { name: "acme/api", skills: ["a".repeat(64)] }] });
  expect(web(c).skills).toEqual(["tdd", "ns:code_review-1"]);
  expect(c.repos["acme/api"]!.skills).toEqual(["a".repeat(64)]);
  for (const v of ["tdd", [""], null, ["-bad"], ["BadCase"], ["has space"], ["a".repeat(65)], [1]]) {
    expect(() => config({ repos: [{ name: "acme/web", skills: v }] })).toThrow("repos[0] (acme/web).skills: array of skill names");
  }
  expect(() => parseRepoConfig([{ name: "config.yaml", regular: true, size: 14, text: "skills: [tdd]\n" }])).toThrow("skills: unknown key");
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
  expect(() => config({ hub: { sources: [jira("a", "https://a.atlassian.net"), jira("b", "https://b.atlassian.net", "OPS")] } })).toThrow("sources: a, b are on different jira sites (https://a.atlassian.net, https://b.atlassian.net); hub refs carry no site yet, so use one");
  expect(config({ hub: { sources: [jira("a", "https://a.atlassian.net"), jira("b", "https://a.atlassian.net", "OPS")] } }).sources).toHaveLength(2);
  expect(config({ hub: { sources: [jira("a", "https://acme.atlassian.net"), jira("b", "https://ACME.atlassian.net", "OPS")] } }).sources).toHaveLength(2);
});

test("config: a source's tracker is checked against the registry, so a registered adapter's system parses through its own parse", async () => {
  expect(() => config({ hub: { sources: [src({ tracker: "odd", space: "S" })] } })).toThrow(`sources[0] (web).tracker: "github" | "linear" | "jira"`);
  expect(() => config({ hub: { mention: { odd: "@me" } } })).toThrow("hub.mention");
  await withOdd(() => {
    expect(() => config({ hub: { sources: [src({ tracker: "gitlab" })] } })).toThrow(`sources[0] (web).tracker: "github" | "linear" | "jira" | "plane" | "clickup" | "odd"`);
    expect(config({ hub: { sources: [src({ tracker: "odd", space: "S" })] } }).sources[0]).toEqual({ name: "web", tracker: "odd", readyLabel: "agent", needsHumanLabel: "needs-human", space: "S" });
    expect(() => config({ hub: { sources: [src({ tracker: "odd" })] } })).toThrow("sources[0] (web).space: non-empty string");
    expect(config({ hub: { mention: { odd: "@me" } } }).hub?.mention).toEqual({ odd: "@me" });
  });
});

test("config: tender names the hub's own tasks, so no source may take it as name, tracker or mention", () => {
  expect(() => config({ hub: { sources: [src({ name: "tender" })] } })).toThrow(`sources[0] (tender).name: "tender" names the hub's own tasks`);
  expect(() => config({ hub: { sources: [src({ tracker: "tender" })] } })).toThrow(`sources[0] (web).tracker: "github" | "linear" | "jira"`);
  expect(() => config({ hub: { mention: { tender: "@me" } } })).toThrow("hub.mention: object of github, linear, jira, plane, clickup to");
});

test("config: a hub with no sources is a local hub for its repos; sources must be an array, and a hub or runner with no repos fails", () => {
  const c = config({ hub: { sources: [] } });
  expect([c.sources, c.node]).toEqual([[], undefined]);
  expect(() => config({ hub: { sources: {} } })).toThrow("sources: array");
  expect(() => config({ hub: { sources: "web" } })).toThrow("sources: array");
  expect(() => config({ repos: [], hub: { sources: [] } })).toThrow(`repos: non-empty array of "owner/name"`);
  expect(() => config({ repos: [], runner: undefined, hub: { sources: [] } })).toThrow(`repos: non-empty array of "owner/name"`);
});

test("config: a local hub's host names its agent, with or without sources, so it must be a valid agent name; a node host keeps the wider host rule", () => {
  expect(() => config({ host: "_x", hub: { sources: [] } })).toThrow("host: on a local hub it names the run's agent");
  expect(() => config({ host: "x".repeat(65), hub: { sources: [] } })).toThrow("host: on a local hub it names the run's agent");
  expect(() => config({ host: "_x" })).toThrow("host: on a local hub it names the run's agent");
  expect(config({ host: "Box.1_a", hub: { sources: [] } }).host).toBe("Box.1_a");
  expect(config({ host: "_x", runner: { hub: "http://h:1", token: "file:node.token" } }).host).toBe("_x");
});

test("config: sshAliases lists host names, kept as given", () => {
  expect(config({ dev: { sshAliases: ["github-work", "gh.home"] } }).sshAliases).toEqual(["github-work", "gh.home"]);
  expect(config({}).sshAliases).toBeUndefined();
  for (const v of ["github-work", [""], ["git@github-work"], ["a b"], [1]]) expect(() => config({ dev: { sshAliases: v } })).toThrow("sshAliases: array of SSH host aliases");
});

test("an explicit null for a defaulted key is an error; only an omitted key takes its default", () => {
  const intake = { enabled: ["acme/web:scan"] };
  const cases: [object, string][] = [
    [{ runner: { maxConcurrent: null } }, "runner.maxConcurrent: positive integer"],
    [{ runner: { pollIntervalMs: null } }, "runner.pollIntervalMs: integer >= 5000"],
    [{ runner: { tmuxSession: null } }, "runner.tmuxSession: [a-z0-9-]"],
    [{ defaults: null }, "defaults: object without path"],
    [{ repos: [{ name: "acme/web", stallMinutes: null }] }, "repos[0] (acme/web).stallMinutes: positive integer"],
    [{ hub: { intake, judge: { agent: "claude", model: "sonnet", maxPerRun: null } } }, "hub.judge.maxPerRun: integer 1-100"],
    [{ hub: { prs: { staleDays: null } } }, "hub.prs.staleDays: integer 1-365"],
    [{ hub: { prs: { staleDays: "7" } } }, "hub.prs.staleDays: integer 1-365"],
    [{ hub: { sources: [src({ readyLabel: null })] } }, "hub.sources[0] (web).readyLabel: non-empty string"],
    [{ hub: { sources: [src({ inProgressLabel: null })] } }, "hub.sources[0] (web).inProgressLabel: non-empty string"],
    [{ defaults: { sandbox: "nono", stallMinutes: null }, repos: [{ name: "acme/web", stallMinutes: 5 }] }, "defaults.stallMinutes: positive integer"],
    [{ defaults: { sandbox: "nono", autoMerge: "sometimes" }, repos: [{ name: "acme/web", autoMerge: "off" }] }, "defaults.autoMerge:"],
  ];
  for (const [over, said] of cases) expect(() => config(over)).toThrow(said);
  expect(config({ hub: { intake, judge: { agent: "claude", model: "sonnet" } } })).toMatchObject({ maxConcurrent: 2, pollIntervalMs: 60000, tmuxSession: "tender", judge: { maxPerRun: 10 }, prs: { staleDays: 14 } });
});

test("a tracker adapter's own source keys reach its parse untouched, null included", () => {
  const off = register({ ...oddAdapter(), system: "nullable", parse: (r, at, check) => (check(r.prefix === undefined || r.prefix === null || typeof r.prefix === "string", `${at}.prefix: string or null`), { space: "s", prefix: r.prefix === undefined ? "N" : r.prefix }) });
  try {
    expect(config({ hub: { sources: [{ name: "n", tracker: "nullable", prefix: null }] } }).sources[0]).toMatchObject({ prefix: null });
  } finally {
    off();
  }
});

test("config: hub.intake.selfReport is not a hub.intake key", () => {
  expect(() => config({ hub: { intake: { enabled: [], selfReport: { repo: "acme/web" } } } })).toThrow("hub.intake.selfReport: not a hub.intake key");
});

test("config: runner.accept.routedOnly is a boolean and from is \"anyone\" or \"owner\", each set only when it narrows, and no other accept key loads", () => {
  expect(config().accept).toBeUndefined();
  expect(config({ runner: { accept: {} } }).accept).toBeUndefined();
  expect(config({ runner: { accept: { routedOnly: false } } }).accept).toBeUndefined();
  expect(config({ runner: { accept: { routedOnly: true } } }).accept).toEqual({ routedOnly: true });
  expect(() => config({ runner: { accept: { routedOnly: "yes" } } })).toThrow("runner.accept.routedOnly: true or false");
  expect(() => config({ runner: { accept: { routed: true } } })).toThrow("runner.accept.routed: not a runner.accept key");
  expect(config({ runner: { accept: { from: "anyone" } } }).accept).toBeUndefined();
  expect(config({ runner: { accept: { from: "owner" } } }).accept).toEqual({ from: "owner" });
  expect(config({ runner: { accept: { routedOnly: true, from: "owner" } } }).accept).toEqual({ routedOnly: true, from: "owner" });
  expect(config({ runner: { accept: { routedOnly: false, from: "owner" } } }).accept).toEqual({ from: "owner" });
  expect(config({ runner: { accept: { routedOnly: true, from: "anyone" } } }).accept).toEqual({ routedOnly: true });
  for (const from of ["alice", "Owner", true, null]) expect(() => config({ runner: { accept: { from } } })).toThrow('runner.accept.from: "anyone" | "owner"');
  expect(() => config({ runner: { accept: true } })).toThrow("runner.accept: object with routedOnly, from");
});

test("config: a source whose labels or states clash in any case is refused, naming both keys", () => {
  const load = (over: object) => config({ hub: { sources: [src(over)] } });
  expect(() => load({ needsHumanLabel: "Agent" })).toThrow('hub.sources[0] (web): readyLabel and needsHumanLabel are both "Agent"; each needs its own name');
  expect(() => load({ inProgressLabel: "agent" })).toThrow("readyLabel and inProgressLabel are both");
  expect(() => load({ readyLabel: "a,b" })).toThrow("hub.sources[0] (web).readyLabel: one label name, with no comma");
  const linear = { tracker: "linear", team: "ENG" };
  expect(() => load({ ...linear, inProgress: "todo" })).toThrow('todo and inProgress are both "todo"');
  expect(() => load({ ...linear, done: ["Shipped", "In Review"] })).toThrow('inReview and done are both "In Review"');
  expect(() => load({ ...linear, needsHumanLabel: "AGENT" })).toThrow("readyLabel and needsHumanLabel are both");
  expect(load({ ...linear, inReview: "In Progress" }).sources[0]).toMatchObject({ inReview: "In Progress" });
});

test("config: a hub URL holds no user or password, and the refusal does not repeat it", () => {
  const msg = (() => {
    try {
      config({ runner: { hub: "http://u:s3cret@hub:7420", token: "file:t" } });
    } catch (e) {
      return (e as Error).message;
    }
  })();
  expect(msg).toContain('runner.hub: the hub\'s URL, "http(s)://host:port" with no user or password');
  expect(msg).not.toContain("s3cret");
});

test("config: a tender.json that starts with a byte order mark loads", async () => {
  const path = join(root, "tender.json");
  writeFileSync(path, `\uFEFF${JSON.stringify(raw())}`);
  expect((await loadConfig(path)).host).toBe("box");
  writeFileSync(path, JSON.stringify(raw()).replace("{", '{ "host": "other", '));
  await expect(loadConfig(path)).rejects.toThrow('the key "host" is given twice in one mapping');
});
