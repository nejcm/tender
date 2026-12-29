import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileFindings, parseFindings, tellUnfiled } from "../src/review/findings";
import { github } from "../src/trackers/github";
import { linear } from "../src/trackers/linear";
import { config, fakeIo, hubTracker as fakeTracker, gh, lin, root, src, ticket, useTempRoot, windowsOut, withLinearKey, worktree, hubPass as pass, tenderFixture, prBranch, prRows } from "./helpers";

useTempRoot();

const dir = () => join(root, "acme/web");
const writeFindings = (id: string, v: unknown) => {
  worktree(id);
  mkdirSync(join(dir(), id, ".tender/run"), { recursive: true });
  writeFileSync(join(dir(), id, ".tender/run/findings.json"), typeof v === "string" ? v : JSON.stringify(v));
};
const f = (n: number, over: object = {}) => ({ title: `Bug ${n}`, body: `where ${n}`, ...over });
const hashOf = (n: number) => createHash("sha256").update(`Bug ${n}\nwhere ${n}`).digest("hex");
const filing = (n = 1) => ({ ...ticket(n), repo: "acme/web", hub: { system: "github", phases: false, filing: 5 } });
const sink = () => {
  const sent: unknown[][] = [];
  return { sent, worker: { attach: async (...a: unknown[]) => void sent.push(a) } as any };
};
const sidecar = () => JSON.parse(readFileSync(join(dir(), "gh-1.findings"), "utf8"));

test("findings: each is sent to the hub once across polls, and its hash recorded", async () => {
  const { sent, worker } = sink();
  const { io } = fakeIo();
  writeFindings("gh-1", [f(1), f(2)]);
  await fileFindings(filing(), io, dir(), worker);
  await fileFindings(filing(), io, dir(), worker);
  writeFindings("gh-1", [f(1), f(2), f(3)]);
  await fileFindings(filing(), io, dir(), worker);
  expect(sent).toEqual([1, 2, 3].map((n) => ["acme/web", "gh-1", "finding", f(n)]));
  expect(sidecar()).toEqual([1, 2, 3].map(hashOf));
});

test("findings: a configured type sends its label; an unknown, non-string or label-named type files without one, logged; the hash ignores the type", async () => {
  const { sent, worker } = sink();
  const { io, logs } = fakeIo();
  writeFindings("gh-1", [f(1, { type: "bug" }), f(2, { type: "agent" }), f(3, { type: "type:bug" }), f(4, { type: ["bug"] }), f(5, { type: "__proto__" })]);
  writeFileSync(join(dir(), "gh-1.type"), JSON.stringify({ name: "default", instructions: "default.md", labels: { bug: "type:bug" } }));
  await fileFindings(filing(), io, dir(), worker);
  expect(sent.map((a) => a[3])).toEqual([{ ...f(1), label: "type:bug" }, f(2), f(3), f(4), f(5)]);
  expect(logs.filter((l) => l.includes("is not a configured type, filed without a label"))).toHaveLength(4);
  expect(sidecar()).toEqual([1, 2, 3, 4, 5].map(hashOf));
  writeFindings("gh-1", [f(1, { type: "docs" })]);
  await fileFindings(filing(), io, dir(), worker);
  expect(sent).toHaveLength(5);
});

