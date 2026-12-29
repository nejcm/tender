import { expect, test } from "bun:test";
import { exitLines, noteExcerpt, paneExcerpt, redact, redactEnv, redactedFirstLine, redactLeaves, redactPlain, TOKEN_SHAPES } from "../src/redact";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_TOKEN } from "./helpers";

const SHORTEST = [
  `ghs_1_eyJ${"a".repeat(7)}`,
  `ghp_${"a".repeat(20)}`,
  `github_pat_${"a".repeat(20)}`,
  `sk-${"a".repeat(19)}1`,
  `AKIA${"A".repeat(16)}`,
  `AIza${"a".repeat(35)}`,
  "xoxb-1234567890",
  `lin_api_${"a".repeat(20)}`,
  "eyJhbGciOi.e3.abcdefg",
  `tdr_${"a".repeat(20)}`,
  "-----BEGIN PRIVATE KEY-----",
  "Authorization: Basic x",
];

test("each token shape is replaced, and its shortest match is at least as long as the replacement", () => {
  expect(SHORTEST).toHaveLength(TOKEN_SHAPES.length);
  for (const [i, s] of SHORTEST.entries()) {
    expect(s.length).toBeGreaterThanOrEqual("[redacted]".length);
    expect(redact(`a ${s}`)).toBe("a [redacted]");
    expect(s.slice(0, -1).match(TOKEN_SHAPES[i]!)).toBeNull();
  }
});

test("real-looking tokens of each family are redacted", () => {
  const samples = [
    `ghs_${"Ab1".repeat(12)}`,
    `gho_${"Ab1".repeat(12)}`,
    `github_pat_11ABCDEFG0_${"x".repeat(40)}`,
    `sk-ant-api03-${"Ab1_-".repeat(10)}`,
    `sk-proj-${"Ab1".repeat(15)}`,
    "ASIAIOSFODNN7EXAMPLE",
    `AIzaSy${"D-9_x".repeat(6)}abc`,
    "xoxp-123456789012-123456789012-abcdef",
    `lin_api_${"Ab1".repeat(14)}`,
    ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join("."),
    `tdj_${"Ab1-_".repeat(4)}`,
    `tdp_${"Ab1-".repeat(8)}`,
    `tdo_${"Ab1-_".repeat(8)}abc`,
    "authorization: Bearer abc.def-ghi",
    `sk-ant-${"AbCdEf".repeat(4)}`,
    "sk-12345678901234567890",
    `sk-ant-${"abcdef".repeat(4)}`,
    `sk-${"4f1c2d3e".repeat(4)}`,
    `sk-or-v1-${"0123456789abcdef".repeat(4)}`,
    `eyJhbGciOiJIUzI1NiJ9.e30.${"Ab1_-".repeat(9)}`,
    "sk-ant-api03-abcdefghij-klmnopqrst-uvwxyz1234",
    "sk-learn-pipeline-builder-for-everything-v2",
  ];
  for (const s of samples) expect(redact(`x ${s} y`)).toBe("x [redacted] y");
  expect(redact(`{"Authorization": "Bearer ${"Ab1".repeat(5)}"}`)).toBe('{"[redacted]"}');
  expect(redact("key: sk-ant-api03-abcdefghij-klmnopqrst-uvwxyz1234.")).toBe("key: [redacted].");
  expect(redact(`{"m":"failed\\n${"ghp_" + "a".repeat(20)}\\tAKIA${"A".repeat(16)}"}`)).toBe('{"m":"failed\\n[redacted]\\t[redacted]"}');
});

test("a GitHub App token that carries a JWT is redacted whole, also glued to a word, cut inside its JWT or run into a key block", () => {
  const token = `ghs_1234567_${["eyJhbGciOiJSUzI1NiJ9", "eyJpc3MiOiIxMjM0NTY3In0", "Ab1-_".repeat(60)].join(".")}`;
  for (const t of [token, token.slice(0, 60), `ghs_Iv23liAbCdEfGhIjKlMn_${token.slice(12)}`]) {
    expect(redact(`x ${t} y`)).toBe("x [redacted] y");
    expect(redactEnv(`x ${t} y`)).toBe("x [redacted] y");
    expect(redact(`key${t} y`)).toBe("key[redacted] y");
  }
  expect(redact(`https://x-access-token:${token}@github.com/acme/web`)).toBe("https://x-access-token:[redacted]@github.com/acme/web");
  expect(redact(`${token}-----BEGIN PRIVATE KEY-----\nMIIE`)).toBe("[redacted][redacted]");
  expect(redact(`ghs_1_eyJhbGci-----BEGIN PRIVATE KEY-----\nMIIE`)).toBe("ghs_1_eyJhbGci[redacted]");
});

test("a long file or identifier name that starts with ghs_ is kept, and a plain App token is not", () => {
  for (const s of ["src/ghs_installation_token_format_change_test.ts", "ghs_integration_test_helpers_for_github_sessions(x)", "ghs_2026-10-02-installation-token-format.md"]) expect(redact(s)).toBe(s);
  for (const t of [`ghs_${"a".repeat(36)}`, `ghs_${"aB3".repeat(12)}`]) expect(redact(`x ${t}.`)).toBe("x [redacted].");
  expect(redact(`keyghs_${"aB3".repeat(12)}`)).toBe("key[redacted]");
});

test("a key block is redacted whole across lines, and to the end of the text when it has no END of its kind", () => {
  const block = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nIBAAK\n-----END RSA PRIVATE KEY-----";
  expect(redact(`key:\n${block}\nafter`)).toBe("key:\n[redacted]\nafter");
  expect(redact(`Authorization: Bearer ${block}\nafter`)).toBe("[redacted]\nafter");
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join(".");
  expect(redact(`the -----BEGIN PRIVATE KEY-----\n${jwt}\nnext`)).toBe("the [redacted]");
  expect(redact(`OPENAI_API_KEY=sk-ant-api03-${"Ab1_-".repeat(10)}${block}\nafter`)).toBe("OPENAI_API_KEY=[redacted][redacted]\nafter");
  expect(redact(`${jwt}${block}`)).toBe("[redacted][redacted]");
  expect(redact(`xoxb-1234567890-abc${block}`)).toBe("[redacted][redacted]");
  expect(redact(`tdr_${"Zz9-".repeat(8)}${block}`)).toBe("[redacted][redacted]");
  expect(redact(`SLACK_BOT_TOKEN=xoxb-${block}`)).toBe("SLACK_BOT_TOKEN=xoxb-[redacted]");
  expect(redact(`sk-ant-api03-${block}`)).toBe("sk-ant-api03-[redacted]");
  expect(redact(`eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.${block}`)).toBe("eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.[redacted]");
  expect(redact(`tdr_abcdefghijkl${block}`)).toBe("tdr_abcdefghijkl[redacted]");
  expect(redact(`token-${jwt}`)).toBe("token-[redacted]");
  expect(redact(`key:\n-----BEGIN OPENSSH PRIVATE KEY-----\n${"b3BlbnNzaC1rZXktdjEAAAAA".repeat(3)}\n${"Ab+/".repeat(10)}`)).toBe("key:\n[redacted]");
  expect(redact("paste the -----BEGIN PRIVATE KEY----- line, then the rest.")).toBe("paste the [redacted]");
  expect(redact("look for -----BEGIN OPENSSH PRIVATE KEY----- in the file\n\nAnd then a lot of important text follows here. More.")).toBe("look for [redacted]");
});

test("redactEnv merges spans that touch into one [redacted], where redact leaves one per shape", () => {
  const touching = `x ghp_${"a".repeat(36)}-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY----- y`;
  expect(redact(touching)).toBe("x [redacted][redacted] y");
  expect(redactEnv(touching)).toBe("x [redacted] y");
});

test("SHAs, idempotency keys, ordinary words and already-redacted text are left alone", () => {
  const plain = [
    "a".repeat(40),
    "0123456789abcdef".repeat(4),
    crypto.randomUUID(),
    "ask:12:0f3c",
    "task-management-service-for-everyone",
    "risk-assessment-and-mitigation-plan2",
    "the desk-sk-thing",
    "src/sk-learn-pipeline-for-models-2024.ts",
    "docs/sk-migration-plan-2026-12-14-final.md",
    "sk-learn-pipeline-for-models-2024.ts",
    "src/sk-learn-pipeline-builder/index.ts",
    "packages/sk-loading-placeholder-card/**",
    "tender-hub: T-1 gate:1",
    "x [redacted] y",
    "API_KEY=[redacted]",
  ];
  for (const s of plain) expect(redact(s)).toBe(s);
  for (const s of plain) expect(redactEnv(s)).toBe(s);
});

