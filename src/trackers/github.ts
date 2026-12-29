import type { PrFeed, SeenPr } from "../forges/forge";
import { FIELDS, pollIssues, prFeed, sameRepo } from "../forges/github";
import type { Changes, Check, Io, Seen, Ticket, FullTracker } from "../types";
import { ghBody, hasLabel, hasMarker, Kept, labelPriority, nonEmpty, quote, read, truncate, write } from "../util";
import type { Adapter, SourceBase } from "./adapter";
import { type Marked, markOwn } from "./shared";

export type GitHubSource = SourceBase & {
  tracker: "github";
  inProgressLabel: string;
  inReviewLabel: string;
  readyToMergeLabel: string;
};

export function parseGitHub(r: Record<string, any>, at: string, check: Check) {
  const s = { inProgressLabel: r.inProgressLabel === undefined ? "in-progress" : r.inProgressLabel, inReviewLabel: r.inReviewLabel === undefined ? "in-review" : r.inReviewLabel, readyToMergeLabel: r.readyToMergeLabel === undefined ? "ready-to-merge" : r.readyToMergeLabel };
  for (const [k, v] of Object.entries(s)) check(nonEmpty(v), `${at}.${k}: non-empty string`);
  // gh splits a label argument on commas.
  for (const [k, v] of Object.entries({ readyLabel: r.readyLabel, needsHumanLabel: r.needsHumanLabel, ...s })) check(typeof v !== "string" || !v.includes(","), `${at}.${k}: one label name, with no comma`);
  return s;
}

const COMMENT = ".[] | {id, body, created_at, updated_at, issue_url, user: .user.login, user_id: .user.id}";

// Undefined when unreadable: only an absent field means none, so a truncated or malformed list never starts a ticket.
function openBlockers(b: any): string[] | undefined {
  if (b === undefined) return [];
  if (!Array.isArray(b?.nodes) || !(typeof b.totalCount === "number" && b.totalCount <= b.nodes.length) || b.nodes.some((n: any) => !n?.state || !n.url)) return;
  return b.nodes.filter((n: any) => n.state !== "CLOSED").map((n: any) => String(n.url));
}

/** Its `changes`, `webhook` and `pr` also carry the forge's PRs, from the same issues listing, under the same cursor. */
const typed = (labels: string[], type?: string) => {
  const label = type && `type:${String(type).toLowerCase()}`;
  return label && !hasLabel(labels, label) ? [...labels, label] : labels;
};

// `gh --json` answers in capitals, REST in small letters.
const endOf = (state: string, reason?: string | null) => (state.toLowerCase() !== "closed" ? undefined : ["not_planned", "duplicate"].includes(reason?.toLowerCase() ?? "") ? "canceled" : "done");

