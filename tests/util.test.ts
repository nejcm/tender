import { expect, test } from "bun:test";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { minorOf } from "../src/protocol";
import { sanitized } from "../src/review/findings";
import { prText } from "../src/session/publish";
import { answerFrame, historyFrame } from "../src/session/question";
import { clean, defang, diskFull, dur, fdPath, GIT, json, localGit, printable, read, readRun, removeRun, retryAfter, stamped, tenderVersion, truncate, writeRun, parseJson, yaml } from "../src/util";
import { fakeIo, root, useTempRoot } from "./helpers";

useTempRoot();

test("writeRun / removeRun: write, overwrite and remove a file in .tender/run", () => {
  mkdirSync(join(root, ".tender/run"), { recursive: true });
  writeRun(root, "answer.md", "long first answer");
  writeRun(root, "answer.md", "short");
  expect(readRun(root, "answer.md", 100)).toBe("short");
  removeRun(root, "answer.md");
  expect(existsSync(join(root, ".tender/run", "answer.md"))).toBe(false);
  removeRun(root, "answer.md");
  removeRun(join(root, "no-tender"), "answer.md");
  symlinkSync(join(root, "elsewhere"), join(root, ".tender/run", ".answer.md.tmp"));
  writeRun(root, "answer.md", "again");
  expect(readRun(root, "answer.md", 100)).toBe("again");
  expect(existsSync(join(root, "elsewhere"))).toBe(false);
});

test("diskFull: next to nothing free for this user; a filesystem with no sizes or no answer is not full", () => {
  const free = (bavail: number, blocks = 1 << 20) => diskFull(root, () => ({ blocks, bavail, bsize: 4096 }));
  expect([free(0), free(4095), free(4096), free(0, 0)]).toEqual([true, true, false, false]);
  expect(diskFull(join(root, "gone"))).toBe(false);
});

test("fdPath names an open file through /proc, on macOS by its device and inode", () => {
  const fd = openSync(root, "r");
  const { dev, ino } = statSync(root);
  expect([fdPath(fd, "linux"), fdPath(fd, "darwin")]).toEqual([`/proc/self/fd/${fd}`, `/.vol/${dev}/${ino}`]);
  closeSync(fd);
});

test("writeRun / removeRun refuse a symlinked .tender, .tender/run or target; a hard-linked target is replaced, not written through", () => {
  const out = join(root, "outside");
  mkdirSync(out);
  writeFileSync(join(out, "answer.md"), "keep");
  mkdirSync(join(root, "a", ".tender"), { recursive: true });
  symlinkSync(out, join(root, "a", ".tender/run"));
  expect(() => writeRun(join(root, "a"), "answer.md", "x")).toThrow();
  expect(() => removeRun(join(root, "a"), "answer.md")).toThrow();
  mkdirSync(join(root, "p/run"), { recursive: true });
  writeFileSync(join(root, "p/run/answer.md"), "keep");
  mkdirSync(join(root, "d"));
  symlinkSync(join(root, "p"), join(root, "d", ".tender"));
  expect(() => writeRun(join(root, "d"), "answer.md", "x")).toThrow();
  expect(() => removeRun(join(root, "d"), "answer.md")).toThrow();
  expect(() => readRun(join(root, "d"), "answer.md", 100)).toThrow();
  expect(readFileSync(join(root, "p/run/answer.md"), "utf8")).toBe("keep");
  mkdirSync(join(root, "b", ".tender/run"), { recursive: true });
  symlinkSync(join(out, "answer.md"), join(root, "b", ".tender/run", "answer.md"));
  expect(() => writeRun(join(root, "b"), "answer.md", "x")).toThrow();
  expect(() => removeRun(join(root, "b"), "answer.md")).toThrow();
  mkdirSync(join(root, "c", ".tender/run"), { recursive: true });
  linkSync(join(out, "answer.md"), join(root, "c", ".tender/run", "answer.md"));
  writeRun(join(root, "c"), "answer.md", "x");
  expect(readFileSync(join(root, "c", ".tender/run", "answer.md"), "utf8")).toBe("x");
  expect(readFileSync(join(out, "answer.md"), "utf8")).toBe("keep");
  expect(existsSync(join(root, "b", ".tender/run", "answer.md"))).toBe(true);
});

