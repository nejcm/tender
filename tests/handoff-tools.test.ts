import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { shellLine } from "../src/handoff/launch";
import { toolNamed, toolNames } from "../src/handoff/registry";
import { checkArgv, findBin, type HandoffContext } from "../src/handoff/tool";
import { handoff, ticketClone } from "../src/session/handoff";
import { config, fakeIo, fakePark, root, useTempRoot, worktree } from "./helpers";

useTempRoot();

const SID = "0b5c2f0e-1d2a-4c3b-8e4f-5a6b7c8d9e0f";
const ctx = (over: Partial<HandoffContext> = {}): HandoffContext => ({ clone: root, repo: "acme/web", id: "gh-1", branch: "agent/gh-1", agent: "claude", prompt: "p", editor: undefined, bin: (n) => findBin(n, root, process.env.PATH), ...over });
const argv = (name: string, over: Partial<HandoffContext> = {}) => toolNamed(name)!.argv(ctx(over));
const check = (name: string, over: Partial<HandoffContext> = {}) => toolNamed(name)!.check?.(ctx(over));

test("the built-in tools are the agents, t3, the CLI agents, the IDEs and editor, in that order", () => {
  expect(toolNames()).toEqual(["claude", "codex", "antigravity", "t3", "opencode", "cursor-agent", "vscode", "zed", "editor"]);
});

