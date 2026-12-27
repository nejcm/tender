import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rmTree } from "../src/session/dispose";
import { dirname, join } from "node:path";
import { configCache, parseRepoConfig } from "../src/config/repo-config";
import { exitLines } from "../src/redact";
import { launcher, resume, start } from "../src/session/launcher";
import { agentPane } from "../src/session/question";
import { scopeUnit } from "../src/session/windows";
import { allocatePorts, checkMappings, checkSources, composeDown, composeProject, composeUp, portFree, requireLandlock } from "../src/session/needs";
import type { AgentName } from "../src/agents";
import type { Config } from "../src/types";
import { Kept } from "../src/util";
import { check } from "../tender";
import { BARE, config, fakeHeld, fakeIo, IN_NONO, hubTracker as fakeTracker, noPr, repoFiles, root, ticket, useTempRoot, web, windowsOut, worktree, hubPass as pass, tenderFixture, hostLauncher, hostLogin } from "./helpers";

useTempRoot();

const file = (name: string, text: string) => ({ name, regular: true, size: Buffer.byteLength(text), text });
const ses = (c: Config, agent: AgentName = "claude") => ({ ...web(c), agent });
const TYPES = "types:\n  - { name: web, match: { labels: [web] }, instructions: instructions/default.md, needs: { ports: 2, compose: dev/compose.yaml } }\n";
const mapping = (ports: object[], extra: object = {}) => JSON.stringify({ services: { db: { image: "postgres", ports, ...extra } } });
const loop = (p: number) => ({ host_ip: "127.0.0.1", target: 5432, published: String(p), protocol: "tcp" });

test("needs: a type's compose file becomes a critical path", () => {
  expect(parseRepoConfig([file("config.yaml", TYPES)]).criticalPaths).toEqual(["dev/compose.yaml"]);
});

test("ports: skips every port a session holds and any in use; a held file that cannot be read fails closed", () => {
  const c = config();
  const dir = join(root, "acme/web");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "gh-1.needs"), JSON.stringify({ ports: [20000, 20002] }));
  writeFileSync(join(dir, "gh-2.needs"), JSON.stringify({ ports: [20003] }));
  expect(allocatePorts(c, 3, (p) => p !== 20004)).toEqual([20001, 20005, 20006]);
  expect(() => allocatePorts(c, 1, () => false)).toThrow("no 1 free ports in 20000-29999");
  writeFileSync(join(dir, "gh-3.needs"), "{");
  expect(() => allocatePorts(c, 1)).toThrow();
  const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    expect(portFree(l.port)).toBe(false);
  } finally {
    l.stop(true);
  }
  expect(portFree(l.port)).toBe(true);
});

test("Landlock below ABI 4 fails closed", () => {
  expect(() => requireLandlock(3)).toThrow(new Kept("Landlock ABI 3: port grants need ABI 4 or newer (Linux 6.7+), so nothing that needs ports starts"));
  expect(() => requireLandlock(0)).toThrow("Landlock ABI unavailable");
  expect(requireLandlock(4)).toBeUndefined();
});

test("compose project names are Docker-safe and unique per repo and ticket", () => {
  const c = config();
  const names = [["acme/web", "GH-1"], ["acme/Web", "GH-1"], ["acme/web", "GH-2"]].map(([k, id]) => composeProject(c, k!, id!));
  expect(names.every((n) => /^[a-z0-9][a-z0-9_-]*$/.test(n))).toBe(true);
  expect(new Set(names).size).toBe(3);
  expect(composeProject(c, "acme/web", "GH-1")).toBe(names[0]!);
});