test("defang breaks a marker whose hyphen is Markdown-escaped", () => {
  expect(defang("tender\\-intake: errs:a\ntender\\-guardrail: x")).toBe("tender_intake: errs:a\ntender_guardrail: x");
});

test("defang breaks each of tender's marker prefixes in any case, and nothing else", () => {
  expect(defang("tender-hub: T-1 k\nTENDER-Intake-fixes: A-1\ntender-guardrail: x\ntender-phase: p")).toBe("tender_hub: T-1 k\ntender_Intake-fixes: A-1\ntender_guardrail: x\ntender-phase: p");
});

test("retryAfter reads seconds or an HTTP date, counted from the server's Date when it sends one, and falls back to x-ratelimit-reset", () => {
  const now = Date.parse("Sun, 06 Nov 1994 08:49:07 GMT");
  const ms = (h: Record<string, string>) => retryAfter(new Response(null, { headers: h }), now);
  expect(["7", " 7 ", "0", "Sun, 06 Nov 1994 08:49:37 GMT", "Sunday, 06-Nov-94 08:49:37 GMT", "Sun, 06 Nov 1994 08:00:00 GMT"].map((v) => ms({ "retry-after": v }))).toEqual([7000, 7000, 0, 30_000, 30_000, 0]);
  expect(["", "-5", "1.5", "soon", "x, y GMT"].map((v) => ms({ "retry-after": v }))).toEqual(Array(5).fill(undefined));
  expect(ms({ "retry-after": "Sun, 06 Nov 1994 08:49:37 GMT", date: "Sun, 06 Nov 1994 08:49:27 GMT" })).toBe(10_000);
  expect(ms({ "retry-after": "Sun, 06 Nov 1994 08:49:37 GMT", date: "1971" })).toBe(30_000);
  expect(ms({ "retry-after": "soon", "x-ratelimit-reset": String(now / 1000 + 5) })).toBe(5000);
});

test("dur", () => {
  expect([null, 5_000, 125_000, 3_725_000, 90_000_000].map(dur)).toEqual(["-", "5s", "2m", "1h02m", "1d1h"]);
});

test("localGit strips LC_* and forces LC_ALL=C alongside offline git settings", () => {
  const out = localGit({ PATH: "/usr/bin", LC_ALL: "de_DE.UTF-8", LC_MESSAGES: "de_DE.UTF-8", LC_CTYPE: "fr_FR.UTF-8", UNSET: undefined });
  expect(out).toEqual({ PATH: "/usr/bin", LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" });
});

test("GIT works in a clone and in a bare repo named with --git-dir, never in a bare repo it only finds in the directory", () => {
  const git = (...args: string[]) => Bun.spawnSync(args, { cwd: root, stdout: "pipe", stderr: "pipe" }).exitCode;
  expect(git("git", "init", "-q", "clone")).toBe(0);
  expect(git("git", "init", "-q", "--bare", "bare")).toBe(0);
  expect(git(...GIT, "-C", "clone", "rev-parse", "--git-dir")).toBe(0);
  expect(git(...GIT, "--git-dir", "bare", "rev-parse", "--git-dir")).toBe(0);
  expect(git(...GIT, "-C", "bare", "rev-parse", "--git-dir")).toBe(128);
});

test("SYSTEMD: on only with a user manager socket under XDG_RUNTIME_DIR, as a container without one runs sessions without scopes", () => {
  const systemd = (env: Record<string, string | undefined>) => Bun.spawnSync(["bun", "-e", `console.log((await import("${join(import.meta.dir, "../src/util")}")).SYSTEMD)`], { env: { PATH: process.env.PATH, ...env } }).stdout.toString().trim();
  mkdirSync(join(root, "run/systemd"), { recursive: true });
  expect(systemd({ XDG_RUNTIME_DIR: join(root, "run") })).toBe("false");
  expect(systemd({})).toBe("false");
  writeFileSync(join(root, "run/systemd/private"), "");
  expect(systemd({ XDG_RUNTIME_DIR: join(root, "run") })).toBe("true");
});

test("tenderVersion is TENDER_VERSION, else the described release tag, else unknown; minorOf reads its minor", () => {
  const described = (tag: string) => tenderVersion({}, () => tag);
  expect(tenderVersion({ TENDER_VERSION: "0.30.2" }, () => "v0.29.1\n")).toBe("0.30.2");
  expect(tenderVersion({ TENDER_VERSION: "" }, () => "v0.29.1\n")).toBe("0.29.1");
  expect(described("v0.29.1\n")).toBe("0.29.1");
  expect(described("v0.28.0-3-g6d5472a\n")).toBe("0.28.0-3-g6d5472a");
  expect(["", "main", "v1", "0.30.2 dirty"].map(described)).toEqual([undefined, undefined, undefined, undefined]);
  expect(["0.29.1", "0.28.0-3-g6d5472a", "10.2.33", "garbage", "0.30", ""].map(minorOf)).toEqual(["0.29", "0.28", "10.2", undefined, undefined, undefined]);
});

test("tenderVersion reads its own checkout's tag, whatever repo an inherited GIT_DIR or GIT_COMMON_DIR names", () => {
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).exitCode).toBe(0);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "x");
  git("tag", "v99.0.0");
  const script = `console.log((await import("${join(import.meta.dir, "../src/util")}")).tenderVersion())`;
  const { TENDER_VERSION: _, ...env } = process.env;
  const seen = (inherited: Record<string, string>) => {
    const r = Bun.spawnSync(["bun", "-e", script], { cwd: root, env: { ...env, ...inherited } });
    expect(r.exitCode).toBe(0);
    return r.stdout.toString();
  };
  const own = seen({});
  expect(own).not.toContain("99.0.0");
  for (const name of ["GIT_DIR", "GIT_COMMON_DIR"]) expect(seen({ [name]: join(root, ".git") })).toBe(own);
});

