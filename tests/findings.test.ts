import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileFindings, parseFindings } from "../src/review/findings";
import { github } from "../src/trackers/github";
import { linear } from "../src/trackers/linear";
import { pass } from "../src/pass";
import { config, fakeIo, fakeTracker, gh, lin, oddTicket, requiredOnly, root, src, ticket, useTempRoot, windowsOut, withLinearKey, withOdd, worktree } from "./helpers";

useTempRoot();

const dir = () => join(root, "acme/web");
const writeFindings = (id: string, v: unknown) => {
  worktree(id);
  mkdirSync(join(dir(), id, ".tender/run"), { recursive: true });
  writeFileSync(join(dir(), id, ".tender/run/findings.json"), typeof v === "string" ? v : JSON.stringify(v));
};
const f = (n: number, over: object = {}) => ({ title: `Bug ${n}`, body: `where ${n}`, ...over });
const mark = (...ns: number[]) => `\n\ntender-findings ${ns.map((n) => createHash("sha256").update(`Bug ${n}\nwhere ${n}`).digest("hex").slice(0, 12)).join(" ")}`;

test("findings: each is filed once across polls, with one linking comment per batch", async () => {
  const t = ticket(1);
  const { tr, calls } = fakeTracker({});
  const { io } = fakeIo();
  writeFindings("gh-1", [f(1), f(2)]);
  await fileFindings(t, tr, io, dir());
  await fileFindings(t, tr, io, dir());
  writeFindings("gh-1", [f(1), f(2), f(3)]);
  await fileFindings(t, tr, io, dir());
  expect(calls.filter((c) => c.startsWith("file")).map((c) => c.split(" | ")[0])).toEqual(["file gh-1 Bug 1", "file gh-1 Bug 2", "file gh-1 Bug 3"]);
  expect(calls[0]).toContain("where 1\n\n---\nFiled by tender from the agent session on gh-1 (https://x/1)");
  const comments = calls.filter((c) => c.startsWith("comment"));
  expect(comments).toEqual([
    "comment gh-1 out-of-scope findings from this session, filed as new tickets (not picked up automatically):\n- https://x/acme/web/issues/1 Bug 1\n- https://x/acme/web/issues/2 Bug 2" + mark(1, 2),
    "comment gh-1 out-of-scope findings from this session, filed as new tickets (not picked up automatically):\n- https://x/acme/web/issues/4 Bug 3" + mark(3),
  ]);
  expect(JSON.parse(readFileSync(join(dir(), "gh-1.findings"), "utf8"))).toHaveLength(3);
});

test("findings: at most 5 per ticket for the whole session", async () => {
  const { tr, calls } = fakeTracker({});
  const { io, logs } = fakeIo();
  writeFindings("gh-1", [1, 2, 3, 4].map((n) => f(n)));
  await fileFindings(ticket(1), tr, io, dir());
  writeFindings("gh-1", [5, 6, 7].map((n) => f(n)));
  await fileFindings(ticket(1), tr, io, dir());
  expect(calls.filter((c) => c.startsWith("file")).map((c) => c.split(" | ")[0])).toEqual([1, 2, 3, 4, 5].map((n) => `file gh-1 Bug ${n}`));
  expect(logs.some((l) => l.includes("findings gh-1: 5 already filed"))).toBe(true);
});

const GONE = "[linear[.]app link removed]";
const HEAD = "comment gh-1 out-of-scope findings from this session, filed as new tickets (not picked up automatically):\n";
const sidecar = () => JSON.parse(readFileSync(join(dir(), "gh-1.findings"), "utf8"));

test("findings: a create that fails after the issue was made is never retried and is listed as not confirmed filed", async () => {
  const { tr, calls } = fakeTracker({});
  const create = tr.createTicket;
  tr.createTicket = async (...a) => (await create(...a), Promise.reject(new Error("response lost")));
  const { io } = fakeIo();
  writeFindings("gh-1", [f(1)]);
  await expect(fileFindings(ticket(1), tr, io, dir())).rejects.toThrow("response lost");
  tr.createTicket = create;
  await fileFindings(ticket(1), tr, io, dir());
  expect(calls.filter((c) => c.startsWith("file"))).toHaveLength(1);
  expect(calls.filter((c) => c.startsWith("comment"))).toEqual([`${HEAD}- not confirmed filed: Bug 1${mark(1)}`]);
  expect(sidecar()).toEqual([{ h: expect.any(String), title: "Bug 1", url: null, posted: true }]);
});

