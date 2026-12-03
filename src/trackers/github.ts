import { canonical, sameRepo } from "../forges/github";
import type { Changes, Check, Io, Seen, SeenPr, Ticket, FullTracker } from "../types";
import { hasLabel, hasMarker, Kept, labelPriority, nonEmpty, ours, read, signed, write } from "../util";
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
// A change stamped just before the last one seen can show up in the listing after it, so each poll looks back this far.
const OVERLAP = 60_000;
const FIELDS = "{number, title, body, html_url, state, updated_at, labels: [.labels[].name], assignees: [.assignees[].login]}";
// A PR in the issues listing is only its number and state; an open one is read in full by `pull`.
const ISSUE = `.[] | if .pull_request then {pr: .number, html_url, state, updated_at, merged: (.pull_request.merged_at != null)} else ${FIELDS} end`;
const PR = "{number, html_url, state, draft, merged: (.merged_at != null), branch: .head.ref, head: .head.repo.full_name, base: .base.repo.full_name, main: .base.repo.default_branch, target: .base.ref}";
const PR_ACTIONS = ["opened", "reopened", "edited", "ready_for_review", "converted_to_draft", "closed"];
const gone = (e: unknown) => /\(HTTP 404\)\s*$/m.test((e as Error).message);
const COMMENT = ".[] | {id, body, created_at, updated_at, issue_url, user: .user.login, user_id: .user.id}";
const jsonLines = (out: string): any[] => out.split("\n").filter(Boolean).map((l) => JSON.parse(l));

// Undefined when unreadable: only an absent field means none, so a truncated or malformed list never starts a ticket.
function openBlockers(b: any): string[] | undefined {
  if (b === undefined) return [];
  if (!Array.isArray(b?.nodes) || !(typeof b.totalCount === "number" && b.totalCount <= b.nodes.length) || b.nodes.some((n: any) => !n?.state || !n.url)) return;
  return b.nodes.filter((n: any) => n.state !== "CLOSED").map((n: any) => String(n.url));
}

