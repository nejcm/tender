import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { append, memoryDb, MIGRATIONS, openDb, openHubDb, recorder, schemaVersion, tx } from "../src/db";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const file = () => join(root, "tender.db");
const DB_TS = JSON.stringify(join(import.meta.dir, "../src/db.ts"));
const claimed = (task: number, at = 0) => ({ at, actorId: 7, kind: "task.claimed", subjectType: "task", subjectId: task });
const hubEvents = (db: Database) => db.query("SELECT id, subject_id FROM events WHERE subject_type = 'task' ORDER BY id").all();
const proj = (db: Database) => db.query("SELECT task, event_id FROM proj ORDER BY task").all();
const withProj = (db: Database) => (db.run("CREATE TABLE proj (task INTEGER PRIMARY KEY, event_id INTEGER NOT NULL)"), db);
const firstOutput = async (p: { stdout: ReadableStream<Uint8Array> }) => new TextDecoder().decode((await p.stdout.getReader().read()).value);

// The SQL of src/stats.ts, src/guardrail.ts, src/judge.ts and src/ui/intake.ts, word for word.
const READERS: [string, ...string[]][] = [
  ["SELECT id, repo, ticket, kind, data FROM events WHERE at >= ? ORDER BY id", "2026-01-02"],
  [
    `SELECT f.repo, f.ticket, max(f.at) AS deliveredAt, (SELECT json_extract(m.data, '$.pr') FROM events m WHERE m.kind IN ('merged', 'done') AND m.repo = f.repo AND m.ticket = f.ticket AND m.at >= ?1 AND json_extract(m.data, '$.pr') IS NOT NULL ORDER BY m.id DESC LIMIT 1) AS pr
       FROM events f WHERE f.kind = 'feedback-round' GROUP BY f.repo, f.ticket HAVING pr IS NOT NULL ORDER BY max(f.id)`,
    "2026-01-02",
  ],
  ["SELECT 1 AS one FROM events WHERE kind = 'guardrail' AND repo = ? AND once = ?", "acme/web", "https://x/pull/1"],
  ["SELECT 1 AS one FROM events WHERE kind = 'judge' AND repo = ? AND ticket = ?", "acme/web", "gh-3"],
  ["SELECT json_extract(data, '$.rule') AS rule, sum(json_extract(data, '$.state') = 'gone') AS gone, sum(json_extract(data, '$.state') = 'still') AS still FROM events WHERE kind = 'recheck' GROUP BY 1"],
  ["SELECT max(at) AS at FROM events WHERE kind = ?", "judge"],
  ["SELECT max(at) AS at FROM events WHERE kind = ?", "guardrail"],
  ["SELECT id, at, host, repo, ticket, kind, data, once FROM events ORDER BY id"],
];
const read = (db: Database) => READERS.map(([sql, ...params]) => db.query(sql).all(...params));

test("a db at version 4 keeps every event and answers the stats, guardrail, judge and intake queries as before", () => {
  const old = new Database(file(), { create: true });
  for (const sql of MIGRATIONS.slice(0, 4)) old.run(sql);
  old.run("CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (4)");
  const seed = old.prepare("INSERT INTO events (at, host, repo, ticket, kind, data, once) VALUES (?, 'box', 'acme/web', ?, ?, ?, ?)");
  seed.run("2026-01-01T00:00:00.000Z", "gh-1", "start", null, null);
  seed.run("2026-01-03T00:00:00.000Z", "gh-1", "feedback-round", '{"round":1}', null);
  seed.run("2026-01-04T00:00:00.000Z", "gh-1", "merged", '{"pr":"https://x/pull/1","auto":true}', null);
  seed.run("2026-01-05T00:00:00.000Z", "gh-1", "guardrail", '{"filed":false}', "https://x/pull/1");
  seed.run("2026-01-06T00:00:00.000Z", "gh-2", "feedback-round", null, null);
  seed.run("2026-01-07T00:00:00.000Z", "gh-2", "done", '{"pr":"https://x/pull/2"}', null);
  seed.run("2026-01-08T00:00:00.000Z", "gh-3", "judge", '{"worth":0.9}', null);
  seed.run("2026-01-09T00:00:00.000Z", "gh-3", "recheck", '{"rule":"acme/web:errs","state":"gone"}', null);
  seed.run("2026-01-10T00:00:00.000Z", "gh-4", "recheck", '{"rule":"acme/web:errs","state":"still"}', null);
  const before = read(old);
  old.close();
  expect(before.map((rows) => rows.length)).toEqual([8, 2, 1, 1, 1, 1, 1, 9]);

  const db = openDb(file());
  expect(schemaVersion(db)).toBe(MIGRATIONS.length);
  expect(read(db)).toEqual(before);
  expect(db.query("SELECT DISTINCT actor_id, subject_type, subject_id FROM events").all()).toEqual([{ actor_id: null, subject_type: null, subject_id: null }]);
  db.close();
});

