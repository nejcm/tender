import { expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { shellLine } from "../src/handoff/launch";
import { toolNamed, toolNames } from "../src/handoff/registry";
import { checkArgv, findBin, type HandoffContext } from "../src/handoff/tool";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const SID = "0b5c2f0e-1d2a-4c3b-8e4f-5a6b7c8d9e0f";
const ctx = (over: Partial<HandoffContext> = {}): HandoffContext => ({ clone: root, repo: "acme/web", id: "gh-1", branch: "agent/gh-1", agent: "claude", prompt: "p", editor: undefined, bin: (n) => findBin(n, root, process.env.PATH), ...over });
const argv = (name: string, over: Partial<HandoffContext> = {}) => toolNamed(name)!.argv(ctx(over));
const check = (name: string, over: Partial<HandoffContext> = {}) => toolNamed(name)!.check?.(ctx(over));

test("the built-in tools are the agents, t3 and editor, in that order", () => {
  expect(toolNames()).toEqual(["claude", "codex", "t3", "editor"]);
});

test("argv per tool: a resume of the tool's own session, else a fresh session told the prompt; t3 runs nothing; editor from $VISUAL or $EDITOR", () => {
  expect(argv("claude", { session: SID })).toEqual(["claude", "--resume", SID]);
  expect(argv("claude")).toEqual(["claude", "p"]);
  expect(argv("codex", { session: SID })).toEqual(["codex", "resume", SID]);
  expect(argv("codex")).toEqual(["codex", "p"]);
  expect(argv("t3", { session: SID, editor: "vim" })).toEqual([]);
  expect(argv("editor", { editor: "code -w" })).toEqual(["sh", "-c", 'code -w "$@"', "sh", "."]);
  for (const e of [undefined, "", "  "]) expect(() => check("editor", { editor: e })).toThrow("set $VISUAL or $EDITOR");
  expect(toolNames().filter((n) => toolNamed(n)!.check)).toEqual(["editor"]);
});

test("editor: a quoted path with spaces and its flags run as the shell reads $EDITOR, opened on the clone", () => {
  const bin = join(root, "My Editor");
  mkdirSync(bin);
  writeFileSync(join(bin, "ed"), '#!/bin/sh\nprintf "%s|" "$@"\n', { mode: 0o755 });
  const r = Bun.spawnSync(argv("editor", { prompt: "", editor: `'${bin}/ed' -w` }), { cwd: root });
  expect(r.stdout.toString()).toBe("-w|.|");
});

test("the printed line survives a POSIX shell: quotes, spaces, $() and newlines stay literal", () => {
  const dir = join(root, "it's a $(dir)");
  mkdirSync(dir);
  const args = ["a b", "it's", "$(touch pwned)", "`x`", "x\ny", "--resume", "", "plain-1.2/x"];
  const line = shellLine(dir, ["printf", "%s|", ...args]);
  expect(line.startsWith(`cd '${root}/it'\\''s a $(dir)' && printf '%s|' 'a b'`)).toBe(true);
  const r = Bun.spawnSync(["sh", "-c", line], { cwd: root });
  expect(r.stdout.toString()).toBe(args.map((a) => `${a}|`).join(""));
  expect(existsSync(join(dir, "pwned"))).toBe(false);
});

test("checkArgv takes [] and plain words, and refuses an empty first word, a non-string or NUL in any word, naming the tool", () => {
  expect(checkArgv("x", [])).toEqual([]);
  expect(checkArgv("x", ["a", ""])).toEqual(["a", ""]);
  for (const bad of [undefined, "a", [""], ["a", 1], ["a", "b\0c"], ["\0"]]) expect(() => checkArgv("x", bad)).toThrow(/^x: /);
});

test("bin finds an executable by absolute path, skipping relative PATH entries and the clone", () => {
  const clone = join(root, "clone");
  const host = join(root, "host");
  symlinkSync(join(clone, "bin"), join(root, "via"));
  for (const d of [join(clone, "bin"), host]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "tool"), "#!/bin/sh\n", { mode: 0o755 });
  }
  expect(findBin("tool", clone, [join(clone, "bin"), "bin", host].join(":"))).toBe(join(host, "tool"));
  for (const path of [[join(clone, "bin"), "."], [relative(process.cwd(), host)], [join(root, "via")]]) expect(() => findBin("tool", clone, path.join(":"))).toThrow("tool is not on PATH");
  expect(() => findBin(`./${relative(process.cwd(), host)}/tool`, clone, host)).toThrow("not a command name");
});
