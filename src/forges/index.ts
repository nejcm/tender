import type { Io, Repo, Ticket, TicketComment } from "../types";
import { redact } from "../redact";
import { agentBranch } from "../util";
import type { Forge, Pr } from "./forge";
import { githubForge } from "./github";

const redacting = (f: Forge): Forge => ({
  ...f,
  openPr: (io, dir, p) => f.openPr(io, dir, { ...p, title: redact(p.title), body: redact(p.body) }),
  closePr: (io, repo, n, comment, secs) => f.closePr(io, repo, n, redact(comment), secs),
  comment: (io, repo, n, body) => f.comment(io, repo, n, redact(body)),
  editIssueBody: (io, repo, n, body) => f.editIssueBody(io, repo, n, redact(body)),
});
// Made on first use: the forge modules import this one, so `githubForge` is not set while it loads.
let github: Forge | undefined;

/** The forge hosting `repo`, its writes redacted; GitHub until a second forge exists. */
export const forgeOf = (_repo?: string): Forge => (github ??= redacting(githubForge));

/** Whether `pr` is not the PR at the reported `url` of ticket `id`: the URL is the agent's claim, so only the ticket's own branch, or the `branch` the hub linked the PR by, in the same repo and no fork, counts. */
export const foreignPr = (pr: Pick<Pr, "url" | "fork" | "head">, url: string, id: string, branch?: string | null) => !forgeOf().sameRepo(pr.url, url) || pr.fork || (pr.head !== agentBranch(id) && (branch == null || pr.head !== branch));

/** `baseBranch` from tender.json, else the remote's default branch (cached with the repo's name). */
export async function baseBranch(io: Io, r: Repo) {
  if (r.baseBranch) return r.baseBranch;
  const branch = await forgeOf(r.key).defaultBranch(io, r.key);
  if (!branch) throw new Error(`${r.key}: default branch unknown`);
  return branch;
}

/** PR `n` of `repo` as a ticket's comment thread, for a task with no ticket: `tender: `-prefixed comments, so feedback never reads them as a human's. */
export const prThread = (io: Io, repo: string, n: string) => ({
  comment: async (_t: Ticket | undefined, body: string) => void (await forgeOf(repo).comment(io, repo, n, `tender: ${body}`)),
  comments: async (_t: Ticket | undefined, since: number): Promise<(TicketComment & { own?: boolean })[]> => ((await forgeOf(repo).viewPr(io, repo, n, ["talk"])).talk ?? []).filter((c) => Date.parse(c.createdAt) >= since),
  async ownComments(t: Ticket | undefined, since: number) {
    return (await this.comments(t, since)).filter((c) => c.own);
  },
});