export function github(l: GitHubSource, io: Io, repos: string[], bases: Record<string, string> = {}): FullTracker & Pick<PrFeed, "pr"> {
  let login: Promise<string> | undefined;
  const viewer = () =>
    (login ??= read(io, ["gh", "api", "user", "--jq", ".login"])
      .then((x) => {
        if (!x.trim()) throw new Error("gh api user: no login");
        return x.trim().toLowerCase();
      })
      .catch((e) => {
        login = undefined;
        throw e;
      }));
  // GitHub allows several assignees: a ticket is someone else's only while the tender user is not among them.
  const otherAssignee = async (logins: string[]) => (logins.length && !logins.map((x) => x.toLowerCase()).includes(await viewer()) ? logins.join(", ") : undefined);
  const seen = async (repo: string, i: any): Promise<Seen> => {
    const labels = typed(i.labels ?? [], i.type);
    const t = { id: `gh-${i.number}`, ref: String(i.number), externalId: `${repo}#${i.number}`, title: i.title ?? "", body: i.body ?? "", url: i.html_url ?? "", labels, repo, priority: labelPriority(labels), otherAssignee: await otherAssignee(i.assignees ?? []), authorId: i.user_id == null ? undefined : String(i.user_id) };
    const ready = i.state === "open" && hasLabel(labels, l.readyLabel) && !hasLabel(labels, l.needsHumanLabel) && !t.otherAssignee;
    return { ...t, state: i.state !== "open" ? "closed" : ready ? "ready" : "open", completed: endOf(i.state, i.state_reason) === "done" };
  };
  // What tender itself posted (`comment` prefixes it) is not read back as someone's comment.
  const own = async (c: any) => String(c.body ?? "").startsWith("tender: ") && String(c.user ?? "").toLowerCase() === (await viewer());
  const note = (repo: string, n: string, c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.created_at ?? "", author: c.user ?? undefined, authorId: c.user_id == null ? undefined : String(c.user_id), externalId: `${repo}#${n}` });
  const talk = async (t: Ticket): Promise<any[]> => JSON.parse(await read(io, ["gh", "issue", "view", t.ref, "--repo", t.repo!, "--json", "comments"])).comments ?? [];
  const said = (c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.createdAt ?? "", author: c.author?.login ?? undefined });
  // REST follows a transferred issue's 301 to the issue in its new repo, which is not this ticket: undefined then.
  const restIssue = async (repo: string, n: number) => {
    const i = JSON.parse(await read(io, ["gh", "api", `repos/${repo}/issues/${n}`, "--jq", FIELDS]));
    const at = (kind: string) => i.number === n && String(i.html_url ?? "").toLowerCase().endsWith(`/${repo}/${kind}/${n}`.toLowerCase());
    if (at("pull")) throw new Error(`${repo}#${n} is a pull request, not an issue`);
    return at("issues") ? i : undefined;
  };
  const feed = prFeed(io, repos, bases);
  // gh's LabelsToIDs says `'<x>' not found`; `issue create` and `issue edit` wrap it differently.
  const missingLabel = (e: Error) => /could not add label: .* not found|failed to update .*: '.*' not found/.test(e.message);
  const withLabels = async <T>(repo: string, labels: string[], send: () => Promise<T>) => {
    try {
      return await send();
    } catch (e: any) {
      if (!missingLabel(e)) throw e;
      // Without --force, so an existing label keeps its color; `--` because a label may start with "-".
      for (const x of labels) await write(io, ["gh", "label", "create", "--repo", repo, "--", x]).catch((err) => /already exists/.test(err.message) || io.log(`label ${x} not created on ${repo}: ${err.message}`));
      return send();
    }
  };
  const ensureLabel = async (repo: string, x: string) =>
    (await io.run(["gh", "api", `repos/${repo}/labels/${encodeURIComponent(x)}`])).code === 0 ||
    write(io, ["gh", "label", "create", "--repo", repo, "--", x]).then(
      () => true,
      (err) => /already exists/.test(err.message) || (io.log(`label ${x} not created on ${repo}, filed without it: ${err.message}`), false),
    );
  const edit = (t: Ticket, add: string, ...more: string[]) => write(io, ["gh", "issue", "edit", t.ref, "--repo", t.repo!, "--add-label", add, ...more]);
  const comment = async (t: Ticket, body: string) => {
    const [args, opts] = ghBody(`tender: ${body}`);
    await write(io, ["gh", "issue", "comment", t.ref, "--repo", t.repo!, ...args], undefined, undefined, opts);
  };
  const markerTickets: Marked = async (target, marker) => {
    const search = async (by = "") => {
      const found: any[] = JSON.parse(await read(io, ["gh", "issue", "list", "--repo", target.repo, "--state", "all", "--limit", "100", "--search", `${JSON.stringify(marker)} in:body${by}`, "--json", "url,body,author"]));
      const exact = found.filter((i) => typeof i.body === "string" && typeof i.url === "string" && hasMarker(i.body, marker));
      return { full: found.length >= 100, exact: exact.map((i) => ({ url: i.url, body: i.body, by: String(i.author?.login ?? "").toLowerCase() })) };
    };
    const { full, exact } = await search();
    if (!full) return markOwn(exact, viewer);
    // Anyone can fill a page with the marker, so tender's own tickets are then searched for alone.
    const me = await viewer();
    const mine = await search(` author:${me}`);
    return markOwn([...exact.filter((t) => t.by !== me), ...mine.exact], viewer, mine.full && `gh issue list: 100 issues by ${me} mention ${marker}`);
  };
  return {
    describe: () => "github (all repos)",
    async closed(id, repo) {
      const n = /^gh-(\d+)$/.exec(id)?.[1];
      if (!n) throw new Error(`not a github ticket id: ${id}`);
      const r = await io.run(["gh", "issue", "view", n, "--repo", repo, "--json", "state,stateReason"]);
      if (r.code !== 0 && r.err.includes("Could not resolve to an issue or pull request")) {
        // GraphQL also misses a transferred issue; REST follows it, and 404s one moved out of reach, so only gh's 410 status line means deleted.
        const a = await io.run(["gh", "api", `repos/${repo}/issues/${n}`]);
        if (a.code !== 0 && /^gh: .*\(HTTP 410\)\s*$/m.test(a.err)) return "deleted";
        if (a.code !== 0 && /\(HTTP 404\)\s*$/m.test(a.err)) throw new Kept(`gh api: ${a.err.trim()}`, `${repo}/${id}: gh api: ${a.err.trim()}`);
        if (a.code !== 0) throw new Error(`gh api: ${a.err.trim() || `exit ${a.code}`}`);
        const i = JSON.parse(a.out);
        return endOf(i.state, i.state_reason);
      }
      if (r.code !== 0) throw new Error(`gh issue view: ${r.err.trim() || `exit ${r.code}`}`);
      const i = JSON.parse(r.out);
      return endOf(i.state, i.stateReason);
    },
    async claim(t, by) {
      await edit(t, l.inProgressLabel, "--add-assignee", "@me");
      // Best-effort: once the ticket is in progress the claim has succeeded; a throw would only report it as failed.
      await comment(t, `picked up${by ? ` on ${by}` : ""}`).catch((e) => io.log(`${t.id}: picked-up comment failed: ${e.message}`));
    },
    async toReview(t, note, go) {
      await go?.();
      await edit(t, l.inReviewLabel, "--remove-label", t.readyToMerge ? l.readyToMergeLabel : l.inProgressLabel);
      await comment(t, note).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
    },
    async toReadyToMerge(t, note, go) {
      await go?.();
      await edit(t, l.readyToMergeLabel, "--remove-label", l.inReviewLabel);
      await comment(t, note).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
    },
    async done(t) {
      await write(io, ["gh", "issue", "close", t.ref, "--repo", t.repo!]);
      // Best-effort: the close is what counts; a leftover label only misleads.
      const stale = [l.inProgressLabel, l.inReviewLabel, l.readyToMergeLabel].filter((x) => x && (hasLabel(t.labels, x) || (x === l.readyToMergeLabel && t.readyToMerge)));
      if (stale.length) await write(io, ["gh", "issue", "edit", t.ref, "--repo", t.repo!, ...stale.flatMap((x) => ["--remove-label", x])]).catch((e) => io.log(`${t.id}: ${stale.join(", ")} label not removed: ${e.message}`));
    },
    async park(t, go, label = l.needsHumanLabel) {
      await go?.();
      await edit(t, label);
    },
    parked: async (t) => hasLabel((JSON.parse(await read(io, ["gh", "issue", "view", t.ref, "--repo", t.repo!, "--json", "labels"])).labels ?? []).map((x: any) => x.name), l.needsHumanLabel),
    comment,
    comments: async (t) => (await talk(t)).map(said),
    async ownComments(t) {
      const cs = await talk(t);
      // gh compares ids, so a renamed login still owns its comments; the login is asked only when it did not say.
      const me = cs.some((c) => c.viewerDidAuthor === undefined) ? await viewer() : "";
      return cs.filter((c) => c.viewerDidAuthor ?? String(c.author?.login ?? "").toLowerCase() === me).map(said);
    },
    // One mutation each, after every read, so `go` runs right before what is sent (`gh issue create` reads the repo after it).
    async createPhase(parent, title, body, go) {
      const [owner, name] = parent.repo!.split("/");
      const ids = io.dry ? {} : JSON.parse(await read(io, ["gh", "api", "graphql", "-f", "query=query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { id issue(number: $number) { id } } }", "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${parent.ref}`, "--jq", ".data.repository"]));
      if (!io.dry && (typeof ids?.id !== "string" || typeof ids.issue?.id !== "string")) throw new Error(`gh api graphql: no repository or issue ${parent.repo}#${parent.ref}`);
      go?.();
      const n = (await write(io, ["gh", "api", "graphql", "-f", "query=mutation($repo: ID!, $parent: ID!, $title: String!, $body: String!) { createIssue(input: {repositoryId: $repo, parentIssueId: $parent, title: $title, body: $body}) { issue { number } } }", "-f", `repo=${ids.id ?? ""}`, "-f", `parent=${ids.issue?.id ?? ""}`, "-f", `title=${title}`, "-f", `body=${body}`, "--jq", ".data.createIssue.issue.number"])).trim();
      if (io.dry) return "";
      if (!/^\d+$/.test(n)) throw new Error(`gh api graphql createIssue: unexpected output ${truncate(n, 200)}`);
      return n;
    },
    async createTicket(from, title, body, go, label) {
      if (!io.dry) await read(io, ["gh", "api", `repos/${from.repo}`, "--jq", ".full_name"]);
      const labels = label && (io.dry || (await ensureLabel(from.repo!, label))) ? [label] : [];
      go?.();
      return (await write(io, ["gh", "api", "-X", "POST", `repos/${from.repo}/issues`, "-f", `title=${title}`, "-f", `body=${body}`, ...labels.flatMap((x) => ["-f", `labels[]=${x}`]), "--jq", ".html_url"])).trim();
    },
    async fileTicket(target, title, body, labels, go) {
      if (go) {
        for (const x of labels)
          if (!io.dry && (await io.run(["gh", "api", `repos/${target.repo}/labels/${encodeURIComponent(x)}`])).code !== 0)
            await write(io, ["gh", "label", "create", "--repo", target.repo, "--", x]).catch((e) => {
              if (!/already exists/.test(e.message)) throw e;
            });
        go();
      }
      return withLabels(target.repo, labels, async () => (await write(io, ["gh", "issue", "create", "--repo", target.repo, ...labels.flatMap((x) => ["--label", x]), "--title", title, "--body", body])).trim());
    },
    markerTickets,
    findMarker: async (target, marker) => (await markerTickets(target, marker))[0]?.url,
    // Label first: a reopened ticket that still had it could be claimed before the removal lands.
    async reopen(t) {
      await write(io, ["gh", "issue", "edit", t.ref, "--repo", t.repo!, "--remove-label", l.readyLabel]);
      await write(io, ["gh", "issue", "reopen", t.ref, "--repo", t.repo!]);
    },
    async view(t) {
      const i = await restIssue(t.repo!, Number(t.ref));
      if (!i) throw new Error(`gh api repos/${t.repo}/issues/${t.ref}: moved to another repo`);
      return { title: String(i.title ?? ""), body: String(i.body ?? ""), labels: typed((i.labels ?? []).map(String), i.type), open: i.state === "open", authorId: i.user_id == null ? undefined : String(i.user_id) };
    },
    async blockers(t) {
      const b = openBlockers(JSON.parse(await read(io, ["gh", "issue", "view", t.ref, "--repo", t.repo!, "--json", "blockedBy"])).blockedBy ?? null);
      if (!b) throw new Error(`${t.id}: blocker list truncated or malformed`);
      return b;
    },
    addLabels: (t, labels) => withLabels(t.repo!, labels, () => write(io, ["gh", "issue", "edit", t.ref, "--repo", t.repo!, ...labels.flatMap((x) => ["--add-label", x])])).then(() => {}),
    removeLabels: (t, labels) => write(io, ["gh", "issue", "edit", t.ref, "--repo", t.repo!, ...labels.flatMap((x) => ["--remove-label", x])]).then(() => {}),
    async listRecent(from) {
      const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const list = async (query: string) => JSON.parse(await read(io, ["gh", "api", `repos/${from.repo}/issues?${query}&sort=updated&direction=desc`])) as any[];
      const [open, closed] = [await list("state=open&per_page=100"), await list(`state=closed&since=${since}&per_page=50`)];
      return [...open, ...closed]
        .filter((i) => !i.pull_request && String(i.number) !== from.ref)
        .map((i) => ({ ref: String(i.number), externalId: `${from.repo}#${i.number}`, url: String(i.html_url ?? ""), title: String(i.title ?? ""), body: String(i.body ?? ""), labels: (i.labels ?? []).map((x: any) => String(x.name ?? x)), open: i.state === "open", reason: i.state_reason === "completed" || i.state_reason === "not_planned" ? (i.state_reason as "completed" | "not_planned") : undefined }));
    },
    listPhases: async (parent) =>
      (JSON.parse(await read(io, ["gh", "api", `repos/${parent.repo}/issues/${parent.ref}/sub_issues?per_page=100`])) as any[])
        // A sub-issue may be in another repo, where its number names some other issue here.
        .filter((i) => !i.repository_url || sameRepo(String(i.repository_url).split("/").slice(-2).join("/"), parent.repo!))
        .map((i) => ({ ref: String(i.number), title: i.title, body: String(i.body ?? "") })),
    async setPhase(parent, ref, status) {
      const label = (flag: string) => write(io, ["gh", "issue", "edit", ref, "--repo", parent.repo!, flag, l.inProgressLabel]);
      if (status !== "done") return void (await label("--add-label"));
      await write(io, ["gh", "issue", "close", ref, "--repo", parent.repo!]);
      await label("--remove-label").catch((e) => io.log(`${parent.id}: ${l.inProgressLabel} label not removed from #${ref}: ${e.message}`));
    },
    async changes(cursor, at = Date.now()) {
      const { tickets, comments, prs }: Changes & { prs: SeenPr[] } = { tickets: [], comments: [], prs: [] };
      // The first poll lists open tickets only; comments start with the second.
      const polled = await pollIssues(io, repos, cursor, at, async (repo, issues, from, page) => {
        const notes = from ? await page(`issues/comments?since=${from}`, COMMENT) : [];
        const hold = await feed.rows(repo, issues, prs, async (i) => void tickets.push(await seen(repo, i)));
        for (const c of notes) {
          // Listed under its author, but someone else may have edited it.
          if (c.updated_at !== c.created_at) continue;
          const n = /\/issues\/(\d+)$/.exec(c.issue_url ?? "")?.[1];
          if (n && !(await own(c))) comments.push(note(repo, n, c));
        }
        return hold ?? [...issues, ...notes].map((x) => String(x.updated_at ?? "")).sort().at(-1);
      });
      return { tickets, comments, prs, ...polled };
    },
    pr: feed.pr,
    verifyWebhook: feed.verifyWebhook,
    async webhook(req) {
      const event = req.headers.get("x-github-event");
      const p = await req.json();
      const repo = repos.find((r) => sameRepo(r, String(p?.repository?.full_name ?? "")));
      const n = p?.issue?.number;
      const c = event === "issue_comment" && p.action === "created" ? p.comment : undefined;
      const changes = async (): Promise<Changes & { prs?: SeenPr[] }> => {
        if (event === "pull_request") return { tickets: [], comments: [], prs: await feed.delivered(p) };
        if (!repo || (event !== "issues" && event !== "issue_comment") || !Number.isSafeInteger(n) || p.issue.pull_request) return { tickets: [], comments: [] };
        // The ticket is read fresh, so a delivery that arrives late cannot roll it back to an older state.
        // A deleted issue answers 410, one moved out of reach 404.
        const i = await restIssue(repo, n).catch((e) => {
          if (!/\(HTTP 4(?:04|10)\)\s*$/m.test(e.message)) throw e;
        });
        if (!i) return { tickets: [], comments: [] };
        const flat = c && { ...c, user: c.user?.login, user_id: c.user?.id };
        return { tickets: [await seen(repo, i)], comments: flat && !(await own(flat)) ? [note(repo, String(n), flat)] : [] };
      };
      return { delivery: req.headers.get("x-github-delivery") ?? "", changes };
    },
  };
}

async function missingLabels(_s: GitHubSource, io: Io, repo: string, labels: string[]) {
  try {
    const have = (JSON.parse(await read(io, ["gh", "label", "list", "--repo", repo, "--limit", "1000", "--json", "name"])) as { name: string }[]).map((x) => x.name);
    return labels.filter((x) => !hasLabel(have, x)).map((x) => `${repo} has no label "${x}", so tickets there cannot get it; run: gh label create --repo ${repo} -- ${quote(x)}`);
  } catch (e) {
    return [`${repo}: labels not checked: ${(e as Error).message}`];
  }
}

/** Trust is keyed on the immutable id, since a login can be renamed and taken. */
export async function githubUserId(io: Io, login: string) {
  const id = (await read(io, ["gh", "api", `users/${encodeURIComponent(login)}`, "--jq", ".id"])).trim();
  if (!/^\d+$/.test(id)) throw new Error(`gh api users/${login}: no user id`);
  return id;
}

const ISSUE_REF = /^([^/#\s]+\/[^/#\s]+)#(\d+)$/;
const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/;
const issueNumber = (id: string) => /^gh-(\d+)$/.exec(id)?.[1];
const issue = (repo: string, n: string, url = ""): Ticket => ({ id: `gh-${n}`, ref: n, externalId: `${repo}#${n}`, title: "", body: "", url, repo });

export const githubAdapter: Adapter<GitHubSource> = {
  apiVersion: 1,
  system: "github",
  parse: parseGitHub,
  repoNative: true,
  staysReady: true,
  make: (s, c) => github(s, c.io, c.repos, c.bases),
  ticket(_s, externalId) {
    const m = ISSUE_REF.exec(externalId);
    return m ? issue(m[1]!, m[2]!, `https://github.com/${m[1]}/issues/${m[2]}`) : undefined;
  },
  ownsId: (id) => issueNumber(id) !== undefined,
  issuePath: /^\/[\w.-]+\/[\w.-]+\/issues\/\d+$/,
  fromUrl(_s, url, repo) {
    const m = ISSUE_URL.exec(url);
    return m && m[1]!.toLowerCase() === repo.toLowerCase() ? issue(repo, m[2]!, url) : undefined;
  },
  label: (t) => `#${issueNumber(t.id) ?? t.ref}`,
  ownLabels: (s) => [s.inProgressLabel, s.inReviewLabel, s.readyToMergeLabel],
  missingLabels,
  closes: (t) => issueNumber(t.id) && `Closes #${issueNumber(t.id)}`,
  stableAuthor: true,
  user: { normalize: (id) => id.toLowerCase(), lookup: githubUserId },
  secretEnv: ["GITHUB_WEBHOOK_SECRET"],
};
