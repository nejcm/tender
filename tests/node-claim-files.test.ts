import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { claimFiles } from "../src/node/claim-files";
import type { Row } from "../src/node/worker";
import { config, fakeIo, root, useTempRoot } from "./helpers";

useTempRoot();

const held: Row = { repo: "acme/web", ticket: "gh-1", task: "T-1", attempt_id: 1, fence: 1, state: "held", lease_until: null };

const setup = (answer: (path: string) => Promise<object>, io = fakeIo().io, revive = async () => false, refused = true) => {
  const parsed = config({ workspaceRoot: root, runner: { hub: "http://hub", token: "file:/dev/null" } });
  const cfg = { ...parsed, node: parsed.node! };
  let now: Row | undefined = held;
  const files = claimFiles(cfg, io, {
    post: (path) => answer(path),
    row: () => now,
    at: (r, op) => `/v1/tasks/${r.task}/${op}`,
    hold: (r) => ({ attempt_id: r.attempt_id, fence: r.fence }),
    refused: () => refused,
    revive,
    due: () => false,
    unstopped: new Set(),
  });
  return { files, end: () => (now = { ...held, state: "ended" }), next: () => (now = { ...held, attempt_id: 2 }) };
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

test("an App token is revoked when its claim's file is emptied, and a failed revoke is logged", async () => {
  const seen: Request[] = [];
  const { io, logs } = fakeIo();
  io.fetch = (async (req: Request) => (seen.push(req), new Response(null, { status: seen.length === 1 ? 204 : 500 }))) as any;
  const live = setup(async () => ({ token: "ghs_3", expires_at: new Date(Date.now() + 3_600_000).toISOString() }), io);
  await live.files.mint(held);
  live.files.unmint(held);
  await Bun.sleep(0);
  expect(seen.map((r) => [r.method, r.url, r.headers.get("authorization")])).toEqual([["DELETE", "https://api.github.com/installation/token", "Bearer ghs_3"]]);
  expect(readFileSync(live.files.appFile(held), "utf8")).toBe("");
  live.files.unmint(held);
  await live.files.mint(held);
  live.files.unmint(held);
  await Bun.sleep(0);
  expect(seen.length).toBe(2);
  expect(logs.some((m) => m.includes("App token not revoked"))).toBe(true);
});

test("a refusal answered after the ticket's next round took the claim leaves that round's App token", async () => {
  const late = setup(async () => {
    late.next();
    throw Object.assign(new Error("not held"), { code: "not_holder" });
  });
  mkdirSync(dirname(late.files.appFile(held)), { recursive: true });
  writeFileSync(late.files.appFile(held), "ghs_2");
  expect(await late.files.mint(held)).toBeUndefined();
  expect(readFileSync(late.files.appFile(held), "utf8")).toBe("ghs_2");
});

const revokes = () => {
  const { io, logs } = fakeIo();
  const seen: string[] = [];
  io.fetch = (async (req: Request) => (seen.push(`${req.method} ${req.headers.get("authorization")}`), new Response(null, { status: 204 }))) as any;
  return { io, logs, seen };
};
const minted = (token: string) => ({ token, expires_at: new Date(Date.now() + 3_600_000).toISOString() });

test("a refused refresh empties the claim's App token file and revokes the token once", async () => {
  const { io, seen } = revokes();
  let no = false;
  const live = setup(async () => {
    if (no) throw Object.assign(new Error("not held"), { code: "fence_stale" });
    return minted("ghs_4");
  }, io);
  await live.files.mint(held);
  no = true;
  await expect(live.files.mint(held, false)).rejects.toThrow("not held");
  live.files.unmint(held);
  expect([readFileSync(live.files.appFile(held), "utf8"), seen]).toEqual(["", ["DELETE Bearer ghs_4"]]);
});

test("a refused start with no App token file leaves an empty one, so the session cannot fall back to the host's login", async () => {
  const { io, seen } = revokes();
  const live = setup(() => Promise.reject(Object.assign(new Error("not held"), { code: "fence_stale" })), io);
  await expect(live.files.mint(held)).rejects.toThrow("not held");
  expect([readFileSync(live.files.appFile(held), "utf8"), seen]).toEqual(["", []]);
});

test("an App token answered after its claim ended is revoked, and the next round's stays", async () => {
  const { io, seen } = revokes();
  const late = setup(async () => (late.next(), minted("ghs_5")), io);
  mkdirSync(dirname(late.files.appFile(held)), { recursive: true });
  writeFileSync(late.files.appFile(held), "ghs_6");
  expect(await late.files.mint(held)).toBeUndefined();
  expect([readFileSync(late.files.appFile(held), "utf8"), seen]).toEqual(["ghs_6", ["DELETE Bearer ghs_5"]]);
});

test("a refusal whose renew ends after the next round took the claim leaves that round's App token", async () => {
  const { io, seen } = revokes();
  const late = setup(() => Promise.reject(Object.assign(new Error("not held"), { code: "fence_stale" })), io, async () => (late.next(), false));
  mkdirSync(dirname(late.files.appFile(held)), { recursive: true });
  writeFileSync(late.files.appFile(held), "ghs_7");
  expect(await late.files.mint(held)).toBeUndefined();
  expect([readFileSync(late.files.appFile(held), "utf8"), seen]).toEqual(["ghs_7", []]);
});

const not = (code: string) => Object.assign(new Error(code), { code });

test("a start on a hub that answers `not_configured` writes `host`, which no refresh replaces and the claim's end empties without a revoke", async () => {
  const { io, seen } = revokes();
  const asked: string[] = [];
  const live = setup(async (path) => (asked.push(path), Promise.reject(not("not_configured"))), io);
  expect(await live.files.mint(held)).toBeUndefined();
  const file = live.files.appFile(held);
  expect([readFileSync(file, "utf8"), statSync(file).mode & 0o777, live.files.minted(held)]).toEqual(["host", 0o600, true]);
  await live.files.fresh("acme/web", "gh-1");
  expect([asked.length, readFileSync(file, "utf8")]).toEqual([1, "host"]);
  live.files.unmint(held);
  await live.files.revoked();
  expect([readFileSync(file, "utf8"), live.files.minted(held), seen]).toEqual(["", false, []]);
});

test("a `not_configured` answered after the claim ended writes no `host`, so the ended session stays off the host's login", async () => {
  const late = setup(async () => (late.end(), Promise.reject(not("not_configured"))));
  const file = late.files.appFile(held);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  expect(await late.files.mint(held)).toBeUndefined();
  expect(readFileSync(file, "utf8")).toBe("");
});

test("a start that gets no token and no `not_configured` fails and leaves no `host`, not even one from an earlier start", async () => {
  const good = { expires_at: new Date(Date.now() + 3_600_000).toISOString() };
  const answers: [string, () => Promise<object>][] = [
    ["old hub", () => Promise.reject(not("not_found"))],
    ["refused", () => Promise.reject(not("fence_stale"))],
    ["bad gateway", () => Promise.reject(not("HTTP 502"))],
    ["no route", () => Promise.reject(new Error("no route"))],
    ["no token", async () => good],
    ["empty token", async () => ({ ...good, token: "" })],
    ["host as a token", async () => ({ ...good, token: "host" })],
    ["two lines", async () => ({ ...good, token: "ghs_1\nhost" })],
  ];
  for (const refused of [true, false])
    for (const [name, answer] of answers)
      for (const before of [undefined, "host"]) {
        const { io, seen } = revokes();
        const live = setup(answer, io, async () => false, refused);
        const file = live.files.appFile(held);
        mkdirSync(dirname(file), { recursive: true });
        rmSync(file, { force: true });
        if (before) writeFileSync(file, before);
        await expect(live.files.mint(held)).rejects.toThrow();
        expect([name, refused, before, existsSync(file) ? readFileSync(file, "utf8") : undefined, seen]).toEqual([name, refused, before, refused || before ? "" : undefined, []]);
      }
});

test("a refresh answered `not_configured` keeps the App token instead of moving the session to the host's login", async () => {
  let gone = false;
  const live = setup(async () => (gone ? Promise.reject(not("not_configured")) : minted("ghs_8")));
  await live.files.mint(held);
  gone = true;
  await expect(live.files.mint(held, false)).rejects.toThrow("no GitHub App any more");
  expect(readFileSync(live.files.appFile(held), "utf8")).toBe("ghs_8");
});
