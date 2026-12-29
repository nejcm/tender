import { join } from "node:path";
import { BIDI, INVISIBLE, TENDER_DIR } from "../util";

const SUPPRESSIONS = ["eslint-disable", "@ts-ignore", "@ts-expect-error", "@ts-nocheck", "# type: ignore", "# noqa", "ruff: noqa", "flake8: noqa", "# mypy: ignore-errors", "# pyright: ignore", "# pylint: disable", "# rubocop:disable", "//nolint", "lint:ignore", "lint:file-ignore", "biome-ignore", "oxlint-disable", "deno-lint-ignore", "shellcheck disable", "#[allow(", "#![allow(", "#[expect(", "@SuppressWarnings", "@Suppress", "@file:Suppress", "SuppressMessage(", "# pragma: no cover", "# pragma: no branch", "istanbul ignore", "c8 ignore", "v8 ignore", "nosemgrep", "@phpstan-ignore", "tslint:disable", "swiftlint:disable"];
const escaped = (p: string) => p.replace(/[^\w ]/g, (c) => ` ${c.replace(/[.*+?^${}()|[\]\\]/, "\\$&")} `).trim().replace(/ +/g, "\\s*");
const literal = (p: string, flags: string) => [p, new RegExp((/^\w/.test(p) ? "\\b" : "") + escaped(p), flags)] as const;
// Comment directives ignore case like their tools do; test skips stay case-sensitive so `t.skip(1)` or `@disabled` in a template do not hold a merge.
const BUILTIN: (readonly [string, RegExp])[] = [
  ...SUPPRESSIONS.map((p) => literal(p, "i")),
  ["as any", /\bas\s+any\b/i],
  ["as unknown as", /\bas\s+unknown\s+as\b/i],
  ["cfg_attr(..., allow(", /#\s*!?\s*\[\s*cfg_attr\s*\(.*\ballow\s*\(/i],
  ["#pragma warning disable", /#\s*pragma\s+warning\s*\(?\s*disable/i],
  ["# nosec", /#\s*nosec\b/i],
  ["NOSONAR", /\bNOSONAR\b/],
  ["pytest.mark.skip/xfail", /\bpytest\s*\.\s*mark\s*\.\s*(?:skip|skipif|xfail)\b/],
  ["pytest.skip(", /\bpytest\s*\.\s*(?:skip|xfail|importorskip)\s*\(/],
  ["unittest.skip", /\bunittest\s*\.\s*(?:skip|skipIf|skipUnless|expectedFailure)\b/],
  ["skipTest(", /\.\s*skipTest\s*\(/],
  ["it/test/describe .skip, .only or .todo", /(?<![\w.$])(?:it|test|describe|context|suite)(?:\s*\.\s*\w+)*?\s*\.\s*(?:skip|only|skipIf|todo|todoIf|fails|failing|fixme)\s*[(.`]/],
  ["xit/fit/xdescribe/fdescribe", /(?<![\w.$])[fx](?:it|test|describe|context)\s*\(/],
  ["t.Skip", /(?:(?<![\w.])(?:t|b|tb|tt)|\bT\(\))\s*\.\s*Skip(?:f|Now)?\s*\(/],
  ["#[ignore]", /#\s*\[\s*ignore\s*[\]=(]/],
  ["@Disabled", /@Disabled\b/],
  ["@Ignore", /@Ignore\b/],
  ["[Ignore]", /^\s*\[(?:[^\]]*,\s*)?Ignore\b/],
  ["[Fact(Skip = ...)]", /\[\s*(?:Fact|Theory)\s*\([^)]*\bSkip\s*=/],
  ["XCTSkip", /\bXCTSkip(?:If|Unless)?\b/],
];
export const ESCAPE_HATCHES = BUILTIN.map(([p]) => p);
const HIDDEN = ["invisible or bidi character", new RegExp(`[${INVISIBLE}${BIDI}]`, "u")] as const;
// The pointer's one line that changes with its content.
const LFS = /^oid sha256:\w{64}\s*$/;
const HATCH_MS = 5000;

/** Hunk counts decide what is content, so an added "+++ x" line is not a header. */
export function addedLines(diff: string) {
  const out: { file: string; line: string; unseen?: "binary file" | "submodule" }[] = [];
  let file = "";
  let deleted = false;
  let old = 0;
  let neu = 0;
  for (const l of diff.split("\n")) {
    if (old > 0 || neu > 0) {
      if (l.startsWith("+")) (neu--, out.push({ file, line: l.slice(1) }));
      else if (l.startsWith("-")) old--;
      else if (!l.startsWith("\\")) (old--, neu--);
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
    if (h) [old, neu] = [Number(h[1] ?? 1), Number(h[2] ?? 1)];
    else if (l.startsWith("+++ ")) file = l.slice(4).replace(/^b\//, "");
    else if (l.startsWith("diff --git ")) [file, deleted] = [/^diff --git .* "?b\/(.*?)"?$/.exec(l)?.[1] ?? l, false];
    else if (l.startsWith("deleted file mode ")) deleted = true;
    else if (!deleted && /^(?:Binary files .* differ|GIT binary patch)$/.test(l)) out.push({ file, line: "", unseen: "binary file" });
    else if (/^(?:new file mode|new mode|index [0-9a-f]+\.\.[0-9a-f]+) 160000$/.test(l)) out.push({ file, line: "", unseen: "submodule" });
  }
  return out;
}

export function escapeHatch(diff: string, extra: string[]) {
  const pats = [...BUILTIN, HIDDEN, ...extra.map((p) => [p, new RegExp(p)] as const)];
  for (const { file, line, unseen } of addedLines(diff)) {
    const what = unseen ?? (LFS.test(line) && "Git LFS file");
    if (what) return `changes ${what} ${file}, whose content no line count or diff shows`;
    const hit = pats.find(([, re]) => re.test(line));
    if (hit) return `adds escape hatch ${JSON.stringify(hit[0])} in ${file}`;
  }
}

/** In a worker, so a backtracking repo regex is cut off after `ms`, which holds the merge back. */
export function hatchInWorker(diff: string, extra: string[], ms = HATCH_MS) {
  const w = new Worker(join(TENDER_DIR, "src/review/hatch.ts"));
  let timer: Timer | undefined;
  return new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`escape-hatch check timed out after ${ms / 1000}s`), ms);
    w.onmessage = (e) => resolve(e.data);
    w.onerror = (e) => resolve(`escape-hatch check failed: ${e.message}`);
    w.postMessage({ diff, extra });
  }).finally(() => (clearTimeout(timer), w.terminate()));
}

if (!Bun.isMainThread) self.onmessage = (e: MessageEvent) => postMessage(escapeHatch(e.data.diff, e.data.extra) ?? "");