test("findings: a failed linking comment is retried until it posts, even after a crash or with the file gone", async () => {
  const { tr, calls } = fakeTracker({});
  const comment = tr.comment;
  tr.comment = async () => Promise.reject(new Error("down"));
  const { io } = fakeIo();
  writeFindings("gh-1", [f(1)]);
  await expect(fileFindings(ticket(1), tr, io, dir())).rejects.toThrow("down");
  expect(sidecar()).toEqual([{ h: expect.any(String), title: "Bug 1", url: "https://x/acme/web/issues/1", posted: false }]);
  tr.comment = comment;
  await fileFindings(ticket(1), tr, io, dir());
  await fileFindings(ticket(1), tr, io, dir());
  expect(calls.filter((c) => c.startsWith("comment"))).toEqual([`${HEAD}- https://x/acme/web/issues/1 Bug 1${mark(1)}`]);

  // A crash between create and comment leaves the same unposted record; findings.json may be gone by the next poll.
  writeFileSync(join(dir(), "gh-1.findings"), JSON.stringify([{ h: "a".repeat(64), title: "Bug 2", url: "https://x/acme/web/issues/9", posted: false }]));
  rmSync(join(dir(), "gh-1/.tender/run/findings.json"));
  await fileFindings(ticket(1), tr, io, dir());
  expect(calls.filter((c) => c.startsWith("comment")).at(-1)).toBe(`${HEAD}- https://x/acme/web/issues/9 Bug 2\n\ntender-findings ${"a".repeat(12)}`);
  expect(calls.filter((c) => c.startsWith("file"))).toHaveLength(1);
});

test("findings: a comment that posted though its response was lost is not posted again", async () => {
  const { tr, calls } = fakeTracker({});
  const comment = tr.comment;
  tr.comment = async (...a) => (await comment(...a), Promise.reject(new Error("response lost")));
  tr.comments = async () => calls.filter((c) => c.startsWith("comment gh-1 ")).map((c) => ({ id: "1", body: `tender: ${c.slice(13)}`, createdAt: "" }));
  const { io } = fakeIo();
  writeFindings("gh-1", [f(1)]);
  await expect(fileFindings(ticket(1), tr, io, dir())).rejects.toThrow("response lost");
  tr.comment = comment;
  await fileFindings(ticket(1), tr, io, dir());
  expect(calls.filter((c) => c.startsWith("comment"))).toHaveLength(1);
  expect(sidecar()[0].posted).toBe(true);

  writeFindings("gh-1", [f(1), f(2)]);
  tr.comments = async () => Promise.reject(new Error("lookup down"));
  await expect(fileFindings(ticket(1), tr, io, dir())).rejects.toThrow("lookup down");
  expect(calls.filter((c) => c.startsWith("comment"))).toHaveLength(1);
  expect(sidecar()[1]).toMatchObject({ title: "Bug 2", posted: false });
});

