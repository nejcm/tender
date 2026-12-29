import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unmention } from "../review/findings";
import { agentLabel, recordedAgentConfig } from "../agents";
import { baseBranch, forgeOf } from "../forges";
import { BadPr } from "../forges/forge";
import { nonoRun, withoutSessionSecrets } from "./grants";
import { readPhases } from "../review/phases";
import type { Worker } from "../node/worker";
import type { Io, Repo, Ticket } from "../types";
import { redact } from "../redact";
import { agentBranch, clean, Kept, GIT, localGit, once, put, read, readRun, remove, strip, truncate, warned } from "../util";

export const PR_TITLE_MAX = 120;
export const PR_BODY_MAX = 16_000;

export function prText(raw: string) {
  const lines = redact(raw).replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => clean(l));
  const title = at < 0 ? "" : truncate(unmention(truncate(clean(lines[at]!).replace(/^#+\s*/, ""), PR_TITLE_MAX)), PR_TITLE_MAX);
  const body = truncate(unmention(lines.slice(at + 1).map((l) => strip(l).trimEnd()).join("\n").trim()), PR_BODY_MAX);
  return { title, body };
}

const unlabeled = (dir: string, id: string) => join(dir, `${id}.unlabeled`);

// GitHub drops outer blanks and may answer with CRLF.
const textHash = (...text: string[]) => createHash("sha256").update(JSON.stringify(text.map((s) => s.replace(/\r\n/g, "\n").trim()))).digest("hex");
const label = (io: Io, repo: string, id: string, url: string) => forgeOf(repo).label(io, repo, url).then(() => true, (e) => (once(io, `${repo}/${id}: tender label not added: ${(e as Error).message}`), false));

const LABEL_CAP = 30 * 60_000;
export const labelFails = new Map<string, { n: number; at: number }>();

/** Labels the PR a killed runner or a failed label call left without its label, once its title and body show tender opened it. The first three retries come a pass apart, later ones wait 2 minutes, then twice as long each time up to `LABEL_CAP`. */
export async function labelPr(io: Io, dir: string, repo: string, id: string, url: string) {
  const file = unlabeled(dir, id);
  if (!existsSync(file) || performance.now() < (labelFails.get(file)?.at ?? 0)) return;
  const n = (labelFails.get(file)?.n ?? 0) + 1;
  labelFails.set(file, { n, at: n < 3 ? 0 : performance.now() + Math.min(60_000 * 2 ** (n - 2), LABEL_CAP) });
  const pr = await forgeOf(repo).prText(io, repo, url);
  if (textHash(pr.title, pr.body) !== readFileSync(file, "utf8") || (await label(io, repo, id, url))) remove(io, file), labelFails.delete(file);
}

export async function openPr(r: Repo, t: Ticket & { repo: string }, io: Io, dir: string, fresh: () => Promise<unknown> = async () => {}): Promise<string | undefined> {
  const bad = (m: string) => new BadPr(`pr.md: ${m}`, `${t.repo}/${t.id}:pr:${m}`);
  let raw: string | undefined;
  try {
    raw = readRun(join(dir, t.id), "pr.md", 64 * 1024);
  } catch (e) {
    throw bad((e as Error).message.replace(/^pr\.md: /, ""));
  }
  if (raw === undefined) return;
  const mark = join(dir, `${t.id}.prfile`);
  const hash = createHash("sha256").update(raw).digest("hex");
  if (existsSync(mark) && readFileSync(mark, "utf8") === hash) return;
  const { title, body } = prText(raw);
  if (!title) throw bad("no title on its first line");
  const branch = agentBranch(t.id);
  const forge = forgeOf(t.repo);
  try {
    if (!forge.sameRepo((await forge.canonical(io, t.repo, true)) ?? "", t.repo)) throw new Error(`${t.repo} does not resolve to itself on GitHub`);
    if (!(await read(io, [...GIT, ...forge.gitAuth, "-C", r.path, "ls-remote", "origin", `refs/heads/${branch}`])).trim()) throw bad(`${branch} is not pushed`);
    const a = recordedAgentConfig(dir, t.id);
    const closes = t.hub?.closes;
    const lines = [...(t.url ? [`Ticket: ${t.url}`] : []), ...(closes ? [closes] : []), ...(r.attribution ? [`Opened by tender for ${t.id}${a ? ` with ${agentLabel(a.name, a.model)}` : ""}.`] : [])];
    const footer = lines.length ? ["---", ...lines].join("\n") : "";
    await fresh();
    const base = await baseBranch(io, r);
    const pr = { title: redact(title), body: redact(body && footer ? `${body}\n\n${footer}` : body || footer) };
    put(io, unlabeled(dir, t.id), textHash(pr.title, pr.body));
    labelFails.delete(unlabeled(dir, t.id));
    let done = true;
    try {
      const url = await forge.openPr(io, dir, { repo: t.repo, id: t.id, base, ...pr });
      if (!url) return;
      put(io, mark, hash);
      done = await label(io, t.repo, t.id, url);
      return url;
    } finally {
      if (done) remove(io, unlabeled(dir, t.id));
    }
  } catch (e) {
    throw e instanceof Kept ? e : new Kept((e as Error).message, `${t.repo}/${t.id}:pr:${(e as Error).message}`);
  }
}

export async function pushPhases(r: Repo, t: Ticket & { repo: string }, io: Io, dir: string, tenderDir: string, worker: Pick<Worker, "fresh">, secrets: string[]) {
  const phases = readPhases(join(dir, t.id));
  if (!phases) return;
  const file = join(dir, `${t.id}.pushed`);
  const pushed = new Set<string>(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
  const due = phases.filter((p) => p.status === "done" && !pushed.has(p.key));
  if (!due.length) return;
  const at = `${t.repo}/${t.id}:push`;
  try {
    await pushBranch(r, t, io, dir, tenderDir, worker, secrets, at);
  } catch (e) {
    throw e instanceof Kept ? e : new Kept((e as Error).message, `${at}:${(e as Error).message}`);
  }
  for (const p of due) pushed.add(p.key);
  put(io, file, JSON.stringify([...pushed]));
}

async function pushBranch(r: Repo, t: Ticket & { repo: string }, io: Io, dir: string, tenderDir: string, worker: Pick<Worker, "fresh">, secrets: string[], at: string) {
  const wt = join(dir, t.id);
  if (!lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${wt}/.git is not a directory`);
  const ref = `refs/heads/${agentBranch(t.id)}`;
  const nono = r.sandbox === "nono";
  const objects = join(r.path, ".git", "objects");
  const pinned = [`--git-dir=${join(wt, ".git")}`, `--work-tree=${wt}`, "-C", wt];
  // The session controls this .git, so on nono lanes git reads it read-only, with no network or credentials; a branch with nothing beyond the base would only leave an empty agent/<ID> on the remote.
  // Only the base clone's tip counts: the clone's other refs/remotes may be stale, and a missing base means push.
  const base = (await read(io, [...GIT, "-C", r.path, "for-each-ref", "--format=%(objectname)", `refs/remotes/origin/${await baseBranch(io, r)}`])).trim();
  const check = nono ? nonoRun("tender-check", tenderDir, [["--read", wt], ["--read", objects]]) : [];
  // C locale, so git's errors and the pre-push hook read the same whatever locale the runner inherited.
  const hostEnv = { ...Object.fromEntries(Object.entries(withoutSessionSecrets(secrets)).filter(([k]) => !k.startsWith("LC_"))), LC_ALL: "C" };
  const beyond = async (tip: string, ...not: string[]) => (await read(io, [...check, ...GIT, "-c", "core.commitGraph=false", ...pinned, "rev-list", "-n", "1", tip, ...(not.length ? ["--not", ...not] : []), "--"], undefined, undefined, { env: localGit(hostEnv) })).trim();
  const known = base ? [base] : [];
  if (await beyond(ref, ...known)) {
    await worker.fresh(t.repo, t.id);
    // The push runs where the session's own would: its sandbox and credential, its pre-push hook.
    const box = nono ? nonoRun("tender-push", tenderDir, [["--allow", wt], ["--read", objects]]) : [];
    const forge = forgeOf(t.repo);
    // On nono too: a missing or empty token file is refused here by name, where nono would answer git with a bare 503.
    const none = forge.sessionEnv(wt, false);
    const env = { ...hostEnv, ...(nono ? forge.sessionEnv(wt, true) : none) };
    const push = [...box, ...GIT, "-c", `core.hooksPath=${join(wt, ".git", "hooks")}`, ...pinned, "push", "origin", `${ref}:${ref}`];
    // Tried again each poll until it lands, so named once.
    once(io, `${io.dry ? "dry: " : ""}${push.join(" ")}`, at);
    if (!io.dry) await read(io, push, undefined, undefined, { env });
  }
  if (await beyond("HEAD", ref, ...known)) throw new Kept(`HEAD has commits that ${agentBranch(t.id)} lacks, so they are not pushed`, `${at}:head`);
  for (const key of [at, `${at}:head`]) warned.delete(key);
}