test("findings: a configured label the hub would refuse files the finding without it, logged, rather than losing it", async () => {
  const { sent, worker } = sink();
  const { io, logs } = fakeIo();
  writeFindings("gh-1", [f(1, { type: "bug" })]);
  writeFileSync(join(dir(), "gh-1.type"), JSON.stringify({ name: "default", instructions: "default.md", labels: { bug: " bug" } }));
  await fileFindings(filing(), io, dir(), worker);
  expect(sent.map((a) => a[3])).toEqual([f(1)]);
  expect(logs.some((l) => l.includes('label " bug" of type bug is not 1-100 trimmed characters'))).toBe(true);
  writeFindings("gh-1", [f(2, { type: "esc" }), { title: "Big", body: "\ud800".repeat(2400) + "a".repeat(1560), type: "bug" }]);
  writeFileSync(join(dir(), "gh-1.type"), JSON.stringify({ name: "default", instructions: "default.md", labels: { esc: "a\x1b[2J", bug: "type:bug" } }));
  await fileFindings(filing(), io, dir(), worker);
  const big = sent.at(-1)![3] as object;
  expect([sent.at(-2)![3], "label" in big, JSON.stringify(big).length > 15_900 && JSON.stringify({ ...big, label: "type:bug" }).length > 16_000]).toEqual([f(2), false, true]);
  expect(logs.some((l) => l.includes("of type esc is not 1-100 trimmed characters of well-formed text without control characters"))).toBe(true);
  expect(logs.some((l) => l.includes("of type bug would take the finding over 16000 characters of JSON"))).toBe(true);
});

test("findings: a malformed UTF-16 label is not sent, and no diagnostic logs a C1 control or line separator", async () => {
  const { sent, worker } = sink();
  const { io, logs } = fakeIo();
  writeFindings("gh-1", [f(1, { type: "lone" }), f(2, { type: "c1" }), f(3, { type: "x\u0085y\u2028z\u009b" })]);
  writeFileSync(join(dir(), "gh-1.type"), JSON.stringify({ name: "default", instructions: "default.md", labels: { lone: "\ud800", c1: "a\u0085b\u2028c" } }));
  await fileFindings(filing(), io, dir(), worker);
  expect(sent.map((a) => a[3])).toEqual([f(1), f(2), f(3)]);
  const said = logs.filter((l) => l.startsWith("finding gh-1:"));
  expect(said).toHaveLength(3);
  for (const l of said) expect(/[\p{Cc}\u2028\u2029]/u.test(l)).toBe(false);
});

test("findings: a hub that does not file for the ticket gets one comment listing the new ones, sent again only if it failed; a hub-only task gets none", async () => {
  const told: unknown[][] = [];
  let down = true;
  const worker = { attach: async () => Promise.reject(new Error("attached")), track: async (...a: unknown[]) => (down ? Promise.reject(new Error("hub down")) : void told.push(a)) } as any;
  const { io, logs } = fakeIo();
  const poll = () => fileFindings({ ...filing(), hub: { system: "linear", phases: true, filing: 0 } }, io, dir(), worker);
  const comment = (...found: string[]) => ["acme/web", "gh-1", { op: "comment", body: ["out-of-scope findings from this session, not fixed and not filed as tickets:", ...found].join("\n\n"), escape: true }];
  writeFindings("gh-1", [f(1), f(1, { type: "bug" }), { title: "@bob see https://linear.app/acme/profiles/bob" }]);
  await fileFindings({ ...ticket(1), repo: "acme/web" }, io, dir(), worker);
  await expect(poll()).rejects.toThrow("hub down");
  down = false;
  await poll();
  await poll();
  expect(told).toEqual([comment("**Bug 1**\n\nwhere 1", "**@\u200bbob see [linear[.]app link removed]**")]);
  writeFindings("gh-1", [f(1), f(2), f(3), f(4), f(5)]);
  await poll();
  expect(told[1]).toEqual(comment(...[2, 3, 4].map((n) => `**Bug ${n}**\n\nwhere ${n}`)));
  expect(sidecar()).toHaveLength(5);
  expect(logs.some((l) => l.includes("findings gh-1: 5 already sent"))).toBe(true);
});

test("findings: a repo's own limit holds for a longer file and across a lowered one, and the comment lists none once 5 are sent", async () => {
  const { sent, worker } = sink();
  const { io, logs } = fakeIo();
  const poll = (limit: number) => fileFindings({ ...filing(), hub: { system: "github", phases: false, filing: limit } }, io, dir(), worker);
  writeFindings("gh-1", [1, 2, 3, 4, 5, 6, 7, 8].map((n) => f(n)));
  await poll(1);
  expect(sent).toHaveLength(1);
  expect(logs.some((l) => l.includes("findings gh-1: 1 already sent"))).toBe(true);
  await poll(7);
  expect(sent).toHaveLength(7);
  await poll(2);
  writeFindings("gh-1", Array.from({ length: 12 }, (_, n) => f(n + 1)));
  worker.track = async () => Promise.reject(new Error("listed"));
  await poll(0);
  expect(sent).toHaveLength(7);
});

