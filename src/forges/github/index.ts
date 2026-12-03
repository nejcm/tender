import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unmention } from "../../review/findings";
import { adapterOf } from "../../trackers";
import { agentLabel, recordedAgentConfig } from "../../agents";
import type { Io, Repo, Source, Ticket } from "../../types";
import { agentBranch, clean, GIT, Kept, mtime, put, quote, read, readRun, SLOW_SECS, strip, validBranch, write } from "../../util";

export const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

export const canonCache = new Map<string, { name: string; branch?: string; at: number }>();
const CANON_TTL_MS = 5 * 60_000;

// GitHub serves a renamed/transferred repo under its old name, so the allowlist is checked against the name it resolves to.
export async function canonical(io: Io, key: string, fresh = false): Promise<string | undefined> {
  const hit = canonCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CANON_TTL_MS) return hit.name;
  try {
    const v = JSON.parse(await read(io, ["gh", "repo", "view", key, "--json", "nameWithOwner,defaultBranchRef"]));
    const name = v.nameWithOwner;
    if (typeof name !== "string") throw new Error("no nameWithOwner");
    const branch = v.defaultBranchRef?.name;
    canonCache.set(key, { name, branch: typeof branch === "string" && validBranch(branch) ? branch : undefined, at: Date.now() });
    if (!sameRepo(name, key)) io.log(`repo ${key}: GitHub resolves it to ${JSON.stringify(name.slice(0, 100))}, skipped`);
    return name;
  } catch (e) {
    io.log(`repo ${key}: lookup failed, skipped: ${(e as Error).message}`);
  }
}

/** `baseBranch` from tender.json, else the remote's default branch (cached with the repo's name). */
export async function baseBranch(io: Io, r: Repo) {
  if (r.baseBranch) return r.baseBranch;
  const branch = (await canonical(io, r.key)) && canonCache.get(r.key)?.branch;
  if (!branch) throw new Error(`${r.key}: default branch unknown`);
  return branch;
}

export const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** A GitHub PR URL in one spelling, `https://github.com/<owner>/<repo>/pull/<n>` (GitHub ignores owner and repo case, and a page suffix, query or fragment names the same PR); any other string as given. */
export const prKey = (url: string) => url.replace(/^https:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/s, (_, o: string, r: string, n: string) => `https://github.com/${o.toLowerCase()}/${r.toLowerCase()}/pull/${n}`);

/** The ticket's open or merged PR, recorded in `<dir>/<ID>.pr` for status. */
export async function findPr(repo: string, id: string, io: Io, dir: string): Promise<string | undefined> {
  const prs: any[] = JSON.parse(await read(io, ["gh", "pr", "list", "--repo", repo, "--head", agentBranch(id), "--state", "all", "--json", "url,state,mergedAt,isCrossRepository"]));
  // `--head` also matches fork branches; a merge before this run's start (`<ID>.source`) is a reopened ticket's earlier run.
  const since = mtime(join(dir, `${id}.source`));
  const url: string | undefined = prs.find((p) => !p.isCrossRepository && (p.state === "OPEN" || (p.state === "MERGED" && !(since && Date.parse(p.mergedAt) < since))))?.url;
  const f = join(dir, `${id}.pr`);
  if (url && (!existsSync(f) || readFileSync(f, "utf8") !== url)) put(io, f, url);
  return url;
}

/** A problem with the agent's PR file or branch, so no PR will come of it until the agent acts. */
export class BadPr extends Kept {}

export const PR_TITLE_MAX = 120;
export const PR_BODY_MAX = 16_000;
export const labelCache = new Set<string>();

