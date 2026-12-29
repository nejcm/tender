import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { BadPr, type Forge, HOST_LOGIN, type OpenPr, type Pr, type PrFeed, type SeenPr, type SincePr, tokenIn } from "../forge";
import { API, GITHUB_MS, repoToken } from "./app";
import { checkName, checkState, toFile, toPr } from "./pr";
import type { Io } from "../../types";
import { agentBranch, ghBody, GIT, Kept, mtime, put, quote, read, signed, SLOW_SECS, validBranch, write } from "../../util";

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

export const canonCache = new Map<string, { name?: string; branch?: string; at: number }>();
const CANON_TTL_MS = 5 * 60_000;
// A failed lookup is kept a minute, so a forge outage costs each pull one bounded call per repo at most.
const CANON_FAIL_MS = 60_000;
const CANON_SECS = 20;

// GitHub serves a renamed/transferred repo under its old name, so the allowlist is checked against the name it resolves to.
export async function canonical(io: Io, key: string, fresh = false): Promise<string | undefined> {
  const hit = canonCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < (hit.name ? CANON_TTL_MS : CANON_FAIL_MS)) return hit.name;
  try {
    const v = JSON.parse(await read(io, ["gh", "repo", "view", key, "--json", "nameWithOwner,defaultBranchRef"], undefined, CANON_SECS));
    const name = v.nameWithOwner;
    if (typeof name !== "string") throw new Error("no nameWithOwner");
    const branch = v.defaultBranchRef?.name;
    canonCache.set(key, { name, branch: typeof branch === "string" && validBranch(branch) ? branch : undefined, at: Date.now() });
    if (!sameRepo(name, key)) io.log(`repo ${key}: GitHub resolves it to ${JSON.stringify(name.slice(0, 100))}, skipped`);
    return name;
  } catch (e) {
    canonCache.set(key, { at: Date.now() });
    io.log(`repo ${key}: lookup failed, skipped: ${(e as Error).message}`);
  }
}

const defaultBranch = async (io: Io, key: string) => ((await canonical(io, key)) && canonCache.get(key)?.branch) || undefined;

export const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
// A network URL, or scp-like `[user@]host:o/r`; git reads anything else (`github.com/o/r`) as a local path. `ssh.github.com` is GitHub's SSH-over-443 host.
const URL_REMOTE = /^(?<scheme>ssh|git|https?|git\+ssh|ssh\+git):\/\/(?:[^@/]+@)?(?<host>[^/:@]+)(?::\d+)?\/(?<repo>[^/:]+\/[^/]+?)(?:\.git)?\/?$/i;
const SCP_REMOTE = /^(?:[^@/:]+@)?(?<host>[^/:@]+):(?<repo>[^/:]+\/[^/]+?)(?:\.git)?\/?$/;
const remoteRepo = (remote: string, cfg?: { sshAliases?: string[] }) => {
  const { scheme = "ssh", host = "", repo } = (URL_REMOTE.exec(remote) ?? SCP_REMOTE.exec(remote))?.groups ?? {};
  return /^(?:ssh\.)?github\.com$/i.test(host) || (/ssh/i.test(scheme) && cfg?.sshAliases?.includes(host)) ? repo : undefined;
};
// `https://github.com/<owner>/<repo>/pull/<n>`: GitHub ignores owner and repo case, and a page suffix, query or fragment names the same PR.
const prKey = (url: string) => url.replace(/^https:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/s, (_, o: string, r: string, n: string) => `https://github.com/${o.toLowerCase()}/${r.toLowerCase()}/pull/${n}`);

export async function findPr(repo: string, id: string, io: Io, dir: string): Promise<string | undefined> {
  // REST, not `gh pr list --head`, which also lists every fork's branch of that name. An owner can fork its own repo, so the head's repo is checked too.
  const prs: any[] = JSON.parse(await read(io, ["gh", "api", `repos/${repo}/pulls?head=${repo.split("/")[0]}:${encodeURIComponent(agentBranch(id))}&state=all&per_page=100`]));
  // A merge before this run's start (`<ID>.source`) is a reopened ticket's earlier run.
  const since = mtime(join(dir, `${id}.source`));
  const url: string | undefined = prs.find((p) => p.head.repo?.full_name === p.base.repo.full_name && (p.state === "open" || (p.merged_at && !(since && Date.parse(p.merged_at) < since))))?.html_url;
  const f = join(dir, `${id}.pr`);
  if (url && (!existsSync(f) || readFileSync(f, "utf8") !== url)) put(io, f, url);
  return url;
}