test("a GitHub, Slack, Linear or tender token glued to a word character is redacted at full length with a digit; sk- and eyJ stay anchored", () => {
  const glued = [
    FAKE_TOKEN,
    `github_pat_${"A1b2c".repeat(4)}AB_${"x1".repeat(29)}y`,
    `lin_api_${"Ab1".repeat(13)}x`,
    `xoxb-1234567890-1234567890-${"Ab1".repeat(8)}`,
    `tdr_${"Ab1-_".repeat(8)}abc`,
    `tdo_${"Ab1-_".repeat(8)}abc`,
    `tdj_${"Ab1-_".repeat(4)}`,
    `tdp_${"Ab1-".repeat(8)}`,
  ];
  for (const t of glued) for (const before of ["x", "key", "TOKEN_", "9"]) expect(redact(`a ${before}${t} b`)).toBe(`a ${before}[redacted] b`);
  const kept = [
    `keyghp_${"handler".repeat(6)}`,
    "myghp_cache2",
    `xghp_${"A1b2".repeat(8)}`,
    `xgithub_pat_${"A1b2".repeat(20)}`,
    `alin_api_${"loader".repeat(7)}`,
    "slackxoxb-handler-config-loader",
    "ROLLOUT_tdr_window_size_2",
    `ask-ant-api03-${"Ab1_-".repeat(10)}`,
    "heyJhbGciOiJIUzI1NiJ9.e30.abcdefghij1",
  ];
  for (const s of kept) expect(redact(s)).toBe(s);
});