test("a failed command's error keeps the last 4096 characters it printed", async () => {
  const { io } = fakeIo(() => ({ code: 1, err: `${"x".repeat(1e6)}error: failed to push\n` }));
  const said = await read(io, ["gh", "api", "x"]).catch((e: Error) => e.message);
  expect([(said as string).length, (said as string).endsWith("xerror: failed to push")]).toEqual(["gh api x: ".length + 4096, true]);
  const emoji = await read(fakeIo(() => ({ code: 1, err: `${"🚀".repeat(3000)}!` })).io, ["gh", "api", "x"]).catch((e: Error) => e.message);
  expect(emoji).toBe(`gh api x: ${"🚀".repeat(2047)}!`);
});

test("stamped starts every line, a stack's included, with the same ISO time", () => {
  expect(stamped("Error: x\r\n  at y\n", new Date(0))).toBe("1970-01-01T00:00:00.000Z Error: x\r\n1970-01-01T00:00:00.000Z   at y\n1970-01-01T00:00:00.000Z ");
});

test("printable strips each line's control, bidi and invisible characters and keeps the line breaks", () => {
  expect(printable("a\x1b[2Jb\n  \x9b31mc\u202ed\u200be\r\nf\x1b]0;open\n\x07👩‍👩‍👧 é")).toBe("ab\n   31mc de \nf\n 👩‍👩‍👧 é");
});

test("json escapes what a terminal would act on or hide, and parses to the same value", () => {
  const v = { "k\x9b": ["a\x1b[2J\x7f\x85\x9b1m\n\u061c\u202e\u2066\u200b\ufeff\u00ad\u{e0041}", 1, null], ok: "é 界 👩‍👩‍👧" };
  for (const indent of [undefined, 2]) {
    const out = json(v, indent);
    expect(JSON.parse(out)).toEqual(v);
    expect(out.replaceAll("\n", "")).not.toMatch(/\p{Cc}|[\u061c\u202e\u2066\u200b\ufeff\u00ad\u{e0041}]/u);
    expect(out).toContain("é 界 👩‍👩‍👧");
  }
});

test("text cut for people never ends in half an emoji", () => {
  expect([truncate("ab🚀", 3), truncate("ab🚀", 4), truncate("ab", 9)]).toEqual(["ab", "ab🚀", "ab"]);
  // Odd and even starts, so each limit falls inside a pair for one of them.
  for (const s of ["🚀".repeat(20_000), `a${"🚀".repeat(20_000)}`]) {
    const { title, body } = sanitized(s, s);
    const pr = prText(`${s}\n${s}`);
    const c = { id: "1", body: s, createdAt: "2026-01-01T00:00:00Z", trust: "owner" };
    for (const t of [clean(s), clean(s, 199), title, body, pr.title, pr.body, answerFrame(c, "gh-1"), historyFrame([c], "gh-1")]) expect(t.isWellFormed()).toBe(true);
  }
});

