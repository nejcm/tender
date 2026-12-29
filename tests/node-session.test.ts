import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { propose } from "../src/hub/tasks";
import { sessionCommand } from "../src/node/session";
import { MAX_QUESTION_CHARS } from "../src/session/question";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);

const setup = async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const agent = redeem(db, T0, newAgent(db, T0, "claude")).token;
  const api = hub(db, () => T0, []);
  const send = (token: string, path: string, body: object) => api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) })).then((r) => r.json() as Promise<any>);
  propose(db, T0, 1, { repo: "acme/web", title: "Fix it" });
  propose(db, T0, 1, { repo: "acme/web", title: "Other" });
  const c = await send(agent, "/v1/tasks/T-1/claim", {});
  const s = await send(agent, "/v1/tasks/T-1/session-token", { attempt_id: c.attempt_id, fence: c.fence });
  const file = join(root, "gh-1.hubtoken");
  writeFileSync(file, JSON.stringify({ hub: "http://hub", task: s.task, token: s.token }));
  const lines: string[] = [];
  const sent: string[] = [];
  const fetch = ((r: Request) => (sent.push(`${r.method} ${new URL(r.url).pathname}`), api.fetch(r))) as typeof globalThis.fetch;
  const run = (...argv: string[]) => sessionCommand({ fetch }, file, argv, (l) => lines.push(l));
  return { run, file, lines, send, agent, c, sent };
};

test("a session's tender runs the hub commands on its own task by default", async () => {
  const h = await setup();
  expect(JSON.parse((await h.run("task", "show"))!).task.id).toBe("T-1");
  expect(JSON.parse((await h.run("task", "status", "halfway"))!).message_id).toBeNumber();
  expect(JSON.parse((await h.run("msg", "finding", "a note"))!).message_id).toBeNumber();
  await h.run("msg", "ls");
  expect(h.lines.map((l) => l.replace(/^\[\d+\] /, ""))).toEqual(['status from claude via nejc (cloud-agent): "halfway"', 'finding from claude via nejc (cloud-agent): "a note"']);
  expect(await h.run("asks")).toBe("");
  h.sent.length = 0;
  await h.run("msg", "acme/web/t-1", "status", "by its other name");
  expect(h.sent).toEqual(["GET /v1/tasks", "POST /v1/tasks/T-1/messages"]);
  const child = JSON.parse((await h.run("task", "new", "acme/web", "Follow-up", "--body", "why"))!);
  expect(child.task.parent_id).toBe("T-1");
});

test("a session's tender is refused another task, any other command, and a token its claim no longer backs", async () => {
  const h = await setup();
  await expect(h.run("task", "show", "T-2")).rejects.toMatchObject({ code: "scope_denied" });
  await expect(h.run("task", "claim", "T-2")).rejects.toThrow("in this session tender runs only");
  h.sent.length = 0;
  for (const argv of [["task", "status", "T-1"], ["task", "status", "gh-37", " "], ["msg", "gh-37", "bogus", "hi"], ["msg", "gh-37", "status", " "], ["msg", "gh-37", "status", "hi", "--reply-to", "x"]]) await expect(h.run(...argv)).rejects.toThrow("in this session tender runs only");
  expect(h.sent).toEqual([]);
  await expect(h.run("msg", "a", "b", "c", "d")).rejects.toThrow("in this session tender runs only");
  await h.send(h.agent, "/v1/tasks/T-1/release", { attempt_id: h.c.attempt_id, fence: h.c.fence, reason: "never_started" });
  await expect(h.run("task", "show")).rejects.toMatchObject({ code: "token_revoked" });
  writeFileSync(h.file, "");
  await expect(h.run("task", "show")).rejects.toThrow("no hub token: this claim ended");
});

test("a session's tender asks through the run files and posts its own task's artifacts", async () => {
  const h = await setup();
  mkdirSync(join(root, "gh-1", ".tender", "run"), { recursive: true });
  expect(await h.run("ask", "Which way?")).toBeUndefined();
  expect(readFileSync(join(root, "gh-1", ".tender", "run", "question.md"), "utf8")).toBe("Which way?\n");
  expect(JSON.parse((await h.run("artifact", "plan", '{"steps":[]}'))!).artifact_id).toBeNumber();
  writeFileSync(join(root, "c.json"), '{"c":1}');
  expect(JSON.parse((await h.run("artifact", "contract", "--body-file", join(root, "c.json")))!).artifact_id).toBeNumber();
  await expect(h.run("ask", "a", "b")).rejects.toThrow("in this session tender runs only");
  await expect(h.run("ask", "   ")).rejects.toThrow("ask needs a question");
  await expect(h.run("ask", "q".repeat(MAX_QUESTION_CHARS + 1))).rejects.toThrow(`question is over ${MAX_QUESTION_CHARS} chars (${MAX_QUESTION_CHARS + 1}); shorten it`);
  await expect(h.run("task", "show", "--body-file", "missing.json")).rejects.toThrow("in this session tender runs only");
  await expect(h.run("msg", "status", "x", "--body", "y")).rejects.toThrow("in this session tender runs only");
  await expect(h.run("artifact", "plan", "{}", "--mention", "holder")).rejects.toThrow("in this session tender runs only");
});

test("a session's tender refuses an unknown option before it writes anything, and takes text after --", async () => {
  const h = await setup();
  const run = join(root, "gh-1", ".tender", "run");
  mkdirSync(run, { recursive: true });
  await expect(h.run("task", "status", "--json")).rejects.toThrow("unknown option --json");
  await expect(h.run("ask", "--bogus")).rejects.toThrow("unknown option --bogus");
  expect([h.sent, existsSync(join(run, "question.md"))]).toEqual([[], false]);
  expect(JSON.parse((await h.run("task", "status", "--", "--json"))!).message_id).toBeNumber();
  await h.run("ask", "--", "-x");
  expect(readFileSync(join(run, "question.md"), "utf8")).toBe("-x\n");
});
