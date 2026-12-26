import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { INTAKE_CMD_MS } from "../src/session/intake";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { ALERT_AFTER, drain, enqueue, type Route } from "../src/hub/outbox";
import { hubEvents } from "../src/hub/runs";
import { claim, propose } from "../src/hub/tasks";
import { call } from "../src/node/cli";
import { claimFiles } from "../src/node/claim-files";
import { forward } from "../src/node/client";
import { intakeRunner } from "../src/node/intake-run";
import { AGENTS } from "../src/agents";
import type { Grant } from "../src/node/tender";
import type { Row } from "../src/node/worker";
import { checkFeedbackClone, KeptClone } from "../src/session/dispose";
import { linearUserId } from "../src/trackers/linear";
import * as plugins from "../src/trackers/plugins";
import type { Io } from "../src/types";
import { spawnRun } from "../src/run";
import { notOurs, ours, read } from "../src/util";
import { clearing, fault, faultOf, reporting, WARNINGS, warningVolume } from "../src/warnings";
import { config, fakeIo, fakeTracker, gateRig, hubPass, hubTracker, nodeStore, root, ticket, useTempRoot, web, withEnv, worktree } from "./helpers";

useTempRoot();

const fsError = (code: string, syscall = "open") => Object.assign(new Error(`${code}: ${syscall}`), { code, syscall, errno: -1 });
const thrown = async (f: () => unknown): Promise<Error> => {
  try {
    await f();
  } catch (e) {
    return e as Error;
  }
  throw new Error("did not throw");
};
const capture = (io: Io) => {
  const warnings: { code: string; data: object; repo: string; ticket: string }[] = [];
  io.event = (kind, repo, ticket, data) => void (kind === "warning" && warnings.push({ repo, ticket, ...(data as { code: string; data: object }) }));
  return warnings;
};
const crash = () => (undefined as never as { x: { y: 1 } }).x.y;

test("faultOf names tender's own failures with closed data, one through a wrapper's cause too", async () => {
  expect(faultOf(await thrown(() => readFileSync(join(root, "none"))))).toEqual({ cause: "file", data: { errno: "ENOENT" } });
  expect(faultOf(fsError("ENOTEMPTY", "rm"))).toEqual({ cause: "file", data: { errno: "other" } });
  expect(faultOf(await thrown(() => new Database(":memory:").run("SELECT * FROM none")))).toEqual({ cause: "store", data: { sqlite: "other" } });
  expect(faultOf(Object.assign(new Error("locked"), { name: "SQLiteError", code: "SQLITE_BUSY_SNAPSHOT" }))).toEqual({ cause: "store", data: { sqlite: "busy" } });
  expect(faultOf(await thrown(crash))).toEqual({ cause: "crash", data: { error: "TypeError" } });
  expect(faultOf(await thrown(() => ours("git", Promise.reject(new Error("git x: timed out after 60s")))))).toEqual({ cause: "git", data: { how: "timed_out" } });
  expect(faultOf(await thrown(() => ours("rm", Promise.reject(new Error("rm: no")))))).toEqual({ cause: "tool", data: { tool: "rm" } });
  expect(faultOf(new KeptClone("/w", "a git check on the clone failed", fsError("EACCES")))).toEqual({ cause: "file", data: { errno: "EACCES" } });
});

test("faultOf takes no network, provider, login, lease, canceled or untyped failure for tender's own", async () => {
  const none = [
    await thrown(() => fetch("http://127.0.0.1:1/")),
    Object.assign(new TypeError("fetch failed"), { cause: fsError("ECONNREFUSED", "connect") }),
    fsError("EACCES", "connect"),
    fsError("ECONNRESET", "read"),
    new DOMException("The operation timed out.", "TimeoutError"),
    new Error("HTTP 502"),
    Object.assign(new Error("hub: 429"), { status: 429, code: "rate_limited" }),
    Object.assign(new Error("hub: fence_stale"), { status: 409, code: "fence_stale" }),
    await thrown(() => JSON.parse("<html>")),
    await thrown(() => new URL("nope")),
    await thrown(() => notOurs(Promise.reject(fsError("ENOENT")))),
    new KeptClone("/w", "2 local commits not on any remote branch"),
    "text",
    undefined,
  ];
  expect(none.map(faultOf)).toEqual(none.map(() => undefined));
});