test("compose mappings: only 127.0.0.1 on an assigned port, and never the host's network", () => {
  expect(() => checkMappings(mapping([loop(20001)]), [20000, 20001])).not.toThrow();
  expect(() => checkMappings(JSON.stringify({ services: { a: { image: "x" } } }), [])).not.toThrow();
  for (const [ports, extra, msg] of [
    [[{ ...loop(20001), host_ip: undefined }], {}, "publishes 0.0.0.0:20001"],
    [[{ ...loop(20001), host_ip: "0.0.0.0" }], {}, "publishes 0.0.0.0:20001"],
    [[loop(5432)], {}, "publishes 127.0.0.1:5432"],
    [[{ ...loop(0), published: undefined }], {}, "publishes 127.0.0.1:(random)"],
    [[{ ...loop(0), published: "20000-20001" }], {}, "publishes 127.0.0.1:20000-20001"],
    [[], { network_mode: "host" }, "network_mode: host"],
  ] as const)
    expect(() => checkMappings(mapping([...ports], extra), [20000, 20001])).toThrow(msg);
});

test("compose sources: a file that pulls in another is rejected, since only the declared one is critical", () => {
  expect(() => checkSources("services:\n  a: { image: x, extends: { service: b } }\n  b: { image: x }\n")).not.toThrow();
  expect(() => checkSources("include: [inc.yaml]\nservices:\n  a: { image: x }\n")).toThrow("include is not allowed");
  expect(() => checkSources("services:\n  a: { extends: { file: inc.yaml, service: root } }\n")).toThrow("service a extends another file");
});

test("launcher: each assigned port is granted in nono and exported; services start on the host from `/` before the agent", () => {
  const c = config();
  const s = launcher(ses(c), "/ws/web/gh-1", "/ws/web/gh-1.prompt.md", scopeUnit(c, "acme/web", "gh-1"), "/tender", "/b/bun", { ports: [20001, 20002], services: "/ws/web/gh-1.compose" });
  expect(s).toContain(`--read '${root}/src-web/.git/objects' --open-port '20001' --open-port '20002' -- claude`);
  expect(s).toContain("unset GITHUB_WEBHOOK_SECRET LINEAR_API_KEY LINEAR_WEBHOOK_SECRET JIRA_EMAIL JIRA_API_TOKEN PLANE_API_KEY PLANE_WEBHOOK_SECRET CLICKUP_API_KEY CLICKUP_WEBHOOK_SECRET\n(cd / && exec '/b/bun' --no-env-file '/tender/src/session/needs.ts' '/ws/web/gh-1.compose') || exit 1\nexport TMPDIR=");
  expect(s).toContain("\nexport TENDER_PORT_0=20001 TENDER_PORT_1=20002\n");
  const none = hostLauncher(ses(config({ repos: [{ name: "acme/web", sandbox: "none" }], ...BARE })), "/w", "/p", "u.scope", "/tender", "", { ports: [20001] });
  expect([none.includes("--open-port"), none.includes("TENDER_PORT_0=20001"), none.includes("needs.ts")]).toEqual([false, true, false]);
});