/** With `prsOnly`, `changes` and `webhook` see PRs alone: the hub's PR intake when no GitHub source reads issues. */
export function github(l: GitHubSource, host: string, io: Io, defaultHost: boolean, repos: string[], prsOnly = false, bases: Record<string, string> = {}): FullTracker {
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
  const prUrl = (repo: string, n: number, url: unknown) => (String(url ?? "").toLowerCase().endsWith(`/${repo}/pull/${n}`.toLowerCase()) ? String(url) : undefined);
  // The stamp each open PR was last read at, so the cursor's overlap does not read an unchanged PR again.
  const readAt = new Map<string, unknown>();
  // Read fresh. An open PR counts only from a branch of its own repo (not a fork's, nor a deleted one) other than the default branch.
  const pull = async (repo: string, n: number): Promise<SeenPr | undefined> => {
    const p = JSON.parse(await read(io, ["gh", "api", `repos/${repo}/pulls/${n}`, "--jq", PR]));
    const url = p.number === n && sameRepo(String(p.base ?? ""), repo) ? prUrl(repo, n, p.html_url) : undefined;
    if (!url) return;
    const onBase = p.target === (bases[repo] ?? p.main);
    if (p.state !== "open") return { repo, url, state: p.merged ? "merged" : "closed", onBase };
    const own = typeof p.branch === "string" && p.branch !== p.main && sameRepo(String(p.head ?? ""), repo);
    return own ? { repo, url, state: "open", branch: p.branch, draft: p.draft === true, onBase } : undefined;
  };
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
  const create = (t: Ticket, title: string, body: string, extra: string[] = []) => write(io, ["gh", "issue", "create", "--repo", t.repo!, ...extra, "--title", title, "--body", body]);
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
    async createPhase(parent, title, body) {
      const url = await create(parent, title, body, ["--parent", parent.ref]);
      if (io.dry) return "";
      const n = /\/issues\/(\d+)\s*$/.exec(url)?.[1];
      if (!n) throw new Error(`gh issue create: unexpected output ${url.slice(0, 200)}`);
      return n;
    },
    createTicket: async (from, title, body) => (await create(from, title, body)).trim(),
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
      const b = blockedBy.get(t);
      if (!b) throw new Error(blockedBy.has(t) ? `${t.id}: blocker list truncated or malformed` : `${t.id}: blockers not listed`);
      return b;
    },
    addLabels: (t, labels) => write(io, ["gh", "issue", "edit", t.ref, "--repo", t.repo!, ...labels.flatMap((x) => ["--add-label", x])]).then(() => {}),
    listPhases: async (parent) =>
      (JSON.parse(await read(io, ["gh", "api", `repos/${parent.repo}/issues/${parent.ref}/sub_issues?per_page=100`])) as any[]).map((i) => ({ ref: String(i.number), title: i.title, body: String(i.body ?? "") })),
    setPhase: (parent, ref, status) =>
      write(io, status === "done" ? ["gh", "issue", "close", ref, "--repo", parent.repo!] : ["gh", "issue", "edit", ref, "--repo", parent.repo!, "--add-label", l.inProgressLabel]).then(() => {}),
    async changes(cursor, at = Date.now()) {
      const since: Record<string, string> = cursor ? JSON.parse(cursor) : {};
      const start = new Date(at).toISOString().replace(/\.\d+Z$/, "Z");
      const { tickets, comments, prs }: Required<Changes> = { tickets: [], comments: [], prs: [] };
      for (const repo of repos) {
        const name = await canonical(io, repo);
        if (!name || !sameRepo(name, repo)) continue;
        // The first poll lists open tickets only; comments start with the second.
        const from = since[repo] && new Date(Date.parse(since[repo]) - OVERLAP).toISOString().replace(/\.\d+Z$/, "Z");
        const page = (path: string, jq: string) => read(io, ["gh", "api", "--paginate", `repos/${repo}/${path}&sort=updated&direction=asc&per_page=100`, "--jq", jq]).then(jsonLines);
        try {
          const issues = await page(`issues?${from ? `state=all&since=${from}` : "state=open"}`, ISSUE);
          const notes = from && !prsOnly ? await page(`issues/comments?since=${from}`, COMMENT) : [];
          // A PR whose read failed holds the cursor at its stamp, so the next poll reads it again; a deleted one does not.
          let hold: string | undefined;
          for (const i of issues) {
            if (i.pr === undefined) {
              if (!prsOnly) tickets.push(await seen(repo, i));
            } else if (!Number.isSafeInteger(i.pr)) continue;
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
          for (const c of notes) {
            const n = /\/issues\/(\d+)$/.exec(c.issue_url ?? "")?.[1];
            if (n && !(await own(c))) comments.push(note(repo, n, c));
          }
          const last = hold ?? [...issues, ...notes].map((x) => String(x.updated_at ?? "")).sort().at(-1);
          if (last && !(since[repo]! >= last)) since[repo] = last;
          // An empty first poll starts the window now, so a PR linked by webhook meanwhile is seen when it closes.
          else if (!last && !from) since[repo] = start;
        } catch (e) {
          io.log(`repo ${repo}: changes skipped: ${(e as Error).message}`);
        }
      }
      return { tickets, comments, prs, cursor: JSON.stringify(since) };
    },
    async pr(url) {
      const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url);
      const repo = m && repos.find((r) => sameRepo(r, m[1]!));
      return repo ? pull(repo, Number(m[2])) : undefined;
    },
    verifyWebhook: async (req) => signed(process.env.GITHUB_WEBHOOK_SECRET, await req.clone().text(), /^sha256=(.*)$/.exec(req.headers.get("x-hub-signature-256") ?? "")?.[1]),
    async webhook(req) {
      const event = req.headers.get("x-github-event");
      const p = await req.json();
      const repo = repos.find((r) => sameRepo(r, String(p?.repository?.full_name ?? "")));
      const n = p?.issue?.number;
      const c = event === "issue_comment" && p.action === "created" ? p.comment : undefined;
      const changes = async (): Promise<Changes> => {
        if (event === "pull_request") {
          const pr = repo && PR_ACTIONS.includes(p.action) && Number.isSafeInteger(p.pull_request?.number) ? await pull(repo, p.pull_request.number) : undefined;
          return { tickets: [], comments: [], prs: pr ? [pr] : [] };
        }
        if (prsOnly || !repo || (event !== "issues" && event !== "issue_comment") || !Number.isSafeInteger(n) || p.issue.pull_request) return { tickets: [], comments: [] };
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
  make: (s, c) => github(s, c.host, c.io, c.defaultHost, c.repos, false, c.bases),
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