test("a local command that is missing or not executable is not tender's failure; one that ran and failed is", async () => {
  const io = { ...fakeIo().io, run: spawnRun };
  const run = (...argv: string[]) => thrown(() => ours("git", read(io, argv)));
  const file = join(root, "plain");
  writeFileSync(file, "", { mode: 0o600 });
  for (const e of [await run("tender-no-such-command"), await run(file)]) expect([faultOf(e), faultOf(new KeptClone("/w", "a git check on the clone failed", e))]).toEqual([undefined, undefined]);
  expect(faultOf(await run("sh", "-c", "exit 128"))).toEqual({ cause: "git", data: { how: "failed" } });
});

test("a rejection that cannot carry the tag reaches the caller unchanged and is not tender's failure", async () => {
  for (const v of [null, undefined, "text", 7, Object.freeze(new TypeError("frozen")), Object.freeze(fsError("ENOENT"))])
    for (const tag of [notOurs, <T>(p: Promise<T>) => ours("git", p)]) {
      const e = await tag(Promise.reject(v)).then(() => "resolved", (e: unknown) => e);
      expect(e).toBe(v);
      expect(faultOf(e)).toBeUndefined();
    }
});

test("a cycle of causes ends and is not tender's failure", () => {
  // In a child with a deadline: a loop here would hang the whole suite.
  const script = `import { faultOf } from ${JSON.stringify(join(import.meta.dir, "../src/warnings.ts"))};
    const a = new TypeError("a"), b = new Error("b", { cause: a });
    a.cause = b;
    console.log(faultOf(a), faultOf(b));`;
  const p = Bun.spawnSync([process.execPath, "-e", script], { timeout: 4000, killSignal: "SIGKILL" });
  expect([p.exitCode, p.stdout.toString()]).toEqual([0, "undefined undefined\n"]);
});

test("an answer the hub's proxy made is a failed call, not an empty one tender then crashes on", async () => {
  const io = { fetch: (async () => new Response("<html>")) as never };
  const e = await thrown(() => call(io, { hub: "http://hub", tokenFile: "/dev/null" }, "GET", "/v1/tasks", undefined, { bearer: "t", strict: true }));
  expect([e.message.startsWith("hub: 200: unreadable answer"), faultOf(e)]).toEqual([true, undefined]);
});

test("one error is recorded once, whichever steps it passes through, and still reaches the caller", async () => {
  const { io } = fakeIo();
  const w = capture(io);
  const e = await thrown(() =>
    reporting(io, "clone_cleanup", "acme/web", "gh-1", async () =>
      clearing(io, "login", "acme/web", "gh-1", () => {
        throw fsError("EPERM", "rm");
      }),
    ),
  );
  fault(io, "session_start", "acme/web", "gh-1", e);
  expect(e.message).toBe("EPERM: rm");
  expect(w).toEqual([{ repo: "acme/web", ticket: "gh-1", code: "token_file.kept", data: { file: "login" } }]);
});

test("every hint says where the failure is logged or read, and to reproduce it first", () => {
  for (const [code, w] of Object.entries(WARNINGS)) {
    expect(w.hint, code).toMatch(/`src\/[\w/-]+\.ts`/);
    expect(w.hint, code).toEndWith("Reproduce the failure first; if you cannot, change nothing and ask.");
  }
});

const start = async (respond: Parameters<typeof fakeIo>[0]) => {
  const { io, logs } = fakeIo(respond);
  const w = capture(io);
  const h = hubTracker({ ready: [ticket(1)] });
  await hubPass(config(), io, () => h.tr);
  return { w, logs };
};

test("a session whose window does not open is recorded; one whose fetch fails is only logged", async () => {
  const own = await start((a) => (a[1] === "new-window" ? { code: 1 } : undefined));
  expect(own.logs.some((l) => l.includes("start gh-1 failed: tmux new-window"))).toBe(true);
  expect(own.w).toEqual([{ repo: "acme/web", ticket: "gh-1", code: "session_start.tool", data: { tool: "tmux" } }]);

  const net = await start((a) => (a.includes("fetch") ? { code: 128, err: "Could not resolve host: github.com" } : undefined));
  expect([net.logs.some((l) => l.includes("start gh-1 failed")), net.w]).toEqual([true, []]);
});

const cleanup = async (respond: Parameters<typeof fakeIo>[0]) => {
  worktree("gh-2");
  rmSync(join(root, "acme/web/gh-2.kept"), { force: true });
  mkdirSync(join(root, "acme/web/gh-2/.git"), { recursive: true });
  const { io, logs } = fakeIo(respond);
  const w = capture(io);
  const h = hubTracker({ done: ["gh-2"] });
  await hubPass(config(), io, () => h.tr);
  return { w, failed: logs.some((l) => l.includes("cleanup acme/web/gh-2 failed")) };
};

