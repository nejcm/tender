import { expect, test } from "bun:test";
import { exitLines, redact, redactEnv, redactLeaves, TOKEN_SHAPES } from "../src/redact";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_TOKEN } from "./helpers";

const SHORTEST = [
  `ghp_${"a".repeat(20)}`,
  `github_pat_${"a".repeat(20)}`,
  `sk-${"a".repeat(19)}1`,
  `AKIA${"A".repeat(16)}`,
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
    "xoxp-123456789012-123456789012-abcdef",
    `lin_api_${"Ab1".repeat(14)}`,
    ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join("."),
    `tdj_${"Ab1-_".repeat(4)}`,
    `tdp_${"Ab1-".repeat(8)}`,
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

test("a key block is redacted whole across lines, and to the end when cut before its end line", () => {
  const block = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nIBAAK\n-----END RSA PRIVATE KEY-----";
  expect(redact(`key:\n${block}\nafter`)).toBe("key:\n[redacted]\nafter");
  expect(redact(`Authorization: Bearer ${block}\nafter`)).toBe("[redacted]\nafter");
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join(".");
  expect(redact(`the -----BEGIN PRIVATE KEY-----\n${jwt}\nnext`)).toBe("the [redacted]\n[redacted]\nnext");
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
  expect(redact("paste the -----BEGIN PRIVATE KEY----- line, then the rest.")).toBe("paste the [redacted] line, then the rest.");
  expect(redact("look for -----BEGIN OPENSSH PRIVATE KEY----- in the file\n\nAnd then a lot of important text follows here. More.")).toBe("look for [redacted] in the file\n\nAnd then a lot of important text follows here. More.");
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
    [["tdr_"], 43],
    [["tdj_"], 20],
    [["tdp_"], 32],
  ];
  for (const [prefixes, n] of floors) {
    for (const p of prefixes) {
      expect(redact(`x${p}1${"a".repeat(n - 1)}`)).toBe("x[redacted]");
      expect(redact(`x${p}1${"a".repeat(n - 2)}`)).toBe(`x${p}1${"a".repeat(n - 2)}`);
    }
  }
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
  expect(redactEnv("BUILD_tdj_20261215_release_TOKEN=FAKE_PRIVATE_VALUE")).toBe("BUILD_[redacted]=[redacted]");
  expect(redactEnv("API_KEY=-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----")).toBe("API_KEY=[redacted]");
  const v = "FAKEKEY0".repeat(8);
  const pem = `-----BEGIN PRIVATE KEY-----\n${v}\n-----END PRIVATE KEY-----\n`;
  for (const raw of [`SERVICE_CREDENTIALS=${JSON.stringify({ private_key: pem })}`, `SECRET=Authorization: Bearer ${v}`, `BUILD_tdj_20261215_release_TOKEN=-----BEGIN-${v}`, `BUILD_tdj_20261215_release_TOKEN=${pem}`, `[env]BUILD_tdj_20261215_release_TOKEN=${v}`, `x=1 [env]BUILD_tdj_20261215_release_TOKEN=${v}`, `BUILD_tdj_20261215_release_CREDENTIALS="--password ${v} --api-key=abc"`, `[env]BUILD_tdj_20261215_release_CREDENTIALS="--password ${v} --api-key=abc"`]) expect(redactEnv(raw)).not.toContain(v);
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
  const prefixes = ["ghp_", "github_pat_", "sk-", "AKIA", "xoxb-", "lin_api_", "eyJ", "tdr_", "Authorization: Bearer "];
  const runs = prefixes.flatMap((p) => ["", "-", "_", ".", "a-", "Aa1_-"].map((sep) => (p + sep).repeat(Math.ceil(2 ** 20 / (p + sep).length))));
  const start = performance.now();
  for (const s of [...runs, "eyJ-".repeat(260_000), `eyJabcdefg.${"eyJ-".repeat(260_000)}`]) redactEnv(s);
  expect(performance.now() - start).toBeLessThan(2000);
});