// Port grants need Landlock.
test.skipIf(process.platform !== "linux")("a start with a type that needs ports and services records both before the window, from the base commit", async () => {
  repoFiles["config.yaml"] = "types:\n  - { name: web, match: { labels: [web] }, instructions: instructions/default.md, needs: { ports: 2, compose: compose.yaml } }\n";
  const { tr } = fakeTracker({ ready: [{ ...ticket(1), labels: ["web"] }] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  const c = config();
  await pass(c, io, () => tr, tenderFixture());
  const dir = join(root, "acme/web");
  const { ports } = JSON.parse(readFileSync(join(dir, "gh-1.needs"), "utf8"));
  expect(ports).toHaveLength(2);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.compose/job.json"), "utf8"))).toEqual({ project: composeProject(c, "acme/web", "gh-1"), repo: `${root}/src-web`, sha: "a".repeat(40), file: "compose.yaml", ports, critical: ["compose.yaml"] });
  const script = readFileSync(join(dir, "gh-1.sh"), "utf8");
  expect(script).toContain(`'${dir}/gh-1.compose') || exit 1\n`);
  expect(script).toContain(`--open-port '${ports[0]}' --open-port '${ports[1]}' --`);
});

// `files` maps a path to its text, or to a symlink as `-> <target>`; `model` is what `docker compose config` prints.
const up = async (files: Record<string, string>, model: (tree: string) => object, critical: string[] = [], file = "dev/compose.yaml") => {
  const dir = join(root, "job");
  rmSync(dir, { recursive: true, force: true });
  const x = fakeIo((a) => {
    if (a[0] === "tar") {
      for (const [name, text] of Object.entries({ "dev/compose.yaml": "services: {}\n", ...files })) {
        const at = join(a.at(-1)!, name);
        mkdirSync(dirname(at), { recursive: true });
        if (text.startsWith("-> ")) symlinkSync(text.slice(3), at);
        else writeFileSync(at, text);
      }
      return {};
    }
    return a[0] === "docker" && a.includes("config") ? { out: JSON.stringify(model(realpathSync(join(dir, "tree")))) } : undefined;
  });
  const error = await composeUp(x.io, { project: "p", repo: "/r", sha: "a".repeat(40), file, ports: [20001], critical: ["dev/compose.yaml", ...critical] }, dir, 5).then(() => "", (e: Error) => e.message);
  return { error, started: x.cmds.some((c) => c.includes(" up -d --wait")), cmds: x.cmds };
};
const bind = (source: string) => ({ services: { db: { image: "x", volumes: [{ type: "bind", source, target: "/x" }] } } });
const HINT = "in .tender/config.yaml";

test("compose up: every repo file a service reads must be a critical path, and the error names the one to add", async () => {
  const files = { "dev/init.sh": "x", "dev/app.conf": "x", "ctx/Dockerfile": "x", "ctx/src/.hidden": "x", "ctx/run.sh": "x" };
  for (const [model, path] of [
    [(t: string) => bind(`${t}/dev/init.sh`), "dev/init.sh"],
    [(t: string) => ({ services: { db: { build: { context: `${t}/ctx`, dockerfile: "Dockerfile" } } } }), "ctx"],
    [(t: string) => ({ services: { db: { build: { context: "https://example.com/x.git", additional_contexts: { more: `${t}/ctx` } } } } }), "ctx"],
    [(t: string) => ({ services: { db: { build: { context: `${t}/none`, dockerfile: "../dev/app.conf" } } } }), "dev/app.conf"],
    [(t: string) => ({ services: { db: { env_file: [{ path: `${t}/dev/app.conf` }] } } }), "dev/app.conf"],
    [(t: string) => ({ services: { db: { label_file: [`${t}/dev/app.conf`] } } }), "dev/app.conf"],
    [() => ({ services: { db: { security_opt: ["no-new-privileges", "seccomp=dev/app.conf"] } } }), "dev/app.conf"],
    [(t: string) => ({ configs: { c: { file: `${t}/dev/app.conf` } } }), "dev/app.conf"],
    [(t: string) => ({ secrets: { s: { file: `${t}/dev/app.conf` } } }), "dev/app.conf"],
  ] as const) {
    const held = await up(files, model);
    expect([held.error.includes(`add "/${path}" to criticalPaths ${HINT}`), held.started, held.error]).toEqual([true, false, held.error]);
    const ok = await up(files, model, [`/${path}`]);
    expect([ok.error, ok.started]).toEqual(["", true]);
  }
  const whole = await up(files, (t) => bind(t));
  expect([whole.error.includes(`add "**" to criticalPaths ${HINT}`), whole.started]).toEqual([true, false]);
  const partly = await up(files, (t) => bind(`${t}/ctx`), ["/ctx/run.sh"]);
  expect([partly.error.includes("ctx/src/.hidden"), partly.started]).toEqual([true, false]);
});

test("compose up: named volumes, images, remote build contexts and paths not in the commit need no critical path", async () => {
  const r = await up({}, (t) => ({ services: { db: { image: "x", volumes: [{ type: "volume", source: "data", target: "/d" }, { type: "bind", source: `${t}/dev/new`, target: "/n" }] }, app: { build: { context: "https://example.com/x.git", dockerfile: "Dockerfile", ssh: ["default"], cache_from: ["acme/app:cache", "type=registry,ref=acme/app", "acme/type-local:cache", "type=registry,ref=acme/type-local"], cache_to: ["type=inline"], additional_contexts: { base: "docker-image://alpine" } } } }, volumes: { data: { name: "p_data" } } }));
  expect([r.error, r.started]).toEqual(["", true]);
});

test("compose up: nothing starts when a build uses an SSH key path, a local cache or an oci-layout context", async () => {
  for (const build of [{ ssh: ["default=/home/me/.ssh/id"] }, { cache_from: ["acme/app:cache", "type=local,src=./cache"] }, { cache_to: ["mode=max,type=local,dest=./cache"] }, { additional_contexts: { base: "oci-layout://./oci" } }]) {
    const r = await up({}, () => ({ services: { app: { build } } }), ["**"]);
    expect([r.error.includes("is not allowed"), r.started]).toEqual([true, false]);
  }
});

test("compose up: a local cache is refused in every spelling of its type field", async () => {
  for (const cache of ["src=./c,type=local", "TYPE=Local,src=./c", " type = local ,src=./c", '"type=local",src=./c', '"src=a,b","type=local"', 'src=./c,type="local"', "type=registry,type=local,src=./c", "src=./c\ntype=local"])
    for (const build of [{ cache_from: [cache] }, { cache_to: [cache] }]) {
      const r = await up({}, () => ({ services: { app: { build } } }), ["**"]);
      expect([cache, r.error.includes("is not allowed"), r.started]).toEqual([cache, true, false]);
    }
});

test("compose up: nothing starts from a symlinked Compose file, or with a path that is outside the commit or reached through a symlink", async () => {
  mkdirSync(join(root, "outside"));
  const file = await up({ "dev/other.yaml": "services: {}\n", "dev/link.yaml": "-> other.yaml" }, () => ({}), ["**"], "dev/link.yaml");
  expect([file.error, file.started]).toEqual(["compose: dev/link.yaml is not a regular file in aaaaaaaaaaaa", false]);
  const files = { "dev/out": `-> ${join(root, "outside")}`, "dev/gone": "-> /no/such/dir", "dev/in": "-> real", "dev/real/a": "x" };
  for (const [model, msg] of [
    [() => bind("/var/run/docker.sock"), "/var/run/docker.sock"],
    [(t: string) => bind(`${t}/../x`), "outside the repo"],
    [(t: string) => bind(`${t}/dev/out`), "dev/out"],
    [(t: string) => bind(`${t}/dev/out/new`), "dev/out/new"],
    [(t: string) => bind(`${t}/dev/gone`), "dev/gone"],
    [(t: string) => bind(`${t}/dev/in`), "dev/in"],
    [() => ({ volumes: { v: { driver_opts: { type: "none", o: "bind,ro", device: "/etc" } } } }), "/etc"],
  ] as const) {
    const r = await up(files, model, ["**"]);
    expect([r.error.startsWith("compose: "), r.error.includes(msg), r.started]).toEqual([true, true, false]);
  }
});

test("a resume starts the recorded Compose file only while a task type still declares it, and keeps its ports", async () => {
  const dir = join(root, "acme/web");
  worktree("gh-1");
  for (const [declared, compose] of [["compose.yaml", true], ["other.yaml", false]] as const) {
    configCache.clear();
    repoFiles["config.yaml"] = TYPES.replace("dev/compose.yaml", declared);
    writeFileSync(join(dir, "gh-1.prompt.md"), "Original task\n");
    writeFileSync(join(dir, "gh-1.handoff"), "claude\n");
    writeFileSync(join(dir, "gh-1.needs"), JSON.stringify({ ports: [20001, 20002], compose: "compose.yaml" }));
    const x = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : undefined));
    await resume(config({ defaults: { sandbox: "none" } }), x.io, { key: "acme/web", id: "gh-1" }, tenderFixture(), fakeHeld);
    const script = readFileSync(join(dir, "gh-1.sh"), "utf8");
    expect([script.includes("gh-1.compose"), script.includes("TENDER_PORT_1=20002"), x.logs.some((l) => l.includes("compose.yaml: no task type declares it any more"))]).toEqual([compose, true, !compose]);
  }
});

