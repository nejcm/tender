import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseConfig } from "../src/config/config";
import { root, useTempRoot } from "./helpers";

useTempRoot();

function fakeClone() {
  const [clone, home, bin] = ["clone", "home", "bin"].map((d) => join(root, d)) as [string, string, string];
  for (const d of [clone, home, bin]) mkdirSync(d);
  cpSync(resolve(import.meta.dir, "../scripts"), join(clone, "scripts"), { recursive: true });
  for (const c of ["bun", "git", "gh", "tmux", "pgrep", "timeout", "gtimeout", "systemd-run", "systemctl"]) writeFileSync(join(bin, c), "#!/bin/sh\n", { mode: 0o755 });
  const setup = (...args: string[]) => Bun.spawnSync([join(clone, "scripts/setup.sh"), ...args], { env: { HOME: home, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
  return { clone, home, bin, setup };
}

test("setup.sh in a clone without node_modules says to run bun install and writes nothing", () => {
  const { clone, home, setup } = fakeClone();
  const run = setup("acme/web");
  expect([run.exitCode, run.stdout.toString(), run.stderr.toString()]).toEqual([1, "MISSING: node_modules (run: bun install)\n", ""]);
  expect([readdirSync(clone), readdirSync(home)]).toEqual([["scripts"], []]);
});

function labelRun(args: string[], failing: string, message: string) {
  const { clone, bin, setup } = fakeClone();
  const log = join(root, "labels.log");
  mkdirSync(join(clone, "node_modules/@nejcm/oncue"), { recursive: true });
  cpSync(resolve(import.meta.dir, "../.env.example"), join(clone, ".env.example"));
  writeFileSync(join(clone, "tender.json"), "{}");
  writeFileSync(join(bin, "gh"), `#!/bin/sh
[ "$1" = label ] || exit 0
echo "$*" >> '${log}'
[ "$3" != '${failing}' ] || { echo '${message}' >&2; exit 1; }
`, { mode: 0o755 });
  const run = setup(...args);
  return { exitCode: run.exitCode, stderr: run.stderr.toString(), labels: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
}

const FORCED = ["agent", "in-progress", "in-review", "ready-to-merge", "needs-human", "tender"].map((l) => `label create ${l} --repo acme/web --force`);
const TYPES = ["type:planned", "type:bug", "type:docs"].map((l) => `label create ${l} --repo acme/web`);
const EXISTS = 'label with name "type:bug" already exists; use `--force` to update its color and description';

test("setup.sh --github creates the type labels without --force and keeps one that exists", () => {
  expect(labelRun(["--github", "acme/web"], "type:bug", EXISTS)).toEqual({ exitCode: 0, stderr: "", labels: [...FORCED, ...TYPES] });
});

test.each([["type:bug", [...FORCED, ...TYPES.slice(0, 2)]], ["in-review", FORCED.slice(0, 3)]])("setup.sh --github stops when creating %s fails for another reason", (label, labels) => {
  expect(labelRun(["--github", "acme/web"], label, "HTTP 403: Forbidden")).toEqual({ exitCode: 1, stderr: "HTTP 403: Forbidden\n", labels });
});

test("setup.sh without --github creates no labels", () => {
  expect(labelRun(["acme/web"], "", "")).toEqual({ exitCode: 0, stderr: "", labels: [] });
});

test("setup.sh --help exits 0; a bad flag or a repo that is not owner/repo goes to stderr, before anything is written", () => {
  const { clone, home, setup } = fakeClone();
  const help = setup("--help");
  expect([help.exitCode, help.stdout.toString(), help.stderr.toString()]).toEqual([0, expect.stringContaining("[--jira]"), ""]);
  for (const [arg, said] of [["--bogus", "usage: "], ["https://github.com/acme/web", "not an owner/repo: https://github.com/acme/web\nusage: "], ["acme/web.git", "not an owner/repo: "], ["web", "not an owner/repo: "], ["acme/.", "not an owner/repo: "], ["acme/web.GIT", "not an owner/repo: "]] as const) {
    const run = setup(arg);
    expect([run.exitCode, run.stdout.toString(), run.stderr.toString()]).toEqual([1, "", expect.stringContaining(said)]);
  }
  expect([readdirSync(clone), readdirSync(home)]).toEqual([["scripts"], []]);
});

test("setup.sh without a hostname command still reaches its checks", () => {
  const { bin, setup } = fakeClone();
  writeFileSync(join(bin, "hostname"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
  expect(setup("acme/web").stdout.toString()).toBe("MISSING: node_modules (run: bun install)\n");
});

test("setup.sh says that a symlink leads nowhere", () => {
  const { clone, home, setup } = fakeClone();
  mkdirSync(join(clone, "node_modules/@nejcm/oncue"), { recursive: true });
  cpSync(resolve(import.meta.dir, "../.env.example"), join(clone, ".env.example"));
  writeFileSync(join(clone, "tender.json"), "{}");
  mkdirSync(join(home, ".claude-tender"));
  symlinkSync("/nope/skills", join(home, ".claude-tender/skills"));
  const out = setup().stdout.toString();
  expect(out).toContain(`WARN: ${home}/.claude-tender/skills links to /nope/skills, which does not exist`);
  expect(out).not.toContain(`ok   ${home}/.claude-tender/skills`);
});

test("setup.sh --jira writes the example Jira source, and a config that loads", () => {
  const { clone, bin, setup } = fakeClone();
  mkdirSync(join(clone, "node_modules/@nejcm/oncue"), { recursive: true });
  for (const f of [".env.example", "tender.example.json"]) cpSync(resolve(import.meta.dir, "..", f), join(clone, f));
  // Only the script that writes tender.json runs for real.
  writeFileSync(join(bin, "bun"), `#!/bin/sh\ncase "$2" in *tender.example.json*) exec '${process.execPath}' "$@" ;; esac\n`, { mode: 0o755 });
  const run = setup("--jira", "acme/web");
  expect(run.stdout.toString()).toContain("Jira sources: set site and project");
  const raw = JSON.parse(readFileSync(join(clone, "tender.json"), "utf8"));
  expect(parseConfig(raw, clone).sources.map((s) => s.tracker)).toEqual(["jira"]);
});

test("setup.sh names a repo that an existing tender.json does not list, and changes nothing in it", () => {
  const { clone, setup } = fakeClone();
  mkdirSync(join(clone, "node_modules/@nejcm/oncue"), { recursive: true });
  cpSync(resolve(import.meta.dir, "../.env.example"), join(clone, ".env.example"));
  const have = '{"repos": ["acme/wbe"]}';
  writeFileSync(join(clone, "tender.json"), have);
  const out = setup("acme/web", "acme/wbe").stdout.toString();
  expect(out.split("\n").filter((l) => l.startsWith("TODO"))).toEqual(['TODO: tender.json exists, so it was not changed: add "acme/web" to its repos']);
  expect(out).toContain("Fix the lines above, then run setup again.");
  expect(out).not.toContain("Setup done.");
  expect(readFileSync(join(clone, "tender.json"), "utf8")).toBe(have);
});

test("setup.sh says that ~/.local/bin is not on PATH when nono is there, and is done once it is", () => {
  const { clone, home, bin } = fakeClone();
  mkdirSync(join(clone, "node_modules/@nejcm/oncue"), { recursive: true });
  cpSync(resolve(import.meta.dir, "../.env.example"), join(clone, ".env.example"));
  writeFileSync(join(clone, "tender.json"), "{}");
  writeFileSync(join(bin, "bun"), '#!/bin/sh\ncase "$2" in *r.sandbox*) echo nono ;; esac\n', { mode: 0o755 });
  const local = join(home, ".local/bin");
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, "nono"), "#!/bin/sh\n", { mode: 0o755 });
  const said = (path: string) => Bun.spawnSync([join(clone, "scripts/setup.sh")], { env: { HOME: home, PATH: path }, stdout: "pipe" }).stdout.toString();
  const out = said(`${bin}:/usr/bin:/bin`);
  expect(out).toContain("TODO: put ~/.local/bin on your PATH");
  expect(out).not.toContain("Setup done.");
  for (const dir of [local, `${local}/`]) expect(said(`${bin}:/usr/bin:/bin:${dir}`)).toContain("Setup done.");
});

test("run.sh answers --help and refuses an unknown job before its preflight", () => {
  const { clone, bin } = fakeClone();
  const run = (arg: string) => {
    const r = Bun.spawnSync([join(clone, "scripts/run.sh"), arg], { env: { HOME: root, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    return [r.exitCode, r.stdout.toString(), r.stderr.toString()];
  };
  const usage = expect.stringMatching(/^usage: .*run\.sh \[run\|service\|intake-service\|prs-service\]\n$/);
  expect(run("--help")).toEqual([0, usage, ""]);
  expect(run("bogus")).toEqual([1, "", usage]);
});
