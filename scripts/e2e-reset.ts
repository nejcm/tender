// `TENDER_E2E_ALLOW=owner/a,owner/b,linear:KEY bun scripts/e2e-reset.ts <e2e.json> [--dry-run]`: puts the e2e test repos and trackers back to their seed state (docs/e2e.md).
import { homedir } from "node:os";
import type { Io } from "../src/types";
import { read, write } from "../src/util";
import { spawnRun } from "../tender";

type GitHubSeed = { repo: string; issue: number; labels: string[] };
type LinearSeed = { linear: string; labels: string[]; state?: string };
export type E2e = { repos: string[]; seeds: (GitHubSeed | LinearSeed)[] };

const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);

export function parseE2e(raw: any): E2e {
  const ok =
    strings(raw?.repos) &&
    Array.isArray(raw.seeds) &&
    raw.seeds.every((s: any) => strings(s?.labels) && (typeof s.repo === "string" ? Number.isInteger(s.issue) && s.issue > 0 : /^[A-Z0-9]+-\d+$/.test(s?.linear) && (s.state === undefined || typeof s.state === "string")));
  if (!ok) throw new Error('config: {"repos": ["owner/name"], "seeds": [{"repo", "issue", "labels"} | {"linear": "KEY-1", "labels", "state"?}]}');
  return raw;
}

const target = (s: GitHubSeed | LinearSeed) => ("repo" in s ? s.repo : `linear:${s.linear.split("-")[0]}`);

async function gql(io: Io, query: string, variables: object) {
  const key = process.env.LINEAR_API_KEY;
  if (!key) throw new Error("LINEAR_API_KEY not set");
  const r = await io.fetch("https://api.linear.app/graphql", { method: "POST", headers: { "Content-Type": "application/json", Authorization: key }, body: JSON.stringify({ query, variables }) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) throw new Error(`linear ${r.status}: ${JSON.stringify(j.errors ?? j).slice(0, 300)}`);
  return j.data;
}

async function resetLinear(io: Io, s: LinearSeed) {
  const team = s.linear.split("-")[0];
  const state = s.state ?? "Todo";
  const issue = (await gql(io, `query($id: String!) { issue(id: $id) { id team { key } } }`, { id: s.linear })).issue;
  if (issue?.team?.key !== team) throw new Error(`linear ${s.linear}: not found in team ${team}`);
  const states: any[] = (await gql(io, `query($t: String!) { workflowStates(filter: { team: { key: { eq: $t } } }) { nodes { id name } } }`, { t: team })).workflowStates.nodes;
  const stateId = states.find((x) => x.name === state)?.id;
  if (!stateId) throw new Error(`linear state "${state}" not found in team ${team}`);
  const labelIds = [];
  for (const n of s.labels) {
    const q = `query($n: String!, $t: String!) { issueLabels(filter: { name: { eqIgnoreCase: $n }, or: [{ team: { key: { eq: $t } } }, { team: { null: true } }] }) { nodes { id } } }`;
    const nodes: any[] = (await gql(io, q, { n, t: team })).issueLabels.nodes;
    if (nodes.length !== 1) throw new Error(`linear label "${n}": ${nodes.length} found in team ${team}, need exactly one`);
    labelIds.push(nodes[0].id);
  }
  io.log(`${io.dry ? "dry: " : ""}linear ${s.linear}: state ${state}, labels ${s.labels.join(", ") || "none"}`);
  if (io.dry) return;
  const d = await gql(io, `mutation($id: String!, $i: IssueUpdateInput!) { issueUpdate(id: $id, input: $i) { success } }`, { id: issue.id, i: { stateId, labelIds } });
  if (!d.issueUpdate?.success) throw new Error(`linear issueUpdate: not successful for ${s.linear}`);
}

/** Closes tender's PRs, deletes its `agent/*` branches and resets each seed's state and labels, after checking every target is in `allow`. */
export async function reset(cfg: E2e, allow: string[], io: Io) {
  const targets = [...new Set([...cfg.repos, ...cfg.seeds.map(target)])];
  const refused = targets.filter((t) => !allow.includes(t));
  if (!allow.length || refused.length) throw new Error(`refusing: not on TENDER_E2E_ALLOW: ${(refused.length ? refused : targets).join(", ")}`);
  for (const repo of cfg.repos) {
    const prs: any[] = JSON.parse(await read(io, ["gh", "pr", "list", "--repo", repo, "--state", "open", "--limit", "500", "--json", "number,headRefName,labels"]));
    for (const p of prs) if (p.headRefName.startsWith("agent/") || p.labels.some((l: any) => l.name === "tender")) await write(io, ["gh", "pr", "close", String(p.number), "--repo", repo]);
    const refs = (await read(io, ["gh", "api", "--paginate", `repos/${repo}/git/matching-refs/heads/agent/`, "--jq", ".[].ref"])).split("\n").filter(Boolean);
    for (const ref of refs) await write(io, ["gh", "api", "-X", "DELETE", `repos/${repo}/git/${ref}`]);
  }
  for (const s of cfg.seeds) {
    if (!("repo" in s)) {
      await resetLinear(io, s);
      continue;
    }
    const i = JSON.parse(await read(io, ["gh", "issue", "view", String(s.issue), "--repo", s.repo, "--json", "state,labels"]));
    if (i.state !== "OPEN") await write(io, ["gh", "issue", "reopen", String(s.issue), "--repo", s.repo]);
    const have: string[] = i.labels.map((l: any) => l.name);
    const edits = [...have.filter((l) => !s.labels.includes(l)).flatMap((l) => ["--remove-label", l]), ...s.labels.filter((l) => !have.includes(l)).flatMap((l) => ["--add-label", l])];
    if (edits.length) await write(io, ["gh", "issue", "edit", String(s.issue), "--repo", s.repo, ...edits]);
  }
}

if (import.meta.main) {
  const [file, ...flags] = Bun.argv.slice(2);
  if (!file || flags.some((f) => f !== "--dry-run")) {
    console.error("usage: TENDER_E2E_ALLOW=owner/a,linear:KEY bun scripts/e2e-reset.ts <e2e.json> [--dry-run]");
    process.exit(1);
  }
  const allow = (process.env.TENDER_E2E_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const io: Io = { run: spawnRun, fetch, dry: flags.includes("--dry-run"), log: console.log, home: homedir() };
  try {
    await reset(parseE2e(await Bun.file(file).json()), allow, io);
  } catch (e) {
    console.error(`e2e-reset: ${(e as Error).message}`);
    process.exit(1);
  }
}