test("a compose error keeps its last 64 KiB from a line start, so the cut cannot split a value from its name", async () => {
  const err = `${"TOKEN=FAKE_PRIVATE_VALUE\n".repeat(4000)}last line`;
  const x = fakeIo((a) => (a[0] === "docker" ? { code: 1, err } : undefined));
  const msg = await composeDown(x.io, "p").then(() => "", (e: Error) => e.message);
  expect([msg.startsWith("docker compose down: TOKEN=FAKE_PRIVATE_VALUE\n"), msg.endsWith("\nlast line"), msg.length <= 65_536 + 22]).toEqual([true, true, true]);
});

test("done: a session's services are taken down before its clone goes; a failed down keeps everything", async () => {
  worktree("gh-5");
  const dir = join(root, "acme/web");
  mkdirSync(join(dir, "gh-5.compose/tree"), { recursive: true });
  writeFileSync(join(dir, "gh-5.compose/job.json"), JSON.stringify({ project: "p5" }));
  const { tr } = fakeTracker({ done: ["gh-5"] });
  let down = 1;
  const x = fakeIo((a) => (a[0] === "docker" ? { code: down, err: "no daemon" } : undefined));
  await pass(config(), x.io, () => tr, tenderFixture());
  expect(x.cmds).toContain("docker compose -p p5 down -v");
  expect(x.cmds).not.toContain(rmTree(`${dir}/gh-5`).join(" "));
  expect(x.logs.some((l) => l.includes("acme/web/gh-5: services not taken down, so everything is kept: docker compose down: no daemon"))).toBe(true);
  down = 0;
  await pass(config(), x.io, () => tr, tenderFixture());
  expect(x.cmds).toContain(rmTree(`${dir}/gh-5`).join(" "));
  expect(existsSync(join(dir, "gh-5.compose"))).toBe(false);
});

