import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { intakeRunner } from "../src/node/intake-run";
import type { Grant } from "../src/node/tender";
import { INTAKE_CMD_MS } from "../src/session/intake";
import { INTAKE_OWNER } from "../src/session/windows";
import { config, fakeIo, root, useTempRoot } from "./helpers";

useTempRoot();

const grant = { task: { id: "T-7" }, attempt_id: 2, fence: 1, taken: [], at: Date.now() } as unknown as Grant;
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(5);
};

const setup = (gaveBack: string[] = []) => {
  const cfg = config({ workspaceRoot: root });
  const posts: [string, object][] = [];
  const { io, logs } = fakeIo();
  const run = intakeRunner(cfg, io, {
    post: async (path, body = {}) => (posts.push([path, body]), { state: "working", requeue_ms: INTAKE_CMD_MS + 60_000 }),
    renew: () => [],
    grantOf: (g) => ({ task: g.task.id }),
    refused: () => false,
    serial: (f) => f(),
    giveBack: async (_, reason) => void gaveBack.push(reason),
    granted: new Map(),
  });
  return { cfg, posts, run, logs };
};

test("an intake grant runs in its own attempt dir once the hub has it working, reports its answer, and frees the dir", async () => {
  const { cfg, posts, run } = setup();
  let ran = "";
  expect(run.intake(grant, async (dir) => ((ran = dir), { verdict: { reply: 1 } }))).toBeUndefined();
  await until(() => run.intakes.size === 0);
  expect([ran, posts.map(([p, b]) => [p, "outcome" in b ? b.outcome : Object.keys(b).at(-1)])]).toEqual([join(root, ".intake", "T-7.2"), [["/v1/tasks/T-7/report", "working"], ["/v1/tasks/T-7/report", "verdict"]]]);
  expect(readdirSync(join(cfg.workspaceRoot, ".intake"))).toEqual([]);
});

test("the runner log has one line for the claim and one for the recorded answer, a result or a verdict", async () => {
  for (const answer of [{ result: { findings: [], rechecks: [] } }, { verdict: { reply: 1 } }]) {
    const { run, logs } = setup();
    run.intake(grant, async () => answer);
    await until(() => run.intakes.size === 0);
    expect(logs).toEqual([expect.stringMatching(/^claimed T-7: intake/), expect.stringMatching(new RegExp(`^reported T-7: intake ${Object.keys(answer)[0]} recorded$`))]);
  }
});

test("a typed timeout the hub accepts is logged as timed out, not as a recorded answer", async () => {
  for (const answer of [{ result: { error: "slow", timeout: true, rechecks: [] } }, { verdict: { error: "slow", timeout: true } }]) {
    const { run, logs } = setup();
    run.intake(grant, async () => answer);
    await until(() => run.intakes.size === 0);
    expect(logs).toEqual([expect.stringMatching(/^claimed T-7: intake/), expect.stringMatching(/^reported T-7: intake run timed out/)]);
  }
});

test("a failed run is given back with its whole error, since a cut before the redaction could split a token", async () => {
  const gaveBack: string[] = [];
  const { run } = setup(gaveBack);
  const error = `${"x".repeat(470)} ghp_${"a".repeat(36)}`;
  run.intake(grant, async () => {
    throw new Error(error);
  });
  await until(() => gaveBack.length > 0);
  expect(gaveBack).toEqual([`intake run failed: ${error}`]);
});

test("the sweep removes only attempt dirs this runner marked, done or not", () => {
  const { run } = setup();
  const at = (name: string, owned: boolean) => {
    const dir = join(root, ".intake", name);
    mkdirSync(dir, { recursive: true });
    if (owned) writeFileSync(join(dir, INTAKE_OWNER), "");
    return dir;
  };
  const [marked, done, foreign] = [at("T-1.1", true), at("T-2.1.done", true), at("T-3.1", false)];
  run.sweepIntake();
  expect([existsSync(marked), existsSync(done), existsSync(foreign)]).toEqual([false, false, true]);
});

test("an attempt dir goes though its run left a read-only dir in it", async () => {
  const { cfg, run, logs } = setup();
  run.intake(grant, async (dir) => {
    mkdirSync(join(dir, "mod"));
    writeFileSync(join(dir, "mod", "f"), "");
    chmodSync(join(dir, "mod"), 0o500);
    return { verdict: { reply: 1 } };
  });
  await until(() => run.intakes.size === 0 && !readdirSync(join(cfg.workspaceRoot, ".intake")).length);
  expect(readdirSync(join(cfg.workspaceRoot, ".intake"))).toEqual([]);
  expect(logs.filter((l) => l.includes("not removed"))).toEqual([]);
});
