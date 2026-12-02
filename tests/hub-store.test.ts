import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { append, memoryDb, openHubDb, recorder, tx } from "../src/db";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const file = () => join(root, "tender.db");
const DB_TS = JSON.stringify(join(import.meta.dir, "../src/db.ts"));
const claimed = (task: number, at = 0) => ({ at, actorId: 7, kind: "task.claimed", subjectType: "task", subjectId: task });
const hubEvents = (db: Database) => db.query("SELECT id, subject_id FROM events WHERE subject_type = 'task' ORDER BY id").all();
const proj = (db: Database) => db.query("SELECT task, event_id FROM proj ORDER BY task").all();
const withProj = (db: Database) => (db.run("CREATE TABLE proj (task INTEGER PRIMARY KEY, event_id INTEGER NOT NULL)"), db);
const firstOutput = async (p: { stdout: ReadableStream<Uint8Array> }) => new TextDecoder().decode((await p.stdout.getReader().read()).value);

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