test("findings: at most 5 per ticket for the whole session", async () => {
  const { sent, worker } = sink();
  const { io, logs } = fakeIo();
  writeFindings("gh-1", [1, 2, 3, 4].map((n) => f(n)));
  await fileFindings(filing(), io, dir(), worker);
  writeFindings("gh-1", [5, 6, 7].map((n) => f(n)));
  await fileFindings(filing(), io, dir(), worker);
  expect(sent.map((a) => (a[3] as { title: string }).title)).toEqual([1, 2, 3, 4, 5].map((n) => `Bug ${n}`));
  expect(logs.some((l) => l.includes("findings gh-1: 5 already sent"))).toBe(true);
});

test("findings: a send that fails is not recorded and is sent again on the next poll", async () => {
  const { sent, worker } = sink();
  const attach = worker.attach;
  worker.attach = async () => Promise.reject(new Error("hub down"));
  writeFindings("gh-1", [f(1)]);
  await expect(fileFindings(filing(), fakeIo().io, dir(), worker)).rejects.toThrow("hub down");
  worker.attach = attach;
  await fileFindings(filing(), fakeIo().io, dir(), worker);
  expect(sent).toHaveLength(1);
  expect(sidecar()).toEqual([hashOf(1)]);
});

test("findings: a tampered sidecar sends nothing", async () => {
  const { sent, worker } = sink();
  writeFindings("gh-1", [f(1)]);
  for (const bad of [{}, ["x"], ["A".repeat(64)], [1], Array(21).fill("a".repeat(64))]) {
    writeFileSync(join(dir(), "gh-1.findings"), JSON.stringify(bad));
    await expect(fileFindings(filing(), fakeIo().io, dir(), worker)).rejects.toThrow("gh-1.findings: invalid");
  }
  rmSync(join(dir(), "gh-1.findings"));
  symlinkSync(join(dir(), "gh-1/.tender/run/findings.json"), join(dir(), "gh-1.findings"));
  await expect(fileFindings(filing(), fakeIo().io, dir(), worker)).rejects.toThrow();
  expect(sent).toEqual([]);
});

const GONE = "[linear[.]app link removed]";

test("findings: malformed or oversized input files nothing; text is capped, stripped and mentions neutralized", async () => {
  for (const bad of ["not json", "{}", [1], [null], [f(1, { extra: 1 })], [f(1, { title: 5 })], [f(1, { body: [] })], Array.from({ length: 21 }, (_, n) => f(n))])
    expect(() => parseFindings(typeof bad === "string" ? bad : JSON.stringify(bad))).toThrow();
  const [x] = parseFindings(JSON.stringify([{ title: `  @alice and @org/team \x1b[2J${"t".repeat(200)}`, body: `hi @bob, mail a@b.com\n\tline\x07two\n${"b".repeat(5000)}` }, { title: " \n " }]));
  expect(x!.title).toHaveLength(120);
  expect(x!.title.startsWith("@​alice and @​org/team t")).toBe(true);
  expect(x!.body.startsWith("hi @​bob, mail a@b.com\n line two\n")).toBe(true);
  expect(x!.body).toHaveLength(4000);
  const [l] = parseFindings(JSON.stringify([{ title: "see https://Linear.app/acme/profiles/bob", body: "[x](https://linear.app/acme/profiles/bob) linear.app/acme/profiles/eve\nkeep https://github.com/a/b?q=%20 as is" }]), "linear");
  expect(l).toEqual({ title: `see ${GONE}`, body: `${GONE} ${GONE}\nkeep https://github.com/a/b?q=%20 as is` });
  const hosts = ["%6cinear.app", "linear%2eapp", "linear%252eapp", "%EF%BD%8Cinear.app", "linear%E3%80%82app", "li%E2%80%8Bnear.app", "linear\u200d.app", "linear\u3002app", "linear\uff0eapp", "\uff4cinear.app", "LINEAR.APP", "x.linear.app"];
  for (const host of hosts) {
    const [e] = parseFindings(JSON.stringify([{ title: `t https://${host}/a/profiles/b`, body: `see:https://${host}/a/profiles/b%0A%1B[2J` }]), "linear");
    expect(e).toEqual({ title: `t ${GONE}`, body: GONE });
  }
  const host = (u: string) => URL.parse(u)?.hostname ?? "";
  for (const w of GONE.split(" ")) expect([host(w), host(`https://${w}`)].some((h) => h.endsWith("linear.app"))).toBe(false);
  const [c] = parseFindings(JSON.stringify([{ title: "a%0Ab%1B[2Jc", body: "x %0A%1B[31m y\n%E2%80%8B" }]));
  expect(c).toEqual({ title: "a%0Ab%1B[2Jc", body: "x %0A%1B[31m y\n%E2%80%8B" });

  const { sent, worker } = sink();
  const { io } = fakeIo();
  writeFindings("gh-1", "x".repeat(64 * 1024 + 1));
  await expect(fileFindings(filing(), io, dir(), worker)).rejects.toThrow("under 64 KiB");
  writeFindings("gh-1", [f(1, { title: 5 })]);
  await expect(fileFindings(filing(), io, dir(), worker)).rejects.toThrow("findings[0]");
  expect(sent).toEqual([]);
});

