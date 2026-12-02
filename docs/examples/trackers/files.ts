import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// Plugins import the contract by path from the tender install, e.g. "/opt/tender/src/trackers/adapter"; type imports are erased at runtime.
import type { Adapter, Context, SourceBase, Ticket, Tracker } from "../../../src/trackers/adapter";

// A file-backed tracker: ticket `file-<n>` is `<n>.json` in the directory FILES_TRACKER_DIR names, edited by hand.
type Status = "todo" | "in-progress" | "in-review" | "done" | "canceled";
type Comment = { id: string; body: string; createdAt: string; author?: string };
type Stored = { title: string; body: string; repo?: string; status: Status; labels: string[]; comments?: Comment[] };

const ID = /^file-(\d+)$/i;
const dir = () => {
  if (!process.env.FILES_TRACKER_DIR) throw new Error("files: FILES_TRACKER_DIR is not set");
  return process.env.FILES_TRACKER_DIR;
};
const file = (n: string) => join(dir(), `${n}.json`);
const num = (id: string) => ID.exec(id)?.[1];
const ref = (n: string, repo?: string, url = ""): Ticket => ({ id: `file-${n}`, ref: n, externalId: `file-${n}`, title: "", body: "", url, repo });

function files(s: SourceBase, ctx: Context): Tracker {
  // Only a missing file is a deleted ticket; a half-edited one throws, so the pass retries rather than cleans up.
  const read = (n: string): Stored | undefined => {
    let text: string;
    try {
      text = readFileSync(file(n), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    const x = JSON.parse(text);
    if (!x || typeof x !== "object" || typeof x.title !== "string" || typeof x.status !== "string" || !Array.isArray(x.labels)) throw new Error(`files: ${file(n)} is not a ticket`);
    return x;
  };
  const write = async (t: Ticket, change: (x: Stored) => void, go?: () => void | Promise<void>) => {
    const n = num(t.id)!;
    const x = read(n);
    if (!x) throw new Error(`files: ${file(n)} is gone`);
    await go?.();
    if (ctx.io.dry) return ctx.io.log(`dry: files ${t.id}`);
    change(x);
    writeFileSync(file(n), `${JSON.stringify(x, null, 2)}\n`);
  };
  const all = () => {
    return readdirSync(dir()).flatMap((f) => {
      const n = /^(\d+)\.json$/.exec(f)?.[1];
      const x = n && read(n);
      return x ? [{ n, x, at: statSync(file(n)).mtime.toISOString() }] : [];
    });
  };
  const ticket = (n: string, x: Stored): Ticket => ({ ...ref(n, x.repo, `file://${file(n)}`), title: x.title, body: x.body, labels: x.labels });
  const ready = (x: Stored) => x.status === "todo" && x.labels.includes(s.readyLabel);
  const list = (pick: (x: Stored) => boolean) => async () => all().filter(({ x }) => pick(x)).map(({ n, x }) => ticket(n, x));
  const comment = (body: string) => (x: Stored) => void (x.comments ??= []).push({ id: `c-${(x.comments?.length ?? 0) + 1}`, body, createdAt: new Date().toISOString(), author: "tender" });
  return {
    globalIds: false,
    describe: () => `files in ${process.env.FILES_TRACKER_DIR || "(FILES_TRACKER_DIR unset)"}`,
    restartHint: () => 'set its "status" back to "todo"',
    listReady: list(ready),
    listInProgress: list((x) => x.status === "in-progress"),
    listInReview: list((x) => x.status === "in-review"),
    async closed(id) {
      const x = read(num(id) ?? "");
      return !x ? "deleted" : x.status === "done" ? "done" : x.status === "canceled" ? "canceled" : undefined;
    },
    claim: (t) => write(t, (x) => void (x.status = "in-progress")),
    toReview: (t, note, go) => write(t, (x) => ((x.status = "in-review"), comment(note)(x)), go),
    done: (t) => write(t, (x) => void (x.status = "done")),
    park: (t, go, label = s.needsHumanLabel) => write(t, (x) => void (x.labels.includes(label) || x.labels.push(label)), go),
    parked: async (t) => !!read(num(t.id)!)?.labels.includes(s.needsHumanLabel),
    comment: (t, body) => write(t, comment(body)),
    comments: async (t, since) => (read(num(t.id)!)?.comments ?? []).filter((c) => Date.parse(c.createdAt) > since),
    async view(t) {
      const x = read(num(t.id)!);
      return { title: x?.title ?? "", body: x?.body ?? "", labels: x?.labels ?? [], open: !!x && x.status !== "done" && x.status !== "canceled" };
    },
    async changes(cursor) {
      const since = cursor ?? "";
      const seen = all().filter(({ at }) => at > since);
      const state = (x: Stored) => (x.status === "done" || x.status === "canceled" ? "closed" : ready(x) ? "ready" : "open");
      return {
        tickets: seen.map(({ n, x }) => ({ ...ticket(n, x), externalId: `file-${n}`, state: state(x) }) as const),
        comments: seen.flatMap(({ n, x }) => (x.comments ?? []).filter((c) => c.createdAt > since).map((c) => ({ ...c, externalId: `file-${n}` }))),
        cursor: seen.reduce((m, { at }) => (at > m ? at : m), since) || new Date(0).toISOString(),
      };
    },
  };
}

const adapter: Adapter = {
  apiVersion: 1,
  system: "files",
  parse: () => ({}),
  make: files,
  ticket: (_s, externalId) => (num(externalId) ? ref(num(externalId)!) : undefined),
  ownsId: (id) => ID.test(id),
  fromUrl: (_s, url, repo) => {
    const n = /^file:\/\/.*\/(\d+)\.json$/.exec(url)?.[1];
    return n ? ref(n, repo, url) : undefined;
  },
  label: (t) => t.id,
  // Not a secret, and ticket URLs name the directory anyway; listed so sessions do not inherit it.
  secretEnv: ["FILES_TRACKER_DIR"],
};

export default adapter;
