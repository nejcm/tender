import { expect, test } from "bun:test";
import { cpSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { root, useTempRoot } from "./helpers";

useTempRoot();

test("setup.sh in a clone without node_modules says to run bun install and writes nothing", () => {
  const [clone, home, bin] = ["clone", "home", "bin"].map((d) => join(root, d)) as [string, string, string];
  for (const d of [clone, home, bin]) mkdirSync(d);
  cpSync(resolve(import.meta.dir, "../scripts"), join(clone, "scripts"), { recursive: true });
  for (const c of ["bun", "git", "gh", "tmux", "pgrep", "timeout", "gtimeout", "flock", "systemd-run", "systemctl"]) writeFileSync(join(bin, c), "#!/bin/sh\n", { mode: 0o755 });
  const run = Bun.spawnSync([join(clone, "scripts/setup.sh"), "acme/web"], { env: { HOME: home, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
  expect([run.exitCode, run.stdout.toString(), run.stderr.toString()]).toEqual([1, "MISSING: node_modules (run: bun install)\n", ""]);
  expect([readdirSync(clone), readdirSync(home)]).toEqual([["scripts"], []]);
});