/** Title and body from the agent-written `pr.md`: first non-empty line is the title, the rest the body; both sanitized and capped. */
export function prText(raw: string) {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => clean(l));
  const title = at < 0 ? "" : unmention(clean(lines[at]!).replace(/^#+\s*/, "").slice(0, PR_TITLE_MAX)).slice(0, PR_TITLE_MAX);
  const body = unmention(lines.slice(at + 1).map((l) => strip(l).trimEnd()).join("\n").trim()).slice(0, PR_BODY_MAX);
  return { title, body };
}

/** Where a worker host keeps its claim's GitHub App token; nono's capture reads it as `${GH_CONFIG_DIR}token`. */
export const appTokenFile = (dir: string, id: string) => join(dir, `${id}.ghtoken`);

// GH_TOKEN for the claim's App token; none (the shared gh login) when the hub minted none.
function appEnv(dir: string, id: string) {
  const file = appTokenFile(dir, id);
  if (!existsSync(file)) return;
  const token = readFileSync(file, "utf8");
  if (!token) throw new Error("the hub refused this claim a GitHub token");
  return { env: { ...(process.env as Record<string, string>), GH_TOKEN: token } };
}

/** Opens the PR from the session's `.tender/run/pr.md` once per version of that file, labeled `tender` when `labeled`; the URL, or undefined if there is nothing to open (or a dry run). */
export async function openPr(r: Repo, t: Ticket & { repo: string }, io: Io, dir: string, labeled = true, s?: Source): Promise<string | undefined> {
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
  try {
    if (!sameRepo((await canonical(io, t.repo, true)) ?? "", t.repo)) throw new Error(`${t.repo} does not resolve to itself on GitHub`);
    if (!(await read(io, [...GIT, "-C", r.path, "ls-remote", "origin", `refs/heads/${branch}`])).trim()) throw bad(`${branch} is not pushed`);
    const a = recordedAgentConfig(dir, t.id);
    const closes = adapterOf(t.id, s)?.closes?.(t);
    const footer = ["---", ...(t.url ? [`Ticket: ${t.url}`] : []), ...(closes ? [closes] : []), `Opened by tender for ${t.id}${a ? ` with ${agentLabel(a.name, a.model)}` : ""}.`].join("\n");
    const argv = ["gh", "api", "-X", "POST", `repos/${t.repo}/pulls`, "-f", `title=${title}`, "-f", `head=${branch}`, "-f", `base=${await baseBranch(io, r)}`, "-f", `body=${body ? `${body}\n\n` : ""}${footer}`];
    io.log(`${io.dry ? "dry: " : ""}${[...argv.slice(0, -1), `body=(${argv.at(-1)!.length - 5} chars)`].join(" ")}`);
    if (io.dry) return;
    const res = await io.run(argv, undefined, undefined, appEnv(dir, t.id));
    const exists = res.code !== 0 && /pull request already exists/i.test(res.out + res.err);
    if (res.code !== 0 && !exists) {
      const msg = `gh api pulls: ${res.err.trim() || `exit ${res.code}`}`;
      throw /HTTP 422/.test(res.err) ? bad(msg) : new Kept(msg, `${t.repo}/${t.id}:pr:${msg}`);
    }
    let url: string | undefined;
    if (!exists) {
      url = JSON.parse(res.out).html_url;
      if (typeof url !== "string" || !PR_URL.test(url)) throw new Error("gh api pulls: no PR URL in the response");
    }
    if (url) put(io, join(dir, `${t.id}.pr`), url);
    url ??= await findPr(t.repo, t.id, io, dir);
    if (!url) throw new Error("gh api pulls: GitHub says the PR exists but does not list it yet");
    put(io, mark, hash);
    if (labeled) await label(io, t.repo, url.slice(url.lastIndexOf("/") + 1)).catch((e) => io.log(`${t.id}: tender label not added: ${(e as Error).message}`));
    return url;
  } catch (e) {
    throw e instanceof Kept ? e : new Kept((e as Error).message, `${t.repo}/${t.id}:pr:${(e as Error).message}`);
  }
}

async function label(io: Io, repo: string, n: string) {
  if (!labelCache.has(repo) && (await io.run(["gh", "api", `repos/${repo}/labels/tender`])).code !== 0)
    await write(io, ["gh", "api", "-X", "POST", `repos/${repo}/labels`, "-f", "name=tender", "-f", "color=5319e7", "-f", "description=Opened by tender"]).catch(() => undefined);
  await write(io, ["gh", "api", "-X", "POST", `repos/${repo}/issues/${n}/labels`, "-f", "labels[]=tender"]);
  labelCache.add(repo);
}

export interface PrFacts {
  state: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  baseRefName: string;
  mergeable: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** From the REST files endpoint, fetched only when everything else would merge. */
  files?: { filename: string; previous_filename?: string | null; status: string; additions: number; deletions: number }[];
  /** From the diff, read once the file gates pass: why it holds back, or "" if nothing does; undefined skips the gate. */
  hatch?: string;
  statusCheckRollup: any[];
  labels: { name: string }[];
  reviewDecision?: string;
  mergeStateStatus?: string;
  updatedAt?: string;
}

/** What `viewPr` returns with PR_FIELDS, plus feedback's reviews and comments and the hub's headRefName and mergedAt. */
export interface PrView extends PrFacts {
  number: number;
  url: string;
  baseRefOid: string;
  headRefOid: string;
  reviews?: any[];
  comments?: any[];
  headRefName?: string;
  mergedAt?: string;
}

// CheckRun has status + conclusion; StatusContext has state.
export const checkState = (c: any) =>
  c?.state !== undefined
    ? c.state === "SUCCESS" ? "success" : ["PENDING", "EXPECTED"].includes(c.state) ? "pending" : "failed"
    : c?.status !== "COMPLETED" ? "pending" : c.conclusion === "SUCCESS" ? "success" : ["NEUTRAL", "SKIPPED"].includes(c.conclusion) ? "neutral" : "failed";

export const checkName = (c: any): string => c.name ?? c.context;

export const PR_FIELDS = "number,url,state,isDraft,isCrossRepository,baseRefName,baseRefOid,mergeable,additions,deletions,changedFiles,statusCheckRollup,labels,headRefOid,reviewDecision,mergeStateStatus,updatedAt";

// T names what `fields` fetches; the default is PR_FIELDS's full view.
export const viewPr = async <T = PrView>(io: Io, repo: string, n: string, fields = PR_FIELDS): Promise<NoInfer<T>> => JSON.parse(await read(io, ["gh", "pr", "view", n, "--repo", repo, "--json", fields]));

// REST, not `gh pr view --json files`: it has a rename's old path and is not capped at 100 files.
export const prFiles = async (io: Io, repo: string, n: string): Promise<NonNullable<PrFacts["files"]>> =>
  (await read(io, ["gh", "api", "--paginate", `repos/${repo}/pulls/${n}/files?per_page=100`, "--jq", ".[] | {filename, previous_filename, status, additions, deletions}"])).split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** The `base...head` compare diff, cut at `max` + 1 bytes so an oversized one shows; a failed read under that throws. */
export async function diff(io: Io, repo: string, base: string, head: string, max: number) {
  const script = 'set -o pipefail; gh api -H "Accept: application/vnd.github.diff" "$1" | head -c "$2"';
  const r = await io.run(["bash", "-c", script, "bash", `repos/${repo}/compare/${base}...${head}`, String(max + 1)]);
  if (r.code !== 0 && Buffer.byteLength(r.out) <= max) throw new Error(`gh api compare: ${r.err.trim() || `exit ${r.code}`}`);
  return r.out;
}

/** The stable patch-id of the `base...head` compare, undefined when unread. */
export async function patchId(io: Io, repo: string, base: string, head: string) {
  const script = 'set -o pipefail; gh api -H "Accept: application/vnd.github.diff" "$1" | "${@:2}" patch-id --stable';
  const r = await io.run(["bash", "-c", script, "bash", `repos/${repo}/compare/${base}...${head}`, ...GIT]);
  return (r.code === 0 && r.out.split(" ")[0]) || undefined;
}

/** Names of the failed checks on `branch`'s head. */
export async function baseFailures(io: Io, repo: string, branch: string) {
  const [owner, name] = repo.split("/");
  // shortcut: the base's first 100 checks only, so a check past them counts as the PR's; page if a repo runs more.
  const query = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){ref(qualifiedName:$b){target{...on Commit{statusCheckRollup{contexts(first:100){nodes{__typename ...on CheckRun{name status conclusion} ...on StatusContext{context state}}}}}}}}}";
  const out = await read(io, ["gh", "api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-f", `b=refs/heads/${branch}`, "--jq", ".data.repository.ref.target.statusCheckRollup.contexts.nodes"]);
  return new Set<string>((JSON.parse(out || "null") ?? []).filter((c: any) => checkState(c) === "failed").map(checkName));
}