test("check: configured nono repos cannot grant ports to an isolated type or a repo with an agy helper", () => {
  mkdirSync(join(root, ".tender"));
  const probe = (agentClis: string[], agent: AgentName, type: AgentName) => {
    const repo = web(config({ defaults: { sandbox: "nono", agentClis } }));
    writeFileSync(join(root, ".tender/config.yaml"), `agent: ${agent}\ntypes:\n  - { name: web, match: { labels: [web] }, instructions: instructions/default.md, agent: ${type}, needs: { ports: 1 } }\n`);
    const errors: string[] = [];
    const ok = check(root, () => {}, (s) => errors.push(s), { profile: repo.profile, repo }, { abi: () => 4, compose: () => true });
    return ok ? "" : errors.join("\n");
  };
  expect(probe(["agy"], "claude", "codex")).toContain("web: its agentClis helper agy");
  expect(probe([], "claude", "antigravity")).toContain("web: antigravity");
  expect(probe([], "antigravity", "codex")).toBe("");
});

test("check: needs fail on a kernel without Landlock TCP rules, without docker compose, or with a missing compose file", () => {
  mkdirSync(join(root, ".tender"));
  writeFileSync(join(root, ".tender/config.yaml"), TYPES);
  const run = (abi: number, compose: boolean) => {
    const out: string[] = [];
    return [check(root, () => {}, (s) => out.push(s), undefined, { abi: () => abi, compose: () => compose }), out.join("\n")] as const;
  };
  expect(run(4, true)).toEqual([false, `${root}/.tender: needs cannot run on this host:\n  dev/compose.yaml: no such compose file in ${root}`]);
  mkdirSync(join(root, "dev"));
  writeFileSync(join(root, "dev/compose.yaml"), "services: {}\n");
  expect(run(4, true)).toEqual([true, ""]);
  expect(run(3, false)).toEqual([false, `${root}/.tender: needs cannot run on this host:\n  Landlock ABI 3: port grants need ABI 4 or newer (Linux 6.7+)\n  \`docker compose\` is not installed, and a compose file is declared`]);
});

