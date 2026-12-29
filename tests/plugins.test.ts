import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createIdentity, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { claim, findTask, propose } from "../src/hub/tasks";
import { drain, type Op, trackerWrite } from "../src/hub/outbox";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../src/config/config";
import { parseRepoConfig } from "../src/config/repo-config";
import { memoryDb, tx } from "../src/db";
import { checks, preflight } from "../src/doctor";
import { probeSources } from "../src/local";
import { hub } from "../src/hub/api";
import { poll } from "../src/hub/intake";
import { serve } from "../src/hub/serve";
import { task } from "../src/node/cli";
import { adapter, makeTracker, refRouter, secretEnv, watches } from "../src/trackers";
import { loadPlugins, plugins } from "../src/trackers/plugins";
import type { Ticket } from "../src/types";
import { parseArgs } from "../src/args";
import { checkoutCopy, CLI_TIMEOUT, fakeIo, flockFree, raw, root, ROOT_UNMAPPED, src, useTempRoot, unitArgs, hostLauncher } from "./helpers";

useTempRoot();
afterEach(() => loadPlugins(undefined, []));

const trusting = test.skipIf(ROOT_UNMAPPED);
const TENDER = resolve(import.meta.dir, "../tender.ts");
const marker = () => join(root, "imported");
const TRACKER = `{ describe: () => "plug", closed: async () => undefined, claim: async () => {}, toReview: async () => {}, done: async () => {}, park: async () => {}, parked: async () => false, comment: async () => {}, comments: async () => [], view: async () => ({ title: "", body: "", labels: [], open: true }) %FEED% }`;
// A plugin module that records its import in marker(); `over` replaces export fields, `feed` adds tracker members.
const plugin = (system: string, over = "", feed = ', changes: async () => ({ tickets: [], comments: [], cursor: "c" })') =>
  `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker())}, "1");\nexport default { apiVersion: 1, system: ${JSON.stringify(system)}, parse: () => ({}), make: () => (${TRACKER.replace("%FEED%", feed)}), ticket: () => undefined, ownsId: (id) => /^plug_\\d+$/.test(id), label: (t) => t.id, secretEnv: ["FIXTURE_TOKEN"]${over} };\n`;