export const MERGE_CMD = "gh pr merge";
// gh refuses -d on a merge-queue branch (cli/cli pkg/cmd/pr/merge canMerge).
export const QUEUE_NO_DELETE = /^gh pr merge: \S+ Cannot use `-d` or `--delete-branch` when merge queue enabled$/;

/** Squash-merges PR `n`, only while its head is `head`. */
export const mergePr = (io: Io, repo: string, n: string, head: string, ...del: string[]) => write(io, ["gh", "pr", "merge", n, "--repo", repo, "--squash", ...del, "--match-head-commit", head]);

const OPEN_FIELDS = "number,title,url,author,headRefName,isCrossRepository,isDraft,mergeable,mergeStateStatus,statusCheckRollup,createdAt,updatedAt";
export const listOpenPrs = async (io: Io, repo: string, limit: number) => JSON.parse(await read(io, ["gh", "pr", "list", "--repo", repo, "--state", "open", "--limit", String(limit), "--json", OPEN_FIELDS]));

const STATS_FIELDS = "number,url,state,headRefName,headRefOid,isCrossRepository,createdAt,mergedAt,body,files";
/** PRs created on or after `day` (YYYY-MM-DD), newest first. */
export const listPrsSince = async (io: Io, repo: string, day: string, limit: number) => JSON.parse(await read(io, ["gh", "pr", "list", "--repo", repo, "--state", "all", "--search", `created:>=${day}`, "--limit", String(limit), "--json", STATS_FIELDS]));

