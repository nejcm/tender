import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, readdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jsonBytes, MAX_RESULT, MAX_STATE, parseResult } from "../src/intake-protocol";
import { runIntake } from "../src/session/intake";
import { TENDER_DIR } from "../src/util";
import { config, fakeIo, repoFiles, root, useTempRoot } from "./helpers";

useTempRoot();

const RULE = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n";
const collecting = (a: string[]) => a.some((x) => x.endsWith("/errs.sh")) && !a.includes("--recheck");

test("runIntake never throws: a bad recheck is that key's error, a failed collect the result's, and both parse as a result", async () => {
  repoFiles["config.yaml"] = RULE;
  const cfg = config();
  let collect = { out: '{"key":"a","title":"A","body":""}' } as { code?: number; out?: string; err?: string };
  const { io } = fakeIo((a) => (!a.some((x) => x.endsWith("/errs.sh")) ? undefined : a.includes("--recheck") ? (a.at(-1) === "x" ? { out: "nope" } : { out: '{"state":"gone"}' }) : collect));
  const run = { rule: "acme/web:errs", rechecks: [{ key: "x", done_at: "2026-01-01T00:00:00.000Z" }, { key: "y", done_at: "2026-01-01T00:00:00.000Z" }] };
  const ok = await runIntake(cfg, io, TENDER_DIR, run);
  expect(ok).toEqual({ findings: [{ key: "a", title: "A", body: "", facts: {} }], state: "", rechecks: [{ key: "x", error: "recheck: not one JSON line" }, { key: "y", state: "gone", detail: "" }] });
  expect(parseResult(ok)).toEqual(ok);
  collect = { code: 1, err: "boom" };
  const failed = await runIntake(cfg, io, TENDER_DIR, run);
  expect(failed).toMatchObject({ error: ".tender/intake/errs.sh exited 1: boom" });
  expect(parseResult(failed)).toEqual(failed);
  expect(await runIntake(cfg, io, TENDER_DIR, { rule: "acme/api:errs", rechecks: [] })).toEqual({ error: "acme/api:errs: not a repo of this runner", rechecks: [] });
});

test("state: the script starts from the hub's state in a scratch file the runner drops, and the result carries its next state", async () => {
  repoFiles["config.yaml"] = RULE;
  const seen: string[] = [];
  const { io } = fakeIo((a) => {
    if (!collecting(a)) return;
    const file = a[a.indexOf("--allow-file") + 1]!;
    seen.push(readFileSync(file, "utf8"));
    writeFileSync(file, "next");
    return { out: "" };
  });
  const r = await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] }, Buffer.from("prev").toString("base64"));
  expect(seen).toEqual(["prev"]);
  expect(r).toEqual({ findings: [], state: Buffer.from("next").toString("base64"), rechecks: [] });
  expect(readdirSync(join(root, ".intake/acme/web"))).toEqual([]);
  expect(existsSync(join(root, ".intake/acme/web/errs.state"))).toBe(false);
});

test("a script that runs out of time is a typed timeout; one exiting 124 on its own is a plain failure", async () => {
  repoFiles["config.yaml"] = RULE;
  let res = { code: 124, err: "nono run timed out after 300s" };
  const { io } = fakeIo((a) => (collecting(a) ? res : undefined));
  const run = { rule: "acme/web:errs", rechecks: [] };
  const out = await runIntake(config(), io, TENDER_DIR, run);
  expect(out).toMatchObject({ timeout: true });
  expect(parseResult(out)).toEqual(out);
  res = { code: 124, err: "gave up" };
  expect(await runIntake(config(), io, TENDER_DIR, run)).not.toHaveProperty("timeout");
});

test("a result over MAX_RESULT bytes once escaped is reported as a bounded error that keeps its recheck answers", async () => {
  repoFiles["config.yaml"] = RULE;
  // Each control character is one byte of stdout and six of JSON.
  const lines = Array.from({ length: 100 }, (_, i) => JSON.stringify({ key: `k${i}`, title: "t", body: "\u0001".repeat(2000) })).join("\n");
  const { io } = fakeIo((a) => (!a.some((x) => x.endsWith("/errs.sh")) ? undefined : a.includes("--recheck") ? { out: '{"state":"gone"}' } : { out: lines }));
  const out = await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [{ key: "x", done_at: "2026-01-01T00:00:00.000Z" }] });
  expect("error" in out && out.error).toEndWith(`bytes of JSON, at most ${MAX_RESULT}`);
  expect(out.rechecks).toEqual([{ key: "x", state: "gone", detail: "" }]);
  expect(jsonBytes(out)).toBeLessThan(MAX_RESULT);
  expect(parseResult(out)).toEqual(out);
});

test("a state file over MAX_STATE fails the run before it is read", async () => {
  repoFiles["config.yaml"] = RULE;
  const { io } = fakeIo((a) => {
    if (!collecting(a)) return;
    truncateSync(a[a.indexOf("--allow-file") + 1]!, MAX_STATE + 1);
    return { out: "" };
  });
  const read = spyOn(fs, "readFileSync");
  const out = await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] });
  expect(out).toEqual({ error: `state: ${MAX_STATE + 1} bytes, at most ${MAX_STATE}`, rechecks: [] });
  expect(read.mock.calls.filter(([f]) => String(f).endsWith("/state"))).toEqual([]);
  read.mockRestore();
});
