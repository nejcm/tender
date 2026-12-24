import type { Database } from "bun:sqlite";
import { createSign } from "node:crypto";
import { HubError } from "../../hub/auth";
import { human } from "../../hub/messages";
import type { Task } from "../../hub/tasks";

/** The GitHub App the hub mints worker tokens with: its app id, its PEM private key, and the `fetch` that reaches GitHub. */
export type GithubApp = { id: number; key: string; fetch: (req: Request) => Promise<Response> };

export const API = "https://api.github.com";
export const GITHUB_MS = 10_000;
// Push and open a PR, nothing more; metadata read comes with any token.
const PERMISSIONS = { contents: "write", pull_requests: "write" };
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

/** The App's RS256 JWT, valid 10 minutes from `at` less GitHub's 60 s drift allowance. */
export function appJwt(app: Pick<GithubApp, "id" | "key">, at: number) {
  const s = Math.floor(at / 1000);
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: s - 60, exp: s + 540, iss: String(app.id) })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(app.key, "base64url")}`;
}

async function gh(app: GithubApp, path: string, bearer: string, body?: object) {
  const what = `GitHub ${body ? "POST" : "GET"} ${path}`;
  // GitHub redirects a renamed or transferred repo to what it is now, which the claim is not for.
  const res = await app.fetch(new Request(API + path, { redirect: "manual", signal: AbortSignal.timeout(GITHUB_MS), method: body ? "POST" : "GET", headers: { accept: "application/vnd.github+json", authorization: `Bearer ${bearer}`, "x-github-api-version": "2022-11-28", "user-agent": "tender-hub", ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) })).catch((e) => {
    throw new HubError("github_failed", 502, `${what}: ${(e as Error).message}`);
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  const moved = res.status >= 300 && res.status < 400 ? " (the repo was renamed or moved: put its new name in the config)" : "";
  if (!res.ok) throw new HubError("github_failed", 502, `${what}: ${res.status} ${typeof json.message === "string" ? json.message.slice(0, 200) : ""}`.trim() + moved);
  return json;
}

// The task's human, its reserver else its proposer, as their linked GitHub user id.
const githubUser = (db: Database, t: Task) => {
  const owner = t.reserved_for ?? human(db, t.created_by);
  return owner === null ? undefined : db.query<{ id: string }, [number]>("SELECT external_user_id AS id FROM external_identities WHERE identity_id = ? AND tracker = 'github' ORDER BY rowid LIMIT 1").get(owner)?.id;
};

/** A one-hour installation token for `repo` alone, push and PR rights only, and the `Co-authored-by` trailer for the task's linked GitHub human. */
export async function repoToken(db: Database, app: GithubApp, at: number, repo: string, t: Task) {
  const [owner, name] = repo.split("/") as [string, string];
  const jwt = appJwt(app, at);
  const inst = await gh(app, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`, jwt);
  const got = await gh(app, `/app/installations/${Number(inst.id)}/access_tokens`, jwt, { repositories: [name], permissions: PERMISSIONS });
  if (typeof got.token !== "string" || typeof got.expires_at !== "string") throw new HubError("github_failed", 502, "GitHub returned no installation token");
  const id = githubUser(db, t);
  // A failed lookup costs only the trailer.
  const login = id && /^\d+$/.test(id) && (await gh(app, `/user/${id}`, got.token).then((u) => u.login, () => undefined));
  const coAuthor = typeof login === "string" && LOGIN.test(login) ? `Co-authored-by: ${login} <${id}+${login}@users.noreply.github.com>` : undefined;
  return { token: got.token, expires_at: got.expires_at, ...(coAuthor && { co_author: coAuthor }) };
}