test("findings: a tampered sidecar files and posts nothing, and published titles are re-sanitized", async () => {
  const { tr, calls } = fakeTracker({});
  const { io } = fakeIo();
  const rec = { h: "a".repeat(64), title: "T", url: null, posted: false };
  writeFindings("gh-1", [f(1)]);
  for (const bad of [{ h: "x" }, { title: "t".repeat(121) }, { url: "https://evil/acme/web/issues/1" }, { url: "https://x/acme/web/issues/1?q" }, { posted: "no" }, { h: ["a".repeat(64)] }]) {
    writeFileSync(join(dir(), "gh-1.findings"), JSON.stringify([{ ...rec, ...bad }]));
    await expect(fileFindings(ticket(1), tr, io, dir())).rejects.toThrow("gh-1.findings: invalid");
  }
  writeFileSync(join(dir(), "gh-1.findings"), JSON.stringify(Array(6).fill(rec)));
  await expect(fileFindings(ticket(1), tr, io, dir())).rejects.toThrow("invalid");
  rmSync(join(dir(), "gh-1.findings"));
  symlinkSync(join(dir(), "gh-1/.tender/run/findings.json"), join(dir(), "gh-1.findings"));
  await expect(fileFindings(ticket(1), tr, io, dir())).rejects.toThrow();
  expect(calls).toEqual([]);

  rmSync(join(dir(), "gh-1.findings"));
  rmSync(join(dir(), "gh-1/.tender/run/findings.json"));
  writeFileSync(join(dir(), "gh-1.findings"), JSON.stringify([{ ...rec, title: "hi @bob https://linear.app/a/profiles/b \x1b[2J a%0Ab%1Bc" }]));
  await fileFindings(ticket(1), tr, io, dir());
  expect(calls).toEqual([`${HEAD}- not confirmed filed: hi @\u200bbob https://linear.app/a/profiles/b a%0Ab%1Bc\n\ntender-findings ${"a".repeat(12)}`]);
});

test("findings: malformed or oversized input files nothing; text is capped, stripped and mentions neutralized", async () => {
  for (const bad of ["not json", "{}", [1], [null], [f(1, { extra: 1 })], [f(1, { title: 5 })], [f(1, { body: [] })], [1, 2, 3, 4, 5, 6].map((n) => f(n))])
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

  const { tr, calls } = fakeTracker({});
  const { io } = fakeIo();
  writeFindings("gh-1", "x".repeat(64 * 1024 + 1));
  await expect(fileFindings(ticket(1), tr, io, dir())).rejects.toThrow("under 64 KiB");
  writeFindings("gh-1", [f(1, { title: 5 })]);
  await expect(fileFindings(ticket(1), tr, io, dir())).rejects.toThrow("findings[0]");
  writeFileSync(join(dir(), "gh-1.findings"), "{}");
  writeFindings("gh-1", [f(1)]);
  await expect(fileFindings(ticket(1), tr, io, dir())).rejects.toThrow("invalid");
  expect(calls).toEqual([]);
});

test("findings: GitHub files a plain issue with no labels and no parent; Linear a team issue with no parent", async () => {
  const c = config({ sources: [src({ tracker: "linear", team: "ENG" })] });
  const { io, cmds } = fakeIo((a) => (a[3] === "POST" ? { out: "https://github.com/acme/web/issues/9\n" } : undefined));
  expect(await github(gh(), "box", io, false, ["acme/web"]).createTicket(ticket(1), "T", "B")).toBe("https://github.com/acme/web/issues/9");
  expect(cmds).toEqual(["gh api -X POST repos/acme/web/issues -f title=T -f body=B --jq .html_url"]);
  const inputs: any[] = [];
  io.fetch = (async (_u: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: [{ id: "s-todo", name: "Todo", team: { id: "team-1" } }] } } });
    inputs.push(variables.i);
    return Response.json({ data: { issueCreate: { issue: { id: "u-9", url: "https://linear.app/x/ENG-9" } } } });
  }) as any;
  expect(await withLinearKey(() => linear(lin(c), "box", io).createTicket({ ...ticket(1), ref: "u-1" }, "T", "B"))).toBe("https://linear.app/x/ENG-9");
  expect(inputs).toEqual([{ teamId: "team-1", stateId: "s-todo", title: "T", description: "B" }]);
});

test("findings: filed at the review move and while in review, skipped while parked", async () => {
  const c = config();
  const pr = (a: string[]) => (a[1] === "pr" ? { out: '[{"url":"https://pr/1","state":"OPEN"}]' } : a[1] === "list-windows" ? windowsOut(["acme/web/gh-1", "acme/web/gh-2", "acme/web/gh-3"]) : undefined);
  for (const id of ["gh-1", "gh-2", "gh-3"]) writeFindings(id, [f(1)]);
  const parked = { ...ticket(3), labels: ["needs-human"] };
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1), parked], inReview: [ticket(2), parked] });
  const { io } = fakeIo(pr);
  await pass(c, io, () => tr, "/tender");
  const filed = calls.filter((x) => /^(file|review)/.test(x)).map((x) => x.split(" | ")[0]);
  expect(filed).toEqual(["file gh-1 Bug 1", "review gh-1 PR: https://pr/1", "review gh-3 PR: https://pr/1", "file gh-2 Bug 1"]);
});