test.skipIf(IN_NONO || !Bun.which("tmux"))("start: the default-shell reads its startup file and then becomes the launch script, where it would fork for a plain command, and the pane is found, whatever the path", async () => {
  mkdirSync(root, { recursive: true });
  // Like fish, a bash with an EXIT trap forks for its last command.
  writeFileSync(join(root, "rc"), "unset BASH_ENV\nexport RC=read\ntrap 'exit $?' EXIT\n");
  writeFileSync(join(root, "forks"), `#!/bin/sh\nBASH_ENV=${root}/rc exec bash "$@"\n`, { mode: 0o755 });
  writeFileSync(join(root, "tmux.conf"), `set -g default-shell ${root}/forks\n`);
  const tmux = (...a: string[]) => {
    const r = Bun.spawnSync(["tmux", "-L", `tendertest-start-${process.pid}`, "-f", join(root, "tmux.conf"), ...a], { env: { ...process.env, TMUX: "" } });
    return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  try {
    expect(tmux("new-session", "-d", "-s", "tender", "sleep 60").code).toBe(0);
    for (const ws of ["ws", "w\\s", `my "ws" $HOME \\ it's 50%`]) {
      const c = { ...config({ repos: [{ name: "acme/web", sandbox: "none" }], ...BARE }), workspaceRoot: join(root, ws) };
      const script = join(root, ws, "acme/web/gh-1.sh");
      const { io } = fakeIo((a) => {
        if (a[1] !== "new-window") return noPr(a);
        writeFileSync(script, '#!/usr/bin/env bash\necho $$ $RC > "$0.pid"\nexec sleep 30\n');
        return tmux(...a.slice(1));
      });
      hostLogin(join(root, ws, "acme/web/gh-1"));
      await start(c, { name: "tender" } as any, web(c), ticket(1), fakeTracker({}).tr, io, tenderFixture(), undefined, fakeHeld);
      for (let i = 0; i < 100 && !(existsSync(`${script}.pid`) && readFileSync(`${script}.pid`, "utf8")); i++) await Bun.sleep(50);
      const [pane, pid] = tmux("list-panes", "-t", "=tender:=acme/web/gh-1", "-F", "#{pane_id} #{pane_pid}").out.trim().split(" ");
      expect(readFileSync(`${script}.pid`, "utf8")).toBe(`${pid} read\n`);
      expect(await agentPane({ ...io, run: async (a) => tmux(...a.slice(1)) }, "=tender:=acme/web/gh-1", script)).toBe(pane!);
      tmux("kill-window", "-t", "=tender:=acme/web/gh-1");
    }
  } finally {
    tmux("kill-server");
  }
});

test.skipIf(IN_NONO || !Bun.which("tmux"))("launcher: an agent that cannot start, or a launch that exits before it, leaves its pane lines and status in a private <ID>.exit; one that starts keeps the pane as its terminal, and a hang-up leaves none", async () => {
  const c = config({ repos: [{ name: "acme/web", sandbox: "none" }], ...BARE });
  const wt = join(root, "acme/web/gh-1");
  const bin = join(root, "bin");
  mkdirSync(wt, { recursive: true });
  mkdirSync(bin);
  writeFileSync(`${wt}.prompt.md`, "go");
  writeFileSync(join(root, "tmux.conf"), "set -g remain-on-exit on\n");
  let server = 0;
  const tmux = (...a: string[]) => Bun.spawnSync(["tmux", "-L", `tendertest-exit-${process.pid}-${server}`, "-f", join(root, "tmux.conf"), ...a], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMUX: "" } });
  // kill-server returns before the old server is gone, and a start on its socket would then join it and fail.
  const start = (...a: string[]) => (server++, tmux("new-session", "-d", ...a).exitCode);
  const run = async (codex: string, at = wt) => {
    rmSync(`${at}.exit`, { force: true });
    writeFileSync(join(bin, "codex"), codex, { mode: 0o755 });
    hostLogin(at);
    writeFileSync(`${at}.sh`, launcher(ses(c, "codex"), at, `${wt}.prompt.md`, "u.scope", "/tender", "", { systemd: false }), { mode: 0o755 });
    expect(start("-x", "80", "-y", "20", `${at}.sh`)).toBe(0);
    const pane = (f: string) => tmux("display", "-p", f).stdout.toString().trim();
    for (let i = 0; i < 100 && pane("#{pane_dead}") !== "1"; i++) await Bun.sleep(50);
    const status = pane("#{pane_dead_status}");
    tmux("kill-server");
    return { status, text: readFileSync(`${at}.exit`, "utf8"), mode: statSync(`${at}.exit`).mode & 0o777 };
  };
  try {
    const missing = await run(`#!/bin/sh\nprintf '%73s TOKEN=FAKE_VALUE\\n' x\nexec ${bin}/missing\n`);
    expect([missing.status, missing.mode, missing.text.startsWith("\n"), missing.text.includes(" TOKEN=FAKE_VALUE\n"), missing.text.endsWith("\nexit status 127\n")]).toEqual(["127", 0o600, true, true, true]);
    const note = exitLines(missing.text);
    expect([note.startsWith(`${" ".repeat(72)}x TOKEN=[redacted]\n`), note.includes(`${bin}/missing`), note.endsWith("\nexit status 127")]).toEqual([true, true, true]);
    const cleared = await run(`#!/bin/sh\nprintf '%73s TOKEN=FAKE_PRIVATE_VALUE\\n' x\nfor i in $(seq 18); do echo x; done\nprintf '\\033[3J'\nexit 7\n`);
    expect([cleared.status, cleared.text.startsWith("FAKE_PRIVATE_VALUE\n"), exitLines(cleared.text)]).toEqual(["7", true, `${"x\n".repeat(18)}exit status 7`]);
    writeFileSync(join(root, "tmux.conf"), "set -g remain-on-exit on\nset -g history-limit 0\n");
    const unkept = await run(`#!/bin/sh\necho "startup: failed to open binary" >&2\nexit 7\n`);
    writeFileSync(join(root, "tmux.conf"), "set -g remain-on-exit on\n");
    expect(exitLines(unkept.text)).toBe("startup: failed to open binary\nexit status 7");
    const early = await run("", join(root, "acme/web/gh-2"));
    expect([early.status, early.text.endsWith("\nexit status 1\n"), early.text.includes(join(root, "acme/web/gh-2"))]).toEqual(["1", true, true]);
    const live = await run(`#!/bin/sh\n[ -t 0 ] && [ -t 1 ] && [ -t 2 ] && echo tty > ${wt}.tty\n`);
    expect([live.status, live.text.endsWith("exit status 0\n"), readFileSync(`${wt}.tty`, "utf8")]).toEqual(["0", true, "tty\n"]);
    const hangUp = async (shellEnv?: string, systemd = false, prompt = `${wt}.prompt.md`) => {
      rmSync(`${wt}.exit`, { force: true });
      rmSync(`${wt}.up`, { force: true });
      writeFileSync(`${wt}.sh`, launcher(ses(c, "codex"), wt, prompt, "u.scope", "/tender", "", { systemd, auth: { shellEnv } }), { mode: 0o755 });
      expect(start(`${wt}.sh`)).toBe(0);
      for (let i = 0; i < 100 && !existsSync(`${wt}.up`); i++) await Bun.sleep(50);
      tmux("kill-server");
      await Bun.sleep(300);
      return [existsSync(`${wt}.up`), existsSync(`${wt}.exit`)];
    };
    writeFileSync(join(bin, "codex"), `#!/bin/sh\ntouch ${wt}.up\nexec sleep 30\n`);
    expect(await hangUp()).toEqual([true, false]);
    expect(await hangUp(`touch ${wt}.up; sleep 30\n`)).toEqual([true, false]);
    // A prompt with no writer holds the `exec` line's `$(cat …)`, just after the systemd flag probe.
    expect(Bun.spawnSync(["mkfifo", join(root, "held.md")]).exitCode).toBe(0);
    writeFileSync(join(bin, "systemd-run"), `#!/bin/sh\ntouch ${wt}.up\necho "  --expand-environment=BOOL"\n`, { mode: 0o755 });
    expect(await hangUp(undefined, true, join(root, "held.md"))).toEqual([true, false]);
  } finally {
    tmux("kill-server");
  }
});