test("a clone whose git check or delete fails is recorded; one kept for unpushed work, or with its remote unreachable, is not", async () => {
  expect(await cleanup((a) => (a.includes("status") ? { code: 128 } : undefined))).toEqual({ failed: true, w: [{ repo: "acme/web", ticket: "gh-2", code: "clone_cleanup.git", data: { how: "failed" } }] });
  expect(await cleanup((a) => (a.includes("--one-file-system") || a.includes("-x") ? { code: 1 } : undefined))).toEqual({ failed: true, w: [{ repo: "acme/web", ticket: "gh-2", code: "clone_cleanup.tool", data: { tool: "rm" } }] });
  expect(await cleanup((a) => (a.includes("status") ? { out: "?? new\n" } : undefined))).toEqual({ failed: true, w: [] });
  expect(await cleanup((a) => (a.includes("ls-remote") ? { code: 128, err: "Could not resolve host" } : undefined))).toEqual({ failed: true, w: [] });
});

test("a feedback clone kept because its check failed carries the error; one with unpushed commits carries none", async () => {
  mkdirSync(join(root, "gh-1/.git"), { recursive: true });
  const check = (respond: Parameters<typeof fakeIo>[0]) => thrown(() => checkFeedbackClone(fakeIo(respond).io, web(config()), join(root, "gh-1"), "agent/gh-1", root, [], []));
  expect(faultOf(await check((a) => (a.includes("rev-list") ? { code: 128 } : undefined)))?.cause).toBe("git");
  expect(faultOf(await check((a) => (a.includes("rev-list") ? { out: "abc\n" } : undefined)))).toBeUndefined();
});

test("a pass whose task listing crashes is recorded under the runner's first repo; an unreachable hub is not", async () => {
  const pass = async (cut: () => Promise<Response>) => {
    const { io, logs } = fakeIo();
    const w = capture(io);
    const h = hubTracker({ inProgress: [ticket(1)] });
    h.wire.cut = (r, send) => (r.method === "GET" && r.url.includes("/v1/tasks?") ? cut() : send());
    await hubPass(config(), io, () => h.tr);
    return { w, logged: logs.some((l) => l.includes("list in-progress failed")) };
  };
  expect(await pass(async () => Response.json({ tasks: [null] }))).toEqual({ logged: true, w: [{ repo: "acme/web", ticket: "-", code: "source_pass.crash", data: { error: "TypeError" } }] });
  expect(await pass(async () => new Response("<html>"))).toEqual({ logged: true, w: [] });
  expect(await pass(async () => Promise.reject(fsError("ECONNREFUSED", "connect")))).toEqual({ logged: true, w: [] });
});

const gateWith = async (view: () => never) => {
  const h = gateRig();
  h.f.tr.view = async () => view();
  const w = capture(h.io);
  await h.round(false);
  return { w, logged: h.logs.some((l) => l.includes("gate T-1 failed")) };
};

test("a gate check that throws in tender's code is recorded; one its tracker fails is not", async () => {
  expect(await gateWith(crash as () => never)).toEqual({ logged: true, w: [{ repo: "acme/web", ticket: "T-1", code: "gate_check.crash", data: { error: "TypeError" } }] });
  const down = () => {
    throw new Error("HTTP 502");
  };
  expect(await gateWith(down)).toEqual({ logged: true, w: [] });
});

test("a store that fails while a gate check throws is recorded, and the round goes on", async () => {
  const h = gateRig();
  const w = capture(h.io);
  const locked = Object.assign(new Error("database is locked"), { name: "SQLiteError", code: "SQLITE_BUSY" });
  const query = h.db.query.bind(h.db);
  h.f.tr.view = async () => {
    h.db.query = (() => {
      throw locked;
    }) as never;
    throw locked;
  };
  await h.round(false).finally(() => (h.db.query = query)).catch(() => {});
  expect(w).toEqual([{ repo: "acme/web", ticket: "T-1", code: "gate_check.store", data: { sqlite: "busy" } }]);
});

test("a Linear answer that is not its JSON is a failed call, not tender's crash", async () => {
  const io = { fetch: async () => new Response("<html>"), log: () => {} } as never;
  const e = await withEnv({ LINEAR_API_KEY: "lin_test" }, () => thrown(() => linearUserId(io, "a@b.c")));
  expect([e.message.startsWith("linear 200"), faultOf(e)]).toEqual([true, undefined]);
});

