// Throwaway P0d stand-in, compiled by run.ts: `standin hub <db> <rate>` or `standin node <port> <clients>`.
import { Database } from "bun:sqlite";

const POLL_MS = 25_000;
const [mode, a, b] = process.argv.slice(2);

function hub(file: string, rate: number) {
  const db = new Database(file, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL)");
  const insert = db.query<{ id: number }, [number, string]>("INSERT INTO events (at, data) VALUES (?, ?) RETURNING id");
  const after = db.query<{ id: number; at: number }, [number]>("SELECT id, at FROM events WHERE id > ? ORDER BY id LIMIT 100");
  let waiters = new Set<() => void>();
  let last = 0;
  const append = () => {
    const payload = JSON.stringify({ kind: "task.updated", task: `T-${(last % 500) + 1}`, note: "x".repeat(150) });
    db.run("BEGIN IMMEDIATE");
    last = insert.get(Date.now(), payload)!.id;
    db.run("COMMIT");
    const woken = waiters;
    waiters = new Set();
    for (const wake of woken) wake();
  };
  const timer = setInterval(append, 1000 / rate);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/pause") {
        clearInterval(timer);
        return Response.json({ last });
      }
      if (url.pathname !== "/feed") return new Response("not found", { status: 404 });
      const cursor = Number(url.searchParams.get("after") ?? 0);
      let rows = after.all(cursor);
      if (!rows.length) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timeout);
            waiters.delete(done);
            resolve();
          };
          const timeout = setTimeout(done, POLL_MS);
          waiters.add(done);
        });
        rows = after.all(cursor);
      }
      return Response.json(rows);
    },
  });
  console.log(server.port);
}

function node(port: number, clients: number) {
  const stats = { deliveries: 0, gaps: 0, errors: 0, maxLagMs: 0, minCursor: 0 };
  const cursors = new Array<number>(clients).fill(0);
  const report = () => console.log(JSON.stringify({ ...stats, minCursor: Math.min(...cursors) }));
  const poll = async (n: number) => {
    for (;;) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/feed?after=${cursors[n]}`);
        const rows = (await res.json()) as { id: number; at: number }[];
        const now = Date.now();
        for (const row of rows) {
          if (row.id !== cursors[n]! + 1) stats.gaps++;
          cursors[n] = row.id;
          stats.deliveries++;
          stats.maxLagMs = Math.max(stats.maxLagMs, now - row.at);
        }
      } catch {
        stats.errors++;
        await Bun.sleep(1000);
      }
    }
  };
  for (let n = 0; n < clients; n++) void poll(n);
  setInterval(report, 10_000);
  process.on("SIGTERM", () => {
    report();
    process.exit(0);
  });
}

if (mode === "hub") hub(a!, Number(b));
else if (mode === "node") node(Number(a), Number(b));
else {
  console.error("usage: standin hub <db> <rate> | standin node <port> <clients>");
  process.exit(2);
}