test("append writes the hub columns beside the old ones and returns the event id", () => {
  const db = memoryDb();
  const ids = tx(db, () => [append(db, { ...claimed(12, Date.UTC(2026, 0, 2)), payload: { fence: 1 } }), append(db, { ...claimed(13), actorId: null })]);
  expect(ids).toEqual([1, 2]);
  expect(db.query("SELECT * FROM events ORDER BY id").all()).toEqual([
    { id: 1, at: "2026-01-02T00:00:00.000Z", host: "", repo: "", ticket: "", kind: "task.claimed", data: '{"fence":1}', once: null, actor_id: 7, subject_type: "task", subject_id: 12 },
    { id: 2, at: "1970-01-01T00:00:00.000Z", host: "", repo: "", ticket: "", kind: "task.claimed", data: null, once: null, actor_id: null, subject_type: "task", subject_id: 13 },
  ]);
});

test("append throws outside a transaction and on a failed write", () => {
  const db = memoryDb();
  expect(() => append(db, claimed(1))).toThrow("event task.claimed appended outside a transaction");
  db.run("DROP TABLE events");
  expect(() => tx(db, () => append(db, claimed(1)))).toThrow(/no such table/);
});

test("an event and its projection row commit together or not at all", () => {
  const db = withProj(memoryDb());
  const claim = (task: number, fail?: () => void) =>
    tx(db, () => {
      const id = append(db, claimed(task));
      fail?.();
      db.run("INSERT INTO proj VALUES (?, ?)", [task, id]);
    });
  claim(1);
  expect(() => claim(1)).toThrow(/UNIQUE/);
  expect(() =>
    claim(2, () => {
      throw new Error("boom");
    }),
  ).toThrow("boom");
  expect(() =>
    tx(db, () => {
      db.run("INSERT INTO proj VALUES (3, 0)");
      append(db, { ...claimed(3), at: NaN });
    }),
  ).toThrow(RangeError);
  claim(4);
  expect(hubEvents(db)).toEqual([{ id: 1, subject_id: 1 }, { id: 2, subject_id: 4 }]);
  expect(proj(db)).toEqual([{ task: 1, event_id: 1 }, { task: 4, event_id: 2 }]);
});

test("a failed step inside a larger transaction rolls back alone", () => {
  const db = withProj(memoryDb());
  tx(db, () => {
    append(db, claimed(1));
    expect(() =>
      tx(db, () => {
        append(db, claimed(2));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    append(db, claimed(3));
  });
  expect(hubEvents(db)).toEqual([{ id: 1, subject_id: 1 }, { id: 2, subject_id: 3 }]);
});

test("kill -9 between an event and its projection row keeps every committed pair and nothing of the open one", async () => {
  withProj(openHubDb(file())).close();
  const script = `const { openHubDb, tx, append } = await import(${DB_TS}); const { writeSync } = await import("node:fs"); const db = openHubDb(${JSON.stringify(file())});
    for (let task = 1; task <= 21; task++) tx(db, () => { const id = append(db, { at: 0, actorId: 7, kind: "task.claimed", subjectType: "task", subjectId: task }); if (task === 21) { writeSync(1, "mid"); Bun.sleepSync(60000); } db.run("INSERT INTO proj VALUES (?, ?)", [task, id]); });`;
  const writer = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "inherit" });
  try {
    expect(await firstOutput(writer)).toBe("mid");
  } finally {
    writer.kill(9);
  }
  await writer.exited;
  expect(writer.signalCode).toBe("SIGKILL");
  const db = openHubDb(file());
  const pairs = Array.from({ length: 20 }, (_, i) => i + 1);
  expect(hubEvents(db)).toEqual(pairs.map((n) => ({ id: n, subject_id: n })));
  expect(proj(db)).toEqual(pairs.map((n) => ({ task: n, event_id: n })));
  expect(tx(db, () => append(db, claimed(22)))).toBe(21);
  db.close();
});

test("a hub write waits out a lock that makes the recorder drop its event", async () => {
  openHubDb(file()).close();
  const holder = Bun.spawn(["bun", "-e", `const { Database } = await import("bun:sqlite"); const db = new Database(${JSON.stringify(file())}); db.run("BEGIN IMMEDIATE"); console.log("held"); await Bun.sleep(1000); db.run("COMMIT");`], { stdout: "pipe" });
  try {
    await firstOutput(holder);
    const dropped: string[] = [];
    recorder(file(), "box", (m) => dropped.push(m))("start", "acme/web", "gh-1");
    expect(dropped).toEqual([expect.stringMatching(/not recorded: .*locked/)]);
    const db = openHubDb(file());
    expect(tx(db, () => append(db, claimed(1)))).toBe(1);
    db.close();
  } finally {
    holder.kill();
  }
});
