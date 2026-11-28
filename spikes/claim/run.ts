// Throwaway P0a spike: `bun spikes/claim/run.ts [rounds]` races 50 claimers for one task per round, as processes and as HTTP clients.
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const N = 50;
const BUSY_MS = 5000;
const LEASE_MS = 300_000;

const CLAIM = "UPDATE tasks SET state='claimed', claimed_by=?, attempt_id=?, fence=fence+1, lease_expires_at=? WHERE id=? AND (state='open' OR (state='orphaned' AND requeue_ok)) RETURNING fence";
const EXPIRE = "UPDATE tasks SET state='orphaned', requeue_ok=1 WHERE id=? AND state='claimed'";
const REPORT = "UPDATE tasks SET state='in_review' WHERE id=? AND attempt_id=? AND fence=? RETURNING id";

type Reply = { fence?: number | null; attempt?: string; ok?: boolean; error?: string; ms?: number };
type Msg = { op: "claim" | "report"; id: number; attempt?: string; fence?: number };

function open(file: string, busyMs: number) {
  const db = new Database(file);
  db.run(`PRAGMA busy_timeout = ${busyMs}`);
  const claim = db.query<{ fence: number }, [string, string, number, number]>(CLAIM);
  const report = db.query<{ id: number }, [number, string, number]>(REPORT);
  return {
    db,
    claim(who: string, id: number): Reply {
      const attempt = crypto.randomUUID();
      return { attempt, fence: claim.get(who, attempt, Date.now() + LEASE_MS, id)?.fence ?? null };
    },
    report: (id: number, attempt: string, fence: number): Reply => ({ ok: report.get(id, attempt, fence) !== null }),
  };
}

function seed(dir: string, name: string, rounds: number) {
  const file = join(dir, name);
  const db = new Database(file, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE tasks (id INTEGER PRIMARY KEY, state TEXT NOT NULL DEFAULT 'open', requeue_ok INTEGER NOT NULL DEFAULT 0, claimed_by TEXT, attempt_id TEXT, fence INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER)");
  db.run(`INSERT INTO tasks (id) SELECT value FROM json_each('[${Array.from({ length: rounds }, (_, i) => i + 1)}]')`);
  db.close();
  return file;
}

function settled(file: string) {
  const db = new Database(file, { readonly: true });
  const n = db.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks WHERE state='in_review' AND fence=2").get()!.n;
  db.close();
  return n;
}

function tally() {
  const t = { rounds: 0, oneWinner: 0, twoPlus: 0, none: 0, notClaimed: 0, busy: 0, otherErrors: 0, staleTries: 0, staleRefused: 0, freshAccepted: 0, waitedOver1ms: 0, waitedOver250ms: 0, maxWaitMs: 0, distinctWinners: 0 };
  const winners = new Set<number>();
  const started = performance.now();
  return {
    end: (file: string) => ({ ...t, seconds: Math.round((performance.now() - started) / 1000), settledInDb: settled(file) }),
    // Returns the single winner's index, or -1 when the race did not have exactly one.
    race(replies: Reply[]) {
      const won = replies.flatMap((r, n) => (r.fence != null ? [n] : []));
      t.rounds++;
      if (won.length === 1) t.oneWinner++;
      else if (won.length) t.twoPlus++;
      else t.none++;
      for (const r of replies) {
        if (/BUSY|locked/i.test(r.error ?? "")) t.busy++;
        else if (r.error) t.otherErrors++;
        else if (r.fence == null) t.notClaimed++;
        if ((r.ms ?? 0) >= 1) t.waitedOver1ms++;
        if ((r.ms ?? 0) > 250) t.waitedOver250ms++;
        t.maxWaitMs = Math.max(t.maxWaitMs, Math.round(r.ms ?? 0));
      }
      if (won.length !== 1) return -1;
      winners.add(won[0]!);
      t.distinctWinners = winners.size;
      return won[0]!;
    },
    fenced(stale: Reply, fresh: Reply) {
      t.staleTries++;
      if (stale.ok === false) t.staleRefused++;
      if (fresh.ok === true) t.freshAccepted++;
    },
  };
}

async function round(id: number, t: ReturnType<typeof tally>, race: (id: number) => Promise<Reply[]>, expire: (id: number) => unknown, report: (n: number, id: number, r: Reply) => Promise<Reply>) {
  const first = await race(id);
  const a = t.race(first);
  await expire(id);
  const second = await race(id);
  const b = t.race(second);
  if (a < 0 || b < 0) return;
  t.fenced(await report(a, id, first[a]!), await report(b, id, second[b]!));
}

async function processes(dir: string, rounds: number, busyMs: number) {
  const file = seed(dir, `procs-${busyMs}.db`, rounds);
  let got: Reply[] = [];
  let left = 0;
  let done = (_: Reply[]) => {};
  const ask = (targets: number[], msg?: Msg) =>
    new Promise<Reply[]>((res) => {
      got = [];
      left = targets.length;
      done = res;
      if (msg) for (const n of targets) procs[n]!.send(msg);
    });
  const everyone = Array.from({ length: N }, (_, n) => n);
  const procs: Bun.Subprocess[] = [];
  const ready = ask(everyone);
  for (const n of everyone) {
    procs.push(
      Bun.spawn(["bun", import.meta.path, "worker", file, String(busyMs), `w${n}`], {
        stdio: ["ignore", "inherit", "inherit"],
        ipc(m: Reply) {
          got[n] = m;
          if (--left === 0) done(got);
        },
      }),
    );
  }
  const t = tally();
  try {
    await ready;
    const sweeper = open(file, BUSY_MS).db;
    const expire = sweeper.query(EXPIRE);
    for (let id = 1; id <= rounds; id++) {
      await round(
        id,
        t,
        // The send order rotates so no process always hears about the round first.
        (id) => ask(everyone.map((n) => (n + id) % N), { op: "claim", id }),
        (id) => expire.run(id),
        async (n, id, r) => (await ask([n], { op: "report", id, attempt: r.attempt, fence: r.fence! }))[n]!,
      );
    }
    sweeper.close();
  } finally {
    for (const p of procs) p.kill();
    await Promise.all(procs.map((p) => p.exited));
  }
  return t.end(file);
}

function worker(file: string, busyMs: number, who: string) {
  const hub = open(file, busyMs);
  process.on("message", (m: Msg) => {
    const started = performance.now();
    let reply: Reply;
    try {
      reply = m.op === "claim" ? hub.claim(who, m.id) : hub.report(m.id, m.attempt!, m.fence!);
    } catch (e) {
      reply = { error: (e as { code?: string }).code ?? String(e) };
    }
    process.send!({ ...reply, ms: performance.now() - started });
  });
  process.send!({});
}

function serve(file: string) {
  const hub = open(file, BUSY_MS);
  const expire = hub.db.query(EXPIRE);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const [, op, id] = new URL(req.url).pathname.split("/");
      const body = (await req.json()) as { who: string; attempt: string; fence: number };
      if (op === "claim") {
        const r = hub.claim(body.who, Number(id));
        return r.fence == null ? Response.json({ error: "not_claimed" }, { status: 409 }) : Response.json(r);
      }
      if (op === "report") return hub.report(Number(id), body.attempt, body.fence).ok ? Response.json({ ok: true }) : Response.json({ error: "fence_stale" }, { status: 409 });
      expire.run(Number(id));
      return Response.json({});
    },
  });
  console.log(server.port);
}