test("one key header followed by over 1 MiB with no END line is redacted fast, and a whole block after it still goes", () => {
  const start = performance.now();
  const got = redact(`-----BEGIN PRIVATE KEY----- ${"word ".repeat(280_000)}-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----`);
  expect(performance.now() - start).toBeLessThan(2000);
  expect(got).toEndWith(" [redacted]");
  expect(got).not.toContain("MIIEow");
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

test("exitLines: the banner filter stays linear in the pane's size when its end line is missing", () => {
  const raw = `\n${"  nono v0.81.0\n  Capabilities:\n".repeat(20_000)}exit status 1\n`;
  const t = performance.now();
  exitLines(raw);
  expect(performance.now() - t).toBeLessThan(500);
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
    ["BUILD_tdj_20261215_release_TOKEN=FAKE_PRIVATE_VALUE", "FAKE_PRIVATE_VALUE"],
    [`SERVICE_CREDENTIALS=${JSON.stringify({ private_key: pem })}`, v],
    [`SECRET=Authorization: Bearer ${v}`, v],
    [`BUILD_tdj_20261215_release_TOKEN=-----BEGIN-${v}`, v],
    [`BUILD_tdj_20261215_release_TOKEN=${pem}`, v],
    [`[env]BUILD_tdj_20261215_release_TOKEN=${v}`, v],
    [`x=1 [env]BUILD_tdj_20261215_release_TOKEN=${v}`, v],
    [`BUILD_tdj_20261215_release_CREDENTIALS="--password ${v} --api-key=abc"`, v],
    [`[env]BUILD_tdj_20261215_release_CREDENTIALS="--password ${v} --api-key=abc"`, v],
    [`BUILD_tdj_20261215_release_ARGS=--password="two ${v}"`, v],
    [`BUILD_tdj_20261215_release_VARS=DB_PASSWORD="two ${v}"`, v],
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
  for (const raw of ['DB_PASSWORD="two FAKE_PRIVATE_VALUE\\"', 'BUILD_tdj_20261215_release_TOKEN="two FAKE_PRIVATE_VALUE\\"', "DB_PASSWORD='two FAKE_PRIVATE_VALUE'\\''"]) {
    expect(redactEnv(raw)).not.toContain("FAKE_PRIVATE_VALUE");
    expect(redactEnv(`${raw}\nnext line`)).toEndWith("\nnext line");
  }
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
      `{"private_key":"-----BEGIN PRIVATE KEY-----\\n${v}\\nFAKE_PRIVATE_VALUE`,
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
  expect(redact(`{"k":"-----BEGIN PRIVATE KEY-----\\r\\n${v}\\r\\n${v}"}`)).toBe('{"k":"[redacted]"}');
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
  expect(redact(JSON.stringify({ k: cut }))).toBe('{"k":"[redacted]"}');
  expect(redactEnv(JSON.stringify({ cmd: `API_KEY=${JSON.stringify({ k: cut })}` }))).not.toContain("FAKEPGP0");
  expect(redact(JSON.stringify({ k: cut.replace("Comment: probe key", 'Comment: "prod" C:\\keys') }))).toBe('{"k":"[redacted]"}');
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
  expect(redact("look for -----BEGIN PRIVATE KEY-----\nError: no such file")).toBe("look for [redacted]\nError: no such file");
  expect(redact("expected -----BEGIN PRIVATE KEY----- header")).toBe("expected [redacted] header");
});

test("exitLines pairs PGP key markers: a whole block is redacted and a cut one is dropped from its BEGIN to the end of the pane", () => {
  expect(exitLines(`\nbefore\n${PGP}\nerr\nexit status 1\n`)).toBe("before\n[redacted]\nerr\nexit status 1");
  expect(exitLines(`\nbefore\n${PGP.slice(0, -40)}\nerr\nexit status 1\n`)).toBe("before\nexit status 1");
  expect(exitLines(`\n${PGP.split("\n").slice(3).join("\n")}\nerr\nexit status 1\n`)).toBe("err\nexit status 1");
});

test("a header whose credential starts with a key header, or whose quotes are escaped, keeps no part of its credential", () => {
  for (const f of [redact, redactEnv]) {
    expect(f("Authorization: Bearer -----BEGIN PRIVATE KEY-----FAKE")).toBe("[redacted]");
    expect(f("Authorization: Bearer -----BEGIN PRIVATE KEY-----FAKE next")).toBe("[redacted] next");
    expect(f("Authorization: Bearer -----BEGIN PRIVATE KEY----- next")).toBe("[redacted] next");
    for (const raw of ['{\\"Authorization\\": \\"Bearer abc123\\"}', "{\\'Authorization\\': \\'Bearer abc123\\'}", JSON.stringify(JSON.stringify({ headers: { Authorization: "Bearer abc123" } }))]) expect(f(raw)).not.toContain("abc123");
  }
  expect(redactEnv("TOKEN=a keep Authorization: Bearer -----BEGIN PRIVATE KEY-----FAKE")).toBe("TOKEN=[redacted] keep [redacted]");
});