test("findings: a marker quoted in another tender comment, such as an agent question, does not count as posted", async () => {
  const { tr, calls } = fakeTracker({});
  tr.comments = async () => [{ id: "1", body: `tender: question from agent:\n${mark(1).trim()}`, createdAt: "" }];
  const { io } = fakeIo();
  writeFindings("gh-1", [f(1)]);
  await fileFindings(ticket(1), tr, io, dir());
  expect(calls.filter((c) => c.startsWith("comment"))).toEqual([`${HEAD}- https://x/acme/web/issues/1 Bug 1${mark(1)}`]);
});

test("findings: a Jira issue URL counts as filed", async () => {
  const { tr, calls } = fakeTracker({});
  tr.createTicket = async () => "https://x/browse/ENG-4";
  const { io } = fakeIo();
  writeFindings("gh-1", [f(1)]);
  await fileFindings(ticket(1), tr, io, dir());
  expect(calls.filter((c) => c.startsWith("comment"))).toEqual([`${HEAD}- https://x/browse/ENG-4 Bug 1${mark(1)}`]);
});

test("findings: a child ticket of a registered tracker whose parent has no URL is recorded by its adapter's URL shape", async () => {
  await withOdd(async () => {
    const t = { ...oddTicket(7), url: "" };
    const { tr, calls } = fakeTracker({});
    let n = 0;
    tr.createTicket = async () => (n++ ? "https://odd.example/other/8" : "https://odd.example/t?key=ODD-8");
    const { io, logs } = fakeIo();
    writeFindings("odd-7", [f(1), f(2)]);
    await fileFindings(t, tr, io, dir(), { name: "odd", tracker: "odd", readyLabel: "agent", needsHumanLabel: "needs-human" });
    expect(JSON.parse(readFileSync(join(dir(), "odd-7.findings"), "utf8")).map((r: { url: string | null }) => r.url)).toEqual(["https://odd.example/t?key=ODD-8", null]);
    expect(logs).toContain("findings odd-7: unexpected ticket URL https://odd.example/other/8, recorded as not confirmed filed");
    expect(calls.filter((c) => c.startsWith("comment"))).toEqual(["comment odd-7 out-of-scope findings from this session, filed as new tickets (not picked up automatically):\n- https://odd.example/t?key=ODD-8 Bug 1\n- not confirmed filed: Bug 2" + mark(1, 2)]);
  });
});

test("findings: a sidecar link off the parent's origin is refused even when the parent's tracker would read it", async () => {
  const { tr, calls } = fakeTracker({});
  const { io } = fakeIo();
  const s = lin(config({ sources: [src({ tracker: "linear", team: "ENG" })] }));
  const t = { id: "ENG-7", ref: "ENG-7", title: "", body: "", url: "https://issues.example.invalid/acme/issue/ENG-7", repo: "acme/web" };
  writeFindings("ENG-7", []);
  writeFileSync(join(dir(), "ENG-7.findings"), JSON.stringify([{ h: "a".repeat(64), title: "T", url: "https://linear.app/acme/issue/ENG-9", posted: false }]));
  await expect(fileFindings(t, tr, io, dir(), s)).rejects.toThrow("ENG-7.findings: invalid");
  expect(calls).toEqual([]);
});

