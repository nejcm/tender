import type { PrFeed, SeenPr } from "../forges/forge";
import { canonical, FIELDS, pollIssues, prFeed, sameRepo } from "../forges/github";
import type { Changes, Check, Io, Seen, Ticket, FullTracker } from "../types";
import { hasLabel, hasMarker, Kept, labelPriority, nonEmpty, ours, read, write } from "../util";
import type { Adapter, SourceBase } from "./adapter";

export type GitHubSource = SourceBase & {
  tracker: "github";
  inProgressLabel: string;
  inReviewLabel: string;
  readyToMergeLabel: string;
};

export function parseGitHub(r: Record<string, any>, at: string, check: Check) {
  const s = { inProgressLabel: r.inProgressLabel ?? "in-progress", inReviewLabel: r.inReviewLabel ?? "in-review", readyToMergeLabel: r.readyToMergeLabel ?? "ready-to-merge" };
  for (const [k, v] of Object.entries(s)) check(nonEmpty(v), `${at}.${k}: non-empty string`);
  return s;
}

// gh issue list pages by 100 itself, so a short listing stays one call.
const LIST_CAP = 1000;
const COMMENT = ".[] | {id, body, created_at, updated_at, issue_url, user: .user.login, user_id: .user.id}";

// Undefined when unreadable: only an absent field means none, so a truncated or malformed list never starts a ticket.
function openBlockers(b: any): string[] | undefined {
  if (b === undefined) return [];
  if (!Array.isArray(b?.nodes) || !(typeof b.totalCount === "number" && b.totalCount <= b.nodes.length) || b.nodes.some((n: any) => !n?.state || !n.url)) return;
  return b.nodes.filter((n: any) => n.state !== "CLOSED").map((n: any) => String(n.url));
}

