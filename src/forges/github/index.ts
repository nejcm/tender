import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BadPr, type Forge, type OpenPr, type Pr, type PrFeed, type SeenPr, type SincePr } from "../forge";
import { repoToken } from "./app";
import { checkName, checkState, toFile, toPr } from "./pr";
import type { Io, PollRound } from "../../types";
import { agentBranch, GIT, Kept, mtime, put, quote, read, signed, SLOW_SECS, validBranch, write } from "../../util";

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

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

const defaultBranch = async (io: Io, key: string) => ((await canonical(io, key)) && canonCache.get(key)?.branch) || undefined;

export const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
// `https://github.com/<owner>/<repo>/pull/<n>`: GitHub ignores owner and repo case, and a page suffix, query or fragment names the same PR.
const prKey = (url: string) => url.replace(/^https:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/s, (_, o: string, r: string, n: string) => `https://github.com/${o.toLowerCase()}/${r.toLowerCase()}/pull/${n}`);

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

export const labelCache = new Set<string>();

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

async function openPr(io: Io, dir: string, p: { repo: string; id: string; base: string; title: string; body: string }) {
  const argv = ["gh", "api", "-X", "POST", `repos/${p.repo}/pulls`, "-f", `title=${p.title}`, "-f", `head=${agentBranch(p.id)}`, "-f", `base=${p.base}`, "-f", `body=${p.body}`];
  io.log(`${io.dry ? "dry: " : ""}${[...argv.slice(0, -1), `body=(${argv.at(-1)!.length - 5} chars)`].join(" ")}`);
  if (io.dry) return;
  const res = await io.run(argv, undefined, undefined, appEnv(dir, p.id));
  const exists = res.code !== 0 && /pull request already exists/i.test(res.out + res.err);
  if (res.code !== 0 && !exists) {
    const msg = `gh api pulls: ${res.err.trim() || `exit ${res.code}`}`;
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

// Typed by the caller, which names the fields read.
const view = async <T>(io: Io, repo: string, n: string, fields: string) => toPr(JSON.parse(await read(io, ["gh", "pr", "view", n, "--repo", repo, "--json", fields]))) as T;
const viewPr = (io: Io, repo: string, n: string, extra: ("talk" | "branch")[] = []) => view<Pr>(io, repo, n, PR_FIELDS + (extra.includes("branch") ? ",headRefName,mergedAt" : "") + (extra.includes("talk") ? ",reviews,comments" : ""));

// REST, not `gh pr view --json files`: it has a rename's old path and is not capped at 100 files.
const prFiles = async (io: Io, repo: string, n: string) =>
  (await read(io, ["gh", "api", "--paginate", `repos/${repo}/pulls/${n}/files?per_page=100`, "--jq", ".[] | {filename, previous_filename, status, additions, deletions}"])).split("\n").filter(Boolean).map((l) => toFile(JSON.parse(l)));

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
  // shortcut: the base's first 100 checks only, so a check past them counts as the PR's; page if a repo runs more.
  const query = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){ref(qualifiedName:$b){target{...on Commit{statusCheckRollup{contexts(first:100){nodes{__typename ...on CheckRun{name status conclusion} ...on StatusContext{context state}}}}}}}}}";
  const out = await read(io, ["gh", "api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-f", `b=refs/heads/${branch}`, "--jq", ".data.repository.ref.target.statusCheckRollup.contexts.nodes"]);
  return new Set<string>((JSON.parse(out || "null") ?? []).filter((c: any) => checkState(c) === "failed").map(checkName));
}

// gh refuses -d on a merge-queue branch (cli/cli pkg/cmd/pr/merge canMerge).
const QUEUE_NO_DELETE = /^gh pr merge: \S+ Cannot use `-d` or `--delete-branch` when merge queue enabled$/;

const merge = (io: Io, repo: string, n: string, head: string, del: boolean) => write(io, ["gh", "pr", "merge", n, "--repo", repo, "--squash", ...(del ? ["--delete-branch"] : []), "--match-head-commit", head]);

const OPEN_FIELDS = "number,title,url,author,headRefName,isCrossRepository,isDraft,mergeable,mergeStateStatus,statusCheckRollup,createdAt,updatedAt";
const list = async <T>(io: Io, argv: string[]) => (JSON.parse(await read(io, ["gh", "pr", "list", ...argv])) as any[]).map(toPr) as T[];
const listOpenPrs = (io: Io, repo: string, limit: number) => list<OpenPr>(io, ["--repo", repo, "--state", "open", "--limit", String(limit), "--json", OPEN_FIELDS]);