test("argv per tool: a resume of the tool's own session, else a fresh session told the prompt; t3 a script given its binary, title and prompt; editor from $VISUAL or $EDITOR", () => {
  const bin = (n: string) => `/b/${n}`;
  expect(argv("claude", { session: SID, bin })).toEqual(["/b/claude", "--resume", SID]);
  expect(argv("claude", { bin })).toEqual(["/b/claude", "p"]);
  expect(argv("codex", { session: SID, bin })).toEqual(["/b/codex", "resume", SID]);
  expect(argv("codex", { bin })).toEqual(["/b/codex", "p"]);
  expect(argv("antigravity", { bin })[0]).toBe("/b/agy");
  expect(() => check("antigravity", { bin: (n) => { throw new Error(`${n} is not on PATH`); } })).toThrow("agy is not on PATH");
  expect(argv("t3", { session: SID, editor: "vim", bin })).toEqual(["/b/sh", "-c", expect.any(String), "sh", "/b/t3", "acme/web/gh-1", "p"]);
  expect(argv("editor", { editor: "code -w", bin })).toEqual(["/b/sh", "-c", 'code -w "$@"', "sh", "."]);
  for (const e of [undefined, "", "  "]) expect(() => check("editor", { editor: e, bin: () => { throw new Error("sh is not on PATH"); } })).toThrow("set $VISUAL or $EDITOR");
  expect(toolNames().filter((n) => !toolNamed(n)!.check)).toEqual([]);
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

test("checkArgv takes plain words, and refuses an empty command, an empty first word, a non-string or NUL in any word, naming the tool", () => {
  expect(checkArgv("x", ["a", ""])).toEqual(["a", ""]);
  for (const bad of [undefined, "a", [], [""], ["a", 1], ["a", "b\0c"], ["\0"]]) expect(() => checkArgv("x", bad)).toThrow(/^x: /);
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

const hostBins = (...names: string[]) => {
  const [clone, host] = [join(root, "clone"), join(root, "host")];
  for (const d of [clone, host]) mkdirSync(d, { recursive: true });
  for (const n of names) writeFileSync(join(host, n), "#!/bin/sh\n", { mode: 0o755 });
  return { clone, host, bin: (n: string) => findBin(n, clone, host) };
};

test("opencode, cursor-agent, vscode and zed run their binary's absolute path on the clone, zed falling back to zed", () => {
  const { host, bin } = hostBins("opencode", "cursor-agent", "code", "zeditor");
  expect(argv("opencode", { bin })).toEqual([join(host, "opencode"), "--prompt", "p", "."]);
  expect(argv("cursor-agent", { bin })).toEqual([join(host, "cursor-agent"), "--workspace", ".", "p"]);
  expect(argv("vscode", { bin })).toEqual([join(host, "code"), "."]);
  expect(argv("zed", { bin })).toEqual([join(host, "zeditor"), "."]);
  rmSync(join(host, "zeditor"));
  writeFileSync(join(host, "zed"), "#!/bin/sh\n", { mode: 0o755 });
  expect(argv("zed", { bin })).toEqual([join(host, "zed"), "."]);
});

test("the agents, opencode, cursor-agent, vscode, zed and editor refuse in check, naming the binaries tried, when none is on PATH or only a relative or in-clone one is", () => {
  const { clone, host, bin } = hostBins();
  const tried = { claude: "claude", codex: "codex", opencode: "opencode", "cursor-agent": "cursor-agent", vscode: "code", zed: "zeditor or zed", editor: "sh" };
  for (const [tool, said] of Object.entries(tried)) expect(() => check(tool, { bin, editor: "vi" })).toThrow(`${said} is not on PATH`);
  const outside = join(root, "outside");
  for (const d of [join(clone, "bin"), outside]) {
    mkdirSync(d);
    for (const n of ["claude", "codex", "opencode", "cursor-agent", "code", "zeditor", "zed", "sh"]) writeFileSync(join(d, n), "#!/bin/sh\n", { mode: 0o755 });
  }
  const planted = (n: string) => findBin(n, clone, [join(clone, "bin"), relative(process.cwd(), outside), host].join(":"));
  for (const [tool, said] of Object.entries(tried)) expect(() => check(tool, { bin: planted, editor: "vi" })).toThrow(`${said} is not on PATH`);
});

// Records each call's words (unit separator) per call (record separator) next to itself; T3_ADD (set, even empty), T3_START and T3_APP make a subcommand fail.
const FAKE_T3 = `#!/bin/sh
{ for a; do printf '%s\\037' "$a"; done; printf '\\036'; } >> "$0.log"
case $1 in
project) [ -z "\${T3_ADD+set}" ] || { printf '%s\\n' "$T3_ADD" >&2; exit 1; } ;;
thread) exit "\${T3_START:-0}" ;;
app) exit "\${T3_APP:-0}" ;;
esac
`;

const t3 = (fail: { T3_ADD?: string; T3_START?: string; T3_APP?: string } = {}, prompt = "p", printed = false) => {
  const clone = join(root, "clone");
  const bin = join(root, "host");
  mkdirSync(clone, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "t3"), FAKE_T3, { mode: 0o755 });
  const log = join(bin, "t3.log");
  rmSync(log, { force: true });
  const words = argv("t3", { clone, prompt, bin: (n) => findBin(n, clone, `${bin}:${process.env.PATH}`) });
  const r = Bun.spawnSync(printed ? ["sh", "-c", shellLine(clone, words)] : words, { cwd: printed ? root : clone, env: { ...process.env, ...fail } });
  const calls = existsSync(log) ? readFileSync(log, "utf8").split("\x1e").slice(0, -1).map((c) => c.split("\x1f").slice(0, -1)) : [];
  return { code: r.exitCode, err: r.stderr.toString(), calls, clone };
};

test("t3 adds the clone as a project, starts a thread titled <repo>/<id> with the prompt, and raises the app", () => {
  expect(t3()).toEqual({ code: 0, err: "", calls: [["project", "add", "."], ["thread", "start", "--title", "acme/web/gh-1", ".", "p"], ["app", "."]], clone: join(root, "clone") });
});

test("t3 goes on when the clone is already a project, and aborts before the thread on any other project add error", () => {
  const already = t3({ T3_ADD: "An active project already exists for this path" });
  expect([already.code, already.calls.map((c) => c[0])]).toEqual([0, ["project", "thread", "app"]]);
  for (const [said, err] of [["-n \\c store is locked", "-n \\c store is locked\n"], ["-n", "-n\n"], ["", "t3 project add . failed\n"]]) {
    const other = t3({ T3_ADD: said });
    expect([other.code, other.err, other.calls.map((c) => c[0])]).toEqual([1, err, ["project"]]);
  }
});

test("t3 returns thread start's exit code and does not raise the app when the thread did not start", () => {
  const r = t3({ T3_START: "4" });
  expect([r.code, r.calls.map((c) => c[0])]).toEqual([4, ["project", "thread"]]);
});

test("t3 exits 0 when only raising the app fails, telling the person to open T3 Code by hand", () => {
  expect(t3({ T3_APP: "1" })).toMatchObject({ code: 0, err: "the thread started; open T3 Code by hand\n" });
});

test("t3's printed line passes a prompt with quotes, $(), backticks and newlines as one literal word", () => {
  const prompt = `it's "a" $(touch pwned) \`touch pwned\`\nline 2; exit 9`;
  const r = t3({}, prompt, true);
  expect(r.code).toBe(0);
  expect(r.calls[1]).toEqual(["thread", "start", "--title", "acme/web/gh-1", ".", prompt]);
  expect([existsSync(join(r.clone, "pwned")), existsSync(join(root, "pwned"))]).toEqual([false, false]);
});

test("t3's check refuses a PATH with t3 but no sh", () => {
  const [clone, bin] = [join(root, "clone"), join(root, "host")];
  for (const d of [clone, bin]) mkdirSync(d);
  writeFileSync(join(bin, "t3"), FAKE_T3, { mode: 0o755 });
  expect(() => check("t3", { bin: (n) => findBin(n, clone, bin) })).toThrow("sh is not on PATH");
});

test("a missing t3 refuses the hand-off in check, before the park, the marker or any tmux command", async () => {
  worktree("gh-1");
  const { io, cmds } = fakeIo();
  const parked: string[] = [];
  const empty = join(root, "empty");
  mkdirSync(empty);
  await expect(handoff(config(), io, "gh-1", toolNamed("t3"), { claude: join(root, "me/.claude"), codex: join(root, "me/.codex"), antigravity: join(root, "me/.gemini") }, undefined, fakePark(parked), empty)).rejects.toThrow("t3 is not on PATH");
  expect([parked, cmds, existsSync(join(root, "acme/web/gh-1.handoff"))]).toEqual([[], [], false]);
});

test("a hub task's repo read from disk is used only when it is a valid owner/name", () => {
  for (const bad of ["a b/web", "$(touch x)/web", "acme/web.git"]) mkdirSync(join(root, bad, "T-1"), { recursive: true });
  expect(() => ticketClone(config(), "T-1")).toThrow("T-1 has no worktree");
  mkdirSync(join(root, "acme/web/T-1"), { recursive: true });
  expect(ticketClone(config(), "T-1").key).toBe("acme/web");
});
