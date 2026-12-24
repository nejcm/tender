import type { Check, Pr, PrFile } from "../forge";

// CheckRun has status + conclusion; StatusContext has state.
export const checkState = (c: any): Check["state"] =>
  c?.state !== undefined
    ? c.state === "SUCCESS" ? "success" : ["PENDING", "EXPECTED"].includes(c.state) ? "pending" : "failed"
    : c?.status !== "COMPLETED" ? "pending" : c.conclusion === "SUCCESS" ? "success" : ["NEUTRAL", "SKIPPED"].includes(c.conclusion) ? "neutral" : "failed";

export const checkName = (c: any): string => c.name ?? c.context;

const check = (c: any): Check => {
  const url = c.detailsUrl ?? c.targetUrl;
  return { name: checkName(c), state: checkState(c), run: /\/actions\/runs\/(\d+)/.exec(url ?? "")?.[1], url };
};

// REST files carry filename and status; GraphQL's carry path and changeType.
export const toFile = (f: any): PrFile => ({
  filename: f.filename ?? f.path,
  previous: f.previous_filename || undefined,
  status: f.status ?? (f.changeType === "DELETED" ? "removed" : f.changeType?.toLowerCase()),
  additions: f.additions,
  deletions: f.deletions,
});

/** `gh pr view`/`gh pr list` JSON as a `Pr`; fields the read did not fetch stay undefined, and a null read stays null. */
export const toPr = (p: any): Partial<Pr> | null => p && {
  number: p.number,
  url: p.url,
  state: ["OPEN", "MERGED", "CLOSED"].includes(p.state) ? p.state.toLowerCase() : "unknown",
  draft: p.isDraft,
  fork: p.isCrossRepository,
  title: p.title,
  author: p.author?.login,
  body: p.body,
  base: p.baseRefName,
  baseSha: p.baseRefOid,
  head: p.headRefName,
  headSha: p.headRefOid,
  mergeable: p.mergeable === "MERGEABLE" ? "yes" : p.mergeable === "CONFLICTING" ? "no" : "unknown",
  mergeState: p.mergeStateStatus == null ? undefined : p.mergeStateStatus === "CLEAN" ? "clean" : p.mergeStateStatus === "BLOCKED" ? "blocked" : p.mergeStateStatus === "DIRTY" ? "dirty" : "other",
  review: p.reviewDecision === "CHANGES_REQUESTED" ? "changes" : p.reviewDecision === "REVIEW_REQUIRED" ? "required" : undefined,
  checks: p.statusCheckRollup?.map(check),
  labels: p.labels?.map((l: any) => l.name),
  additions: p.additions,
  deletions: p.deletions,
  changedFiles: p.changedFiles,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
  mergedAt: p.mergedAt,
  files: p.files?.map(toFile),
  talk:
    p.reviews || p.comments
      ? [
          ...(p.reviews ?? []).filter((r: any) => r.state === "CHANGES_REQUESTED" || (r.state !== "APPROVED" && r.state !== "DISMISSED" && r.body?.trim())).map((r: any) => ({ id: String(r.id), body: r.body?.trim() ?? "", createdAt: r.submittedAt ?? "", author: r.author?.login, changes: r.state === "CHANGES_REQUESTED", edited: r.includesCreatedEdit })),
          ...(p.comments ?? []).map((c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.createdAt ?? "", author: c.author?.login, own: c.viewerDidAuthor, edited: c.includesCreatedEdit })),
        ]
      : undefined,
};