test("findings: GitHub files a plain issue with no labels and no parent; Linear a team issue with no parent", async () => {
  const c = config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } });
  const { io, cmds } = fakeIo((a) => (a[3] === "POST" ? { out: "https://github.com/acme/web/issues/9\n" } : undefined));
  expect(await github(gh(), io, ["acme/web"]).createTicket(ticket(1), "T", "B")).toBe("https://github.com/acme/web/issues/9");
  expect(cmds).toEqual(["gh api repos/acme/web --jq .full_name", "gh api -X POST repos/acme/web/issues -f title=T -f body=B --jq .html_url"]);
  const inputs: any[] = [];
  io.fetch = (async (_u: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: [{ id: "s-todo", name: "Todo", team: { id: "team-1" } }] } } });
    inputs.push(variables.i);
    return Response.json({ data: { issueCreate: { issue: { id: "u-9", url: "https://linear.app/x/ENG-9" } } } });
  }) as any;
  expect(await withLinearKey(() => linear(lin(c), io).createTicket({ ...ticket(1), ref: "u-1" }, "T", "B"))).toBe("https://linear.app/x/ENG-9");
  expect(inputs).toEqual([{ teamId: "team-1", stateId: "s-todo", title: "T", description: "B" }]);
});

test("findings: GitHub files a typed one with its label, creating a missing label first; a label it cannot create is logged and left off", async () => {
  const file = async (label: { code: number }, create: { code?: number; err?: string }) => {
    const { io, cmds, logs } = fakeIo((a) => (a[2]?.startsWith("repos/acme/web/labels/") ? label : a[1] === "label" ? create : a[3] === "POST" ? { out: "https://github.com/acme/web/issues/9\n" } : undefined));
    expect(await github(gh(), io, ["acme/web"]).createTicket(ticket(1), "T", "B", undefined, "type:needs fix")).toBe("https://github.com/acme/web/issues/9");
    return { cmds: cmds.slice(1), logs };
  };
  const post = (...labels: string[]) => ["gh api -X POST repos/acme/web/issues -f title=T -f body=B", ...labels.map((x) => `-f labels[]=${x}`), "--jq .html_url"].join(" ");
  expect((await file({ code: 0 }, {})).cmds).toEqual(["gh api repos/acme/web/labels/type%3Aneeds%20fix", post("type:needs fix")]);
  expect((await file({ code: 1 }, {})).cmds).toEqual(["gh api repos/acme/web/labels/type%3Aneeds%20fix", "gh label create --repo acme/web -- type:needs fix", post("type:needs fix")]);
  const denied = await file({ code: 1 }, { code: 1, err: "HTTP 403: Resource not accessible" });
  expect(denied.cmds.at(-1)).toBe(post());
  expect(denied.logs.some((l) => l.startsWith("label type:needs fix not created on acme/web, filed without it"))).toBe(true);
});

