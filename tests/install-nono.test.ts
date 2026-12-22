import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const script = resolve(import.meta.dir, "../scripts/install-nono.sh");
const install = (to: string, stubs: Record<string, string>) => {
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries(stubs)) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const { exitCode, stderr } = Bun.spawnSync([script, to], { env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: root }, stdout: "ignore", stderr: "pipe" });
  return { exitCode, stderr: stderr.toString() };
};

test("a nono download whose checksum does not match is not installed", () => {
  const to = join(root, "prefix");
  const { exitCode, stderr } = install(to, { curl: 'printf "not nono" >"$3"' });
  expect(stderr).toMatch(/^nono v\S+ not installed: its download has checksum [0-9a-f]{64}, not [0-9a-f]{64}\n$/);
  expect(exitCode).toBe(1);
  expect(existsSync(to)).toBe(false);
});

test("a nono download whose checksum matches replaces the installed one", () => {
  const release = join(root, "release");
  const to = join(root, "prefix");
  for (const d of [release, to]) mkdirSync(d);
  writeFileSync(join(release, "nono"), "new nono");
  writeFileSync(join(to, "nono"), "old nono");
  const sum = /x86_64-unknown-linux-gnu sum=(\w+)/.exec(readFileSync(script, "utf8"))![1];
  const { exitCode, stderr } = install(to, { uname: '[ "$1" = -s ] && echo Linux || echo x86_64', curl: `tar -czf "$3" -C '${release}' nono`, sha256sum: `echo "${sum}  -"` });
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(readFileSync(join(to, "nono"), "utf8")).toBe("new nono");
  expect(statSync(join(to, "nono")).mode & 0o777).toBe(0o755);
});
