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
import { agentBranch, clean, Kept, GIT, localGit, put, read, readRun, remove, strip, write } from "../util";

export const PR_TITLE_MAX = 120;
export const PR_BODY_MAX = 16_000;

export function prText(raw: string) {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => clean(l));
  const title = at < 0 ? "" : unmention(clean(lines[at]!).replace(/^#+\s*/, "").slice(0, PR_TITLE_MAX)).slice(0, PR_TITLE_MAX);
  const body = unmention(lines.slice(at + 1).map((l) => strip(l).trimEnd()).join("\n").trim()).slice(0, PR_BODY_MAX);
  return { title, body };
}

const unlabeled = (dir: string, id: string) => join(dir, `${id}.unlabeled`);

/** Labels a PR tender opened whose label is still due, as after a kill in between; one try, and a failure is only logged. */
export async function labelPr(io: Io, dir: string, repo: string, id: string, url: string) {
  if (!existsSync(unlabeled(dir, id))) return;
  await forgeOf(repo).label(io, repo, url).catch((e) => io.log(`${id}: tender label not added: ${(e as Error).message}`));
  remove(io, unlabeled(dir, id));
}

export async function openPr(r: Repo, t: Ticket & { repo: string }, io: Io, dir: string, fresh: () => Promise<unknown> = async () => {}): Promise<string | undefined> {
  const bad = (m: string) => new BadPr(`pr.md: ${m}`, `${t.repo}/${t.id}:pr:${m}`);
  let raw: string | undefined;
  try {
    raw = readRun(join(dir, t.id), "pr.md", 64 * 1024);
  } catch (e) {
    throw bad((e as Error).message);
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
    put(io, unlabeled(dir, t.id), "");
    const url = await forge.openPr(io, dir, { repo: t.repo, id: t.id, base: await baseBranch(io, r), title, body: body && footer ? `${body}\n\n${footer}` : body || footer });
    if (!url) return;
    put(io, mark, hash);
    await labelPr(io, dir, t.repo, t.id, url);
    return url;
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
  const ahead = (await read(io, [...check, ...GIT, "-c", "core.commitGraph=false", ...pinned, "rev-list", "-n", "1", ref, ...(base ? ["--not", base] : [])], undefined, undefined, { env: localGit(hostEnv) })).trim();
  if (ahead) {
    await worker.fresh(t.repo, t.id);
    // The push runs where the session's own would: its sandbox and credential, its pre-push hook.
    const box = nono ? nonoRun("tender-push", tenderDir, [["--allow", wt], ["--read", objects]]) : [];
    const forge = forgeOf(t.repo);
    // On nono too: a missing or empty token file is refused here by name, where nono would answer git with a bare 503.
    const none = forge.sessionEnv(wt, false);
    const env = { ...hostEnv, ...(nono ? forge.sessionEnv(wt, true) : none) };
    await write(io, [...box, ...GIT, "-c", `core.hooksPath=${join(wt, ".git", "hooks")}`, ...pinned, "push", "origin", `${ref}:${ref}`], undefined, undefined, { env });
  }
  for (const p of due) pushed.add(p.key);
  put(io, file, JSON.stringify([...pushed]));
}
