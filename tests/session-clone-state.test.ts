import { beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NODE_DB, openNodeDb } from "../src/db";
import { keptClones } from "../src/doctor-host";
import { prs } from "../src/prs";
import { resume } from "../src/session/launcher";
import { liveStates } from "../src/session/question";
import { hostWhy, rows } from "../src/ui/status";
import { config, fakeHeld, fakeIo, fakeTracker, hubPass, hubTracker, noPr, onPath, root, tenderFixture, ticket, useTempRoot, windowsOut, worktree } from "./helpers";

useTempRoot();
beforeEach(() => void onPath("claude"));

const WIN = "acme/web/gh-1";
const NOW = Date.parse("2026-06-01T00:00:00Z");
const file = (ext: string) => join(root, `acme/web/gh-1.${ext}`);

// `feed` is what liveStates makes of an idle feed; pass asks it only about a live window.
const TABLE = `
window ended handoff waiting  | status   why      pass     feed prs     resume         doctor
yes    -     -       -        | running  -        tends    idle live    not-handed-off -
yes    -     -       open     | running  -        tends    idle waits   waits-for      -
yes    -     -       answered | running  -        tends    idle waits   waits-for      -
yes    -     yes     -        | running  -        tends    idle handoff already-has    -
yes    -     yes     open     | running  -        tends    idle handoff already-has    -
yes    -     yes     answered | running  -        tends    idle handoff already-has    -
yes    yes   -       -        | running  -        tends    idle live    not-handed-off -
yes    yes   -       open     | running  -        tends    idle waits   not-handed-off -
yes    yes   -       answered | running  -        tends    idle waits   not-handed-off -
yes    yes   yes     -        | running  -        tends    idle handoff already-has    -
yes    yes   yes     open     | running  -        tends    idle handoff already-has    -
yes    yes   yes     answered | running  -        tends    idle handoff already-has    -
-      -     -       -        | orphan   -        exited   -    closes  not-handed-off kept
-      -     -       open     | awaiting awaiting -        -    waits   waits-for      kept
-      -     -       answered | answered answered restarts -    waits   waits-for      kept
-      -     yes     -        | handoff  -        -        -    handoff starts         kept
-      -     yes     open     | handoff  -        -        -    handoff starts         kept
-      -     yes     answered | handoff  -        -        -    handoff starts         kept
-      yes   -       -        | ended    -        -        -    closes  not-handed-off kept
-      yes   -       open     | ended    -        -        -    waits   not-handed-off kept
-      yes   -       answered | ended    -        -        -    waits   not-handed-off kept
-      yes   yes     -        | ended    -        -        -    handoff ended          kept
-      yes   yes     open     | ended    -        -        -    handoff ended          kept
-      yes   yes     answered | ended    -        -        -    handoff ended          kept
`;

const COLUMNS = ["status", "why", "pass", "feed", "prs", "resume", "doctor"] as const;
const cells = [true, false].flatMap((window) => [false, true].flatMap((ended) => [false, true].flatMap((handoff) => ["-", "open", "answered"].map((waiting) => ({ window, ended, handoff, waiting })))));
const words = (l: string) => l.replace("|", "").trim().split(/\s+/);
const yes = (b: boolean) => (b ? "yes" : "-");
const expected = new Map(TABLE.trim().split("\n").slice(1).map((l) => [words(l).slice(0, 4).join(" "), words(l).slice(4)]));

for (const c of cells) {
  const key = [yes(c.window), yes(c.ended), yes(c.handoff), c.waiting].join(" ");
  test(`clone state: window, ended, handoff, waiting = ${key}`, async () => {
    const mark = () => {
      worktree("gh-1");
      writeFileSync(file("prompt.md"), "Task");
      for (const ext of ["ended", "handoff", "waiting", "question"]) rmSync(file(ext), { force: true });
      if (c.ended) writeFileSync(file("ended"), "");
      if (c.handoff) writeFileSync(file("handoff"), "claude\n");
      if (c.waiting === "-") return;
      writeFileSync(file("waiting"), "");
      writeFileSync(file("question"), JSON.stringify({ hash: "h", postedAt: 1, askId: 1, ...(c.waiting === "answered" && { answerId: "7" }) }));
    };
    const names = c.window ? [WIN] : [];
    const tmux = () => fakeIo((a) => (a[1] === "list-windows" ? windowsOut(names) : a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([{ number: 1, title: "PR", url: "https://github.com/acme/web/pull/1", author: { login: "a" }, headRefName: "agent/gh-1", isCrossRepository: false, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", statusCheckRollup: [], createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() }]) } : noPr(a)));
    const wins = Object.assign(new Map(names.map((n) => [n, "@0"])), { listed: true, absent: false, activity: new Map<string, number>() });
    const got: Record<string, string> = {};

    mark();
    got.status = rows(config(), wins, root, NOW)[0]!.session;

    got.feed = c.window ? await liveStates(root, async () => () => ({ state: "idle", since: 0, waitingFor: null }))(join(root, "acme/web"), "gh-1") : "-";

    const lines: string[] = [];
    await keptClones(config(), tmux().io, (m) => lines.push(m), NOW);
    got.doctor = lines.length ? "kept" : "-";

    const report = await prs(config(), tmux().io, { now: NOW, tracker: () => fakeTracker({ done: ["gh-1"] }).tr });
    got.prs = { "handed off": "handoff", "waits for an answer": "waits", "live session": "live" }[/not closed: ([^:]+): PR/.exec(report)?.[1] ?? ""] ?? (report.includes(", closed: ") ? "closes" : report);

    const refused = await resume(config(), tmux().io, { key: "acme/web", id: "gh-1" }, tenderFixture(), fakeHeld).then(() => "", (e: Error) => e.message);
    got.resume = !refused ? "starts" : (["waits for", "not handed off", "ended", "already has"].find((w) => refused.includes(w)) ?? refused).replaceAll(" ", "-");

    mark();
    const f = hubTracker({ inProgress: [ticket(1)] });
    const { io, cmds } = tmux();
    // A live window's question goes to the hub on every pass, handed off or not.
    mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
    writeFileSync(join(root, "acme/web/gh-1/.tender/run/question.md"), "Which DB?");
    await hubPass(config(), io, () => f.tr, tenderFixture(), async () => "idle");
    const asked = f.db.query("SELECT 1 FROM asks").all().length;
    got.pass = asked ? "tends" : cmds.some((x) => x.startsWith("tmux new-window")) ? "restarts" : existsSync(file("ended")) && !c.ended ? "exited" : "-";

    mark();
    const db = openNodeDb(join(root, NODE_DB));
    db.run("INSERT OR REPLACE INTO attempts (repo, ticket, task, attempt_id, fence, state) VALUES ('acme/web', 'gh-1', 'T-1', 1, 1, 'held')");
    db.close();
    got.why = hostWhy(config(), wins, "acme/web", "T-1").find((r) => r.code === "awaiting" || r.code === "answered")?.code ?? "-";

    expect(COLUMNS.map((k) => got[k]!)).toEqual(expected.get(key)!);
  });
}