test("a glued token is redacted at its full length and kept one character short, for every prefix variant", () => {
  const floors: [string[], number][] = [
    [["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], 36],
    [["github_pat_"], 82],
    [["lin_api_"], 40],
    [["xoxa-", "xoxb-", "xoxp-", "xoxr-", "xoxs-"], 20],
    [["tdr_", "tdo_"], 43],
    [["tdj_"], 20],
    [["tdp_"], 32],
    [["AIza"], 35],
  ];
  for (const [prefixes, n] of floors) {
    for (const p of prefixes) {
      expect(redact(`x${p}1${"a".repeat(n - 1)}`)).toBe("x[redacted]");
      expect(redact(`x${p}1${"a".repeat(n - 2)}`)).toBe(`x${p}1${"a".repeat(n - 2)}`);
    }
  }
});

test("a color code, invisible or control character inside or before a token does not hide it, and the text around it stays as it was", () => {
  const split = ["\u200b", "\u200d", "\u00ad", "\ufeff", "\u2060", "\u202e", "\ufe0f", "\u{e0041}", "\0", "\x1b[31m", "\x1b[0m\x1b[1;32m", "\x1b]8;;https://x.example\x1b\\", "\x1b]0;t\x07"];
  for (const t of [FAKE_TOKEN, `AIzaSy${"D9x".repeat(11)}`, "Authorization: Bearer abcdefghij", "-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----"])
    for (const c of split)
      for (const i of [1, 6, t.length - 1]) expect([c, redact(`on ${c}it ${t.slice(0, i)}${c}${t.slice(i)}\n\tend`)]).toEqual([c, `on ${c}it [redacted]\n\tend`]);
  expect(redact(`\x1b[31m${FAKE_TOKEN}\x1b[0m, then ${FAKE_TOKEN}`)).toBe("\x1b[31m[redacted]\x1b[0m, then [redacted]");
  expect(redactLeaves({ a: [`gh\u200bp_${"a1".repeat(18)}`] })).toEqual({ a: ["[redacted]"] });
});

test("a token keeps its boundary where a color code or invisible character stood between it and a word", () => {
  const jwt = `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIx.${"Ab1_-".repeat(9)}`;
  for (const t of [`sk-proj-${"Ab1".repeat(8)}`, "AKIAIOSFODNN7EXAMPLE", jwt, `Authorization: Bearer ${"s3".repeat(9)}`, `AIzaSy${"D9x".repeat(11)}`])
    for (const c of ["\x1b[31m", "\u200b", "\0", "\u202e", "\u200d"])
      for (const i of [2, 5, t.length - 1]) {
        const text = `foo${c}${t.slice(0, i)}${c}${t.slice(i)}`;
        expect([text, redact(text)]).toEqual([text, `foo${c}[redacted]`]);
        for (const out of [noteExcerpt(text)!, redactPlain(text), exitLines(`\n${text}\nexit status 1\n`), paneExcerpt(`\n${text}`)!, redactedFirstLine(text, [])!]) {
          expect(out).toMatch(/^foo.?\[redacted\]/u);
          expect(out.replace(/\nexit status 1$/, "")).toEndWith("[redacted]");
        }
      }
  expect(redact("AKIA\x1b[1mIOSFODNN7EXAMPLE\x1b[0mfoo")).toBe("[redacted]\x1b[0mfoo");
  for (const c of ["\0", "\b", "\x0c", "\ufeff"]) {
    expect(redact(`${c}\x1b[0mAKIAIOSFODNN7EXAMPLE`)).toBe(`${c}\x1b[0m[redacted]`);
    expect(redact(`AKIA${c}\x1b[0mIOSFODNN7EXAMPLE`)).toBe("[redacted]");
  }
  expect(noteExcerpt("AKIA\x1b[1mIOSFODNN7EXAMPLE\x1b[0mfoo")).toBe("[redacted]foo");
  expect(redact(`\x1b]0;title ${FAKE_TOKEN.slice(0, 9)}\u200b${FAKE_TOKEN.slice(9)}\x07done`)).toBe("\x1b]0;title [redacted]\x07done");
});

test("noteExcerpt hides a split token without losing the secret-like name around it, and text that holds its marker characters loses nothing else", () => {
  expect(noteExcerpt("BUILD_\u200btdj_20261215_release_PASSWORD=hunter2 ok")).not.toContain("hunter2");
  expect(noteExcerpt("a \ufdd0b\ufdd1 c")).toBe("a \ufffdb\ufffd c");
  const forged = "foo\x1b[31mAuthorization: Bearer \x1b[0m\ufdd1SUPER_SECRET_TOKEN_999\ufdd0x";
  for (const out of [noteExcerpt(forged), redactedFirstLine(forged, []), exitLines(`\n${forged}\nexit status 1\n`).split("\n")[0]]) expect(out).toBe("foo[redacted]");
  expect(noteExcerpt("👩‍💻 fixed ❤️ it, می‌خواهم")).toBe("👩‍💻 fixed ❤️ it, می‌خواهم");
});

test("a split key block inside a quoted value, a token split by a title with no end, and one that ends a cut key block hide what they hold", () => {
  expect(noteExcerpt('API_KEY="-----BEGIN\u200d PRIVATE KEY-----\nline1\n-----END PRIVATE KEY-----LEAKED_TAIL" ok')).toBe("API_KEY=[redacted] ok");
  const split = "ghp_1234\x1b]0;junk\x1b[0m5678\u200d90abcdef1234567890abcdef1234";
  for (const out of [redact(split), redactPlain(split), noteExcerpt(split)]) expect(out).toBe("[redacted]");
  expect(redact(`\x1b]0;${FAKE_TOKEN.slice(0, 9)}\u200b${FAKE_TOKEN.slice(9)}`)).toBe("\x1b]0;[redacted]");
  expect(redact(`\x1b]0;x\nghp_1234\x1b[0m567890abcdef1234567890abcdef1234`)).toBe("\x1b]0;x\n[redacted]");
  expect(redact("ok -----BEGIN PRIVATE KEY-----\nAKIAIOSFODNN7EXAMPLE\x1b[0m")).toBe("ok [redacted]\x1b[0m");
});

test("ordinary text with emoji, joiners, right-to-left marks, links, code and colors is left alone", () => {
  for (const s of ["👩‍💻 fixed ❤️ it 🏴󠁧󠁢󠁥󠁮󠁧󠁿", "می‌خواهم שלום\u200f!", "see [docs](https://x.example/a?b=c#d_e-f)", "```ts\n\tconst a = `x${b}`;\r\n```", "\x1b[31mred\x1b[0m \x1b]0;title", "soft\u00adhyphen", "\x1b", ""]) expect(redact(s)).toBe(s);
});

test("a token that shows its shape only once the text is stripped is redacted then", () => {
  expect(redactPlain("\0\x1b[0mAKIAIOSFODNN7EXAMPLE")).toBe(" [redacted]");
  expect(redactedFirstLine("AKIAIOS\udb40\u00ad\udc61FODNN7EXAMPLE", [])).toBe("[redacted]");
});

test("text full of invisible characters is redacted in linear time", () => {
  const start = performance.now();
  for (const c of ["\u200b", "a\u200b", "\x1b", "\x1b]", "\x1b[", "\x1b[1;", "ghp_\u200b", "\x1b[31mtdr_", "eyJ\u200b", "eyJaaaaaaa\u200b", "AKIA\u200b", "sk-a\0"]) redact(c.repeat(2 ** 20 / c.length)), noteExcerpt(c.repeat(2 ** 20 / c.length));
  expect(performance.now() - start).toBeLessThan(8000);
});

test("redactEnv also drops NAME=value secrets in machine output; redact leaves them for prose", () => {
  const out = "+ GH_TOKEN=abc123 gh api user\nexport DB_PASSWORD='p w'\napi_key = hunter2\nPATH=/usr/bin\nif key == x";
  expect(redactEnv(out)).toBe("+ GH_TOKEN=[redacted] gh api user\nexport DB_PASSWORD=[redacted]\napi_key = [redacted]\nPATH=/usr/bin\nif key == x");
  expect(redactEnv(redactEnv(out))).toBe(redactEnv(out));
  expect(redact("Set API_KEY=your-key-here in .env")).toBe("Set API_KEY=your-key-here in .env");
  expect(redactEnv("TOKEN=hunter2 PASSWORD=x KEY='a b' TOKEN_VALUE=y --token=z")).toBe("TOKEN=[redacted] PASSWORD=[redacted] KEY=[redacted] TOKEN_VALUE=[redacted] --token=[redacted]");
  const long = `DB_PASSWORD_${"A".repeat(80)}`;
  expect(redactEnv(`${long}=hunter2 ${"B".repeat(200)}_TOKEN=x`)).toBe(`${long}=[redacted] ${"B".repeat(200)}_TOKEN=[redacted]`);
  const nested = [
    ["DEBUG= TOKEN=hunter2", "DEBUG= TOKEN=[redacted]"],
    ["docker build --build-arg=NPM_TOKEN=abc123 .", "docker build --build-arg=NPM_TOKEN=[redacted] ."],
    ["GET url=https://x?a=1&access_token=abc123", "GET url=https://x?a=1&access_token=[redacted]"],
    ["OPTS=--password=hunter2", "OPTS=--password=[redacted]"],
    ['cmd="PASSWORD=hunter2 ./run"', 'cmd="PASSWORD=[redacted] ./run"'],
  ];
  for (const [raw, want] of nested) expect(redactEnv(raw!)).toBe(want!);
  for (const s of ["TOKEN+=v", "key==1", "PATH=/a:/b"]) expect(redactEnv(s)).toBe(s);
});

test("a long run of near-matches is redacted in linear time", () => {
  const start = performance.now();
  for (const s of ["KEY".repeat(350_000), "a=".repeat(520_000), "TOKEN= ".repeat(150_000), "a&".repeat(520_000), `sk-${"a-".repeat(520_000)}.md`, `tdr_${"a-".repeat(520_000)}`, `xoxb-${"1-".repeat(520_000)}`, `eyJabcdefg.ab.${"a-".repeat(520_000)}`, `sk-A${"a-".repeat(520_000)}-----BEGI`, `${"sk-".repeat(350_000)}.md`, `${"TOKEN".repeat(200_000)} =`, "\\n".repeat(520_000), "sk-".repeat(100_000), `sk-${"a".repeat(300_000)}`, "eyJ".repeat(100_000), "-----BEGIN PRIVATE KEY-----".repeat(40_000), "a".repeat(300_000), "a=\"".repeat(100_000), "-a".repeat(150_000), "[redacted]a".repeat(100_000), "[redacted] ".repeat(100_000), `A_KEY="-----BEGIN PRIVATE KEY-----\n${"a".repeat(30)}\n-----END PRIVATE KEY-----\nx `.repeat(15_000)]) redactEnv(s);
  expect(performance.now() - start).toBeLessThan(2000);
});

test("a key header with no END followed by a long run of spaces, armour headers or a short last line is redacted in linear time", () => {
  const start = performance.now();
  for (const s of [`-----BEGIN PRIVATE KEY-----${" ".repeat(500_000)}!`, `-----BEGIN PRIVATE KEY-----\nab${" ".repeat(500_000)}!`, `-----BEGIN PGP PRIVATE KEY BLOCK-----${"\nA: \\".repeat(100_000)}`, `-----BEGIN PGP PRIVATE KEY BLOCK-----${"\\\\n".repeat(200_000)}`, `-----BEGIN PRIVATE KEY----- ${"\n ".repeat(200_000)}!`]) redactEnv(s);
  expect(performance.now() - start).toBeLessThan(2000);
});

test("a cut PGP block's line breaks, backslash runs and escaped breaks in armour header values, or repeated BEGIN markers, are redacted in linear time", () => {
  const start = performance.now();
  for (const s of [`-----BEGIN PGP PRIVATE KEY BLOCK-----${"\n".repeat(200_000)}!`, `-----BEGIN PGP PRIVATE KEY BLOCK-----\nC:${"\\n".repeat(100_000)}`, `-----BEGIN PGP PRIVATE KEY BLOCK-----\nC: \\n${"\\".repeat(200_000)}x`, `-----BEGIN PGP PRIVATE KEY BLOCK-----\nC: ${"\\nAA".repeat(50_000)}`, `-----BEGIN PGP PRIVATE KEY BLOCK-----\nV: x${"\r\n\\n".repeat(50_000)}!`, "-----BEGIN PGP PRIVATE KEY BLOCK-----\nA: \\n".repeat(5_000)]) redactEnv(s);
  expect(performance.now() - start).toBeLessThan(2000);
});

test("a 1 MiB run of any prefixed shape's prefix, alone or joined by a separator, is redacted in linear time", () => {
  const prefixes = ["ghp_", "ghs_", "ghs_1_eyJ", "github_pat_", "sk-", "AKIA", "AIza", "xoxb-", "lin_api_", "eyJ", "tdr_", "Authorization: Bearer "];
  const runs = prefixes.flatMap((p) => ["", "-", "_", ".", "a-", "Aa1_-"].map((sep) => (p + sep).repeat(Math.ceil(2 ** 20 / (p + sep).length))));
  for (const s of [...runs, "eyJ-".repeat(260_000), `eyJabcdefg.${"eyJ-".repeat(260_000)}`]) {
    const start = performance.now();
    redactEnv(s);
    expect(performance.now() - start, s.slice(0, 30)).toBeLessThan(500);
  }
});

test("a key cut before its END and followed by over 1 MiB of breaks, spaces, backslashes or short lines is hidden to the end in linear time, after a whole key that still goes", () => {
  const whole = `-----BEGIN RSA PRIVATE KEY-----\n${"FAKERSA2".repeat(8)}\n-----END RSA PRIVATE KEY-----`;
  const fills = ["\n", "\r\n", " ", "\\n", "\\"].map((f) => f.repeat(1_000_000 / f.length));
  fills.push(`\n${"A".repeat(20)}`.repeat(300_000), `${" ".repeat(64)}${"A".repeat(20)}`.repeat(14_000));
  const start = performance.now();
  for (const fill of fills)
    for (const f of [redact, redactEnv]) {
      expect(f(`keep -----BEGIN PRIVATE KEY-----\n${"FAKEPEM1".repeat(8)}${fill}a!\n${whole}`)).toBe("keep [redacted]");
      expect(f(`${whole}${fill}-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nFAKEPGP0`) === `[redacted]${fill}[redacted]`).toBe(true);
    }
  expect(performance.now() - start).toBeLessThan(4000);
});

test("redactLeaves redacts each string of a parsed value and keeps its shape; a key holding a token throws without naming it", () => {
  const token = `ghp_${"a".repeat(36)}`;
  const v = { title: token, n: 3, ok: true, none: null, list: [{ deep: `x ${token}` }, 2], "[redacted]": "kept" };
  const got = redactLeaves(v);
  expect(got).toEqual({ title: "[redacted]", n: 3, ok: true, none: null, list: [{ deep: "x [redacted]" }, 2], "[redacted]": "kept" });
  expect(() => redactLeaves({ a: [{ [token]: 1 }] })).toThrow(/^a key of body\.a\[0\] holds a token shape$/);
  expect(JSON.parse(JSON.stringify(got))).toEqual(got);
});

const KEY = ["-----BEGIN PRIVATE KEY-----", ...Array(26).fill("FAKEKEY0".repeat(8)), "-----END PRIVATE KEY-----"];

test("exitLines: the first line goes, as it may have begun in history tmux dropped, and so does a key body whose BEGIN went with it", () => {
  expect(exitLines("FAKE_PRIVATE_VALUE\nx\ncould not start\nexit status 7\n")).toBe("x\ncould not start\nexit status 7");
  expect(exitLines(`${KEY.slice(3).join("\n")}\ncould not load key\nexit status 7\n`)).toBe("could not load key\nexit status 7");
  expect(exitLines("exit status 3\n")).toBe("exit status 3");
  expect(exitLines(`\n${KEY.slice(3).join("\n")}\nexit status 7\n`)).toBe("exit status 7");
  expect(exitLines(`\n${KEY.slice(3).join("\n")}\nmid\n${KEY.join("\n")}\nerr\nexit status 7\n`)).toBe("mid\n[redacted]\nerr\nexit status 7");
  expect(exitLines(`${KEY.join("\n")}\nfailed to load keys\nexit status 7\n`)).toBe("failed to load keys\nexit status 7");
  expect(exitLines(`\n${KEY.slice(3).join("\n")}${KEY.join("\n")}\ncould not load key\nexit status 7\n`)).toBe("could not load key\nexit status 7");
  expect(exitLines(`\n${KEY.join("\n")}\nmid\n${KEY.slice(3).join("\n")}\nerr\nexit status 7\n`)).toBe("err\nexit status 7");
});

test("exitLines: a key is redacted while its block is whole, on many lines or one, and the error after it stays", () => {
  expect(exitLines(`\n${KEY.join("\n")}\ncould not load key\nexit status 7\n`)).toBe("[redacted]\ncould not load key\nexit status 7");
  const json = JSON.stringify({ private_key: `${KEY.join("\n")}\n` });
  expect(exitLines(`\n${json}\ncould not load credentials\nexit status 7\n`)).toBe(String.raw`{"private_key":"[redacted]\n"}` + "\ncould not load credentials\nexit status 7");
});

test("exitLines: rows of spaces or no-break spaces do not count toward the last 20 lines, and a long last line is kept whole", () => {
  expect(exitLines(`\nfailure: missing binary\n${"   \n".repeat(22)}exit status 7\n`)).toBe("failure: missing binary\nexit status 7");
  expect(exitLines(`\nfailure: missing binary\n${"\u00a0\n".repeat(22)}\t\nexit status 7\n`)).toBe("failure: missing binary\nexit status 7");
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  expect(exitLines(`\n${lines.join("\n")}\nexit status 1\n`)).toBe([...lines.slice(-20), "exit status 1"].join("\n"));
  const long = `error: ${"x".repeat(5000)} tail-of-the-error`;
  expect(exitLines(`\nbefore\n${long}\nexit status 7\n`)).toBe(`before\n${long}\nexit status 7`);
});

test("exitLines: nono's capability banner is dropped, its failure summary and the agent's error stay", () => {
  const raw = readFileSync(join(import.meta.dir, "fixtures/nono-0.81.0.exit"), "utf8");
  expect(exitLines(raw)).toBe("API_KEY=[redacted]\nfakeagent: cause: could not reach provider\nCommand exited with code 3.\nNo path denials were observed during this session.\nThe failure may be unrelated to sandbox restrictions.\nexit status 3");
  expect(exitLines(raw, ["ap"])).toBe(exitLines(raw));
  const unfinished = "\n  nono v0.81.0\n  Capabilities:\n    r   /usr/bin (dir)\nnono: failed\nexit status 1\n";
  expect(exitLines(unfinished)).toBe(unfinished.slice(1).trimEnd());
  expect(exitLines("\n  nono v0.81.0\nreal cause: disk full\n  Applying sandbox...\nexit status 1\n")).toBe("  nono v0.81.0\nreal cause: disk full\n  Applying sandbox...\nexit status 1");
  expect(exitLines("\n  nono v0.82.0-rc.1\n  Capabilities:\n   net  proxy\n  Applying sandbox...\nfailed\nexit status 1\n")).toBe("failed\nexit status 1");
});

test("exitLines: a key opened inside nono's banner is still dropped, not left bare by the banner's removal", () => {
  const raw = `\n  nono v0.81.0\n  Capabilities:\n${KEY[0]}\n  Applying sandbox...\n${KEY.slice(1, -1).join("\n")}\nexit status 1\n`;
  expect(exitLines(raw)).toBe("  nono v0.81.0\n  Capabilities:\nexit status 1");
  expect(exitLines("\n  nono v0.81.0\n-----BEGIN PRIVATE KEY-----\n  Applying sandbox...\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCFAKEKEYBODY1\nexit status 1\n")).toBe("  nono v0.81.0\nexit status 1");
});

test("exitLines: a banner holding a paired key marker is kept for redaction, and one whose end line holds more is not dropped", () => {
  expect(exitLines(`\n  nono v0.81.0\n  Capabilities:\n${KEY[0]}\n  Applying sandbox...\n${KEY.slice(1).join("\n")}\nafter\nexit status 1\n`)).toBe("  nono v0.81.0\n  Capabilities:\n[redacted]\nafter\nexit status 1");
  expect(exitLines(`\nbefore\n${KEY.slice(0, -1).join("\n")}\n  nono v0.81.0\n  Capabilities:\n${KEY.at(-1)}\n  Applying sandbox...\nafter\nexit status 1\n`)).toBe("before\n[redacted]\n  Applying sandbox...\nafter\nexit status 1");
  expect(exitLines('\n  nono v0.81.0\n  Capabilities:\n  Applying sandbox... KEY="ghp_123456789012345678901234567890123456\nSECRET_NEXT_LINE"\nexit status 1\n')).toBe("  nono v0.81.0\n  Capabilities:\n  Applying sandbox... KEY=[redacted]\nexit status 1");
});

test("exitLines: the banner filter tolerates WARN and warning lines between nono v... and Capabilities:, and never swallows Applying sandbox... failed", () => {
  const withTracingWarn = [
    "",
    "  nono v0.81.0",
    "2026-12-20T06:10:47.123949Z  WARN '/missing' does not exist and will be ignored.",
    "  warning: some requested sandbox grants were skipped because the path does not exist:",
    "           --read /missing",
    "",
    "  Capabilities:",
    "    r   /usr/bin (dir)",
    "  Applying sandbox...",
    "fakeagent: failed",
    "exit status 1",
    "",
  ].join("\n");
  expect(exitLines(withTracingWarn)).toBe("fakeagent: failed\nexit status 1");
  expect(exitLines("\n  nono v0.81.0\n  WARN skipped optional grant\nWARN another warning\n  Capabilities:\n   net  proxy\n  Applying sandbox...\nfailed\nexit status 1\n")).toBe("failed\nexit status 1");
  expect(exitLines("\n  nono v0.81.0\nreal cause: disk full\n  Capabilities:\n   net  proxy\n  Applying sandbox...\nfailed\nexit status 1\n")).toBe("  nono v0.81.0\nreal cause: disk full\n  Capabilities:\n   net  proxy\n  Applying sandbox...\nfailed\nexit status 1");
  const applyFailed = "\n  nono v0.81.0\n2026-12-20T06:10:47.123949Z  WARN '/missing' does not exist\n  Capabilities:\n    r   /usr/bin (dir)\n  Applying sandbox... failed: landlock unsupported\nexit status 1\n";
  expect(exitLines(applyFailed)).toContain("  Applying sandbox... failed: landlock unsupported");
  expect(exitLines(`${applyFailed.replace("exit status 1\n", "")}  Applying sandbox...\nexit status 1\n`)).toContain("  Applying sandbox... failed: landlock unsupported");
  const keyInWarn = `\n  nono v0.81.0\n2026-12-20T06:10:47.123949Z  WARN ${KEY[0]}\n  Capabilities:\n  Applying sandbox...\n${KEY.slice(1).join("\n")}\nafter\nexit status 1\n`;
  expect(exitLines(keyInWarn)).toBe("  nono v0.81.0\n2026-12-20T06:10:47.123949Z  WARN [redacted]\nafter\nexit status 1");
});

test("exitLines: the banner filter stays linear in the pane's size when its end line is missing", () => {
  const cases = [
    `\n${"  nono v0.81.0\n  Capabilities:\n".repeat(20_000)}exit status 1\n`,
    `\n${"  nono v0.81.0\n2026-12-20T06:10:47.123949Z  WARN missing\n".repeat(20_000)}exit status 1\n`,
    `\n  nono v0.81.0\n${"  warning: skipped\n    --read /missing\n".repeat(20_000)}exit status 1\n`,
  ];
  const t = performance.now();
  for (const raw of cases) exitLines(raw);
  expect(performance.now() - t).toBeLessThan(1000);
});

test("exitLines: a key with no END is dropped through the end of the pane, header lines and short last row too", () => {
  const body = KEY.slice(1, -1).join("\n");
  expect(exitLines(`\nbefore\n-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,ABCDEF0123456789\n\n${body}\ncould not load key\nexit status 7\n`)).toBe("before\nexit status 7");
  expect(exitLines(`\n${KEY[0]}\n${body}\nQUJDREVGR0g=\nexit status 7\n`)).toBe("exit status 7");
});

test("exitLines: a file cut short, with no whole status line at its end, gives no note", () => {
  const whole = `\n${KEY.join("\n")}\ncould not load key\nexit status 7\n`;
  for (const cut of [whole.slice(0, 100), whole.slice(0, -1), whole.slice(0, -3), ""]) expect(exitLines(cut)).toBe("");
});

test("exitLines: markers pair in order, so a key with no END is dropped from its BEGIN even on the first line or before a whole key", () => {
  const body = KEY.slice(1, -1).join("\n");
  expect(exitLines(`${KEY[0]}\nProc-Type: 4,ENCRYPTED\n\n${body}\nQUJDREVGR0g=\nfailed to load keys\nexit status 7\n`)).toBe("exit status 7");
  expect(exitLines(`\nbefore\n${KEY[0]}\nProc-Type: 4,ENCRYPTED\n${body}\nreading second key\n${KEY.join("\n")}\ncould not load key\nexit status 7\n`)).toBe("before\nexit status 7");
  expect(exitLines(`\n${KEY[0]}\n${body}\nQUJDREVGR0g=\n${KEY.join("\n")}\nexit status 7\n`)).toBe("exit status 7");
  expect(exitLines(`\n${KEY.join("\n")}\n${KEY.join("\n")}\nerr\nexit status 7\n`)).toBe("[redacted]\n[redacted]\nerr\nexit status 7");
});

test("exitLines: a megabyte of BEGIN markers on one line takes linear time", () => {
  const start = performance.now();
  expect(exitLines(`\n${KEY[0].repeat(40_000)}${KEY.at(-1)}\nerr\nexit status 7\n`)).toBe("exit status 7");
  expect(performance.now() - start).toBeLessThan(2000);
});

test("redactEnv matches shapes and assignments on the original text, including nested quotes, glued pairs, unmatched quotes, quoted keys and repeated passes", () => {
  const v = "FAKEKEY0".repeat(8);
  const pem = `-----BEGIN PRIVATE KEY-----\n${v}\n-----END PRIVATE KEY-----\n`;
  const hidden: [string, string][] = [
    [`SERVICE_CREDENTIALS=${JSON.stringify({ private_key: pem })}`, v],
    [`SECRET=Authorization: Bearer ${v}`, v],
    [`BUILD_tdj_20261215_release_TOKEN=-----BEGIN-${v}`, v],
    [`BUILD_tdj_20261215_release_TOKEN=${pem}`, v],
    [`[env]BUILD_tdj_20261215_release_TOKEN=${v}`, v],
    [`x=1 [env]BUILD_tdj_20261215_release_TOKEN=${v}`, v],
    [`BUILD_tdj_20261215_release_CREDENTIALS="--password ${v} --api-key=abc"`, v],
    [`[env]BUILD_tdj_20261215_release_CREDENTIALS="--password ${v} --api-key=abc"`, v],
    [`API_KEY="outer 'inner ${v}' tail"`, v],
    [`API_KEY='outer "inner ${v}" tail'`, v],
    [`API_KEY="outer \\"inner ${v}\\" tail"`, v],
    [`DB_PASSWORD='p'\\''w ${v}'`, v],
    [`{"cmd":"DB_PASSWORD=\\"two ${v}\\" ./run"}`, v],
    [`{"cmd":"DB_PASSWORD=\\"two \\\\\\"${v}\\\\\\"\\" ./run"}`, v],
    [`OUTER_TOKEN="foo INNER_PASSWORD="two ${v}" bar"`, v],
    [`BUILD_tdj_20261215_release_TOKEN=--password="two ${v}"`, v],
    [`cmd="PASSWORD=${v}" SECRET="two ${v}"`, v],
    [`BUILD_tdj_20261215_release_TOKEN=prefix${FAKE_TOKEN}suffix`, FAKE_TOKEN.slice(4)],
    [`Authorization: Bearer BUILD_tdj_20261215_release_TOKEN="two ${v}"`, v],
    [`BUILD_tdj_20261215_release_TOKEN=${FAKE_TOKEN}${pem}`, v],
    [`SECRET="unmatched_${v} next`, v],
    [`SECRET='unmatched_${v} next`, v],
    [`SECRET="unmatched --password="two ${v}"`, v],
    [`BUILD_tdj_20261215_release_TOKEN="unclosed_${v}\nnext`, v],
    [`API_KEY="-----BEGIN PRIVATE KEY-----\\n${v}\\n-----END PRIVATE KEY-----\\n"`, v],
    [`API_KEY="${pem}"`, v],
    [`BUILD_tdj_20261215_release_TOKEN='${pem}'`, v],
    [`API_KEY="key: ${pem}"`, v],
    [`[redacted]TOKEN=${v}`, v],
    [`BUILD_[redacted]_TOKEN=${v}`, v],
    [`TOKEN=[redacted]${v}`, v],
    [`[redacted]_ARGS=--password="two ${v}"`, v],
  ];
  for (const [raw, secret] of hidden) {
    const once = redactEnv(raw);
    const twice = redactEnv(once);
    expect(once).not.toContain(secret);
    expect(twice).not.toContain(secret);
  }
  const exact: [string, string][] = [
    ["BUILD_tdj_20261215_release_TOKEN=FAKE_PRIVATE_VALUE", "BUILD_[redacted]=[redacted]"],
    ["API_KEY=-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----", "API_KEY=[redacted]"],
    [`BUILD_tdj_20261215_release_ARGS=--password="two ${v}"`, "BUILD_[redacted]=--password=[redacted]"],
    [`BUILD_tdj_20261215_release_VARS=DB_PASSWORD="two ${v}"`, "BUILD_[redacted]=DB_PASSWORD=[redacted]"],
    [`cmd="PASSWORD=${v}" next="hello world"`, `cmd="PASSWORD=[redacted] next="hello world"`],
    ["BUILD_tdj_20261215_release_ARGS=plain", "BUILD_[redacted]=plain"],
  ];
  for (const [raw, want] of exact) {
    expect(redactEnv(raw)).toBe(want);
    expect(redactEnv(redactEnv(raw))).toBe(want);
  }
});

test("redactEnv stays linear on repeated secret assignments and unclosed quotes", () => {
  const start = performance.now();
  for (const s of [
    "TOKEN=".repeat(100_000),
    `TOKEN="${"TOKEN=a".repeat(50_000)}"`,
    `TOKEN="${'TOKEN=" '.repeat(50_000)}`,
    `TOKEN='${"TOKEN=' ".repeat(50_000)}`,
    `TOKEN=\\"${'TOKEN=\\" '.repeat(50_000)}`,
    `TOKEN=" ${'TOKEN=\\" '.repeat(50_000)}`,
    `TOKEN=\\" ${'TOKEN=" '.repeat(50_000)}`,
    `TOKEN="${"a".repeat(500_000)}`,
    `TOKEN='${"a".repeat(500_000)}`,
    `TOKEN=\\"${"a".repeat(500_000)}`,
    `TOKEN=\\"${"\\\\".repeat(250_000)}`,
  ]) redactEnv(s);
  expect(performance.now() - start).toBeLessThan(2000);
});

test("a quoted value cut before its closing quote hides the rest of its line, and a pane line's invisible characters cannot hide a name", () => {
  for (const raw of ['DB_PASSWORD="two FAKE_PRIVATE_VALUE\\"', 'BUILD_tdj_20261215_release_TOKEN="two FAKE_PRIVATE_VALUE\\"', "DB_PASSWORD='two FAKE_PRIVATE_VALUE'\\''"]) expect(redactEnv(raw)).not.toContain("FAKE_PRIVATE_VALUE");
  for (const line of ["BUILD_tdj_20261215_release_TOKEN\u200b=FAKE_PRIVATE_VALUE", 'DB_PASSWORD=\u200b"two FAKE_PRIVATE_VALUE"', "SECRET=Authori\u200bzation: Bearer FAKE_PRIVATE_VALUE"])
    expect(exitLines(`\n${line}\nexit status 126\n`)).not.toContain("FAKE_PRIVATE_VALUE");
  const start = performance.now();
  redactEnv('a_key="'.repeat(200_000));
  expect(performance.now() - start).toBeLessThan(2000);
});

test("text after a key block, a header or an escaped quote in a secret value is hidden", () => {
  const v = "FAKEKEY0".repeat(8);
  const pemJ = JSON.stringify(`-----BEGIN PRIVATE KEY-----\n${v}\n-----END PRIVATE KEY-----\n`).slice(1, -1);
  for (const name of ["SERVICE_CREDENTIALS", "BUILD_tdj_20261215_release_CREDENTIALS"])
    for (const value of [
      `{"private_key":"${pemJ}","client_secret":"FAKE_PRIVATE_VALUE"}`,
      `-----BEGIN OPENSSH PRIVATE KEY-----${v}-----END OPENSSH PRIVATE KEY-----:FAKE_PRIVATE_VALUE`,
      `Authorization: Bearer ${v}:FAKE_PRIVATE_VALUE`,
      '\\"abc\\"FAKE_PRIVATE_VALUE',
      `"-----BEGIN PRIVATE KEY-----\n${v}\n-----END PRIVATE KEY-----\n FAKE_PRIVATE_VALUE"`,
      `'-----BEGIN PRIVATE KEY-----\n${v}\n-----END PRIVATE KEY----- FAKE_PRIVATE_VALUE`,
      `"-----BEGIN PRIVATE KEY-----\n${v}\n-----END PRIVATE KEY-----\n FAKE_PRIVATE_VALUE`,
    ]) {
      const out = redactEnv(`${name}=${value}\nnext`);
      expect(out).not.toContain("FAKE_PRIVATE_VALUE");
      expect(out).toEndWith("\nnext");
    }
  expect(redactEnv(`TOKEN={"private_key":"-----BEGIN PRIVATE KEY-----\\n${v}\\nFAKE_PRIVATE_VALUE\nnext`)).toBe("TOKEN=[redacted]");
});

test("an escaped quote after a header, a CR or space before a key block's newline, an escaped newline before a header or in a cut key, and text glued after a closing quote are hidden", () => {
  const v = "FAKEKEY0".repeat(8);
  const pemCrlf = `-----BEGIN PRIVATE KEY-----\r\n${v}\r\n-----END PRIVATE KEY-----\r\n`;
  const hidden = [
    'CURL_SECRET_ARGS="-H \\"Authorization: Bearer abc123\\" --data FAKE_PRIVATE_VALUE"',
    'API_KEY="Authorization: Bearer abc\\"FAKE_PRIVATE_VALUE"',
    `API_KEY='${pemCrlf}FAKE_PRIVATE_VALUE'`,
    `API_KEY="-----BEGIN PRIVATE KEY-----\n${v}\n-----END PRIVATE KEY----- \n FAKE_PRIVATE_VALUE"`,
    `API_KEY=\\"${pemCrlf} FAKE_PRIVATE_VALUE`,
    'TOKEN="abc"FAKE_PRIVATE_VALUE next',
  ];
  for (const raw of hidden) {
    expect(redactEnv(raw)).not.toContain("FAKE_PRIVATE_VALUE");
    expect(redactEnv(`${raw}\nnext`)).toEndWith("\nnext");
  }
  expect(redact('{"h":"Authorization: Bearer abc\\nAuthorization: Bearer FAKE_PRIVATE_VALUE"}')).toBe('{"h":"[redacted]\\n[redacted]"}');
  expect(redact(`{"k":"-----BEGIN PRIVATE KEY-----\\r\\n${v}\\r\\n${v}"}`)).toBe('{"k":"[redacted]');
  for (const [raw, want] of [
    ['export TOKEN="x"; next', "export TOKEN=[redacted] next"],
    [`{"cmd":"OPTS=app.token=--password='two FAKE_PRIVATE_VALUE'"}`, '{"cmd":"OPTS=app.token=[redacted]'],
  ]) {
    expect(redactEnv(raw!)).toBe(want!);
    expect(redactEnv(want!)).toBe(want!);
  }
});

const PGP_BODY = Array(4).fill("FAKEPGP0".repeat(8));
const PGP = ["-----BEGIN PGP PRIVATE KEY BLOCK-----", "Version: GnuPG v2", "Comment: probe key", "", ...PGP_BODY, "=AbCd", "-----END PGP PRIVATE KEY BLOCK-----"].join("\n");

test("a PGP private key block is redacted whole, with or without armour headers, and to the end of the text when cut", () => {
  const bare = PGP.replace("Version: GnuPG v2\nComment: probe key\n\n", "");
  for (const block of [PGP, bare]) {
    expect(redact(`key:\n${block}\nafter`)).toBe("key:\n[redacted]\nafter");
    expect(redactEnv(`key:\n${block}\nafter`)).toBe("key:\n[redacted]\nafter");
    expect(redactEnv(`TOKEN=${block}\nnext`)).toBe("TOKEN=[redacted]\nnext");
  }
  for (const cut of [PGP.slice(0, PGP.indexOf("=AbCd") - 10), PGP.slice(0, PGP.indexOf("Comment") + 4), PGP.slice(0, PGP.indexOf("=AbCd") + 3)]) {
    expect(redact(`key:\n${cut}`)).toBe("key:\n[redacted]");
    expect(redactEnv(`key:\n${cut}`)).toBe("key:\n[redacted]");
  }
  const cut = PGP.slice(0, PGP.indexOf("=AbCd") - 10);
  expect(redact(JSON.stringify({ k: cut }))).toBe('{"k":"[redacted]');
  expect(redactEnv(JSON.stringify({ cmd: `API_KEY=${JSON.stringify({ k: cut })}` }))).not.toContain("FAKEPGP0");
  expect(redact(JSON.stringify({ k: cut.replace("Comment: probe key", 'Comment: "prod" C:\\keys') }))).toBe('{"k":"[redacted]');
  const begin = "-----BEGIN PGP PRIVATE KEY BLOCK-----";
  for (const f of [redact, redactEnv]) for (const raw of [`${begin}\nVersion: GnuPG v2\n\nFAKEPGP0FAK`, `${begin}\r\n\r\nFAKEPGP0FAK`, `${begin}\\nVersion: x\\r\\n\\nFAKEPGP0FAK`]) expect(f(raw)).toBe("[redacted]");
  for (const raw of [
    `${begin}\nVersion: GnuPG v2\nComment: C:\\new\\key\n\n${PGP_BODY[0]}`,
    `${begin}\nComment: path\\\nVersion: x\n\n${PGP_BODY[0]}`,
    `${begin}\nComment: ${"\\".repeat(6)}n\nVersion: x\n\n${PGP_BODY[0]}`,
  ])
    for (const text of [raw, JSON.stringify({ k: raw }), JSON.stringify(JSON.stringify({ k: raw }))]) {
      expect(redact(text)).not.toContain("FAKEPGP0");
      expect(redactEnv(text)).not.toContain("FAKEPGP0");
    }
});

test("a key of any type cut before its END hides everything after its BEGIN, a short or indented last line included", () => {
  for (const begin of ["-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN OPENSSH PRIVATE KEY-----", "-----BEGIN PGP PRIVATE KEY BLOCK-----"])
    for (const f of [redact, redactEnv]) {
      for (const short of [`${begin}\n\n${PGP_BODY[0]}\nFAKEKEY1\n=AbCd\n`, `${begin}\n${PGP_BODY[0]}\n  FAKEKEY1\n`]) {
        for (const nl of ["\n", "\r\n", "\\n", "\\r\\n", "\\\\n"]) {
          expect(f(`key: ${short.replaceAll("\n", nl)}`)).toBe("key: [redacted]");
          expect(f(JSON.stringify({ k: short.replaceAll("\n", nl) }))).toBe('{"k":"[redacted]');
        }
        expect(f(`key: ${short.trimEnd().replaceAll("\n", "\\r\\n")}${"\\r\\n".repeat(3)}`)).toBe("key: [redacted]");
        expect(f(`key: ${short}next line`)).toBe("key: [redacted]");
      }
      expect(f(`key: ${begin}\n\n${PGP_BODY[0]}\nFAKEKEY1\n=`)).toBe("key: [redacted]");
    }
  for (const f of [redact, redactEnv]) for (const nl of ["\n", "\\n"]) expect(f(`-----BEGIN PGP PRIVATE KEY BLOCK-----\nA${nl.repeat(1_000_000)}!`)).toBe("[redacted]");
});

test("a PGP block ignores an END of another key label in a comment or body, closing only at its own PGP END", () => {
  const [begin, end] = ["-----BEGIN PGP PRIVATE KEY BLOCK-----", "-----END PGP PRIVATE KEY BLOCK-----"];
  const block = [begin, "Comment: examples use -----END PRIVATE KEY-----", "", "FAKEPGP0FAK==", "=AbCd", end, "next diagnostic"].join("\n");
  for (const text of [block, JSON.stringify(block)]) {
    expect(redact(text)).not.toContain("FAKEPGP0");
    expect(redactEnv(text)).toContain("next diagnostic");
  }
  expect(exitLines(`\n${begin}\nFAKEPGP0\n-----END PRIVATE KEY-----\nFAKEPGP2\nexit status 1\n`)).toBe("exit status 1");
});

test("an Authorization header JSON-escaped at any depth keeps no credential", () => {
  let v: unknown = { Authorization: "Bearer abc123", next: "kept" };
  for (let depth = 0; depth < 4; depth++) {
    v = JSON.stringify(v);
    for (const f of [redact, redactEnv]) expect([f(v as string).includes("abc123"), f(v as string).includes("kept")]).toEqual([false, true]);
  }
});

test("exitLines pairs PGP key markers: a whole block is redacted and a cut one is dropped from its BEGIN to the end of the pane", () => {
  expect(exitLines(`\nbefore\n${PGP}\nerr\nexit status 1\n`)).toBe("before\n[redacted]\nerr\nexit status 1");
  expect(exitLines(`\nbefore\n${PGP.slice(0, -40)}\nerr\nexit status 1\n`)).toBe("before\nexit status 1");
  expect(exitLines(`\n${PGP.split("\n").slice(3).join("\n")}\nerr\nexit status 1\n`)).toBe("err\nexit status 1");
});

test("exitLines and the stall note pair a BEGIN only with an END of its own kind, so a cut key's short last line is dropped", () => {
  const pane = ["top row", "-----BEGIN PRIVATE KEY-----", "FAKEPEM1FAKEPEM1FAKEPEM1", "SHORT_TAIL", "log: -----END PGP PRIVATE KEY BLOCK-----", "exit status 1", ""].join("\n");
  expect(exitLines(pane)).toBe("exit status 1");
  expect(paneExcerpt(pane)).toBeUndefined();
});

test("BEGIN/END pairing compares the full key label across redact, redactEnv, exitLines, paneText and Authorization headers", () => {
  const mismatched = [
    ["-----BEGIN RSA PRIVATE KEY-----", "FAKERSA0", "-----END OPENSSH PRIVATE KEY-----", "FAKERSA1"].join("\n"),
    ["-----BEGIN PRIVATE KEY-----", "FAKEPEM0", "-----END RSA PRIVATE KEY-----", "FAKEPEM1"].join("\n"),
    ["-----BEGIN OPENSSH PRIVATE KEY-----", "FAKEOSH0", "-----END PRIVATE KEY-----", "FAKEOSH1"].join("\n"),
    ["-----BEGIN PGP PRIVATE KEY BLOCK-----", "FAKEPGP0", "-----END PRIVATE KEY-----", "FAKEPGP1"].join("\n"),
  ];
  for (const raw of mismatched) {
    for (const f of [redact, redactEnv]) {
      expect(f(raw)).toBe("[redacted]");
      expect(f(`Authorization: Bearer ${raw}`)).toBe("[redacted]");
    }
    expect(exitLines(`top\nbefore\n${raw}\nexit status 1\n`)).toBe("before\nexit status 1");
    expect(paneExcerpt(`top\nbefore\n${raw}`)).toBe("before");
    expect(paneExcerpt(`top\n${raw}`)).toBeUndefined();
  }
  const matched = ["-----BEGIN OPENSSH PRIVATE KEY-----", "FAKEOSH0", "-----END OPENSSH PRIVATE KEY-----", "after"].join("\n");
  expect(redact(matched)).toBe("[redacted]\nafter");
  expect(redactEnv(matched)).toBe("[redacted]\nafter");
  expect(exitLines(`top\n${matched}\nexit status 1\n`)).toBe("[redacted]\nafter\nexit status 1");
  expect(paneExcerpt(`top\n${matched}`)).toBe("[redacted]\nafter");
});

test("paneText and exitLines drop a PGP body whose BEGIN scrolled out, even when its END is indented, prefixed, space-padded, CRLF-terminated or in JSON", () => {
  const cases = [
    ["first continuation", "  FAKEPGP0", "  =AbCd", "  -----END PGP PRIVATE KEY BLOCK-----", "waiting"].join("\n"),
    ["first continuation", "  FAKEPGP0", "  =AbCd", "  ⎿ -----END PGP PRIVATE KEY BLOCK-----", "waiting"].join("\n"),
    ["first continuation", "FAKEPGP0", "=AbCd", "-----END PGP PRIVATE KEY BLOCK-----   ", "waiting"].join("\n"),
    ["first continuation", "FAKEPGP0", "=AbCd", "-----END PGP PRIVATE KEY BLOCK-----", "waiting"].join("\r\n"),
  ];
  for (const rows of cases) {
    expect(paneExcerpt(rows)).toBe("waiting");
    expect(exitLines(`${rows}\nexit status 1\n`)).toBe("waiting\nexit status 1");
  }
  const jsonTail = 'first continuation\nFAKEPGP0\\n=AbCd\\n-----END PGP PRIVATE KEY BLOCK-----"';
  expect(paneExcerpt(jsonTail)).toBeUndefined();
  expect(exitLines(`${jsonTail}\nexit status 1\n`)).toBe("exit status 1");
});

test("the 64 KiB body bound counts everything between BEGIN and END markers for PGP and PEM alike", () => {
  for (const label of ["PGP PRIVATE KEY BLOCK", "RSA PRIVATE KEY"]) {
    const over = [`-----BEGIN ${label}-----`, "A".repeat(65_535), `-----END ${label}-----`, "after"].join("\n");
    const fit = [`-----BEGIN ${label}-----`, "A".repeat(65_534), `-----END ${label}-----`, "after"].join("\n");
    for (const f of [redact, redactEnv]) {
      expect(f(over)).toBe("[redacted]");
      expect(f(fit)).toBe("[redacted]\nafter");
    }
    expect(paneExcerpt(`top\n${over}`)).toBe("[redacted]");
    expect(exitLines(`top\n${over}\nexit status 1\n`)).toBe("[redacted]\nexit status 1");
    expect(paneExcerpt(`top\n${fit}`)).toBe("[redacted]\nafter");
    expect(exitLines(`top\n${fit}\nexit status 1\n`)).toBe("[redacted]\nafter\nexit status 1");
  }
});

test("redactEnv stays fast on 1M-char inputs with quoted assignments inside or after a PGP block", () => {
  const n = 1_000_000;
  const footer = "-----END PGP PRIVATE KEY BLOCK-----";
  const tail = `${"x".repeat(n)}"`;
  const afterQuotedFooter = ["-----BEGIN PGP PRIVATE KEY BLOCK-----", `${footer} is a marker example ${'KEY=" '.repeat(n / 1000)}`, "", "AQIDBA==", footer, tail].join("\n");
  const insideComment = ["-----BEGIN PGP PRIVATE KEY BLOCK-----", `Comment: ${'KEY=" '.repeat(n / 1000)}`, "", "AQIDBA==", footer, tail].join("\n");
  const start = performance.now();
  expect(redactEnv(afterQuotedFooter)).toBe(`[redacted] is a marker example KEY=[redacted]\n\nAQIDBA==\n${footer}\n${tail}`);
  expect(redactEnv(insideComment)).toBe("[redacted]");
  expect(performance.now() - start).toBeLessThan(1000);
});

test("1M-char repeated BEGINs, near-matching ENDs, back-to-back blocks, spaces and escaped breaks stay linear and under JSC match limits", () => {
  const cases: [string, (out: string) => boolean][] = [
    ["-----BEGIN RSA PRIVATE KEY-----".repeat(35_000), (o) => o === "[redacted]"],
    ["-----BEGIN PGP PRIVATE KEY BLOCK-----".repeat(30_000), (o) => o === "[redacted]"],
    [`-----BEGIN RSA PRIVATE KEY-----\n${"-----END OPENSSH PRIVATE KEY-----\n".repeat(30_000)}SECRET`, (o) => o === "[redacted]"],
    [`-----BEGIN PRIVATE KEY-----\n${"-----END RSA PRIVATE KEY-----\n".repeat(35_000)}SECRET`, (o) => o === "[redacted]"],
    [`-----BEGIN PGP PRIVATE KEY BLOCK-----\n${"-----END PRIVATE KEY-----\n".repeat(30_000)}SECRET`, (o) => o === "[redacted]"],
    [`-----BEGIN RSA PRIVATE KEY-----\n${"-----END RSA PRIVATE KEY----X\n".repeat(35_000)}SECRET`, (o) => o === "[redacted]"],
    [`-----BEGIN PGP PRIVATE KEY BLOCK-----\n${"-----END PGP PRIVATE KEY BLOCK----X\n".repeat(30_000)}SECRET`, (o) => o === "[redacted]"],
    ["-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n".repeat(15_000), (o) => o === "[redacted]\n".repeat(15_000)],
    ["-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK-----\n".repeat(13_000), (o) => o === "[redacted]\n".repeat(13_000)],
    [`-----BEGIN RSA PRIVATE KEY-----${" ".repeat(1_000_000)}!`, (o) => o === "[redacted]"],
    [`-----BEGIN PGP PRIVATE KEY BLOCK-----${"\\n".repeat(500_000)}!`, (o) => o === "[redacted]"],
  ];
  const start = performance.now();
  for (const [input, check] of cases) for (const f of [redact, redactEnv]) expect(check(f(input))).toBe(true);
  expect(performance.now() - start).toBeLessThan(4000);
});

test("a header whose credential starts with a key header, or whose quotes are escaped, keeps no part of its credential", () => {
  for (const f of [redact, redactEnv]) {
    expect(f("Authorization: Bearer -----BEGIN PRIVATE KEY-----FAKE")).toBe("[redacted]");
    expect(f("Authorization: Bearer -----BEGIN PRIVATE KEY-----FAKE next")).toBe("[redacted]");
    expect(f("Authorization: Bearer -----BEGIN PRIVATE KEY----- next")).toBe("[redacted]");
    for (const raw of ['{\\"Authorization\\": \\"Bearer abc123\\"}', "{\\'Authorization\\': \\'Bearer abc123\\'}", JSON.stringify(JSON.stringify({ headers: { Authorization: "Bearer abc123" } }))]) expect(f(raw)).not.toContain("abc123");
  }
  expect(redactEnv("TOKEN=a keep Authorization: Bearer -----BEGIN PRIVATE KEY-----FAKE")).toBe("TOKEN=[redacted] keep [redacted]");
});

test("redactEnv: each given value is redacted wherever it occurs, overlapping or inside a token shape or an assignment, and an empty value is ignored", () => {
  expect(redactEnv("conn postgres://u:FAKEPW@h/db failed; FAKEPW again", ["postgres://u:FAKEPW@h/db", "FAKEPW", ""])).toBe("conn [redacted] failed; [redacted] again");
  expect(redactEnv("aaaa", ["aaa"])).toBe("[redacted]");
  expect(redactEnv("DB_TOKEN=xFAKEVALUEx and URL=FAKEVALUE", ["FAKEVALUE"])).toBe("DB_TOKEN=[redacted] and URL=[redacted]");
  expect(exitLines("top\nuse FAKEVALUE\nexit status 1\n", ["FAKEVALUE"])).toBe("use [redacted]\nexit status 1");
  expect(noteExcerpt("use FAKE\u001b[1mVALUE", ["FAKEVALUE"])).toBe("use [redacted]");
  expect(redactEnv('TOKEN="failed with FAKEVALUE\nkeep the diagnostic\nlast', ["FAKEVALUE"])).toBe("TOKEN=[redacted]\nkeep the diagnostic\nlast");
});

test("noteExcerpt: an e-mail address is hidden wherever it stands, and what only looks like one is kept", () => {
  for (const [s, want] of [
    ["Signed in as ann.b+x@example.com (Pro)", "Signed in as [redacted] (Pro)"],
    ['{"email":"ann@mail.example.co.uk"}', '{"email":"[redacted]"}'],
    ["Account:ann@example.com, <jané@exämple.com>.", "Account:[redacted], <[redacted]>."],
    ["ann@example.com's Organization", "[redacted]'s Organization"],
    ["ann@example.com: signed in", "[redacted]: signed in"],
    ["ann@example.com.png ann@2x.com ann@next.js.org, ann@js.io.", "[redacted] [redacted] [redacted], [redacted]."],
    ["ann@example.xn--p1ai", "[redacted]"],
    ["git@acme.org alex@123.45example.org alex@1.2.example.org", "[redacted] [redacted] [redacted]"],
  ])
    expect(noteExcerpt(s)).toBe(want);
  for (const s of [
    "git@github.com:acme/web.git",
    "deploy@git.example.com:acme/web.git",
    "ssh://ann@git.example.com/acme/web.git",
    "git@github.com: Permission denied (publickey).",
    "npm pack: web@1.2.3.tgz",
    "ann@build: command not found",
    "ann@build.example.com: Permission denied (publickey).",
    "root@db.internal",
    "actions/checkout@v4.1.2 react@19.0.0-rc.next @types/node@22.1.0",
    "Co-authored-by: Claude <noreply@anthropic.com>",
    "@app.route x@y",
    "icon@2x.png, logo@3x.webp and foo@next.js.",
  ])
    expect(noteExcerpt(s)).toBe(s);
});

test("noteExcerpt: hiding e-mail addresses stays linear on long rows of address characters", () => {
  const at = performance.now();
  for (const s of ["a".repeat(200_000), "a.".repeat(100_000), "a@".repeat(100_000), `a@${"a.".repeat(100_000)}`, "a@a.a ".repeat(40_000)]) noteExcerpt(s);
  expect(performance.now() - at).toBeLessThan(5_000);
});

test("a pane's rows lose the plan an agent's banner names, and the rows of the prompt it shows", () => {
  const prompt = "You work on ticket gh-1.\n\nFix the login page so that a wrong password shows an error, then push.\n";
  const pane = ["cut", "Antigravity CLI  ann@example.com (Google AI Pro)", "│ > You work on ticket gh-1.                 │", "│ Fix the login page so that a wrong         │", "│ password shows an error, then push.        │", "Connecting…", "push."].join("\n");
  expect(paneExcerpt(pane, [], [], prompt)).toBe("Antigravity CLI  [redacted] ([redacted])\nConnecting…\npush.");
});

test("a pane's rows of a prompt that holds an address, a value or a plan are left out, wrapped inside the address too", () => {
  const prompt = "Roll out private feature GREENSTUFF for ann@example.com tomorrow, on Claude Max with FAKEVALUE set\n";
  for (const rows of [prompt.trim(), "Roll out private feature GREENSTUFF for ann@exam\nple.com tomorrow, on\nClaude Max with FAKEVALUE set"]) expect(paneExcerpt(`cut\n${rows}\nConnecting…`, ["FAKEVALUE"], [], prompt)).toBe("Connecting…");
});

test("noteExcerpt: the home directory, by either name of a linked one, becomes ~ after redaction, in its dashed form too, and a longer or nested path is kept", () => {
  const f = (s: string, values?: string[]) => noteExcerpt(s, values, [["/home/ann", "~"]]);
  expect(f("cd /home/ann && cat '/home/ann/a.txt' file:///home/ann/b")).toBe("cd ~ && cat '~/a.txt' file://~/b");
  expect(f(String.raw`{"out":"x\n/home/ann/a"}`)).toBe(String.raw`{"out":"x\n~/a"}`);
  for (const kept of ["/home/ann2/x", "/home/ann-b/x", "/mnt/home/ann/x"]) expect(f(kept)).toBe(kept);
  expect(f("open /home/ann/FAKEVALUE", ["/home/ann/FAKEVALUE"])).toBe("open [redacted]");
  expect(f("/tmp/claude-1000/-home-ann--t3-web/a /home/ann/.claude/projects/-home-ann/b.jsonl")).toBe("/tmp/claude-1000/~--t3-web/a ~/.claude/projects/~/b.jsonl");
  for (const kept of ["/x/-home-ann2-web", "/x/-mnt-home-ann-web"]) expect(f(kept)).toBe(kept);
  expect(noteExcerpt("/tmp/-home-ann-b-web/a", [], [["/home/ann.b", "~"]])).toBe("/tmp/~-web/a");
  expect(noteExcerpt("find -root /root/a", [], [["/root", "~"]])).toBe("find -root ~/a");
  expect(noteExcerpt("ls / /tmp", [], [["/", "~"]])).toBe("ls / /tmp");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tender-home-")));
  try {
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"));
    expect(noteExcerpt(`${dir}/link/a ${dir}/real/b`, [], [[join(dir, "link"), "~"]])).toBe("~/a ~/b");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("noteExcerpt's home: a symlink that prefixes its target, a trailing slash, and an underscore after the dashed form", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "home-")));
  mkdirSync(join(dir, "ann-corp"));
  symlinkSync(join(dir, "ann-corp"), join(dir, "ann"));
  const dashed = join(dir, "ann-corp").replace(/[^a-zA-Z0-9]/g, "-");
  expect(noteExcerpt(`x ${dashed}-src`, [], [[join(dir, "ann"), "~"]])).toBe("x ~-src");
  expect(noteExcerpt("x -home-ann-src -home-ann_backup", [], [["/home/ann/", "~"]])).toBe("x ~-src -home-ann_backup");
  expect(noteExcerpt("find -root--foo", [], [["/root/", "~"]])).toBe("find -root--foo");
  rmSync(dir, { recursive: true, force: true });
});

test("noteExcerpt's directories: each becomes its label, dashed too, and a label's $ is literal", () => {
  const dirs: [string, string][] = [["/home/ann", "~"], ["/data/ann/ws", "<ws>"], ["/data/ann/src", "$&"]];
  expect(noteExcerpt("/home/ann/a /data/ann/ws/acme/b /tmp/claude-1000/-data-ann-ws-acme/c /data/ann/src/d /data/ann/ws2", [], dirs)).toBe("~/a <ws>/acme/b /tmp/claude-1000/<ws>-acme/c $&/d /data/ann/ws2");
});

test("noteExcerpt's directories: the longest one that matches wins whatever the order, and one inside another that is listed first stays under that one's label", () => {
  const dirs: [string, string][] = [["/home/ann", "~"], ["/srv/r/acme/web", "<web>"], ["/srv/r/acme/web-api", "<api>"], ["/home/ann-corp-secret/ws", "<ws>"], ["/home/ann/src/x", "<x>"], ["/srv/r", "<repos>"]];
  expect(noteExcerpt("/tmp/-home-ann-corp-secret-ws-acme/a /home/ann-corp-secret/ws/b", [], dirs)).toBe("/tmp/<ws>-acme/a <ws>/b");
  expect(noteExcerpt("/tmp/-srv-r-acme-web-api/a /tmp/-srv-r-acme-web-src/b /srv/r/acme/web-api /srv/r/acme/web /srv/r/acme/old", [], dirs)).toBe("/tmp/<api>/a /tmp/<web>-src/b <api> <web> <repos>/acme/old");
  expect(noteExcerpt("/home/ann/src/x/a /tmp/-home-ann-src-x/b", [], dirs)).toBe("~/src/x/a /tmp/~-src-x/b");
});