// GitHub's revert button writes this line; a hand-made revert has no such line and is not counted.
const REVERTS = /^Reverts ([\w.-]+\/[\w.-]+)#(\d+)\b/m;
/** The PR a PR body says it reverts. */
export const revertOf = (body: string) => {
  const m = REVERTS.exec(body);
  return m ? { repo: m[1]!, n: Number(m[2]) } : undefined;
};

export const mergedPrs = async (io: Io, repo: string, branch: string): Promise<any[]> => JSON.parse(await read(io, ["gh", "pr", "list", "--repo", repo, "--head", branch, "--state", "merged", "--json", "mergedAt"]));

export const closePr = (io: Io, repo: string, n: number, comment: string, secs: number) => write(io, ["gh", "pr", "close", String(n), "--repo", repo, "--comment", comment], undefined, secs);

export const deleteBranch = (io: Io, repo: string, branch: string, secs: number) => write(io, ["gh", "api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${branch}`], undefined, secs);

export const editIssueBody = (io: Io, repo: string, n: string, body: string) => read(io, ["gh", "issue", "edit", n, "--repo", repo, "--body", body]);

export const visibility = async (io: Io, repo: string) => (await read(io, ["gh", "repo", "view", repo, "--json", "visibility", "--jq", ".visibility"])).trim();

/** The number of `url` when it is a PR of `repo`. */
export const prNumber = (repo: string, url: string) => new RegExp(`^https://github\\.com/${repo.replace(/\./g, "\\.")}/pull/(\\d+)$`, "i").exec(url)?.[1];

/** The ref a PR's head is advertised under. */
export const headRef = (n: string) => `refs/pull/${n}/head`;

/** A PR's line comments; past 10 pages it throws rather than return part of them. */
export async function lineComments(io: Io, repo: string, n: string) {
  const all: any[] = [];
  for (let page = 1; page <= 11; page++) {
    const got: any[] = JSON.parse(await read(io, ["gh", "api", `repos/${repo}/pulls/${n}/comments?per_page=100${page > 1 ? `&page=${page}` : ""}`]));
    if (page > 10 && got.length) break;
    all.push(...got);
    if (got.length < 100) return all;
  }
  throw new Error(`${repo}#${n}: over 1000 line comments`);
}

// tail streams, so a huge log is never buffered.
export const failedLog = (io: Io, repo: string, run: string, lines: number) => read(io, ["sh", "-c", `gh run view "$1" --repo "$2" --log-failed | tail -n ${lines}`, "sh", run, repo]);
export const failedLogNote = (lines: number) => `last ${lines} of gh run view --log-failed`;

export const clone = (io: Io, repo: string, dest: string) => write(io, ["gh", "repo", "clone", repo, dest], undefined, SLOW_SECS);

/** How a session finds its PR, with `{{repo}}`, `{{owner}}` and `{{branch}}` left for the prompt to fill. */
export const PR_LOOKUP = "`gh api 'repos/{{repo}}/pulls?head={{owner}}:{{branch}}&state=all'`";
export const NO_PR_CREATE = "`gh pr create` is not available";

// gh exits if it cannot read its config dir; <ID>.gh is never created, so gh runs on defaults plus nono's GH_TOKEN.
// nono's capture reads the App token at `${GH_CONFIG_DIR}token` (`appTokenFile`): keep the two in step.
export const sessionEnv = (wt: string) => `GH_CONFIG_DIR=${quote(wt)}.gh`;

/** CLIs the service job needs on its PATH. */
export const TOOLS = ["gh"];
export const SANDBOX_PROBE = "`gh api user` works, a comment POST and `gh pr view` fail with HTTP 401";
