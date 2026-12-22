import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { root, useTempRoot } from "./helpers";

useTempRoot();

function fakeClone() {
  const [clone, home, bin] = ["clone", "home", "bin"].map((d) => join(root, d)) as [string, string, string];
  for (const d of [clone, home, bin]) mkdirSync(d);
  cpSync(resolve(import.meta.dir, "../scripts"), join(clone, "scripts"), { recursive: true });
  for (const c of ["bun", "git", "gh", "tmux", "pgrep", "timeout", "gtimeout", "flock", "systemd-run", "systemctl"]) writeFileSync(join(bin, c), "#!/bin/sh\n", { mode: 0o755 });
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