const outbox = async (fail: () => Promise<never>) => {
  const { tr } = fakeTracker({});
  const db = memoryDb();
  ownerToken(db, 0, "op");
  const { task } = propose(db, 0, 1, { repo: "acme/web", title: "Fix", refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  claim(db, 0, 1, task.id);
  db.transaction(() => enqueue(db, 0, null, task.id, { op: "comment", body: "hi" }, "k"))();
  tr.comment = fail;
  const route: Route = () => ({ tracker: tr, ticket: { ...ticket(12), externalId: "acme/web#12" } });
  const { io } = fakeIo();
  const w = capture(io);
  const counts: number[] = [];
  for (let i = 0; i < ALERT_AFTER + 2; i++) {
    const at = db.query<{ at: number }, []>("SELECT next_try_at AS at FROM outbox WHERE id = 1").get()!.at;
    await drain(db, () => at, route, () => {}, io);
    counts.push(w.length);
  }
  return { w, counts };
};

test("a tracker write is recorded once, at the try that alerts, only when tender's own code or files failed it", async () => {
  expect(await outbox(async () => crash() as never)).toEqual({ w: [{ repo: "acme/web", ticket: "T-1", code: "tracker_write.crash", data: { error: "TypeError" } }], counts: [0, 0, 0, 0, 1, 1, 1] });
  expect((await outbox(() => Promise.reject(new Error("HTTP 502")))).w).toEqual([]);
});

test("a write or a gate check on a plugin's tracker is not tender's failure", async () => {
  const spy = spyOn(plugins, "plugins").mockReturnValue([{ system: "github" }] as never);
  try {
    expect((await outbox(async () => crash() as never)).w).toEqual([]);
    expect(await gateWith(crash as () => never)).toEqual({ logged: true, w: [] });
  } finally {
    spy.mockRestore();
  }
});

test("an event the store refuses is recorded when a warning can still be, and a failed warning records nothing", () => {
  const db = memoryDb();
  const logs: string[] = [];
  const event = hubEvents(db, "box", (m) => logs.push(m));
  const rows = () => warningVolume(db, "2000").map((r) => [r.code, r.events]);
  db.run("CREATE TRIGGER no BEFORE INSERT ON events WHEN NEW.kind = 'done' BEGIN SELECT RAISE(ABORT, 'no'); END");
  for (const _ of [1, 2]) event("done", "acme/web", "gh-1");
  expect([logs, rows()]).toEqual([Array(2).fill("event done acme/web/gh-1 not recorded: no"), [["event_record.store", 1]]]);

  db.run("DELETE FROM events");
  db.run("CREATE TRIGGER none BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'full'); END");
  logs.length = 0;
  event("start", "acme/web", "gh-1");
  expect([logs, rows()]).toEqual([["event start acme/web/gh-1 not recorded: full", "event warning acme/web/gh-1 not recorded: full"], []]);
});

const held: Row = { repo: "acme/web", ticket: "gh-1", task: "T-1", attempt_id: 1, fence: 1, state: "held", lease_until: null };

test("a claim's App, login and session token files that stay are each recorded, and a failed revoke is not", async () => {
  const cfg = config({ workspaceRoot: root, runner: { hub: "http://hub", token: "file:/dev/null" } });
  const { io } = fakeIo();
  const w = capture(io);
  const files = claimFiles({ ...cfg, node: cfg.node! }, io, { post: async () => ({}), row: () => held, at: () => "", hold: () => ({}), refused: () => true, revive: async () => false, due: () => false, unstopped: new Set() });
  mkdirSync(dirname(files.appFile(held)), { recursive: true });
  writeFileSync(files.appFile(held), "ghs_1");
  files.unmint(held);
  await files.revoked();
  expect(w).toEqual([]);

  const dir = join(root, "acme/web");
  // A directory where the file goes makes the read and the unlink fail for any user, root too.
  const login = Object.values(AGENTS).flatMap((a) => Object.values(a.auth)).flatMap((s) => s.claimFile?.(join(dir, "gh-1")) ?? [])[0]!;
  for (const f of [files.appFile(held), login, join(dir, "gh-1.hubtoken")]) {
    rmSync(f, { force: true });
    mkdirSync(join(f, "x"), { recursive: true });
  }
  files.unmint(held);
  files.unloginLater(held);
  files.unseat(held);
  expect(w.map((x) => [x.code, x.data])).toEqual([
    ["token_file.kept", { file: "app" }],
    ["token_file.kept", { file: "login" }],
    ["token_file.kept", { file: "session" }],
  ]);
});

test("emptying a claim's `host` token file records nothing and sends nothing to GitHub", async () => {
  const cfg = config({ workspaceRoot: root, runner: { hub: "http://hub", token: "file:/dev/null" } });
  const { io, logs } = fakeIo();
  const sent: string[] = [];
  io.fetch = (async (r: Request) => (sent.push(r.url), new Response(null, { status: 204 }))) as never;
  const w = capture(io);
  const files = claimFiles({ ...cfg, node: cfg.node! }, io, { post: async () => ({}), row: () => held, at: () => "", hold: () => ({}), refused: () => true, revive: async () => false, due: () => false, unstopped: new Set() });
  mkdirSync(dirname(files.appFile(held)), { recursive: true });
  writeFileSync(files.appFile(held), "host");
  files.unmint(held);
  await files.revoked();
  expect([readFileSync(files.appFile(held), "utf8"), w, sent, logs]).toEqual(["", [], [], []]);
});

test("an intake result the hub refuses as malformed is recorded; a verdict, the agent's own reply, and a lost lease are not", async () => {
  const run = async (answer: { result: object } | { verdict: object }, status: number, code: string, error = new Error("no")) => {
    const { io } = fakeIo();
    const w = capture(io);
    let sent = 0;
    const r = intakeRunner(config({ workspaceRoot: root }), io, {
      post: async (_, body = {}) => {
        if ("outcome" in body) return { state: "working", requeue_ms: INTAKE_CMD_MS + 60_000 };
        if (!sent++) throw status ? Object.assign(error, { status, code }) : error;
        return {};
      },
      renew: () => [Promise.reject(Object.assign(new Error("gone"), { code: "fence_stale" }))],
      grantOf: () => ({}),
      refused: (e) => (e as { code?: string }).code === "fence_stale",
      serial: (f) => f(),
      giveBack: async () => {},
      granted: new Map(),
    });
    r.intake({ task: { id: "T-7", repo: "acme/web" }, attempt_id: 2, fence: 1, taken: [], at: Date.now() } as unknown as Grant, async () => answer);
    for (let i = 0; i < 200 && r.intakes.size && !w.length && sent < 2; i++) await Bun.sleep(5);
    return w;
  };
  const ok = { findings: [], rechecks: [] };
  expect(await run({ result: ok }, 400, "bad_result")).toEqual([{ repo: "acme/web", ticket: "T-7", code: "intake_result.refused", data: { by: "hub" } }]);
  expect(await run({ verdict: {} }, 400, "bad_result")).toEqual([]);
  expect(await run({ result: ok }, 409, "fence_stale")).toEqual([]);
  const token = `ghp_${"a".repeat(36)}`;
  expect(await run({ result: { findings: [{ key: token, title: "t", body: "b" }], rechecks: [] } }, 400, "bad_request")).toEqual([]);
  expect(await run({ result: { findings: [{ key: "k", title: "t", body: "b", facts: { [token]: 1 } }], rechecks: [] } }, 400, "bad_request")).toEqual([]);
  expect(await run({ result: { findings: [], rechecks: [{ key: token }] } }, 400, "bad_request")).toEqual([]);
  for (const bad of [null, { findings: [null], rechecks: null }]) expect((await run({ result: bad as never }, 400, "bad_request")).map((x) => x.code)).toEqual(["intake_result.refused"]);
  expect(await run({ result: ok }, 0, "", await thrown(crash))).toEqual([{ repo: "acme/web", ticket: "T-7", code: "intake_result.crash", data: { error: "TypeError" } }]);
  expect(await run({ result: ok }, 0, "", new Error("hub: down"))).toEqual([]);
});

test("an intake run's warning names its own task, for the hub to bind; another event of a T-<n> ticket names none", async () => {
  const sent: object[] = [];
  const db = nodeStore(join(root, "node.db"));
  writeFileSync(join(root, "token"), "t");
  const send = forward({ fetch: (async (r: Request) => (sent.push((await r.json()) as object), Response.json({}))) as never }, { hub: "http://hub", tokenFile: join(root, "token") }, db, () => {});
  await send("warning", "acme/web", "T-7", { code: "intake_result.refused", data: { by: "hub" } });
  await send("done", "acme/web", "T-7", {});
  expect(sent).toMatchObject([{ kind: "warning", ticket: "T-7", task: "T-7" }, { kind: "done", ticket: "T-7" }]);
  expect(sent[1]).not.toHaveProperty("task");
});
