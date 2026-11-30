import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Config, Io } from "../types";
import { quote } from "../util";

type Node = NonNullable<Config["node"]>;
type Opts = Record<string, string>;
export type Wire = Record<string, any>;

export const FEED_WAIT = 25;
/** The exit code of a hub command whose token the hub refused, so a watcher can tell why it stopped. */
export const TOKEN_EXIT: Record<string, number> = { token_invalid: 3, token_revoked: 4, token_replaced: 6 };

export function token(node: Node) {
  try {
    return readFileSync(node.tokenFile, "utf8").trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    throw new Error(`no hub token at ${node.tokenFile}; run \`tender join <code>\`, or save an owner token there`);
  }
}

/** One hub call; a refusal throws an error that carries the HTTP `status` and the hub's error `code`. */
export async function call(io: Pick<Io, "fetch">, node: Node, method: "GET" | "POST", path: string, body?: object, bearer: string | undefined = token(node), signal?: AbortSignal, key: string = crypto.randomUUID()): Promise<Wire> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (method === "POST") headers["idempotency-key"] = key;
  const res = await io.fetch(new Request(node.hub + path, { method, headers, body: body && JSON.stringify(body), signal }));
  const json = (await res.json().catch(() => ({}))) as Wire;
  if (!res.ok) throw Object.assign(new Error(`hub: ${json.error ?? res.status}: ${json.message ?? res.statusText}`), { status: res.status, code: json.error });
  return json;
}

const at = (id: string) => `/v1/tasks/${encodeURIComponent(id)}`;
const ref = (r: string) => ({ system: r.slice(0, r.indexOf(":")), external_id: r.slice(r.indexOf(":") + 1) });
const show = (r: Wire) => JSON.stringify(r, null, 2);

/** Trades a join code for a session token and saves it to `node.tokenFile`; returns the agent id. */
export async function joinHub(io: Pick<Io, "fetch">, node: Node, code: string) {
  const r = await call(io, node, "POST", "/v1/join", { code }, "");
  mkdirSync(dirname(node.tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(node.tokenFile, `${r.token}\n`, { mode: 0o600 });
  chmodSync(node.tokenFile, 0o600);
  return r.agent_id as number;
}

/** Runs `tender task <sub> <args>` against the hub and returns what to print; a granted claim's task id goes to `claimed`. */
export async function task(io: Pick<Io, "fetch">, node: Node, sub: string, args: string[], opts: Opts, claimed?: (task: string) => void) {
  const hold = { attempt_id: Number(opts["--attempt"]), fence: Number(opts["--fence"]) };
  const [id = "", arg] = args;
  const area = { areas: opts["--areas"]?.split(","), paths: opts["--paths"]?.split(",") };
  if (sub === "new") return show(await call(io, node, "POST", "/v1/tasks/propose", { repo: id, title: arg, body: opts["--body"], refs: opts["--ref"] ? [ref(opts["--ref"])] : undefined, for: opts["--for"], ...area }));
  if (sub === "ls") {
    const q = new URLSearchParams(Object.entries({ state: opts["--state"], repo: opts["--repo"], for: opts["--for"] }).filter((e): e is [string, string] => e[1] !== undefined));
    const r = await call(io, node, "GET", `/v1/tasks?${q}`);
    return (r.tasks as Wire[]).map((t) => `${t.id}\t${t.state}\t${t.repo}\t${t.title}`).join("\n");
  }
  if (sub === "show") return show(await call(io, node, "GET", at(id)));
  if (sub === "claim") {
    const r = await call(io, node, "POST", `${at(id)}/claim`, area);
    claimed?.(r.task.id);
    return show(r);
  }
  if (sub === "cancel" || sub === "reopen")
    return show(
      await call(io, node, "POST", `${at(id)}/${sub}`).catch((e: Error & { code?: string }) => {
        if (e.code === "forbidden") e.message += `; on the hub host, run \`tender hub owner-token <you>\` with the hub's config, save the token to a file, set \`"node": {"token": "file:<it>"}\` in a second tender.json and run \`tender task ${sub} ${quote(id)} --config <that file>\``;
        throw e;
      }),
    );
  if (sub === "renew") return show(await call(io, node, "POST", `${at(id)}/renew`, hold));
  if (sub === "report") return show(await call(io, node, "POST", `${at(id)}/report`, { ...hold, outcome: arg, pr: opts["--pr"] }));
  throw new Error(`unknown task command ${sub}`);
}

/** Runs `tender asks`: the open asks for (or from) the token's identity, or with `answer` or `release` the owner's answer to one. */
export async function asks(io: Pick<Io, "fetch">, node: Node, sub: string | undefined, args: string[]) {
  if (sub === undefined) return ((await call(io, node, "GET", "/v1/asks?state=open")).asks as Wire[]).map((a) => `${a.id}\t${a.kind}\t${a.task}\t${a.from}\t${a.question.replace(/\s+/g, " ").slice(0, 200)}`).join("\n");
  return show(await call(io, node, "POST", `/v1/asks/${args[0]}/answer`, sub === "answer" ? { answer: args[1] } : {}));
}

/** Prints the caller's feed (only task `of`'s events, when given) as JSON lines from `after` (default: its read position); with `follow` it long-polls forever, else stops when caught up. */
export async function feed(io: Pick<Io, "fetch">, node: Node, after: number | undefined, follow: boolean, print: (line: string) => void = console.log, of?: string) {
  const bearer = token(node);
  const only = of && Number((await call(io, node, "GET", at(of), undefined, bearer)).task.id.slice(2));
  for (let cursor = after; ; ) {
    const q = new URLSearchParams({ wait: String(follow ? FEED_WAIT : 0), ...(cursor !== undefined && { after: String(cursor) }) });
    const page = await call(io, node, "GET", `/v1/feed?${q}`, undefined, bearer);
    for (const e of page.events) if (!only || (e.subject_type === "task" && e.subject_id === only)) print(JSON.stringify(e));
    cursor = page.next as number;
    if (!follow && !page.events.length) return cursor;
  }
}