/** Its `changes`, `webhook` and `pr` also carry the forge's PRs, from the same issues listing, under the same cursor. */
export function github(l: GitHubSource, host: string, io: Io, defaultHost: boolean, repos: string[], bases: Record<string, string> = {}): FullTracker & Pick<PrFeed, "pr"> {
  const hostLabel = `host:${host}`;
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
  const blockedBy = new WeakMap<Ticket, string[] | undefined>();
  // GitHub allows several assignees: a ticket is someone else's only while the tender user is not among them.
  const otherAssignee = async (logins: string[]) => (logins.length && !logins.map((x) => x.toLowerCase()).includes(await viewer()) ? logins.join(", ") : undefined);
  const seen = async (repo: string, i: any): Promise<Seen> => {
    const labels: string[] = i.labels ?? [];
    const t = { id: `gh-${i.number}`, ref: String(i.number), externalId: `${repo}#${i.number}`, title: i.title ?? "", body: i.body ?? "", url: i.html_url ?? "", labels, repo, priority: labelPriority(labels), otherAssignee: await otherAssignee(i.assignees ?? []) };
    const ready = i.state === "open" && hasLabel(labels, l.readyLabel) && !hasLabel(labels, l.needsHumanLabel) && !t.otherAssignee;
    return { ...t, state: i.state !== "open" ? "closed" : ready ? "ready" : "open" };
  };
  // What tender itself posted (`comment` prefixes it) is not read back as someone's comment.
  const own = async (c: any) => String(c.body ?? "").startsWith("tender: ") && String(c.user ?? "").toLowerCase() === (await viewer());
  const note = (repo: string, n: string, c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.created_at ?? "", author: c.user ?? undefined, authorId: c.user_id == null ? undefined : String(c.user_id), externalId: `${repo}#${n}` });
  const feed = prFeed(io, repos, bases);
  const listMine = (labels: string[], search?: string, complete = false) =>
    defaultHost ? list(labels, search, complete).then((r) => r.filter((t) => ours(t, host, true))) : list([...labels, hostLabel], search, complete);
  // A failed repo is left out; nothing treats a missing ticket as gone (cleanup asks `closed`, limits count windows).
  const list = async (labels: string[], search?: string, complete = false): Promise<Ticket[]> => {
    const all: Ticket[] = [];
    for (const repo of repos) {
      const name = await canonical(io, repo);
      if (!name && complete) throw new Error(`repo ${repo}: lookup failed`);
      if (!name || !sameRepo(name, repo)) continue;
      const argv = ["gh", "issue", "list", "--repo", repo, "--state", "open", "--limit", String(LIST_CAP)];
      for (const x of labels) argv.push("--label", x);
      if (search) argv.push("--search", search);
      let issues: any[];
      try {
        issues = JSON.parse(await read(io, [...argv, "--json", "number,title,body,url,labels,assignees,issueType,blockedBy"]));
      } catch (e) {
        if (complete) throw e;
        io.log(`repo ${repo}: issue list failed, skipped: ${(e as Error).message}`);
        continue;
      }
      if (issues.length >= LIST_CAP) {
        const msg = `repo ${repo}: ${LIST_CAP} issues listed, the rest unknown`;
        if (complete) throw new Error(msg);
        io.log(msg);
      }
      for (const i of issues)
        if (Number.isInteger(i.number)) {
          const labels: string[] = (i.labels ?? []).map((x: any) => x.name);
          const type = i.issueType?.name && `type:${String(i.issueType.name).toLowerCase()}`;
          if (type && !hasLabel(labels, type)) labels.push(type);
          const assignees = (i.assignees ?? []).map((x: any) => String(x.login));
          const t: Ticket = { id: `gh-${i.number}`, ref: String(i.number), externalId: `${repo}#${i.number}`, title: i.title ?? "", body: i.body ?? "", url: i.url ?? "", labels, repo, priority: labelPriority(labels), otherAssignee: await otherAssignee(assignees) };
          blockedBy.set(t, openBlockers(i.blockedBy));
          all.push(t);
        }
    }
    return all;
  };
  const skip = [l.inProgressLabel, l.inReviewLabel, l.readyToMergeLabel, l.needsHumanLabel];
  const edit = (t: Ticket, add: string, ...more: string[]) => write(io, ["gh", "issue", "edit", t.ref, "--repo", t.repo!, "--add-label", add, ...more]);
  const comment = async (t: Ticket, body: string) => { await write(io, ["gh", "issue", "comment", t.ref, "--repo", t.repo!, "--body", `tender: ${body}`]); };
  return {
    globalIds: false,
    restartHint: () => `remove the ${l.inProgressLabel} label`,
    describe: () => "github (all repos)",
    // Excluded server-side too: claimed tickets keep the ready label and would otherwise fill the list cap.
    listReady: async () => (await listMine([l.readyLabel], skip.map((x) => `-label:${JSON.stringify(x)}`).join(" "))).filter((t) => !skip.some((x) => hasLabel(t.labels, x))),
    listInProgress: () => listMine([l.readyLabel, l.inProgressLabel]),
    // A ticket with both labels counts as Ready to merge.
    listInReview: async (complete) => [
      ...(await listMine([l.readyLabel, l.inReviewLabel], undefined, complete)).filter((t) => !hasLabel(t.labels, l.readyToMergeLabel)),
      ...(await listMine([l.readyLabel, l.readyToMergeLabel], undefined, complete)).map((t) => ({ ...t, readyToMerge: true })),
    ],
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
        if (i.state === "closed") return ["not_planned", "duplicate"].includes(i.state_reason) ? "canceled" : "done";
        return;
      }
      if (r.code !== 0) throw new Error(`gh issue view: ${r.err.trim() || `exit ${r.code}`}`);
      const i = JSON.parse(r.out);
      if (i.state === "CLOSED") return ["NOT_PLANNED", "DUPLICATE"].includes(i.stateReason) ? "canceled" : "done";
    },
    async claim(t, by = host) {
      await edit(t, l.inProgressLabel, "--add-assignee", "@me");
      // Best-effort: once the ticket is in progress the claim has succeeded; a throw would only report it as failed.
      await comment(t, `picked up on ${by}`).catch((e) => io.log(`${t.id}: picked-up comment failed: ${e.message}`));
    },
    async toReview(t, note, go) {
      await go?.();
      await edit(t, l.inReviewLabel, "--remove-label", t.readyToMerge ? l.readyToMergeLabel : l.inProgressLabel);
      await comment(t, note).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
    },
    async toReadyToMerge(t, note) {
      await edit(t, l.readyToMergeLabel, "--remove-label", l.inReviewLabel);
      await comment(t, note).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
    },
    async done(t) {
      await write(io, ["gh", "issue", "close", t.ref, "--repo", t.repo!]);
      // Best-effort: the close is what counts; a leftover label only misleads.
      if (t.readyToMerge || hasLabel(t.labels, l.readyToMergeLabel)) await write(io, ["gh", "issue", "edit", t.ref, "--repo", t.repo!, "--remove-label", l.readyToMergeLabel]).catch((e) => io.log(`${t.id}: ${l.readyToMergeLabel} label not removed: ${e.message}`));
    },
    async park(t, go, label = l.needsHumanLabel) {
      await go?.();
      await edit(t, label);
    },
    parked: async (t) => hasLabel((JSON.parse(await read(io, ["gh", "issue", "view", t.ref, "--repo", t.repo!, "--json", "labels"])).labels ?? []).map((x: any) => x.name), l.needsHumanLabel),
    comment,
    async comments(t) {
      const cs: any[] = JSON.parse(await read(io, ["gh", "issue", "view", t.ref, "--repo", t.repo!, "--json", "comments"])).comments ?? [];
      return cs.map((c) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.createdAt ?? "", author: c.author?.login ?? undefined }));
    },
    async ownComments(t, since) {
      const me = await viewer();
      return (await this.comments(t, since)).filter((c) => c.author?.toLowerCase() === me);
    },
    // One mutation each, after every read, so `go` runs right before what is sent (`gh issue create` reads the repo after it).
    async createPhase(parent, title, body, go) {
      const [owner, name] = parent.repo!.split("/");
      const ids = io.dry ? {} : JSON.parse(await read(io, ["gh", "api", "graphql", "-f", "query=query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { id issue(number: $number) { id } } }", "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${parent.ref}`, "--jq", ".data.repository"]));
      if (!io.dry && (typeof ids?.id !== "string" || typeof ids.issue?.id !== "string")) throw new Error(`gh api graphql: no repository or issue ${parent.repo}#${parent.ref}`);
      go?.();
      const n = (await write(io, ["gh", "api", "graphql", "-f", "query=mutation($repo: ID!, $parent: ID!, $title: String!, $body: String!) { createIssue(input: {repositoryId: $repo, parentIssueId: $parent, title: $title, body: $body}) { issue { number } } }", "-f", `repo=${ids.id ?? ""}`, "-f", `parent=${ids.issue?.id ?? ""}`, "-f", `title=${title}`, "-f", `body=${body}`, "--jq", ".data.createIssue.issue.number"])).trim();
      if (io.dry) return "";
      if (!/^\d+$/.test(n)) throw new Error(`gh api graphql createIssue: unexpected output ${n.slice(0, 200)}`);
      return n;
    },
    createTicket: async (from, title, body, go) => (go?.(), (await write(io, ["gh", "api", "-X", "POST", `repos/${from.repo}/issues`, "-f", `title=${title}`, "-f", `body=${body}`, "--jq", ".html_url"])).trim()),
    fileTicket: async (target, title, body, labels) => (await write(io, ["gh", "issue", "create", "--repo", target.repo, ...labels.flatMap((x) => ["--label", x]), "--title", title, "--body", body])).trim(),
    async findMarker(target, marker) {
      const found: any[] = JSON.parse(await read(io, ["gh", "issue", "list", "--repo", target.repo, "--state", "all", "--limit", "100", "--search", `${JSON.stringify(marker)} in:body`, "--json", "url,body"]));
      const url = found.find((i) => typeof i.body === "string" && hasMarker(i.body, marker))?.url;
      // A full page without the exact line may hide it on the next one; filing then could duplicate.
      if (!url && found.length >= 100) throw new Error(`gh issue list: 100 issues mention ${marker}, none exactly; cannot rule out a duplicate`);
      return url;
    },
    // Label first: a reopened ticket that still had it could be claimed before the removal lands.
    async reopen(t) {
      await write(io, ["gh", "issue", "edit", t.ref, "--repo", t.repo!, "--remove-label", l.readyLabel]);
      await write(io, ["gh", "issue", "reopen", t.ref, "--repo", t.repo!]);
    },
    async view(t) {
      const i = JSON.parse(await read(io, ["gh", "issue", "view", t.ref, "--repo", t.repo!, "--json", "title,body,labels,state"]));
      return { title: String(i.title ?? ""), body: String(i.body ?? ""), labels: (i.labels ?? []).map((x: any) => String(x.name)), open: i.state === "OPEN" };
    },
    async blockers(t) {
      // A ticket not from a listing, as the hub routes one, is read fresh.
      const b = blockedBy.has(t) ? blockedBy.get(t) : openBlockers(JSON.parse(await read(io, ["gh", "issue", "view", t.ref, "--repo", t.repo!, "--json", "blockedBy"])).blockedBy ?? null);
      if (!b) throw new Error(`${t.id}: blocker list truncated or malformed`);
      return b;
    },
    addLabels: (t, labels) => write(io, ["gh", "issue", "edit", t.ref, "--repo", t.repo!, ...labels.flatMap((x) => ["--add-label", x])]).then(() => {}),
    listPhases: async (parent) =>
      (JSON.parse(await read(io, ["gh", "api", `repos/${parent.repo}/issues/${parent.ref}/sub_issues?per_page=100`])) as any[]).map((i) => ({ ref: String(i.number), title: i.title, body: String(i.body ?? "") })),
    setPhase: (parent, ref, status) =>
      write(io, status === "done" ? ["gh", "issue", "close", ref, "--repo", parent.repo!] : ["gh", "issue", "edit", ref, "--repo", parent.repo!, "--add-label", l.inProgressLabel]).then(() => {}),
    async changes(cursor, at = Date.now()) {
      const { tickets, comments, prs }: Changes & { prs: SeenPr[] } = { tickets: [], comments: [], prs: [] };
      // The first poll lists open tickets only; comments start with the second.
      const next = await pollIssues(io, repos, cursor, at, async (repo, issues, from, page) => {
        const notes = from ? await page(`issues/comments?since=${from}`, COMMENT) : [];
        const hold = await feed.rows(repo, issues, prs, async (i) => void tickets.push(await seen(repo, i)));
        for (const c of notes) {
          const n = /\/issues\/(\d+)$/.exec(c.issue_url ?? "")?.[1];
          if (n && !(await own(c))) comments.push(note(repo, n, c));
        }
        return hold ?? [...issues, ...notes].map((x) => String(x.updated_at ?? "")).sort().at(-1);
      });
      return { tickets, comments, prs, cursor: next };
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
        const i = JSON.parse(await read(io, ["gh", "api", `repos/${repo}/issues/${n}`, "--jq", FIELDS]));
        // REST follows a transferred issue's 301 to the issue in its new repo, which is not this ticket.
        if (i.number !== n || !String(i.html_url ?? "").toLowerCase().endsWith(`/${repo}/issues/${n}`.toLowerCase())) return { tickets: [], comments: [] };
        const flat = c && { ...c, user: c.user?.login, user_id: c.user?.id };
        return { tickets: [await seen(repo, i)], comments: flat && !(await own(flat)) ? [note(repo, String(n), flat)] : [] };
      };
      return { delivery: req.headers.get("x-github-delivery") ?? "", changes };
    },
  };
}

/** The immutable numeric id of GitHub user `login`, which trust is keyed on since a login can be renamed and taken. */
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
  make: (s, c) => github(s, c.host, c.io, c.defaultHost, c.repos, c.bases),
  ticket(_s, externalId) {
    const m = ISSUE_REF.exec(externalId);
    return m ? issue(m[1]!, m[2]!) : undefined;
  },
  ownsId: (id) => issueNumber(id) !== undefined,
  issuePath: /^\/[\w.-]+\/[\w.-]+\/issues\/\d+$/,
  fromUrl(_s, url, repo) {
    const m = ISSUE_URL.exec(url);
    return m && m[1]!.toLowerCase() === repo.toLowerCase() ? issue(repo, m[2]!, url) : undefined;
  },
  label: (t) => `#${issueNumber(t.id) ?? t.ref}`,
  ownLabels: (s) => [s.inProgressLabel, s.inReviewLabel, s.readyToMergeLabel],
  closes: (t) => issueNumber(t.id) && `Closes #${issueNumber(t.id)}`,
  refOf: issueNumber,
  user: { normalize: (id) => id.toLowerCase(), lookup: githubUserId },
  secretEnv: ["GITHUB_WEBHOOK_SECRET"],
};