test("findings: Linear files a typed one with its label id; a label it cannot find is logged and left off", async () => {
  const c = config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } });
  const { io, logs } = fakeIo();
  const inputs: any[] = [];
  let labels: object[] = [{ id: "l-bug", parent: null }];
  io.fetch = (async (_u: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: [{ id: "s-todo", name: "Todo", team: { id: "team-1" } }] } } });
    if (query.includes("issueLabels")) return Response.json({ data: { issueLabels: { nodes: labels } } });
    inputs.push(variables.i);
    return Response.json({ data: { issueCreate: { issue: { id: "u-9", url: "https://linear.app/x/ENG-9" } } } });
  }) as any;
  const tr = linear(lin(c), io);
  await withLinearKey(() => tr.createTicket({ ...ticket(1), ref: "u-1" }, "T", "B", undefined, "type:bug"));
  labels = [];
  await withLinearKey(() => tr.createTicket({ ...ticket(1), ref: "u-1" }, "T", "B", undefined, "type:bug"));
  expect(inputs).toEqual([{ teamId: "team-1", stateId: "s-todo", title: "T", description: "B", labelIds: ["l-bug"] }, { teamId: "team-1", stateId: "s-todo", title: "T", description: "B" }]);
  expect(logs.some((l) => l.includes('linear label "type:bug" not found') && l.endsWith("filed without it"))).toBe(true);
});

test("findings: the hub files them at the review move and links each from its ticket; skipped while parked, and once in review, with no claim to send them under", async () => {
  const c = config();
  const pr = (a: string[]) => (prBranch(a) ? prRows("https://pr/1") : a[1] === "list-windows" ? windowsOut(["acme/web/gh-1", "acme/web/gh-2", "acme/web/gh-3"]) : undefined);
  for (const id of ["gh-1", "gh-2", "gh-3"]) writeFindings(id, [f(1)]);
  const parked = { ...ticket(3), labels: ["needs-human"] };
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1), parked], inReview: [ticket(2), parked] });
  const { io } = fakeIo(pr);
  await pass(c, io, () => tr, tenderFixture());
  const link = (id: string, n: number) => `comment ${id} out-of-scope finding from this session, filed as a new ticket (not picked up automatically):\n- https://x/acme/web/issues/${n} Bug 1`;
  expect(calls.map((x) => x.split(" | ")[0])).toEqual(["file gh-1 Bug 1", "review gh-1 PR: https://pr/1", link("gh-1", 1)]);
});

test("findings: with maxFindings 0 the local hub files none, the ticket gets the comment and the prompt says so", async () => {
  const c = config({ repos: [{ name: "acme/web", maxFindings: 0 }] });
  writeFindings("gh-1", [f(1)]);
  const { tr, calls } = fakeTracker({ ready: [ticket(2)], inProgress: [ticket(1)] });
  const { io } = fakeIo((a) => (prBranch(a) === "agent/gh-1" ? prRows("https://pr/1") : a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : a[5] === "--quiet" ? { code: 1 } : undefined));
  await pass(c, io, () => tr, tenderFixture());
  expect(calls.some((x) => x.startsWith("file "))).toBe(false);
  expect(calls.filter((x) => x.startsWith("comment gh-1 out-of-scope"))).toEqual([expect.stringContaining("not filed as tickets:\n\n**Bug 1**\n\nwhere 1")]);
  expect(readFileSync(join(dir(), "gh-2.prompt.md"), "utf8").replace(/\s+/g, " ")).toContain("Nothing files them as tickets; the tool lists them in a comment on gh-2 for a human to read. At most 5");
});