export const labelCache = new Set<string>();

/** Where a worker host keeps its claim's GitHub App token, or `HOST_LOGIN`; nono's capture reads it as `${GH_CONFIG_DIR}token`. */
export const appTokenFile = (dir: string, id: string) => join(dir, `${id}.ghtoken`);

// A 401 means the token is already expired or revoked.
async function revokeToken(io: Io, token: string) {
  const res = await io.fetch(new Request(`${API}/installation/token`, { method: "DELETE", signal: AbortSignal.timeout(GITHUB_MS), headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28", "user-agent": "tender" } }));
  if (!res.ok && res.status !== 401) throw new Error(`HTTP ${res.status}`);
}

// Undefined for the host's gh login.
function claimToken(file: string) {
  const text = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  const token = tokenIn(text ?? "");
  if (token) return token === HOST_LOGIN ? undefined : token;
  const why = text === undefined ? "is missing: it was deleted, or an older tender started the session" : text ? "holds no usable token" : "is empty: the hub refused this claim a GitHub token, or the claim ended";
  const id = basename(file, ".ghtoken");
  throw new Error(`${file} ${why}. tender does not use your gh login instead; while this host holds the claim, \`tender runner open ${id}\` and then \`tender runner resume ${id}\` write the file again, otherwise only a new start of the ticket does`);
}

function appEnv(dir: string, id: string) {
  const token = claimToken(appTokenFile(dir, id));
  return token === undefined ? undefined : { env: { ...(process.env as Record<string, string>), GH_TOKEN: token } };
}

// gh prints only `Validation Failed`; the reasons are in the response body.
function reasons(out: string) {
  try {
    return (JSON.parse(out).errors as ({ message?: unknown } | null)[]).flatMap((e) => (typeof e?.message === "string" ? e.message : [])).join("; ");
  } catch {
    return "";
  }
}

async function openPr(io: Io, dir: string, p: { repo: string; id: string; base: string; title: string; body: string }) {
  const argv = ["gh", "api", "-X", "POST", `repos/${p.repo}/pulls`, "-f", `title=${p.title}`, "-f", `head=${agentBranch(p.id)}`, "-f", `base=${p.base}`, "-f", `body=${p.body}`];
  io.log(`${io.dry ? "dry: " : ""}${[...argv.slice(0, -1), `body=(${argv.at(-1)!.length - 5} chars)`].join(" ")}`);
  if (io.dry) return;
  const res = await io.run(argv, undefined, undefined, appEnv(dir, p.id));
  const exists = res.code !== 0 && /pull request already exists/i.test(res.out + res.err);
  if (res.code !== 0 && !exists) {
    const msg = `gh api pulls: ${[res.err.trim() || `exit ${res.code}`, reasons(res.out)].filter(Boolean).join(": ")}`;
    throw /HTTP 422/.test(res.err) ? new BadPr(`pr.md: ${msg}`, `${p.repo}/${p.id}:pr:${msg}`) : new Kept(msg, `${p.repo}/${p.id}:pr:${msg}`);
  }
  let url: string | undefined;
  if (!exists) {
    url = JSON.parse(res.out).html_url;
    if (typeof url !== "string" || !PR_URL.test(url)) throw new Error("gh api pulls: no PR URL in the response");
  }
  if (url) put(io, join(dir, `${p.id}.pr`), url);
  url ??= await findPr(p.repo, p.id, io, dir);
  if (!url) throw new Error("gh api pulls: GitHub says the PR exists but does not list it yet");
  return url;
}

async function label(io: Io, repo: string, n: string) {
  if (!labelCache.has(repo) && (await io.run(["gh", "api", `repos/${repo}/labels/tender`])).code !== 0)
    await write(io, ["gh", "api", "-X", "POST", `repos/${repo}/labels`, "-f", "name=tender", "-f", "color=5319e7", "-f", "description=Opened by tender"]).catch(() => undefined);
  await write(io, ["gh", "api", "-X", "POST", `repos/${repo}/issues/${n}/labels`, "-f", "labels[]=tender"]);
  labelCache.add(repo);
}

const PR_FIELDS = "number,url,state,isDraft,isCrossRepository,baseRefName,baseRefOid,mergeable,additions,deletions,changedFiles,statusCheckRollup,labels,headRefOid,reviewDecision,mergeStateStatus,updatedAt";

const view = async <T>(io: Io, repo: string, n: string, fields: string) => toPr(JSON.parse(await read(io, ["gh", "pr", "view", n, "--repo", repo, "--json", fields]))) as T;
const viewPr = (io: Io, repo: string, n: string, extra: ("talk" | "branch")[] = []) => view<Pr>(io, repo, n, PR_FIELDS + (extra.includes("branch") ? ",headRefName,mergedAt" : "") + (extra.includes("talk") ? ",reviews,comments" : ""));

// REST, not `gh pr view --json files`: it has a rename's old path and is not capped at 100 files.
const files = async (io: Io, args: string[], rows: string) =>
  (await read(io, ["gh", "api", ...args, "--jq", `${rows} | {filename, previous_filename, status, additions, deletions}`])).split("\n").filter(Boolean).map((l) => toFile(JSON.parse(l)));
const prFiles = (io: Io, repo: string, n: string) => files(io, ["--paginate", `repos/${repo}/pulls/${n}/files?per_page=100`], ".[]");
const compareFiles = (io: Io, repo: string, base: string, head: string) => files(io, [`repos/${repo}/compare/${base}...${head}`], ".files[]");

async function diff(io: Io, repo: string, base: string, head: string, max: number) {
  const script = 'set -o pipefail; gh api -H "Accept: application/vnd.github.diff" "$1" | head -c "$2"';
  const r = await io.run(["bash", "-c", script, "bash", `repos/${repo}/compare/${base}...${head}`, String(max + 1)]);
  if (r.code !== 0 && Buffer.byteLength(r.out) <= max) throw new Error(`gh api compare: ${r.err.trim() || `exit ${r.code}`}`);
  return r.out;
}

async function patchId(io: Io, repo: string, base: string, head: string) {
  const script = 'set -o pipefail; gh api -H "Accept: application/vnd.github.diff" "$1" | "${@:2}" patch-id --stable';
  const r = await io.run(["bash", "-c", script, "bash", `repos/${repo}/compare/${base}...${head}`, ...GIT]);
  return (r.code === 0 && r.out.split(" ")[0]) || undefined;
}

async function baseFailures(io: Io, repo: string, branch: string) {
  const [owner, name] = repo.split("/");
  const query = "query($o:String!,$n:String!,$b:String!,$endCursor:String){repository(owner:$o,name:$n){ref(qualifiedName:$b){target{...on Commit{statusCheckRollup{contexts(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{__typename ...on CheckRun{name status conclusion} ...on StatusContext{context state}}}}}}}}}";
  const out = await read(io, ["gh", "api", "graphql", "--paginate", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-f", `b=refs/heads/${branch}`, "--jq", ".data.repository.ref.target.statusCheckRollup.contexts.nodes"]);
  // One JSON array per page, `null` when the head has no rollup.
  const checks = out.split("\n").filter(Boolean).flatMap((l) => JSON.parse(l) ?? []);
  return new Set<string>(checks.filter((c: any) => checkState(c) === "failed").map(checkName));
}

async function replacedHeads(io: Io, repo: string, n: string): Promise<string[]> {
  const [owner, name] = repo.split("/");
  const query = "query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){state timelineItems(last:100,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){nodes{...on HeadRefForcePushedEvent{beforeCommit{oid}}}}}}}";
  const pr = JSON.parse(await read(io, ["gh", "api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-F", `p=${n}`, "--jq", ".data.repository.pullRequest"]));
  // GitHub gives no commit for a head it has since deleted.
  return pr?.state === "MERGED" ? pr.timelineItems.nodes.flatMap((e: any) => e?.beforeCommit?.oid ?? []) : [];
}

// gh refuses -d on a merge-queue branch (cli/cli pkg/cmd/pr/merge canMerge).
const QUEUE_NO_DELETE = /^gh pr merge: \S+ Cannot use `-d` or `--delete-branch` when merge queue enabled$/;

const merge = (io: Io, repo: string, n: string, head: string, del: boolean) => write(io, ["gh", "pr", "merge", n, "--repo", repo, "--squash", ...(del ? ["--delete-branch"] : []), "--match-head-commit", head]);

const OPEN_FIELDS = "number,title,url,author,headRefName,isCrossRepository,isDraft,mergeable,mergeStateStatus,statusCheckRollup,createdAt,updatedAt";
const list = async <T>(io: Io, argv: string[], secs?: number) => (JSON.parse(await read(io, ["gh", "pr", "list", ...argv], undefined, secs)) as any[]).map(toPr) as T[];
const listOpenPrs = (io: Io, repo: string, limit: number) => list<OpenPr>(io, ["--repo", repo, "--state", "open", "--limit", String(limit), "--json", OPEN_FIELDS], SLOW_SECS);

const STATS_FIELDS = "number,url,state,headRefName,headRefOid,isCrossRepository,createdAt,mergedAt,body,files";
const listPrsSince = (io: Io, repo: string, from: string, to: string | undefined, limit: number) =>
  list<SincePr>(io, ["--repo", repo, "--state", "all", "--search", `created:${to ? `${from}..${to}` : `>=${from}`} sort:created-desc`, "--limit", String(limit), "--json", STATS_FIELDS]);

// GitHub's revert button writes this line; a hand-made revert has no such line and is not counted.
const REVERTS = /^Reverts ([\w.-]+\/[\w.-]+)#(\d+)\b/m;
const revertOf = (body: string) => {
  const m = REVERTS.exec(body);
  return m ? { repo: m[1]!, n: Number(m[2]) } : undefined;
};

const mergedPrs = (io: Io, repo: string, branch: string) => list<Pick<Pr, "mergedAt">>(io, ["--repo", repo, "--head", branch, "--state", "merged", "--json", "mergedAt"]);

const closePr = (io: Io, repo: string, n: number, comment: string, secs: number) => write(io, ["gh", "pr", "close", String(n), "--repo", repo, "--comment", comment], undefined, secs);

const comment = (io: Io, repo: string, n: string, body: string) => {
  const [args, opts] = ghBody(body);
  return write(io, ["gh", "pr", "comment", n, "--repo", repo, ...args], undefined, undefined, opts);
};

const deleteBranch = (io: Io, repo: string, branch: string, secs: number) => write(io, ["gh", "api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${branch}`], undefined, secs);

const editIssueBody = (io: Io, repo: string, n: string, body: string) => read(io, ["gh", "issue", "edit", n, "--repo", repo, "--body", body]);

const visibility = async (io: Io, repo: string) => (await read(io, ["gh", "repo", "view", repo, "--json", "visibility", "--jq", ".visibility"])).trim();

const prNumber = (repo: string, url: string) => new RegExp(`^https://github\\.com/${repo.replace(/\./g, "\\.")}/pull/([1-9]\\d*)$`, "i").exec(url)?.[1];

/** Past 10 pages it throws rather than return part of them. */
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

/** gh fails when GitHub does not know one of `ids`. */
export async function editedByOther(io: Io, ids: string[]) {
  const out = new Set(ids);
  // GitHub takes at most 100 ids a query.
  for (let i = 0; i < ids.length; i += 100) {
    const nodes: any[] = JSON.parse(await read(io, ["gh", "api", "graphql", "-f", "query=query($ids:[ID!]!){nodes(ids:$ids){id ...on Comment{lastEditedAt author{login} editor{login}}}}", ...ids.slice(i, i + 100).flatMap((id) => ["-f", `ids[]=${id}`]), "--jq", ".data.nodes"]));
    for (const c of nodes) if (!c.lastEditedAt || (c.editor && c.editor.login === c.author?.login)) out.delete(c.id);
  }
  return out;
}

// tail streams, so a huge log is never buffered.
const failedLog = (io: Io, repo: string, run: string, lines: number) => read(io, ["sh", "-c", `gh run view "$1" --repo "$2" --log-failed | tail -n ${lines}`, "sh", run, repo]);

const clone = (io: Io, repo: string, dest: string) => write(io, ["gh", "repo", "clone", repo, dest], undefined, SLOW_SECS);

// gh exits if it cannot read its config dir; <ID>.gh is never created, so gh runs on defaults plus nono's GH_TOKEN.
// nono's capture reads the claim's token file at `${GH_CONFIG_DIR}token` (`appTokenFile`): keep the two in step.
const INSTEAD_OF = ["git@github.com:", "ssh://git@github.com/"];
// A none lane's git reads the claim's App token file at each use, so a refreshed one is picked up; the empty helper drops the host's own.
function sessionEnv(wt: string, nono: boolean): Record<string, string> {
  if (nono) return { GH_CONFIG_DIR: `${wt}.gh` };
  const file = `${wt}.ghtoken`;
  if (claimToken(file) === undefined) return {};
  const helper = `!f() { test "$1" = get && printf 'username=x-access-token\\npassword=%s\\n' "$(cat ${quote(file)} | grep -vx ${HOST_LOGIN})"; }; f`;
  const entries = [["credential.https://github.com.helper", ""], ["credential.https://github.com.helper", helper], ...INSTEAD_OF.map((v) => ["url.https://github.com/.insteadOf", v])];
  return { GIT_CONFIG_COUNT: String(entries.length), ...Object.fromEntries(entries.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])) };
}

const parsePr = (url: string) => {
  const [, repo, n] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url) ?? [];
  return repo && n ? { repo, n } : undefined;
};

// A change stamped just before the last one seen can show up in the listing after it, so each poll looks back this far.
const OVERLAP = 60_000;
export const FIELDS = "{number, title, body, html_url, state, state_reason, updated_at, labels: [.labels[].name], assignees: [.assignees[].login], type: .type.name, user_id: .user.id}";
// A PR in the issues listing is only its number and state; an open one is read in full by `pull`.
const ISSUE = `.[] | if .pull_request then {pr: .number, html_url, state, updated_at, merged: (.pull_request.merged_at != null)} else ${FIELDS} end`;
const PULL = "{number, html_url, state, draft, merged: (.merged_at != null), branch: .head.ref, head: .head.repo.full_name, base: .base.repo.full_name, main: .base.repo.default_branch, target: .base.ref}";
const PR_ACTIONS = ["opened", "reopened", "edited", "ready_for_review", "converted_to_draft", "closed"];
const gone = (e: unknown) => /\(HTTP 404\)\s*$/m.test((e as Error).message);
const jsonLines = (out: string): any[] => out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

// A feed polls every POLL_MS, so a repo's failed lookup or issues page is logged once, then not again until one succeeds.
export const lookupFailed = new Set<string>();

export async function pollIssues(io: Io, repos: string[], cursor: string | undefined, at: number, each: (repo: string, issues: any[], from: string | undefined, page: (path: string, jq: string) => Promise<any[]>) => Promise<string | undefined>) {
  const since: Record<string, string> = cursor ? JSON.parse(cursor) : {};
  const start = iso(at);
  let anyRead = false;
  const quiet = (key: string, m: string) => {
    if (!lookupFailed.has(key)) io.log(m);
    lookupFailed.add(key);
  };
  for (const repo of repos) {
    const said: string[] = [];
    const name = await canonical({ ...io, log: (m) => void said.push(m) }, repo);
    if (name) lookupFailed.delete(`lookup ${repo}`);
    for (const m of said) name ? io.log(m) : quiet(`lookup ${repo}`, m);
    if (!name || !sameRepo(name, repo)) continue;
    const from = since[repo] && iso(Date.parse(since[repo]) - OVERLAP);
    const page = (path: string, jq: string) => read(io, ["gh", "api", "--paginate", `repos/${repo}/${path}&sort=updated&direction=asc&per_page=100`, "--jq", jq]).then(jsonLines);
    try {
      const last = await each(repo, await page(`issues?${from ? `state=all&since=${from}` : "state=open"}`, ISSUE), from, page);
      if (last && !(since[repo]! >= last)) since[repo] = last;
      // An empty first poll starts the window now, so a PR linked by webhook meanwhile is seen when it closes.
      else if (!last && !from) since[repo] = start;
      lookupFailed.delete(`changes ${repo}`);
      anyRead = true;
    } catch (e) {
      quiet(`changes ${repo}`, `repo ${repo}: changes skipped: ${(e as Error).message}`);
    }
  }
  // No cursor when a first poll read no repo at all, as other trackers answer a failed read.
  return { cursor: !cursor && repos.length && !Object.keys(since).length ? "" : JSON.stringify(since), ...(repos.length && !anyRead && { failed: true }) };
}

export function prFeed(io: Io, repos: string[], bases: Record<string, string> = {}) {
  const prUrl = (repo: string, n: number, url: unknown) => (String(url ?? "").toLowerCase().endsWith(`/${repo}/pull/${n}`.toLowerCase()) ? String(url) : undefined);
  // The stamp each open PR was last read at, so the cursor's overlap does not read an unchanged PR again.
  const readAt = new Map<string, unknown>();
  // An open PR counts only from a branch of its own repo other than the default branch, never a fork's or a deleted one.
  const pull = async (repo: string, n: number): Promise<SeenPr | undefined> => {
    const p = JSON.parse(await read(io, ["gh", "api", `repos/${repo}/pulls/${n}`, "--jq", PULL]));
    const url = p.number === n && sameRepo(String(p.base ?? ""), repo) ? prUrl(repo, n, p.html_url) : undefined;
    if (!url) return;
    const onBase = p.target === (bases[repo] ?? p.main);
    if (p.state !== "open") return { repo, url, state: p.merged ? "merged" : "closed", onBase };
    const own = typeof p.branch === "string" && p.branch !== p.main && sameRepo(String(p.head ?? ""), repo);
    return own ? { repo, url, state: "open", branch: p.branch, draft: p.draft === true, onBase } : undefined;
  };
  const rows = async (repo: string, issues: any[], prs: SeenPr[], ticket?: (i: any) => Promise<void>) => {
    // A PR whose read failed holds the cursor at its stamp, so the next poll reads it again; a deleted one does not.
    let hold: string | undefined;
    for (const i of issues) {
      if (i.pr === undefined) await ticket?.(i);
      else if (!Number.isSafeInteger(i.pr)) continue;
      else if (i.state !== "open" && !i.merged) {
        const url = prUrl(repo, i.pr, i.html_url);
        if (url) prs.push({ repo, url, state: "closed" });
      } else if (readAt.get(`${repo}#${i.pr}`) !== i.updated_at)
        await pull(repo, i.pr).then(
          (pr) => void (readAt.set(`${repo}#${i.pr}`, i.updated_at), pr && prs.push(pr)),
          (e) => {
            io.log(`repo ${repo}: PR ${i.pr} unread: ${(e as Error).message}`);
            if (!gone(e)) hold ??= String(i.updated_at ?? "");
          },
        );
    }
    return hold;
  };
  const delivered = async (p: any) => {
    const repo = repos.find((r) => sameRepo(r, String(p?.repository?.full_name ?? "")));
    const pr = repo && PR_ACTIONS.includes(p.action) && Number.isSafeInteger(p.pull_request?.number) ? await pull(repo, p.pull_request.number) : undefined;
    return pr ? [pr] : [];
  };
  const feed = {
    rows,
    delivered,
    async changes(cursor?: string, at = Date.now()) {
      const prs: SeenPr[] = [];
      const polled = await pollIssues(io, repos, cursor, at, async (repo, issues) => (await rows(repo, issues, prs)) ?? issues.map((x) => String(x.updated_at ?? "")).sort().at(-1));
      return { tickets: [], comments: [], prs, ...polled };
    },
    async pr(url: string) {
      const p = parsePr(url);
      const repo = p && repos.find((r) => sameRepo(r, p.repo));
      return repo ? pull(repo, Number(p.n)) : undefined;
    },
    verifyWebhook: async (req: Request) => signed(process.env.GITHUB_WEBHOOK_SECRET, await req.clone().text(), /^sha256=(.*)$/.exec(req.headers.get("x-hub-signature-256") ?? "")?.[1]),
    async webhook(req: Request) {
      const event = req.headers.get("x-github-event");
      const p = await req.json();
      // A null comment body is refused, as a GitHub tracker's webhook refuses it.
      if (event === "issue_comment" && p === null) throw new Error("no body");
      return { delivery: req.headers.get("x-github-delivery") ?? "", changes: async () => ({ tickets: [], comments: [], prs: event === "pull_request" ? await delivered(p) : [] }) };
    },
  };
  return feed satisfies PrFeed;
}

export const githubForge: Forge = {
  name: "github",
  canonical,
  sameRepo,
  remoteRepo,
  defaultBranch,
  clone,
  findPr,
  openPr,
  label: (io, repo, url) => label(io, repo, url.slice(url.lastIndexOf("/") + 1)),
  viewPr,
  prState: (io, repo, n) => view(io, repo, n, "state"),
  prAuthor: async (io, repo, n) => (await read(io, ["gh", "api", `repos/${repo}/pulls/${n}`, "--jq", ".user.id"])).trim(),
  prText: async (io, repo, url) => {
    const pr = JSON.parse(await read(io, ["gh", "api", `repos/${repo}/pulls/${url.slice(url.lastIndexOf("/") + 1)}`]));
    return { title: pr.title, body: pr.body ?? "" };
  },
  prOwner: (io, repo, n) => view(io, repo, n, "url,state,isCrossRepository,headRefName,baseRefName"),
  prHistory: (io, repo, n) => view(io, repo, n, "state,mergedAt,headRefName,isCrossRepository,files,reviews,comments"),
  replacedHeads,
  prFiles,
  compareFiles,
  diff,
  patchId,
  baseFailures,
  merge,
  mergeCmd: "gh pr merge",
  cli: { bin: "gh", min: [2, 94], url: "https://cli.github.com" },
  loggedIn: async (io) => void (await read(io, ["gh", "auth", "status"])),
  queueNoDelete: QUEUE_NO_DELETE,
  noSuchPr: /Could not resolve to a PullRequest/,
  listOpenPrs,
  listPrsSince,
  mergedPrs,
  closePr,
  comment,
  deleteBranch,
  editIssueBody,
  visibility,
  lineComments,
  editedByOther,
  failedLog,
  failedLogNote: (lines) => `last ${lines} of gh run view --log-failed`,
  prNumber,
  numberOf: (url) => /\/pull\/(\d+)$/.exec(url)?.[1],
  parsePr,
  prKey,
  isPrUrl: (url) => PR_URL.test(url),
  headRef: (n) => `refs/pull/${n}/head`,
  revertOf,
  prLookup: "`gh api 'repos/{{repo}}/pulls?head={{owner}}:{{branch}}&state=all'`",
  noPrCreate: "`gh pr create` is not available",
  sessionEnv,
  gitAuth: ["-c", "credential.https://github.com.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential"],
  tools: ["gh"],
  sandboxProbe: "`gh api user` works; a comment POST and `gh pr view` fail with HTTP 403 unless the repo's network is \"open\" or a writable host (MCP `domains` or `url`, `secrets` url, `agentClis`) covers api.github.com, where GitHub answers them",
  sessionHosts: ["github.com", { domain: "api.github.com", endpoints: ["GET", "HEAD"].map((method) => ({ method, path: "/**" })) }],
  contentHosts: ["raw.githubusercontent.com", "codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"],
  prFeed,
  tokenFile: appTokenFile,
  revokeToken,
  repoToken,
};