test("yaml: refuses a key given twice in one mapping, and only that", () => {
  for (const t of ["a: 1\na: 2\nb: [': [Ss]kip']", "a: 1\na: 2\nb: \": x\"", "'a': ': x'\na: 2", "a: 1 # it's\na: 2 # 'b"]) expect(() => yaml(t)).toThrow("is given twice in one mapping");
  for (const t of ["? a\n: 1\n? a\n: 2"]) expect(() => yaml(t)).toThrow("its keys could not be checked for repeats");
  for (const t of ["a: 1\na: 2", "a          : 1\na: 2", "x: { b: 1, b: 2 }", '{"a":1,"a":2}', "'a' : 1\na: 2", "- x: 1\n  y: 2\n  x: 3", "x: &b {a: 1}\ny:\n  <<: *b\n  a: 2\n  a: 3"]) expect(() => yaml(t)).toThrow("is given twice in one mapping");
  for (const t of ["a: 1\nb: { a: 1 }", "\uFEFF'a': 1\nb: 2", "x: &b {a: 1}\ny:\n  <<: *b\n  a: 2", "a: |\n  k: 1\n  k: 2", "- a: 1\n- a: 2", 'a: "\\"hi\\": k: k:"', "a: &x { b: 1 }\nc: *x\nd: *x", "u: http://x:80\nu__1: 2", "# a: 1\na: 2", "", "a: [': [Ss]kip']", "a: {'b': 'x: y', \"c\":\"d: e\"}", "# it's 'a: 1\nb: 2", "a: |\n  'tis: so\n  \"b: c\nd: 1", "'it''s: x': 1", "a: 'x # y: z' # b: c", "a: >-\n  say \": \"\nb: 2"]) expect(yaml(t)).toEqual(Bun.YAML.parse(t));
});

test("parseJson refuses a key given twice in one object, at any depth and however it is spelled", () => {
  for (const [text, key] of [
    ['{"a":1,"a":2}', "a"],
    ['{"a":{"b":[{"c":1,\t"c"\n:2}]}}', "c"],
    ['{"a":1,"b":{"a":1},"\\u0061":2}', "a"],
    ['\uFEFF{"":1,"":2}', ""],
    ['{"q\\"":1,"x":"}","q\\u0022":2}', 'q"'],
    ['{"__proto__":1,"__proto__":2}', "__proto__"],
  ] as const)
    expect(() => parseJson(text), text).toThrow(`the key ${JSON.stringify(key)} is given twice in one mapping`);
});

test("parseJson reads every valid text without a repeated key as JSON.parse does", () => {
  for (const text of ['{\t"a"\t:\t1,\r\n"b":"a"}', '{"a":"\\"a\\":1","b":"{\\"a\\":","c":"\\\\","d":"a"}', '{"a":{"a":{"a":1}},"b":{"a":1}}', '[{"a":1},{"a":2},"a","a"]', '{"a":["a","a"],"A":1,"a ":2}', '"a"', "null", "1"])
    expect(parseJson(text), text).toEqual(JSON.parse(text));
  const parts = ['"', "\\", ":", "{", "}", "[", "]", ",", " ", "\t", "\n", "a", "'", "#", "\u2028", "é"];
  const pick = (n: number) => Math.floor(Math.random() * n);
  const word = () => Array.from({ length: pick(5) }, () => parts[pick(parts.length)]).join("");
  const value = (depth: number): unknown => (depth && pick(3) ? (pick(2) ? Array.from({ length: pick(4) }, () => value(depth - 1)) : Object.fromEntries(Array.from({ length: pick(4) }, () => [word(), value(depth - 1)]))) : word());
  for (let i = 0; i < 3000; i++) {
    const text = JSON.stringify(value(4), null, ["", "\t", " "][pick(3)]);
    expect(parseJson(text), text).toEqual(JSON.parse(text));
  }
  expect(parseJson(JSON.stringify({ a: "\\\"x".repeat(300_000) }))).toBeTruthy();
});