const STATS_FIELDS = "number,url,state,headRefName,headRefOid,isCrossRepository,createdAt,mergedAt,body,files";
const listPrsSince = (io: Io, repo: string, day: string, limit: number) => list<SincePr>(io, ["--repo", repo, "--state", "all", "--search", `created:>=${day}`, "--limit", String(limit), "--json", STATS_FIELDS]);

// GitHub's revert button writes this line; a hand-made revert has no such line and is not counted.
const REVERTS = /^Reverts ([\w.-]+\/[\w.-]+)#(\d+)\b/m;
const revertOf = (body: string) => {
  const m = REVERTS.exec(body);
  return m ? { repo: m[1]!, n: Number(m[2]) } : undefined;
};

const mergedPrs = (io: Io, repo: string, branch: string) => list<Pick<Pr, "mergedAt">>(io, ["--repo", repo, "--head", branch, "--state", "merged", "--json", "mergedAt"]);

const closePr = (io: Io, repo: string, n: number, comment: string, secs: number) => write(io, ["gh", "pr", "close", String(n), "--repo", repo, "--comment", comment], undefined, secs);

const deleteBranch = (io: Io, repo: string, branch: string, secs: number) => write(io, ["gh", "api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${branch}`], undefined, secs);

const editIssueBody = (io: Io, repo: string, n: string, body: string) => read(io, ["gh", "issue", "edit", n, "--repo", repo, "--body", body]);

const visibility = async (io: Io, repo: string) => (await read(io, ["gh", "repo", "view", repo, "--json", "visibility", "--jq", ".visibility"])).trim();

const prNumber = (repo: string, url: string) => new RegExp(`^https://github\\.com/${repo.replace(/\./g, "\\.")}/pull/(\\d+)$`, "i").exec(url)?.[1];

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
const failedLog = (io: Io, repo: string, run: string, lines: number) => read(io, ["sh", "-c", `gh run view "$1" --repo "$2" --log-failed | tail -n ${lines}`, "sh", run, repo]);

const clone = (io: Io, repo: string, dest: string) => write(io, ["gh", "repo", "clone", repo, dest], undefined, SLOW_SECS);

// gh exits if it cannot read its config dir; <ID>.gh is never created, so gh runs on defaults plus nono's GH_TOKEN.
// nono's capture reads the App token at `${GH_CONFIG_DIR}token` (`appTokenFile`): keep the two in step.
const sessionEnv = (wt: string) => `GH_CONFIG_DIR=${quote(wt)}.gh`;

const parsePr = (url: string) => {
  const [, repo, n] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url) ?? [];
  return repo && n ? { repo, n } : undefined;
};

// A change stamped just before the last one seen can show up in the listing after it, so each poll looks back this far.
const OVERLAP = 60_000;
export const FIELDS = "{number, title, body, html_url, state, updated_at, labels: [.labels[].name], assignees: [.assignees[].login]}";
// The issues listing holds PRs too, as their number and state: the GitHub tracker takes the issues, the PR feed the PRs.
const ISSUE = `.[] | if .pull_request then {pr: .number, html_url, state, updated_at, merged: (.pull_request.merged_at != null)} else ${FIELDS} end`;
export const jsonLines = (out: string): any[] => out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

/** Where a GitHub poll cursor lists `repo`: from the overlap before its place there, and every open issue when it has none there or its `open` names the repo. */
export const listFrom = (cursor: string | undefined, repo: string): { from?: string; open: boolean } => {
  const c = cursor ? JSON.parse(cursor) : {};
  return { from: c[repo] && iso(Date.parse(c[repo]) - OVERLAP), open: !c[repo] || (c.open ?? []).includes(repo) };
};

type Range = { from?: string; open?: boolean };
const inRange = (own: Range, r: any) => (own.from && String(r.updated_at) >= own.from) || (own.open && r.state === "open");
// The last row per number wins, as listings are oldest first.
const unique = (rows: any[]) => [...new Map(rows.map((r) => [r.pr ?? r.number, r])).values()];

/** `repo`'s issues in the range `own`; the watches of one `round` share each scan, the dated one from the earliest of their cursors, so they see the same outcome; when that wider scan fails, a narrower range lists on its own. */
export async function listIssues(io: Io, repo: string, own: Range, round?: PollRound): Promise<any[]> {
  const from = (round ? round.cursors.map((c) => listFrom(c, repo)) : [own]).flatMap((w) => w.from ?? []).sort()[0];
  const scan = (q: string) => {
    const s = (round?.reads.get(`${repo} ${q}`) as Promise<any[]> | undefined) ?? read(io, ["gh", "api", "--paginate", `repos/${repo}/issues?${q}&sort=updated&direction=asc&per_page=100`, "--jq", ISSUE]).then(jsonLines);
    round?.reads.set(`${repo} ${q}`, s);
    return s;
  };
  const rows: any[] = [];
  if (own.from) rows.push(...(await scan(`state=all&since=${from}`).catch((e) => (own.from === from ? Promise.reject(e) : scan(`state=all&since=${own.from}`)))));
  if (own.open) rows.push(...(await scan("state=open")));
  return unique(rows.filter((r) => inRange(own, r)));
}
const PULL = "{number, html_url, state, draft, merged: (.merged_at != null), branch: .head.ref, head: .head.repo.full_name, base: .base.repo.full_name, main: .base.repo.default_branch, target: .base.ref}";
const PR_ACTIONS = ["opened", "reopened", "edited", "ready_for_review", "converted_to_draft", "closed"];
const gone = (e: unknown) => /\(HTTP 404\)\s*$/m.test((e as Error).message);

function prFeed(io: Io, repos: string[], bases: Record<string, string>): PrFeed {
  const prUrl = (repo: string, n: number, url: unknown) => (String(url ?? "").toLowerCase().endsWith(`/${repo}/pull/${n}`.toLowerCase()) ? String(url) : undefined);
  // The stamp each open PR was last read at (or found deleted at), so the cursor's overlap does not read an unchanged PR again.
  const readAt = new Map<string, unknown>();
  // Read fresh. An open PR counts only from a branch of its own repo (not a fork's, nor a deleted one) other than the default branch.
  const pull = async (repo: string, n: number): Promise<SeenPr | undefined> => {
    const p = JSON.parse(await read(io, ["gh", "api", `repos/${repo}/pulls/${n}`, "--jq", PULL]));
    const url = p.number === n && sameRepo(String(p.base ?? ""), repo) ? prUrl(repo, n, p.html_url) : undefined;
    if (!url) return;
    const onBase = p.target === (bases[repo] ?? p.main);
    if (p.state !== "open") return { repo, url, state: p.merged ? "merged" : "closed", onBase };
    const own = typeof p.branch === "string" && p.branch !== p.main && sameRepo(String(p.head ?? ""), repo);
    return own ? { repo, url, state: "open", branch: p.branch, draft: p.draft === true, onBase } : undefined;
  };
  return {
    async changes(cursor, at = Date.now(), round) {
      // `open`: repos whose next poll also lists every open PR, as a GitHub source with no place there did before the upgrade.
      // `retry`: `<repo>#<n>` to the stamp of a PR whose read failed, read again each poll until it succeeds or answers 404 twice.
      let { open = [], retry = {}, ...since }: { open?: string[]; retry?: Record<string, string>; [repo: string]: any } = cursor ? JSON.parse(cursor) : {};
      const start = new Date(at).toISOString().replace(/\.\d+Z$/, "Z");
      const prs: SeenPr[] = [];
      for (const repo of repos) {
        const name = await canonical(io, repo);
        if (!name || !sameRepo(name, repo)) continue;
        const own = listFrom(cursor, repo);
        // The dated and open scans each fail alone, as each was a different source's listing; each keeps its own place.
        const scan = (range: Range) => listIssues(io, repo, range, round).catch((e: Error) => void io.log(`repo ${repo}: changes skipped: ${e.message}`));
        const dated = own.from ? await scan({ from: own.from }) : [];
        // A watch with no place in the repo (a GitHub source added since the upgrade) lists its open PRs, which the feed reads too.
        const wantOpen = own.open || !!round?.cursors.some((c) => listFrom(c, repo).open);
        const opened = wantOpen ? await scan({ open: true }) : [];
        // With its own dated scan failed, the feed still takes PRs from any narrower one that listed this round, keeping its place.
        const narrower = dated ? [] : (await Promise.all([...(round?.reads ?? [])].filter(([k]) => k.startsWith(`${repo} state=all`)).map(([, s]) => (s as Promise<any[]>).catch(() => [])))).flat();
        const listed = [...(dated ?? []), ...narrower, ...(opened ?? [])];
        const retried = Object.entries(retry).flatMap(([k, stamp]) => (k.startsWith(`${repo}#`) ? [{ pr: Number(k.slice(repo.length + 1)), state: "open", updated_at: stamp }] : []));
        const issues = unique([...retried, ...listed]);
        for (const i of issues) {
          if (!Number.isSafeInteger(i.pr)) continue;
          // As each source applied its issues then its PRs, a PR follows the first watch of the round that listed it.
          const after = round?.cursors.findIndex((c, k) => k === round.me || (round.listed.has(`${k} ${repo}`) && inRange(listFrom(c, repo), i)));
          if (i.state !== "open" && !i.merged) {
            const url = prUrl(repo, i.pr, i.html_url);
            if (url) prs.push({ repo, url, state: "closed", after });
          } else if (readAt.get(`${repo}#${i.pr}`) !== i.updated_at)
            await pull(repo, i.pr).then(
              (pr) => void (readAt.set(`${repo}#${i.pr}`, i.updated_at), delete retry[`${repo}#${i.pr}`], pr && prs.push({ ...pr, after })),
              (e) => {
                io.log(`repo ${repo}: PR ${i.pr} unread: ${(e as Error).message}`);
                const key = `${repo}#${i.pr}`;
                // A second 404 at one stamp is taken as deleted until the PR changes.
                if (gone(e) && retry[key] === i.updated_at) void (readAt.set(key, i.updated_at), delete retry[key]);
                else retry[key] = String(i.updated_at ?? "");
              },
            );
        }
        const last = listed.map((x) => String(x.updated_at ?? "")).sort().at(-1);
        if (dated && last && !(since[repo]! >= last)) since[repo] = last;
        // An empty first poll starts the window now, so a PR linked by webhook meanwhile is seen when it closes.
        else if (dated && opened && !last && !own.from) since[repo] = start;
        if (opened) open = open.filter((r) => r !== repo);
      }
      return { prs, cursor: JSON.stringify({ ...since, ...(open.length && { open }), ...(Object.keys(retry).length && { retry }) }) };
    },
    resume(cursors) {
      const kept: Record<string, string>[] = cursors.map((c) => JSON.parse(c));
      // Per repo the earliest place any source kept, as a failed PR read held it there, plus the open scan of a source that kept none.
      const since: Record<string, string> = {};
      for (const c of kept) for (const [repo, at] of Object.entries(c)) if (!(since[repo]! <= at)) since[repo] = at;
      const open = Object.keys(since).filter((r) => kept.some((c) => !c[r]));
      return JSON.stringify(open.length ? { ...since, open } : since);
    },
    async pr(url) {
      const p = parsePr(url);
      const repo = p && repos.find((r) => sameRepo(r, p.repo));
      return repo ? pull(repo, Number(p.n)) : undefined;
    },
    verifyWebhook: async (req) => signed(process.env.GITHUB_WEBHOOK_SECRET, await req.clone().text(), /^sha256=(.*)$/.exec(req.headers.get("x-hub-signature-256") ?? "")?.[1]),
    async webhook(req) {
      const p = await req.json();
      // As the GitHub tracker does, a comment delivery whose body is null is refused.
      if (req.headers.get("x-github-event") === "issue_comment" && p === null) throw new Error("no body");
      const repo = repos.find((r) => sameRepo(r, String(p?.repository?.full_name ?? "")));
      const n = req.headers.get("x-github-event") === "pull_request" && repo && PR_ACTIONS.includes(p.action) ? p.pull_request?.number : undefined;
      const changes = async () => {
        const pr = Number.isSafeInteger(n) ? await pull(repo!, n) : undefined;
        return { prs: pr ? [pr] : [] };
      };
      return { delivery: req.headers.get("x-github-delivery") ?? "", changes };
    },
  };
}

export const githubForge: Forge = {
  name: "github",
  canonical,
  sameRepo,
  defaultBranch,
  clone,
  findPr,
  openPr,
  label: (io, repo, url) => label(io, repo, url.slice(url.lastIndexOf("/") + 1)),
  viewPr,
  prState: (io, repo, n) => view(io, repo, n, "state"),
  prOwner: (io, repo, n) => view(io, repo, n, "url,state,isCrossRepository,headRefName"),
  prHistory: (io, repo, n) => view(io, repo, n, "state,mergedAt,headRefName,isCrossRepository,files,reviews,comments"),
  prFiles,
  diff,
  patchId,
  baseFailures,
  merge,
  mergeCmd: "gh pr merge",
  queueNoDelete: QUEUE_NO_DELETE,
  listOpenPrs,
  listPrsSince,
  mergedPrs,
  closePr,
  deleteBranch,
  editIssueBody,
  visibility,
  lineComments,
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
  tools: ["gh"],
  sandboxProbe: "`gh api user` works, a comment POST and `gh pr view` fail with HTTP 401",
  prFeed,
  tokenFile: appTokenFile,
  repoToken,
};