async function http(dir: string, rounds: number) {
  const file = seed(dir, "http.db", rounds);
  const server = Bun.spawn(["bun", import.meta.path, "serve", file], { stdout: "pipe", stderr: "inherit" });
  const t = tally();
  try {
    const port = Number(new TextDecoder().decode((await server.stdout.getReader().read()).value));
    const post = async (path: string, body: object): Promise<Reply> => {
      const started = performance.now();
      const res = await fetch(`http://127.0.0.1:${port}/${path}`, { method: "POST", body: JSON.stringify(body) });
      const ms = performance.now() - started;
      if (res.ok) return { ok: true, ...((await res.json()) as Reply), ms };
      const error = res.status === 409 ? ((await res.json()) as { error: string }).error : `HTTP ${res.status}`;
      return error === "not_claimed" ? { fence: null, ms } : error === "fence_stale" ? { ok: false, ms } : { error, ms };
    };
    for (let id = 1; id <= rounds; id++) {
      await round(
        id,
        t,
        (id) => Promise.all(Array.from({ length: N }, (_, n) => post(`claim/${id}`, { who: `c${n}` }))),
        (id) => post(`expire/${id}`, {}),
        (_, id, r) => post(`report/${id}`, { attempt: r.attempt, fence: r.fence }),
      );
    }
  } finally {
    server.kill();
    await server.exited;
  }
  // maxWaitMs here is the whole request round trip, not a lock wait.
  return t.end(file);
}

const [mode, file, busyMs, who] = process.argv.slice(2);
if (mode === "worker") worker(file!, Number(busyMs), who!);
else if (mode === "serve") serve(file!);
else {
  const ROUNDS = Number(mode ?? 10_000);
  const dir = mkdtempSync(join(tmpdir(), "claim-spike-"));
  try {
    const sqlite = new Database(":memory:").query<{ v: string }, []>("SELECT sqlite_version() AS v").get()!.v;
    console.log(`bun ${Bun.version}, SQLite ${sqlite}, ${N} claimers, ${ROUNDS} rounds, each raced twice (open, then orphaned), db in ${dir}`);
    const results = { processes: await processes(dir, ROUNDS, BUSY_MS), http: await http(dir, ROUNDS) };
    console.log(results);
    // Not part of the verdict: how the same race behaves with no busy timeout and with today's 250 ms.
    for (const ms of [0, 250]) console.log(`busy_timeout ${ms} ms, ${ROUNDS / 10} rounds`, await processes(dir, ROUNDS / 10, ms));
    const clean = (r: (typeof results)["http"]) =>
      r.oneWinner === 2 * ROUNDS && r.twoPlus + r.none + r.busy + r.otherErrors === 0 && r.notClaimed === 2 * ROUNDS * (N - 1) && r.staleTries === ROUNDS && r.staleRefused === ROUNDS && r.freshAccepted === ROUNDS && r.settledInDb === ROUNDS;
    const pass = clean(results.processes) && clean(results.http);
    console.log(pass ? `PASS: one winner in every race, every loser "not claimed", every stale fence refused; busy_timeout was ${BUSY_MS} ms` : "FAIL");
    process.exitCode = pass ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