test("findings: a sidecar link on the parent's origin must still be a ticket URL; a legacy issue URL with a trailing slash still is one", async () => {
  const s = lin(config({ sources: [src({ tracker: "linear", team: "ENG" })] }));
  const rec = (url: string) => [{ h: "a".repeat(64), title: "T", url, posted: false }];
  const parents: [string, string[]][] = [
    ["https://linear.app/acme/issue/ENG-7", ["https://linear.app/acme/profiles/bob", "https://linear.app/bob"]],
    ["https://github.com/acme/web/issues/1", ["https://github.com/settings/profile", "https://github.com/acme/web/pull/2", "https://github.com/bob"]],
    ["https://acme.atlassian.net/browse/PROJ-1", ["https://acme.atlassian.net/jira/people/5b10", "https://acme.atlassian.net/secure/ViewProfile.jspa"]],
  ];
  for (const [url, bad] of parents)
    for (const u of bad)
      for (const by of [s, undefined]) {
        const { tr, calls } = fakeTracker({});
        writeFindings("ENG-7", []);
        writeFileSync(join(dir(), "ENG-7.findings"), JSON.stringify(rec(u)));
        await expect(fileFindings({ id: "ENG-7", ref: "ENG-7", title: "", body: "", url, repo: "acme/web" }, tr, fakeIo().io, dir(), by)).rejects.toThrow("ENG-7.findings: invalid");
        expect(calls).toEqual([]);
      }
  for (const by of [s, undefined]) {
    const { tr, calls } = fakeTracker({});
    const legacy = "https://issues.example.invalid/acme/issue/ENG-9/";
    writeFileSync(join(dir(), "ENG-7.findings"), JSON.stringify(rec(legacy)));
    await fileFindings({ id: "ENG-7", ref: "ENG-7", title: "", body: "", url: "https://issues.example.invalid/acme/issue/ENG-7", repo: "acme/web" }, tr, fakeIo().io, dir(), by);
    expect(calls).toEqual([expect.stringContaining(`- ${legacy} T`)]);
  }
});

test("findings: text is escaped by the tracker it is filed and posted to, and only by that one", async () => {
  await withOdd(async () => {
    const odd = { name: "odd", tracker: "odd", readyLabel: "agent", needsHumanLabel: "needs-human" };
    for (const [t, s, want] of [[{ ...oddTicket(7), url: "" }, odd, "[odd escaped]"], [ticket(1), undefined, "NEEDLE"]] as const) {
      const { tr, calls } = fakeTracker({});
      const made: string[] = [];
      tr.createTicket = async (_p, title, body) => (made.push(title, body.split("\n")[0]!), t.url ? "https://x/acme/web/issues/9" : "https://odd.example/t?key=ODD-8");
      writeFindings(t.id, [{ title: "Bug NEEDLE", body: "see NEEDLE" }]);
      await fileFindings(t, tr, fakeIo().io, dir(), s);
      expect(made).toEqual([`Bug ${want}`, `see ${want}`]);
      expect(calls.filter((c) => c.startsWith("comment"))[0]).toContain(` Bug ${want}\n`);
      writeFileSync(join(dir(), `${t.id}.findings`), JSON.stringify([{ h: "a".repeat(64), title: "T NEEDLE", url: null, posted: false }]));
      await fileFindings(t, tr, fakeIo().io, dir(), s);
      expect(calls.at(-1)).toContain(`- not confirmed filed: T ${want}\n`);
    }
  });
});

test("findings: a tracker without createTicket files and posts nothing, and says so once per source", async () => {
  const { tr, calls } = fakeTracker({});
  const { io, logs } = fakeIo();
  writeFindings("gh-1", [f(1)]);
  await fileFindings(ticket(1), requiredOnly(tr), io, dir(), { ...src({ name: "no-create" }), readyLabel: "agent", needsHumanLabel: "needs-human" });
  await fileFindings(ticket(1), requiredOnly(tr), io, dir(), { ...src({ name: "no-create" }), readyLabel: "agent", needsHumanLabel: "needs-human" });
  expect(calls).toEqual([]);
  expect(logs).toEqual(["source no-create: no findings filing, its tracker has no createTicket"]);
});

test("with hub writes a tracker without createTicket still logs the findings skip", async () => {
  const { tr, calls } = fakeTracker({});
  const { io, logs } = fakeIo();
  writeFindings("gh-1", [f(1)]);
  await fileFindings(ticket(1), { ...requiredOnly(tr), outbox: true }, io, dir(), { ...src({ name: "hub-create" }), readyLabel: "agent", needsHumanLabel: "needs-human" });
  expect(calls).toEqual([]);
  expect(logs).toEqual(["source hub-create: no findings filing, its tracker has no createTicket"]);
});