function setup(files: Record<string, string>, sources: object[] = [{ name: "p", tracker: "plug" }], dir = join(root, "cfg"), over: object = {}) {
  mkdirSync(join(dir, "trackers"), { recursive: true });
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, "trackers", f)), { recursive: true });
    writeFileSync(join(dir, "trackers", f), text);
  }
  writeFileSync(join(dir, "tender.json"), JSON.stringify(raw({ ...over, hub: { sources } })));
  return join(dir, "tender.json");
}
const refused = (path: string) => loadConfig(path, true).then(() => "loaded", (e: Error) => e.message);
// gh and nono fail fast, so doctor never reaches the network or a real sandbox.
const cli = (argv: string[], cwd: string, wrap: string[] = [], tender = TENDER) => {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const b of ["gh", "nono"]) writeFileSync(join(bin, b), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const r = Bun.spawnSync([...wrap, "bun", tender, ...argv], { cwd, env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

trusting("a source's tracker plugin loads from the trackers dir beside a --config file, as a .ts, .js or folder", async () => {
  const path = setup({ "plug.ts": plugin("plug"), "plugjs.js": plugin("plugjs"), "plugdir/index.ts": plugin("plugdir"), "unused.ts": 'throw new Error("unused")' }, ["plug", "plugjs", "plugdir"].map((t) => ({ name: t, tracker: t })));
  const cfg = await loadConfig(path, true);
  expect(cfg.sources.map((s) => s.tracker)).toEqual(["plug", "plugjs", "plugdir"]);
  const dir = realpathSync(join(root, "cfg/trackers"));
  expect(plugins()).toEqual([
    { system: "plug", file: join(dir, "plug.ts") },
    { system: "plugjs", file: join(dir, "plugjs.js") },
    { system: "plugdir", file: join(dir, "plugdir/index.ts") },
  ]);
  expect(adapter("plug")?.label({ id: "plug_1" } as Ticket)).toBe("plug_1");
});

test("without plugins, as for the tender.json found in tender's own checkout, nothing is imported and the source's tracker is unknown", async () => {
  const path = setup({ "plug.ts": plugin("plug") });
  expect(await loadConfig(path).then(() => "loaded", (e: Error) => e.message)).toContain('sources[0] (p).tracker: "github" | "linear" | "jira"');
  expect(existsSync(marker())).toBe(false);
});

trusting("the CLI imports plugins for --config and the user config, never for one found in tender's own checkout or left in another directory, and bare check imports none; check --config and doctor list them", () => {
  const own = checkoutCopy();
  setup({ "plug.ts": plugin("plug") }, undefined, own);
  const st = cli(["status"], own, [], join(own, "tender.ts"));
  expect(st.code).toBe(1);
  expect(st.err).toContain(`${join(own, "tender.json")}: `);
  expect(st.err).toContain("tracker:");
  const cwd = join(root, "cwd");
  setup({ "plug.ts": plugin("plug") }, undefined, cwd);
  expect(cli(["status"], cwd).err).toContain(`${join(root, ".config/tender/tender.json")}: not found`);
  expect(cli(["check"], cwd).err).not.toContain("plugin plug");
  expect(existsSync(marker())).toBe(false);

  const user = setup({ "plug.ts": plugin("plug") }, undefined, join(root, ".config/tender"));
  mkdirSync(join(root, "cfg-less"));
  const fromHome = cli(["runner", "doctor"], join(root, "cfg-less"));
  expect(fromHome.out).toContain(`plugin plug  ${join(realpathSync(dirname(user)), "trackers/plug.ts")}`);
  const beside = cli(["runner", "doctor"], dirname(user));
  expect(beside.out).toContain(`plugin plug  ${join(realpathSync(dirname(user)), "trackers/plug.ts")}`);
  expect(beside.err).not.toContain("ignored");

  const configured = setup({ "plug.ts": plugin("plug") }, undefined, join(root, "cfg"));
  const file = join(realpathSync(join(root, "cfg/trackers")), "plug.ts");
  expect(cli(["check", "--config", configured], cwd).err).toContain(`plugin plug  ${file}`);
  const doc = cli(["runner", "doctor", "--config", configured], cwd);
  expect(doc.out).toContain(`plugin plug  ${file}`);
}, CLI_TIMEOUT);

trusting("each refusal fails config load with the file named, and the trust checks run before any import", async () => {
  const name = (f: string) => join(root, "cfg/trackers", f);
  let path = setup({ "plug.ts": plugin("plug") });
  chmodSync(name("plug.ts"), 0o664);
  expect(await refused(path)).toBe(`${realpathSync(name("plug.ts"))}: group- or world-writable; run chmod go-w on it`);
  chmodSync(name("plug.ts"), 0o646);
  expect(await refused(path)).toContain("group- or world-writable");
  chmodSync(name("plug.ts"), 0o644);
  chmodSync(join(root, "cfg/trackers"), 0o775);
  expect(await refused(path)).toBe(`${realpathSync(join(root, "cfg/trackers"))}: group- or world-writable; run chmod go-w on it`);
  chmodSync(join(root, "cfg/trackers"), 0o755);
  expect(existsSync(marker())).toBe(false);

  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside/evil.ts"), plugin("evil"));
  path = setup({}, [{ name: "p", tracker: "evil" }]);
  symlinkSync(join(root, "outside/evil.ts"), name("evil.ts"));
  expect(await refused(path)).toBe(`${name("evil.ts")}: resolves outside ${join(root, "cfg/trackers")}`);
  path = setup({}, [{ name: "p", tracker: "../outside/evil" }]);
  expect(await refused(path)).toBe(`${join(root, "cfg/trackers")}/../outside/evil: a tracker plugin name is [a-z0-9-] starting with a letter, up to 32 characters, and not pr; built in: github, linear, jira, plane, clickup`);
  expect(existsSync(marker())).toBe(false);

  // Bun caches a module by path, so each case gets its own config dir.
  for (const [i, [over, why]] of ([
    [', system: "other"', 'system must be "plug", its file name'],
    [", apiVersion: 2", "apiVersion must be 1"],
    [", ticket: 1", "ticket must be a function"],
    [', secretEnv: ["A B"]', "secretEnv must be an array of environment variable names"],
  ] as const).entries()) {
    path = setup({ "plug.ts": plugin("plug", over) }, undefined, join(root, `c${i}`));
    expect(await refused(path)).toBe(`${realpathSync(join(root, `c${i}/trackers/plug.ts`))}: ${why}`);
  }
  path = setup({ "plug.ts": plugin("plug", "", ", webhook: async () => ({ delivery: 'd', changes: async () => ({ tickets: [], comments: [] }) })") }, undefined, join(root, "hook"));
  expect(await refused(path)).toBe(`${realpathSync(join(root, "hook/trackers/plug.ts"))}: source p: the tracker's webhook and verifyWebhook must both be set or both be absent`);
  path = setup({ "plug.ts": plugin("plug") }, [{ name: "p", tracker: "absent" }]);
  expect(await refused(path)).toBe(`${join(root, "cfg/trackers")}: no plugin for tracker "absent" (absent.ts, absent.js or absent/index.ts|js); built in: github, linear, jira, plane, clickup`);
});

test("generated hooks and services keep the config found in tender's own checkout without plugins; scripts/service.ts runs its own checkout from any directory", () => {
  const cwd = checkoutCopy();
  const own = (...argv: string[]) => cli(argv, cwd, [], join(cwd, "tender.ts"));
  const path = setup({ "plug.ts": plugin("plug") }, [src()], cwd);
  expect(own("hook", "codex", "--print").out).toContain(" --no-plugins");
  expect(own("hook", "codex", "--print", "--config", path).out).not.toContain("--no-plugins");
  expect(own("service", "run", "--print").out).toContain(unitArgs("--config", path, "--no-plugins"));
  expect(own("service", "run", "--print").out).toContain(unitArgs("runner", "run", "--config", path));
  expect(own("service", "run", "--print", "--config", path).out).not.toContain("--no-plugins");
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  const script = Bun.spawnSync(["bun", join(cwd, "scripts/service.ts"), "run", "--print"], { cwd: elsewhere, stdout: "pipe", stderr: "pipe" }).stdout.toString();
  expect(script).toContain(unitArgs("--config", "tender.json", "--no-plugins"));
  expect(script).toContain(cwd);
  expect(script).not.toContain(elsewhere);

  const plugged = setup({ "plug.ts": plugin("plug") }, undefined, join(root, "cfg"));
  expect(cli(["runner", "doctor", "--config", plugged, "--no-plugins"], cwd).err).toContain("tracker:");
  expect(existsSync(marker())).toBe(false);
}, CLI_TIMEOUT);

trusting("trust covers the whole path: ancestors, every directory down to the entry, and everything in a folder plugin", async () => {
  const shared = join(root, "shared");
  let path = setup({ "plug.ts": plugin("plug") }, undefined, join(shared, "cfg"));
  chmodSync(shared, 0o777);
  expect(await refused(path)).toBe(`${realpathSync(shared)}: writable by another user, so it could swap the plugin; run chmod go-w on it`);
  expect(existsSync(marker())).toBe(false);
  chmodSync(shared, 0o1777);
  expect(await refused(path)).toBe("loaded");
  chmodSync(shared, 0o755);

  path = setup({ "other/x.ts": plugin("fold") }, [{ name: "p", tracker: "fold" }], join(root, "alias"));
  mkdirSync(join(root, "alias/trackers/fold"));
  symlinkSync(join(root, "alias/trackers/other/x.ts"), join(root, "alias/trackers/fold/index.ts"));
  chmodSync(join(root, "alias/trackers/fold"), 0o775);
  expect(await refused(path)).toBe(`${realpathSync(join(root, "alias/trackers/fold"))}: group- or world-writable; run chmod go-w on it`);

  path = setup({ "a/b/index.ts": plugin("mid") }, [{ name: "p", tracker: "mid" }], join(root, "mid"));
  symlinkSync(join(root, "mid/trackers/a/b"), join(root, "mid/trackers/mid"));
  chmodSync(join(root, "mid/trackers/a"), 0o777);
  expect(await refused(path)).toBe(`${realpathSync(join(root, "mid/trackers/a"))}: group- or world-writable; run chmod go-w on it`);

  path = setup({ "deep/index.ts": `import "./lib/util.ts";\n${plugin("deep")}`, "deep/lib/util.ts": "", "deep/node_modules/x/index.js": "" }, [{ name: "p", tracker: "deep" }], join(root, "nested"));
  chmodSync(join(root, "nested/trackers/deep/node_modules/x/index.js"), 0o666);
  expect(await refused(path)).toBe(`${realpathSync(join(root, "nested/trackers/deep/node_modules/x/index.js"))}: group- or world-writable; run chmod go-w on it`);

  path = setup({}, undefined, join(root, "dir"));
  mkdirSync(join(root, "dir/trackers/plug.ts"));
  expect(await refused(path)).toBe(`${join(root, "dir/trackers/plug.ts")}: not a regular file`);
});

// A user namespace that maps only this user; the suite may already run in one.
const NO_ROOT = ROOT_UNMAPPED ? [] : ["unshare", "--user", "--map-current-user"];
test.skipIf(!!NO_ROOT.length && (!Bun.which("unshare") || Bun.spawnSync([...NO_ROOT, "true"]).exitCode !== 0))("a directory whose owner the user namespace does not map is refused with that reason, not a chmod", () => {
  const { code, err } = cli(["check", "--config", setup({ "plug.ts": plugin("plug") })], root, NO_ROOT);
  expect(code).toBe(1);
  expect(err).toMatch(/: owned by uid 65534, neither root nor the user running tender, so it could swap the plugin; in a user namespace .* any owner not mapped into it/);
  expect(err).not.toContain("chmod");
  expect(existsSync(marker())).toBe(false);
}, CLI_TIMEOUT);

trusting("the tracker a plugin makes is checked at load, and a throw in its module or make names the file", async () => {
  for (const [i, [feed, why]] of ([
    [', changes: async () => ({ tickets: [], comments: [], cursor: "c" }), closed: undefined', "the tracker's closed must be a function"],
    [", webhook: async () => ({}), verifyWebhook: true", "the tracker's verifyWebhook must be a function"],
    [", changes: 1", "the tracker's changes must be a function"],
  ] as const).entries()) {
    const path = setup({ "plug.ts": plugin("plug", "", feed) }, undefined, join(root, `t${i}`));
    expect(await refused(path)).toBe(`${realpathSync(join(root, `t${i}/trackers/plug.ts`))}: source p: ${why}`);
  }
  let path = setup({ "plug.ts": `throw new Error("boom");\n${plugin("plug")}` }, undefined, join(root, "eval"));
  expect(await refused(path)).toBe(`${realpathSync(join(root, "eval/trackers/plug.ts"))}: boom`);
  path = setup({ "plug.ts": plugin("plug", ', make: () => { throw new Error("need FIXTURE_TOKEN"); }') }, undefined, join(root, "make"));
  expect(await refused(path)).toBe(`${realpathSync(join(root, "make/trackers/plug.ts"))}: source p: need FIXTURE_TOKEN`);
  path = setup({ "plug.ts": plugin("plug") }, [{ name: "p", tracker: "plug", bogus: 1 }], join(root, "own"));
  expect(await refused(path)).toContain("sources[0] (p).bogus: not a plug source key");
});

trusting("a repo-native plugin leaves the hub's github.prs watch in place", async () => {
  const path = setup({ "plug.ts": plugin("plug", ", repoNative: true") });
  expect(watches(await loadConfig(path, true), fakeIo().io).map((w) => w.adapter)).toEqual(["p", "github.prs"]);
});

trusting("a plugin's pr and the PRs its changes return are ignored: PRs reach the hub only through the forge", async () => {
  const old = ', changes: async () => ({ tickets: [], comments: [], prs: [{ repo: "acme/web", url: "https://github.com/acme/web/pull/9", state: "open", branch: "12-fix" }], cursor: "c" }), pr: async () => { throw new Error("pr called"); }';
  const ws = watches(await loadConfig(setup({ "plug.ts": plugin("plug", "", old) }), true), fakeIo().io);
  const db = memoryDb();
  expect(await poll(db, () => 0, ws[0]!, () => {})).toBe(0);
  expect(db.query("SELECT url FROM prs").all()).toEqual([]);
  db.run("INSERT INTO prs (url, repo, branch, state, draft, on_base, seen_at) VALUES ('https://github.com/acme/web/pull/9', 'acme/web', '12-fix', 'open', 0, 1, 0)");
  propose(db, 0, createIdentity(db, 0, "human", "nejc"), { repo: "acme/web", title: "t", refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  const logs: string[] = [];
  hub(db, () => 0, ws.slice(0, 1), (m) => void logs.push(m)).reconcile();
  await Bun.sleep(10);
  expect(logs).toEqual([]);
});

trusting("a plugin name works as a CLI and hub ref system, and names the hub cannot take are refused", async () => {
  for (const name of ["1tracker", "pr"]) {
    const path = setup({ [`${name}.ts`]: plugin(name) }, [{ name: "p", tracker: name }], join(root, `n-${name}`));
    expect(await refused(path)).toContain(`${name}: a tracker plugin name is [a-z0-9-] starting with a letter`);
  }
  await loadConfig(setup({ "plug-2.ts": plugin("plug-2") }, [{ name: "p", tracker: "plug-2" }]), true);
  expect(parseArgs(["task", "show", "plug-2:EXT-12"])).not.toHaveProperty("error");
  expect(parseArgs(["task", "new", "acme/web", "Fix it", "--ref", "plug-2:EXT-12"])).not.toHaveProperty("error");
  const db = memoryDb();
  const { task: t } = propose(db, 0, createIdentity(db, 0, "human", "nejc"), { repo: "acme/web", title: "x", refs: [{ system: "plug-2", externalId: "EXT-12", kind: "ticket" }] });
  expect(findTask(db, "plug-2:EXT-12")?.id).toBe(t.id);
});

trusting("the trust walk checks what is imported: a folder's real entry folder, symlink targets' paths, and the config dir above a symlinked trackers/", async () => {
  let path = setup({ "sib/index.ts": `import "./dep.ts";\n${plugin("alias")}`, "sib/dep.ts": "" }, [{ name: "p", tracker: "alias" }], join(root, "sib"));
  mkdirSync(join(root, "sib/trackers/alias"));
  symlinkSync(join(root, "sib/trackers/sib/index.ts"), join(root, "sib/trackers/alias/index.ts"));
  chmodSync(join(root, "sib/trackers/sib/dep.ts"), 0o666);
  expect(await refused(path)).toBe(`${realpathSync(join(root, "sib/trackers/sib/dep.ts"))}: group- or world-writable; run chmod go-w on it`);

  mkdirSync(join(root, "ext/open/x"), { recursive: true });
  path = setup({ "deep/index.ts": plugin("deep") }, [{ name: "p", tracker: "deep" }], join(root, "link"));
  symlinkSync(join(root, "ext/open/x"), join(root, "link/trackers/deep/x"));
  chmodSync(join(root, "ext/open"), 0o777);
  expect(await refused(path)).toBe(`${realpathSync(join(root, "ext/open"))}: writable by another user, so it could swap the plugin; run chmod go-w on it`);

  setup({ "plug.ts": plugin("plug") }, undefined, join(root, "safe"));
  mkdirSync(join(root, "open"));
  writeFileSync(join(root, "open/tender.json"), readFileSync(join(root, "safe/tender.json")));
  symlinkSync(join(root, "safe/trackers"), join(root, "open/trackers"));
  chmodSync(join(root, "open"), 0o777);
  expect(await refused(join(root, "open/tender.json"))).toBe(`${join(root, "open")}: writable by another user, so it could swap the plugin; run chmod go-w on it`);

  path = setup({ "hop/index.ts": plugin("hop"), "hop/real.ts": "" }, [{ name: "p", tracker: "hop" }], join(root, "hop"));
  mkdirSync(join(root, "via/open"), { recursive: true });
  chmodSync(join(root, "via/open"), 0o777);
  symlinkSync(`${root}/via/open/../../hop/trackers/hop/real.ts`, join(root, "hop/trackers/hop/dep.ts"));
  expect(await refused(path)).toContain(`${join(root, "via/open")}: writable by another user`);
  rmSync(join(root, "hop/trackers/hop/dep.ts"));
  mkdirSync(join(root, "mine"));
  symlinkSync(`${root}/via/open/../../hop/trackers/hop/real.ts`, join(root, "mine/next.ts"));
  symlinkSync(join(root, "mine/next.ts"), join(root, "hop/trackers/hop/dep.ts"));
  expect(await refused(path)).toContain(`${join(root, "via/open")}: writable by another user`);

  path = setup({ "al/index.ts": plugin("al") }, [{ name: "p", tracker: "al" }], join(root, "al"));
  mkdirSync(join(root, "via2/open"), { recursive: true });
  chmodSync(join(root, "via2/open"), 0o777);
  symlinkSync(`${root}/via2/open/../../al/trackers/al`, join(root, "al/trackers/al/again"));
  expect(await refused(path)).toContain(`${join(root, "via2/open")}: writable by another user`);

  path = setup({ "dl/index.ts": plugin("dl"), "dl/real.ts": "" }, [{ name: "p", tracker: "dl" }], join(root, "dl"));
  mkdirSync(join(root, "via3/open"), { recursive: true });
  chmodSync(join(root, "via3/open"), 0o777);
  symlinkSync(`${root}/via3/open/../..`, join(root, "up"));
  symlinkSync(join(root, "up/dl/trackers/dl/real.ts"), join(root, "dl/trackers/dl/dep.ts"));
  expect(await refused(path)).toContain(`${join(root, "via3/open")}: writable by another user`);
  rmSync(join(root, "dl/trackers/dl/dep.ts"));
  symlinkSync(join(root, "up"), join(root, "up2"));
  symlinkSync(join(root, "up2/dl/trackers/dl/real.ts"), join(root, "dl/trackers/dl/dep.ts"));
  expect(await refused(path)).toContain(`${join(root, "via3/open")}: writable by another user`);
  rmSync(join(root, "dl/trackers/dl/dep.ts"));
  mkdirSync(join(root, "dl/trackers/dl/sub"));
  symlinkSync(`${root}/via3/open/../../dl/trackers/dl/sub`, join(root, "upd"));
  symlinkSync(`${root}/upd/`, join(root, "dl/trackers/dl/dep"));
  expect(await refused(path)).toContain(`${join(root, "via3/open")}: writable by another user`);

  path = setup({ "dang/index.ts": plugin("dang") }, [{ name: "p", tracker: "dang" }], join(root, "dang"));
  symlinkSync(join(root, "nowhere"), join(root, "dang/trackers/dang/gone"));
  const e = await loadConfig(path, true).catch((e) => e);
  expect([e.code, e.message.startsWith(`${join(root, "dang/trackers/dang/index.ts")}: `)]).toEqual([undefined, true]);
  expect(existsSync(marker())).toBe(false);
});

trusting("a class instance or a frozen object is a valid plugin export, registered as is", async () => {
  const cls = `class P { apiVersion = 1; system = "plug"; secretEnv = []; parse() { return {}; } make() { return (${TRACKER.replace("%FEED%", ', changes: async () => ({ tickets: [], comments: [], cursor: "c" })')}); } ticket() {} ownsId() { return false; } label(t) { return t.id; } }\nexport default new P();\n`;
  expect(await refused(setup({ "plug.ts": cls }))).toBe("loaded");
  const frozen = plugin("plug").replace("export default {", "export default Object.freeze({").replace(" };\n", " });\n");
  expect(await refused(setup({ "plug.ts": frozen }, undefined, join(root, "frozen")))).toBe("loaded");
});

trusting("a single-file plugin is not taken for a folder one: a config dir path with /index. in it, and a plugin named index", async () => {
  expect(await refused(setup({ "plug.ts": plugin("plug") }, undefined, join(root, "index.d/cfg")))).toBe("loaded");
  expect(await refused(setup({ "index.ts": plugin("index") }, [{ name: "p", tracker: "index" }], join(root, "named")))).toBe("loaded");
});

trusting("a plugin's parse and make failures name its file, whatever they throw, and the hub's own tracker is checked too", async () => {
  const file = (d: string) => realpathSync(join(root, d, "trackers/plug.ts"));
  let path = setup({ "plug.ts": plugin("plug", ', parse: () => { throw new Error("parse boom"); }') }, undefined, join(root, "parse"));
  expect(await refused(path)).toContain(`${file("parse")}: parse boom`);
  for (const [d, thrown, msg] of [["str", '"bad"', "bad"], ["empty", 'new Error("")', "threw with no message"], ["bare", "Object.create(null)", "threw a value with no message"]] as const) {
    path = setup({ "plug.ts": plugin("plug", `, make: () => { throw ${thrown}; }`) }, undefined, join(root, d));
    expect(await refused(path)).toBe(`${file(d)}: source p: ${msg}`);
  }
  const live = TRACKER.replace("%FEED%", ', changes: async () => ({ tickets: [], comments: [], cursor: "c" })');
  path = setup({ "plug.ts": plugin("plug", `, make: (s, ctx) => ({ ...(${live}), ...(ctx.io.dry ? {} : { webhook: async () => ({}) }) })`) }, undefined, join(root, "live"));
  const cfg = await loadConfig(path, true);
  expect(() => watches(cfg, fakeIo().io)).toThrow("source p: the tracker's webhook and verifyWebhook must both be set or both be absent");
});

trusting("an export getter that throws, at validation or registration, and a thrown Error whose message is not a string, name the plugin file", async () => {
  const file = (d: string) => realpathSync(join(root, d, "trackers/plug.ts"));
  let path = setup({ "plug.ts": plugin("plug", ', get secretEnv() { throw new Error("getter boom"); }') }, undefined, join(root, "getter"));
  expect(await refused(path)).toBe(`${file("getter")}: getter boom`);
  path = setup({ "plug.ts": plugin("plug", ', make: () => { throw Object.assign(new Error(), { message: Symbol("sym") }); }') }, undefined, join(root, "sym"));
  expect(await refused(path)).toBe(`${file("sym")}: source p: Symbol(sym)`);
  path = setup({ "plug.ts": plugin("plug", ', reads: 0, get apiVersion() { if (this.reads++) throw new Error("second read"); return 1; }') }, undefined, join(root, "again"));
  expect(await refused(path)).toBe(`${file("again")}: second read`);
  path = setup({ "plug.ts": plugin("plug", ', make: () => { throw Object.assign(new Error(), { message: undefined }); }') }, undefined, join(root, "undef"));
  expect(await refused(path)).toBe(`${file("undef")}: source p: threw with no message`);
});

test("a plugin cannot take a built-in's name, the reserved tender included", async () => {
  for (const [system, extra] of [["github", { owner: "acme" }], ["tender", {}]] as const) {
    const path = setup({ [`${system}.ts`]: plugin(system) }, [{ name: "p", tracker: system, ...extra }]);
    expect(await refused(path)).toBe(`${join(root, "cfg/trackers", `${system}.ts`)}: "${system}" is a built-in tracker; a plugin cannot take its name`);
  }
  expect(existsSync(marker())).toBe(false);
  expect(adapter("github")?.repoNative).toBe(true);
});

trusting("a plugin's secretEnv is reserved for intake rules, unset in session launchers and probed by doctor", async () => {
  await loadConfig(setup({ "plug.ts": plugin("plug") }), true);
  expect(secretEnv()).toContain("FIXTURE_TOKEN");
  const text = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n    secrets: [FIXTURE_TOKEN]\n";
  expect(() => parseRepoConfig([{ name: "config.yaml", regular: true, size: text.length, text }])).toThrow("intake[0] (errs).secrets: env var names");
  const script = hostLauncher({ agent: "claude", sandbox: "none", path: "/r", model: undefined, effort: undefined } as any, "/ws/w", "/ws/w.prompt.md", "u.scope", "/tender", "/b/bun");
  expect(script).toMatch(/\nunset [^\n]* FIXTURE_TOKEN\n/);
  expect(checks(root, "/tmp/x", [], "claude", []).map((c) => c.what)).toContain("FIXTURE_TOKEN");
  await loadPlugins(undefined, []);
  expect(secretEnv()).not.toContain("FIXTURE_TOKEN");
});

trusting("hub serve refuses a source whose tracker has neither changes nor webhook, and feeds a webhook-only one", async () => {
  const webhookOnly = ", verifyWebhook: async () => true, webhook: async () => ({ delivery: 'd', changes: async () => ({ tickets: [], comments: [] }) })";
  const path = setup({ "plug.ts": plugin("plug", "", ""), "hooked.ts": plugin("hooked", "", webhookOnly) }, [{ name: "p", tracker: "plug" }, { name: "h", tracker: "hooked" }], undefined, { hub: { listen: "127.0.0.1:1" } });
  const cfg = await loadConfig(path, true);
  expect(() => watches(cfg, fakeIo().io)).toThrow("source p: tracker plug has neither changes nor webhook, so the hub would never make a task for its tickets");
  expect(watches({ ...cfg, sources: cfg.sources.slice(1) }, fakeIo().io).map((w) => [w.adapter, !!w.tracker.webhook, !!w.tracker.changes])).toEqual([["h", true, false], ["github.prs", true, true]]);
  const logs: string[] = [];
  const hub = serve(memoryDb(), "127.0.0.1", 0, (m) => logs.push(m), { watches: watches({ ...cfg, sources: cfg.sources.slice(1, 2) }, fakeIo().io).slice(0, 1) });
  await Bun.sleep(50);
  await hub.stop();
  expect(logs.filter((m) => m.includes("poll failed"))).toEqual([]);
  const run = cli(["hub", "serve", "--config", path], root);
  expect(run.code).toBe(1);
  expect(run.err).toContain(`${path}: source p: tracker plug has neither changes nor webhook`);
}, CLI_TIMEOUT);

trusting("a local hub refuses a source whose tracker has neither changes nor webhook, as hub serve does, before creating its store", () => {
  const ws = join(root, "local-ws");
  const path = setup({ "plug.ts": plugin("plug", "", "") }, undefined, undefined, { workspaceRoot: ws });
  for (const argv of [["runner", "run"], ["task", "ls"]]) {
    const r = cli([...argv, "--config", path], root);
    expect([r.code, r.err.trim()]).toEqual([1, `${path}: source p: tracker plug has neither changes nor webhook, so the hub would never make a task for its tickets`]);
  }
  expect([existsSync(join(ws, "tender.db")), existsSync(join(ws, "owner.token"))]).toEqual([false, false]);
}, CLI_TIMEOUT);

trusting("a local hub, and doctor for one, refuse a webhook-only source, which it has no listener for, before creating its store", async () => {
  const ws = join(root, "hook-ws");
  const webhookOnly = ", verifyWebhook: async () => true, webhook: async () => ({ delivery: 'd', changes: async () => ({ tickets: [], comments: [] }) })";
  const path = setup({ "hooked.ts": plugin("hooked", "", webhookOnly) }, [{ name: "h", tracker: "hooked" }], undefined, { workspaceRoot: ws });
  const r = cli(["runner", "run", "--config", path], root);
  expect([r.code, r.err.trim()]).toEqual([1, `${path}: source h: tracker hooked takes only webhooks, and a local hub has no listener; run hub serve for it and set runner.hub`]);
  expect(existsSync(join(ws, "tender.db"))).toBe(false);
  expect(watches(await loadConfig(path, true), fakeIo().io).map((w) => w.adapter)).toEqual(["h", "github.prs"]);
  const said: string[] = [];
  await preflight(await loadConfig(path, true), fakeIo().io, probeSources, (m) => said.push(m));
  expect(said).toContain(`source h failed: tracker hooked takes only webhooks, and a local hub has no listener; run hub serve for it and set runner.hub`);
  const t = cli(["task", "ls", "--config", path], root);
  expect([t.code, t.err.trim()]).toEqual([1, `${path}: source h: tracker hooked takes only webhooks, and a local hub has no listener; run hub serve for it and reach it through a tender.json whose dev.hub and dev.token name it`]);
  const watch = Bun.spawn(["bun", TENDER, "watch", "--plain", "--config", path], { cwd: root, env: { ...process.env, HOME: root }, stdout: "ignore", stderr: "pipe" });
  try {
    const err = await watch.stderr.getReader().read();
    expect(new TextDecoder().decode(err.value)).toContain(`${path}: local hub not shown: source h: tracker hooked takes only webhooks`);
    expect(existsSync(join(ws, "tender.db.admin.lock"))).toBe(true);
    expect(flockFree(join(ws, "tender.db.admin.lock"))).toBe(true);
  } finally {
    watch.kill();
    await watch.exited;
  }
}, 20_000);

trusting("status and watch --plain still print the worktrees, naming each source by its tracker, once the local hub's tracker setup failed", async () => {
  const live = `, make: (s, { io }) => { if (!io.dry) throw new Error("no live key"); return ${TRACKER.replace("%FEED%", ', changes: async () => ({ tickets: [], comments: [], cursor: "c" })')}; }`;
  const path = setup({ "keyed.ts": plugin("keyed", live) }, [{ name: "k", tracker: "keyed" }], undefined, { workspaceRoot: join(root, "keyed-ws") });
  const r = cli(["status", "--config", path], root);
  expect([r.code, r.err]).toEqual([0, `${path}: local hub not shown: no live key\n`]);
  expect(r.out).toContain("source k  keyed\n");
  const watch = Bun.spawn(["bun", TENDER, "watch", "--plain", "--config", path], { cwd: root, env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "ignore" });
  try {
    const out = await watch.stdout.getReader().read();
    expect(new TextDecoder().decode(out.value)).toContain("source k  keyed\n");
  } finally {
    watch.kill();
    await watch.exited;
  }
}, 20_000);

trusting("doctor passes a webhook-only source on a hub-only host, which hub serve listens for", async () => {
  const webhookOnly = ", verifyWebhook: async () => true, webhook: async () => ({ delivery: 'd', changes: async () => ({ tickets: [], comments: [] }) })";
  const path = setup({ "hooked.ts": plugin("hooked", "", webhookOnly) }, [{ name: "h", tracker: "hooked" }], undefined, { workspaceRoot: join(root, "hub-ws"), runner: undefined });
  const said: string[] = [];
  await preflight(await loadConfig(path, true), fakeIo().io, probeSources, (m) => said.push(m));
  expect(said.filter((m) => m.includes("source h"))).toEqual([]);
});

// The config check makes the tracker once; the second make is the local hub's.
trusting("a local hub whose tracker throws a non-Error at setup still exits with the config path and what it threw", () => {
  const ws = join(root, "throw-ws");
  const path = setup({ "plug.ts": plugin("plug", `, make: (() => { let made = 0; return () => { if (made++) throw "plain boom"; return ${TRACKER.replace("%FEED%", "")}; }; })()`) }, undefined, undefined, { workspaceRoot: ws });
  const r = cli(["task", "ls", "--config", path], root);
  expect([r.code, r.err.trim()]).toEqual([1, `${path}: plain boom`]);
}, CLI_TIMEOUT);

trusting("--ticket is checked after config load, so a key only a plugin takes is accepted", async () => {
  expect(parseArgs(["task", "new", "acme/web", "Fix it", "--ticket", "plug_1"])).toMatchObject({ opts: { "--ticket": "plug_1" } });
  const sent: unknown[] = [];
  const io = { fetch: (async (r: Request) => (sent.push((await r.json()).ticket), Response.json({ task: {} }))) as unknown as typeof fetch };
  const node = { hub: "http://hub.test", tokenFile: join(root, "t.token") };
  writeFileSync(node.tokenFile, "tok\n");
  const ask = () => task(io, node, "new", ["acme/web", "Fix it"], { "--ticket": "plug_1" });
  const refusal = "--ticket must be an issue number of the repo (12) or a ticket key a tracker this config loads takes (ENG-12)";
  expect(await task(io, node, "new", ["acme/web", "Fix it"], { "--ticket": "github:acme/web#20" }).catch((e: Error) => e.message)).toBe(refusal);
  expect(await ask().catch((e: Error) => e.message)).toBe("--ticket must be an issue number of the repo (12) or a ticket key a tracker this config loads takes (ENG-12)");
  await loadConfig(setup({ "plug.ts": plugin("plug") }), true);
  await ask();
  expect(sent).toEqual(["plug_1"]);
});

trusting("the example plugin, copied beside a --config file, takes a ticket ready → in progress → in review through the hub with no core change", async () => {
  const tickets = join(root, "tickets");
  mkdirSync(tickets);
  writeFileSync(join(tickets, "7.json"), JSON.stringify({ title: "Fix it", body: "b", repo: "acme/web", status: "todo", labels: ["agent"] }));
  const path = setup({}, [{ name: "local", tracker: "files" }]);
  copyFileSync(resolve(import.meta.dir, "../docs/examples/trackers/files.ts"), join(root, "cfg/trackers/files.ts"));
  const prev = process.env.FILES_TRACKER_DIR;
  process.env.FILES_TRACKER_DIR = tickets;
  try {
    const cfg = await loadConfig(path, true);
    const { io } = fakeIo();
    const db = memoryDb();
    ownerToken(db, 0, "nejc");
    const { agentId } = redeem(db, 0, newAgent(db, 0, "box"));
    expect(await poll(db, () => 0, watches(cfg, io)[0]!, () => {})).toBe(1);
    const id = findTask(db, "files:file-7")!.id;
    const c = claim(db, 0, agentId, id);
    const send = async (op: Op) => (tx(db, () => trackerWrite(db, 0, agentId, { taskId: id, attemptId: c.attemptId, fence: c.fence, ...op })), await drain(db, () => 0, refRouter(cfg, io), () => {}));
    const stored = () => JSON.parse(readFileSync(join(tickets, "7.json"), "utf8"));
    await send({ op: "claim" });
    expect(stored().status).toBe("in-progress");
    await send({ op: "to_review", note: "PR: https://pr/7" });
    expect(stored().status).toBe("in-review");
    expect(stored().comments.map((c: { body: string }) => c.body)).toEqual([expect.stringMatching(/^PR: https:\/\/pr\/7\n\ntender-hub: T-1 /)]);
    writeFileSync(join(tickets, "8.json"), JSON.stringify({ title: "By hand", body: "", repo: "acme/web", status: "todo", labels: ["agent"] }));
    const t = makeTracker(cfg.sources[0]!, io, ["acme/web"]);
    expect((await t.changes!()).tickets.map((x) => x.id)).toContain("file-8");
    for (const text of ['{"title": "By ha', "null", "[]", '{"title": 1}']) {
      writeFileSync(join(tickets, "8.json"), text);
      expect(await t.closed("file-8", "acme/web").catch(() => "threw")).toBe("threw");
    }
    chmodSync(tickets, 0);
    expect(await t.closed("file-8", "acme/web").catch(() => "threw")).toBe("threw");
    chmodSync(tickets, 0o755);
    rmSync(join(tickets, "8.json"));
    expect(await t.closed("file-8", "acme/web")).toBe("deleted");
  } finally {
    if (prev === undefined) delete process.env.FILES_TRACKER_DIR;
    else process.env.FILES_TRACKER_DIR = prev;
  }
});

trusting("missingLabels gets its own source, so two sources of one plugin are each checked with their own settings", async () => {
  const over = ', parse: (raw) => ({ site: raw.site }), missingLabels: async (s, _io, repo, labels) => [`${s.site} ${repo} ${labels.includes("agent")}`]';
  const path = setup({ "plug.ts": plugin("plug", over) }, ["a", "b"].map((site) => ({ name: site, tracker: "plug", site })));
  const said: string[] = [];
  await preflight(await loadConfig(path, true), fakeIo().io, probeSources, (m) => said.push(m));
  expect(said.filter((m) => m.endsWith(" true"))).toEqual(["WARN source a: a acme/web true", "WARN source b: b acme/web true"]);
});

test("docs/tracker-plugins.md names every member of the published Adapter contract", () => {
  const src = readFileSync(resolve(import.meta.dir, "../src/trackers/adapter.ts"), "utf8");
  const block = src.slice(src.indexOf("export type Adapter<"));
  const keys = [...block.slice(0, block.indexOf("\n};")).matchAll(/^ {2}(\w+)\??[:(]/gm)].map((m) => m[1]!);
  expect(keys).toEqual(expect.arrayContaining(["ownsId", "files", "issuePath", "secretEnv"]));
  const doc = readFileSync(resolve(import.meta.dir, "../docs/tracker-plugins.md"), "utf8");
  expect(keys.filter((k) => !doc.includes(`\`${k}`))).toEqual([]);
});

trusting("a plugin's call that hangs is given up on and writes nothing later, and what it rejects with is always an Error", async () => {
  const feed = `, changes: () => Promise.reject(null), park: async (t, go) => { await globalThis.held; await go(); globalThis.wrote = true; }, claim: () => { throw undefined; }`;
  const cfg = await loadConfig(setup({ "plug.ts": plugin("plug", "", feed) }), true);
  const tr = makeTracker(cfg.sources[0]!, fakeIo().io, []);
  const t = {} as Ticket;
  await expect(tr.changes!()).rejects.toThrow(new Error("null"));
  expect(() => tr.claim(t)).toThrow(new Error("undefined"));
  const g = globalThis as { held?: Promise<void>; wrote?: boolean };
  const gate = Promise.withResolvers<void>();
  g.held = gate.promise;
  const real = globalThis.setTimeout;
  const cut = spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms: number) => real(f, ms === 120_000 ? 5 : ms)) as never);
  let asked = 0;
  try {
    await expect(tr.park(t, () => void asked++)).rejects.toThrow("no answer in 120 s");
  } finally {
    cut.mockRestore();
  }
  gate.resolve();
  await Bun.sleep(5);
  expect([asked, g.wrote]).toEqual([0, undefined]);
  delete g.held;
});

trusting("an error a plugin throws outside any awaited call is logged and survived; tender's own still ends the process", () => {
  const code = `, make: (s) => ({ null: () => void Promise.reject(null), timer: () => void setTimeout(() => { throw new Error("late"); }, 1), fetch: () => void fetch("http://127.0.0.1:1/") })[s.name]`;
  setup({ "plug.ts": plugin("plug", code) });
  const at = join(root, "main.ts");
  writeFileSync(at, `import { adapter } from ${JSON.stringify(resolve(import.meta.dir, "../src/trackers"))};
import { loadPlugins, survivePlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/trackers/plugins"))};
const kind = process.argv[2];
await loadPlugins(${JSON.stringify(join(root, "cfg/trackers"))}, kind === "alone" ? [] : ["plug"]);
survivePlugins(console.log);
if (kind === "own" || kind === "alone") setTimeout(() => { throw new Error("tender bug"); }, 1);
else adapter("plug").make({ name: kind })();
setTimeout(() => console.log("alive"), 100);
`);
  const run = (kind: string) => {
    const r = Bun.spawnSync(["bun", at, kind], { env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    return [r.exitCode, r.stdout.toString(), r.stderr.toString()] as const;
  };
  expect(run("null")).toEqual([0, "WARN a plugin (plug) threw outside a call tender waits for: null\nalive\n", ""]);
  expect(run("timer")).toEqual([0, "WARN plugin plug threw outside a call tender waits for: late\nalive\n", ""]);
  expect(run("fetch")).toEqual([0, expect.stringMatching(/^WARN a plugin \(plug\) threw .*\nalive\n$/), ""]);
  for (const kind of ["own", "alone"]) expect(run(kind)).toEqual([1, "", expect.stringContaining("tender bug")]);
}, CLI_TIMEOUT);

trusting("a stray error is a folder plugin's by the files its links lead to, never by its message or by tender's own files", () => {
  const src = (f: string) => resolve(import.meta.dir, "../src", f);
  const late = (name: string, message: string) => `export const ${name} = () => void setTimeout(() => { throw new Error(${message}); }, 1);\n`;
  setup({ "plug/index.ts": `import { linked } from "./linked";\nimport { dep } from "dep";\nimport { stamped } from "./tender/util";\n${plugin("plug", ", make: (s) => ({ linked, dep, tender: () => void setTimeout(stamped, 1, null) })[s.name]")}` });
  const [plug, away] = [join(root, "cfg/trackers/plug"), join(root, "away")];
  mkdirSync(join(away, "dep"), { recursive: true });
  mkdirSync(join(plug, "node_modules"));
  writeFileSync(join(away, "helper.ts"), late("linked", '"late"'));
  writeFileSync(join(away, "dep/index.ts"), late("dep", '"late"'));
  symlinkSync(join(away, "helper.ts"), join(plug, "linked.ts"));
  symlinkSync(join(away, "dep"), join(plug, "node_modules/dep"));
  symlinkSync(src("."), join(plug, "tender"));
  const at = join(root, "main.ts");
  writeFileSync(at, `import { adapter } from ${JSON.stringify(src("trackers"))};
import { loadPlugins, survivePlugins } from ${JSON.stringify(src("trackers/plugins"))};
const kind = process.argv[2];
await loadPlugins(${JSON.stringify(join(root, "cfg/trackers"))}, ["plug"]);
survivePlugins(console.log);
if (kind === "message") setTimeout(() => { throw new Error(${JSON.stringify(`tender bug\n    at x (${realpathSync(plug)}/index.ts:1:1)`)}); }, 1);
else adapter("plug").make({ name: kind })();
setTimeout(() => console.log("alive"), 100);
`);
  const run = (kind: string) => {
    const r = Bun.spawnSync(["bun", at, kind], { env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    return [r.exitCode, r.stdout.toString()];
  };
  for (const kind of ["linked", "dep"]) expect([kind, ...run(kind)]).toEqual([kind, 0, "WARN plugin plug threw outside a call tender waits for: late\nalive\n"]);
  for (const kind of ["message", "tender"]) expect([kind, ...run(kind)]).toEqual([kind, 1, ""]);
}, CLI_TIMEOUT);

trusting("a plugin's review move whose hub check ends after the call was given up on is not made", async () => {
  const feed = `, toReview: async (t, note, go) => { await go(); globalThis.moved = true; }`;
  const cfg = await loadConfig(setup({ "plug.ts": plugin("plug", "", feed) }), true);
  const tr = makeTracker(cfg.sources[0]!, fakeIo().io, []);
  const g = globalThis as { moved?: boolean };
  const read = Promise.withResolvers<void>();
  const real = globalThis.setTimeout;
  const cut = spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms: number) => real(f, ms === 120_000 ? 5 : ms)) as never);
  try {
    await expect(tr.toReview({} as Ticket, "note", () => read.promise)).rejects.toThrow("no answer in 120 s");
  } finally {
    cut.mockRestore();
  }
  read.resolve();
  await Bun.sleep(5);
  expect(g.moved).toBeUndefined();
  await tr.toReview({} as Ticket, "note", async () => {});
  expect(g.moved).toBe(true);
  delete g.moved;
});