test("findings: with maxFindings 2 the hub files the first 2 and the prompt asks for at most 2", async () => {
  const c = config({ repos: [{ name: "acme/web", maxFindings: 2 }] });
  writeFindings("gh-1", [f(1), f(2), f(3)]);
  const { tr, calls } = fakeTracker({ ready: [ticket(2)], inProgress: [ticket(1)] });
  const { io } = fakeIo((a) => (prBranch(a) === "agent/gh-1" ? prRows("https://pr/1") : a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : a[5] === "--quiet" ? { code: 1 } : undefined));
  await pass(c, io, () => tr, tenderFixture());
  expect(calls.filter((x) => x.startsWith("file ")).map((x) => x.split(" | ")[0])).toEqual(["file gh-1 Bug 1", "file gh-1 Bug 2"]);
  expect(readFileSync(join(dir(), "gh-2.prompt.md"), "utf8")).toContain("At most 2\nentries:");
});

test("findings: a hub 400 (its findings cap) is final: logged and recorded, so it is not sent every pass", async () => {
  const { io, logs } = fakeIo();
  let calls = 0;
  const worker = { attach: async () => (calls++, Promise.reject(Object.assign(new Error("hub: bad_request: T-1 files at most 5 findings"), { status: 400 }))) } as any;
  writeFindings("gh-1", [f(1)]);
  await fileFindings(filing(), io, dir(), worker);
  await fileFindings(filing(), io, dir(), worker);
  expect([calls, sidecar(), logs.filter((l) => l.includes("finding gh-1: the hub refused it")).length]).toEqual([1, [hashOf(1)], 1]);
});

test("findings: a file the runner cannot take is told on the ticket before the review report, which it does not hold up", async () => {
  writeFindings("gh-1", '[{"title": "@alice see evil.example"');
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, logs } = fakeIo((a) => (prBranch(a) ? prRows("https://pr/1") : a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : undefined));
  await pass(config(), io, () => tr, tenderFixture());
  expect(calls.map((x) => x.split(" | ")[0])).toEqual(["comment gh-1 findings from agent not filed (.tender/run/findings.json: must be JSON); the file is in the session's clone", "review gh-1 PR: https://pr/1"]);
  expect(logs.some((l) => l.includes("alice"))).toBe(false);
});

test("findings: an unfiled file is told once per write of it, again after a failed comment, never for tender's own sidecar, and a repaired one files", async () => {
  const { sent, worker } = sink();
  const { io } = fakeIo();
  const told: string[] = [];
  let down = true;
  const tr = { comment: async (_t: unknown, body: string) => (down ? Promise.reject(new Error("hub down")) : void told.push(body)) };
  const poll = () => fileFindings(filing(), io, dir(), worker).catch((e) => tellUnfiled(filing(), tr, io, dir(), e)).then(() => "ok", (e: Error) => e.message);
  const write = (v: unknown, at: number) => (writeFindings("gh-1", v), utimesSync(join(dir(), "gh-1/.tender/run/findings.json"), at, at));
  write([f(1, { title: 5, body: "SECRET" })], 1000);
  expect(await poll()).toBe("hub down");
  down = false;
  expect([await poll(), await poll()]).toEqual(["findings[0]: invalid", "findings[0]: invalid"]);
  expect(told).toHaveLength(1);
  write(Array.from({ length: 21 }, (_, n) => f(n)), 2000);
  await poll();
  rmSync(join(dir(), "gh-1/.tender/run/findings.json"));
  symlinkSync("/etc/hostname", join(dir(), "gh-1/.tender/run/findings.json"));
  await poll();
  expect(told.map((b) => /findings\.json: (.*)\); /.exec(b)![1])).toEqual(["findings[0]: invalid", "must be an array of at most 20", "must be a regular file, not a symlink"]);
  rmSync(join(dir(), "gh-1/.tender/run/findings.json"));
  write([f(1)], 3000);
  expect([await poll(), sent.length]).toEqual(["ok", 1]);
  writeFileSync(join(dir(), "gh-1.findings"), "{}");
  expect(await poll()).toBe("gh-1.findings: invalid");
  expect(told).toHaveLength(3);
});
