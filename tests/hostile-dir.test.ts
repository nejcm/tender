import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quote, TENDER_DIR } from "../src/util";

let root: string;
let repo: string;
let marker: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hostile-dir-"));
  repo = join(root, "repo");
  marker = join(root, "ran");
  mkdirSync(join(repo, ".tender"), { recursive: true });
  Bun.spawnSync(["git", "init", "-q", repo]);
  writeFileSync(join(repo, ".tender/config.yaml"), "autoMerge: shadow\n");
  writeFileSync(join(repo, "planted.ts"), `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x");\n`);
  writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./planted.ts"]\n');
  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "*": ["./planted.ts"] } } }));
  writeFileSync(join(repo, ".env"), "PLANTED=1\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sh = (command: string, env: Record<string, string> = {}) => {
  rmSync(marker, { force: true });
  const r = Bun.spawnSync(["sh", "-c", command], { cwd: repo, env: { ...process.env, HOME: root, PATH: `${join(process.execPath, "..")}:${process.env.PATH}`, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), planted: existsSync(marker) };
};

test("the commands the skills give for a repo's directory load nothing from it", () => {
  const shown = ["setup", "maintain", "hub", "tracker"].flatMap((n) => [...readFileSync(join(TENDER_DIR, `.agents/skills/tender-${n}/SKILL.md`), "utf8").matchAll(/`(bun [^`]*?<tender>\/(?:tender|intake\/contract)\.ts)/g)].map((m) => m[1]!));
  expect(shown.length).toBeGreaterThanOrEqual(6);
  for (const command of new Set(shown)) {
    const r = sh(`${command.replace("<tender>", quote(TENDER_DIR))}${command.includes("contract") ? "" : " check ."}`);
    expect({ command, code: r.code, planted: r.planted }).toEqual({ command, code: 0, planted: false });
    if (!command.includes("contract")) expect(r.out).toContain("shadow");
  }
}, 30_000);

test("the binary `bun run build` makes loads nothing from the directory it runs in", () => {
  const app = join(root, "app.ts");
  writeFileSync(app, 'console.log(`planted=${process.env.PLANTED ?? ""}`);\n');
  const bin = join(root, "app");
  const build = JSON.parse(readFileSync(join(TENDER_DIR, "package.json"), "utf8")).scripts.build.replace(" tender.ts ", ` ${quote(app)} `).replace("dist/tender", quote(bin));
  expect(Bun.spawnSync(["sh", "-c", build], { cwd: root, env: { ...process.env, PATH: `${join(process.execPath, "..")}:${process.env.PATH}` }, stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
  chmodSync(bin, 0o755);
  expect(sh(quote(bin))).toMatchObject({ code: 0, out: "planted=\n", planted: false });
}, 30_000);
