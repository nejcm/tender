import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { claimFiles } from "../src/node/claim-files";
import type { Row } from "../src/node/worker";
import { config, fakeIo, root, useTempRoot } from "./helpers";

useTempRoot();

const held: Row = { repo: "acme/web", ticket: "gh-1", task: "T-1", attempt_id: 1, fence: 1, state: "held", lease_until: null };

const setup = (answer: (path: string) => Promise<object>) => {
  const parsed = config({ workspaceRoot: root, runner: { hub: "http://hub", token: "file:/dev/null" } });
  const cfg = { ...parsed, node: parsed.node! };
  let now: Row | undefined = held;
  const files = claimFiles(cfg, fakeIo().io, {
    post: (path) => answer(path),
    row: () => now,
    at: (r, op) => `/v1/tasks/${r.task}/${op}`,
    hold: (r) => ({ attempt_id: r.attempt_id, fence: r.fence }),
    refused: () => false,
    revive: async () => false,
    due: () => false,
    unstopped: new Set(),
  });
  return { files, end: () => (now = { ...held, state: "ended" }) };
};

test("an App token minted for a held claim is saved, and one answered after the claim ended is not", async () => {
  const token = { token: "ghs_1", expires_at: new Date(Date.now() + 3_600_000).toISOString(), co_author: "alice" };
  const live = setup(async () => token);
  expect(await live.files.mint(held)).toBe("alice");
  expect(readFileSync(live.files.appFile(held), "utf8")).toBe("ghs_1");

  const late = setup(async () => (late.end(), token));
  live.files.unmint(held);
  expect(await late.files.mint(held)).toBeUndefined();
  expect([existsSync(late.files.appFile(held)) && readFileSync(late.files.appFile(held), "utf8"), late.files.minted(held)]).toEqual(["", false]);
});
