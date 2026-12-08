import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { intakeRunner } from "../src/node/intake-run";
import type { Grant } from "../src/node/tender";
import { INTAKE_CMD_MS } from "../src/session/intake";
import { INTAKE_OWNER } from "../src/session/launcher";
import { config, fakeIo, root, useTempRoot } from "./helpers";

useTempRoot();

const grant = { task: { id: "T-7" }, attempt_id: 2, fence: 1, taken: [], at: Date.now() } as unknown as Grant;
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(5);
};

const setup = () => {
  const cfg = config({ workspaceRoot: root });
  const posts: [string, object][] = [];
  const run = intakeRunner(cfg, fakeIo().io, {
    post: async (path, body = {}) => (posts.push([path, body]), { state: "working", requeue_ms: INTAKE_CMD_MS + 60_000 }),
    renew: () => [],
    grantOf: (g) => ({ task: g.task.id }),
    refused: () => false,
    serial: (f) => f(),
    giveBack: async () => {},
    granted: new Map(),
  });
  return { cfg, posts, run };
};

test("an intake grant runs in its own attempt dir once the hub has it working, reports its answer, and frees the dir", async () => {
  const { cfg, posts, run } = setup();
  let ran = "";
  expect(run.intake(grant, async (dir) => ((ran = dir), { verdict: { reply: 1 } }))).toBeUndefined();
  await until(() => run.intakes.size === 0);
  expect([ran, posts.map(([p, b]) => [p, "outcome" in b ? b.outcome : Object.keys(b).at(-1)])]).toEqual([join(root, ".intake", "T-7.2"), [["/v1/tasks/T-7/report", "working"], ["/v1/tasks/T-7/report", "verdict"]]]);
  expect(readdirSync(join(cfg.workspaceRoot, ".intake"))).toEqual([]);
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
