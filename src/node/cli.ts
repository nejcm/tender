import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { type AuthState, REQUEST_TOO_LARGE } from "../protocol";
import type { Config, Io } from "../types";
import { authWord } from "../ui/status";
import { clean, flock, json, quote, retryAfter, save, tenderVersion } from "../util";
import { ticketArg, ticketRefs } from "../trackers/registry";

// `token`: a session's own token, read from its file by the caller; `session`: inside a live agent session, where a human token refuses hub writes.
type Node = NonNullable<Config["node"]> & { token?: string; session?: boolean };
type Opts = Record<string, string>;
export type Wire = Record<string, any>;

export const OWNER_TOKEN_REFUSAL =
  "this machine's hub token is <owner>'s own; a coding agent must not write as you. Run `tender agent new <you>-laptop --owner <you> --interactive` on the hub host and `tender join` with its code.";
const isOwnerToken = (t: string) => t.startsWith("tdo_");

/** Whether `node` holds a human owner token (`tdo_…`); false when its token file cannot be read. */
export function hasOwnerToken(node: Node): boolean {
  if (node.token !== undefined) return isOwnerToken(node.token);
  try {
    return isOwnerToken(readFileSync(node.tokenFile, "utf8").trim());
  } catch {
    return false;
  }
}

/** Refuses a remote-hub write from inside a live agent session when the token is a human's (`tdo_…`). */
export function refuseOwnerWrite(node: Node, bearer?: string) {
  if (!node.session || node.local) return;
  const t = bearer ?? node.token;
  if (t !== undefined ? isOwnerToken(t) : hasOwnerToken(node)) throw new Error(OWNER_TOKEN_REFUSAL);
}

export const FEED_WAIT = 25;
export const RETRY_MS = 1000;
export const MAX_RETRY_MS = 60_000;
const CALL_MAX_TRIES = 3;
const CALL_MAX_WAIT_MS = 30_000;
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;
/** `strict`: an OK answer that is not JSON, as one cut off or a proxy's page, throws instead of reading as empty. */
export type CallOpts = { retry?: boolean; wait?: Sleep; strict?: boolean };

export const sleep: Sleep = (ms, signal) =>
  signal?.aborted
    ? Promise.resolve()
    : new Promise((done) => {
        const onAbort = () => (clearTimeout(timer), done());
        const timer = setTimeout(() => (signal?.removeEventListener("abort", onAbort), done()), ms);
        signal?.addEventListener("abort", onAbort, { once: true });
      });

/** A refusal that retrying will not fix: a 4xx other than 408/429 (bad token, revoked, unknown cursor). */
export const fatal = (e: unknown) => {
  const status = (e as { status?: number }).status;
  return status !== undefined && status < 500 && status !== 408 && status !== 429;
};
/** The exit code of a hub command whose token the hub refused, so a watcher can tell why it stopped. */
export const TOKEN_EXIT: Record<string, number> = { token_invalid: 3, token_revoked: 4, token_replaced: 6 };

export function token(node: Node) {
  if (node.token !== undefined) return node.token;
  try {
    return readFileSync(node.tokenFile, "utf8").trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    throw new Error(`no hub token at ${node.tokenFile}; run \`tender join <code>\``);
  }
}

/** One hub call; a refusal throws an error carrying the HTTP `status`, hub `code` and optional `retryAfter` seconds. */
export async function call(io: Pick<Io, "fetch">, node: Node, method: "GET" | "POST", path: string, body?: object, bearer: string | undefined = token(node), signal?: AbortSignal, key: string = crypto.randomUUID(), opts?: CallOpts): Promise<Wire> {
  if (method === "POST") refuseOwnerWrite(node, bearer);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (method === "POST") headers["idempotency-key"] = key;
  const version = tenderVersion();
  if (version) headers["tender-version"] = version;
  const payload = body && JSON.stringify(body);
  const wait = opts?.wait ?? sleep;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    const res = await io.fetch(new Request(node.hub + path, { method, headers, body: payload, signal }));
    const ms = retryAfter(res);
    if (opts?.retry && (res.status === 429 || res.status === 503) && ms !== undefined && attempt < CALL_MAX_TRIES && waited + ms <= CALL_MAX_WAIT_MS && !signal?.aborted) {
      await res.body?.cancel();
      waited += ms;
      await wait(ms, signal);
      signal?.throwIfAborted();
      continue;
    }
    // A body cut off by the deadline is a failed call, not an empty answer.
    const json = (await res.json().catch((e) => {
      if (signal?.aborted) throw e;
      if (opts?.strict && res.ok && res.status !== 204) throw new Error(`hub: ${res.status}: unreadable answer: ${(e as Error).message}`);
      return {};
    })) as Wire;
    if (!res.ok) {
      const secs = ms === undefined ? undefined : Math.ceil(ms / 1000);
      const message = json.message ?? (res.status === 413 ? REQUEST_TOO_LARGE : res.statusText);
      const suffix = (res.status === 429 || res.status === 503) && secs !== undefined ? `, retry in ${secs}s` : "";
      throw Object.assign(new Error(`hub: ${json.error ?? res.status}: ${message}${suffix}`), {
        status: res.status,
        code: json.error,
        ...(secs !== undefined && { retryAfter: secs }),
      });
    }
    return json;
  }
}

/** A hold's entry in a `POST /v1/renew` answer; one the hub refused, or left out, throws as `call` throws a refused write. */
export const renewed = (x: Wire | undefined): Wire => {
  if (!x || x.error) throw Object.assign(new Error(`hub: ${x?.error ?? "no_lease"}: ${x?.message ?? "the renew answered nothing for this claim"}`), { code: x?.error });
  return x;
};
/** When a lease call was sent, by both clocks, which its answer's `requeue_ms` counts from. */
export type Sent = { wall: number; mono: number };
export const stamp = (): Sent => ({ wall: Date.now(), mono: performance.now() });

const at = (id: string) => `/v1/tasks/${encodeURIComponent(id)}`;
const ref = (r: string) => ({ system: r.slice(0, r.indexOf(":")), external_id: r.slice(r.indexOf(":") + 1) });
export const show = (r: Wire) => json(r, 2);

/** Trades a join code, or a pool secret (`tdp_…`) for instance `name`, for a token and saves it to `node.tokenFile`, holding its `tokenLock`; with `config`, a first join that also writes that new config. Returns the agent id. */
export async function joinHub(io: Pick<Io, "fetch">, node: Node, code: string, config?: { path: string; text: string }, name = "") {
  mkdirSync(dirname(node.tokenFile), { recursive: true, mode: 0o700 });
  // One real path per token, so every alias of it takes the same lock.
  const file = join(realpathSync(dirname(node.tokenFile)), basename(node.tokenFile));
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${node.tokenFile} is a symlink; point runner.token or dev.token at the file itself`);
  if (config && join(realpathSync(dirname(config.path)), basename(config.path)) === file) throw new Error(`${config.path} is the token file; pass another --config`);
  try {
    accessSync(dirname(file), constants.W_OK);
  } catch (e) {
    throw new Error(`${dirname(file)} is not writable (${(e as Error).message}); join needs a writable token file, and a token mounted read-only, such as a Kubernetes Secret, is the runner's input, not join's`);
  }
  const held = tokenLock(file);
  const lock = openSync(held, "a");
  try {
    if (!flock(lock)) throw new Error(`a tender runner run or another join holds ${held}; stop it first`);
    for (const f of config ? [config.path, file] : []) if (existsSync(f)) throw new Error(`${f} exists; join from another directory or pass another --config`);
    const r = code.startsWith("tdp_") ? await call(io, node, "POST", "/v1/enroll", { secret: code, name }, "") : await call(io, node, "POST", "/v1/join", { code }, "");
    try {
      save(file, `${r.token}\n`);
    } catch (e) {
      // A pool's runner logs stderr, so its long-lived token never goes there: enrolling again replaces it.
      if (code.startsWith("tdp_")) throw new Error(`the instance is enrolled but its token was not saved (${(e as Error).message}); make ${quote(dirname(file))} writable and enroll again, which replaces that token`);
      throw new Error(`the code is spent but the token was not saved (${(e as Error).message}); save it yourself: umask 077; echo ${r.token} > ${quote(file)}`);
    }
    try {
      if (config) save(config.path, config.text);
    } catch (e) {
      throw new Error(`token saved to ${file}, but ${config!.path} was not written (${(e as Error).message}); write it yourself:\n${config!.text}`);
    }
    return r.agent_id as number;
  } finally {
    closeSync(lock);
  }
}

/** A token file's lock in the user's state dir, named by the token's real path (a symlink's target's, as join refuses a symlink), which a run holds and every join of that token takes, whatever config names it; the token may sit on a read-only mount. */
export const tokenLock = (tokenFile: string) => {
  // The XDG spec ignores a relative base dir; one would split the lock by working directory.
  const xdg = process.env.XDG_STATE_HOME;
  const dir = join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "state"), "tender");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A missing directory holds no token yet: the run's own check then says so.
  const real = existsSync(tokenFile) ? realpathSync(tokenFile) : existsSync(dirname(tokenFile)) ? join(realpathSync(dirname(tokenFile)), basename(tokenFile)) : resolve(tokenFile);
  return join(dir, `.token-${createHash("sha256").update(real).digest("hex").slice(0, 16)}.lock`);
};

const bodyOf = (opts: Opts) => {
  const file = opts["--body-file"];
  if (file === undefined) return opts["--body"];
  if (opts["--body"] !== undefined) throw new Error("pass --body or --body-file, not both");
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`--body-file ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
};

/** Runs `tender task <sub> <args>` against the hub and returns what to print; a granted claim's task id and hold go to `claimed`. */
export async function task(io: Pick<Io, "fetch">, node: Node, sub: string, args: string[], opts: Opts, claimed?: (task: string, hold: { attempt_id: number; fence: number }) => unknown, wait: Sleep = sleep) {
  const hold = { attempt_id: Number(opts["--attempt"]), fence: Number(opts["--fence"]) };
  const [id = "", arg] = args;
  const area = { areas: opts["--areas"]?.split(","), paths: opts["--paths"]?.split(",") };
  const retry: CallOpts = { retry: true, wait };
  if (sub === "new" && opts["--ticket"] !== undefined && !ticketRefs(id, ticketArg(opts["--ticket"])).length) throw new Error("--ticket must be an issue number of the repo (12) or a ticket key a tracker this config loads takes (ENG-12)");
  if (sub === "new") return show(await call(io, node, "POST", "/v1/tasks/propose", { repo: id, title: arg, body: bodyOf(opts), ticket: opts["--ticket"] && ticketArg(opts["--ticket"]), refs: opts["--ref"] ? [ref(opts["--ref"])] : undefined, for: opts["--for"], ...area }, undefined, undefined, undefined, retry));
  if (sub === "ls") {
    const q = new URLSearchParams(Object.entries({ state: opts["--state"], repo: opts["--repo"], for: opts["--for"], open: opts["--open"] === undefined ? undefined : "1" }).filter((e): e is [string, string] => e[1] !== undefined));
    const r = await call(io, node, "GET", `/v1/tasks?${q}`, undefined, undefined, undefined, undefined, retry);
    return (r.tasks as Wire[]).map((t) => `${clean(t.id)}\t${clean(t.state)}${t.paused ? " paused" : ""}\t${clean(t.repo)}\t${clean(t.title)}`).join("\n");
  }
  if (sub === "show") return show(await call(io, node, "GET", at(id), undefined, undefined, undefined, undefined, retry));
  if (sub === "claim") {
    const r = await call(io, node, "POST", `${at(id)}/claim`, { ...area, session: true }, undefined, undefined, undefined, retry);
    await claimed?.(r.task.id, { attempt_id: r.attempt_id, fence: r.fence });
    return show(r);
  }
  if (sub === "cancel" || sub === "reopen" || sub === "park" || sub === "unpark")
    return show(
      await call(io, node, "POST", `${at(id)}/${sub}`, undefined, undefined, undefined, undefined, retry).catch((e: Error & { code?: string }) => {
        if (e.code === "forbidden") e.message += `; on the hub host, run \`tender hub owner-token <you>\` with the hub's config, save the token to a file, set \`"dev": {"hub": "<its URL>", "token": "file:<it>"}\` in a second tender.json and, from your own shell (not an agent session), run \`tender task ${sub} ${quote(id)} --config <that file>\``;
        throw e;
      }),
    );
  if (sub === "renew") return show(renewed((await call(io, node, "POST", "/v1/renew", { holds: [{ task: id, ...hold }] }, undefined, undefined, undefined, retry)).leases?.[0]));
  if (sub === "report") return show(await call(io, node, "POST", `${at(id)}/report`, { ...hold, outcome: arg, pr: opts["--pr"] }, undefined, undefined, undefined, retry));
  throw new Error(`unknown task command ${sub}`);
}

type Reason = { code: string; text: string };
const ago = (at: number, ms: number) => `${Math.max(0, Math.round((at - ms) / 60_000))} min ago`;
const authLine = (auth: Record<string, AuthState> | undefined) =>
  Object.entries(auth ?? {})
    .map(([a, s]) => `${clean(a, 32)} ${authWord(s)}`)
    .join(", ");

/** Runs `tender why <ref>`: the hub's reasons for the task or ticket, one `code: text` line each, then each live runner that may claim it with what it would be refused; `host` adds what this runner host alone knows about the repo and the task. */
export async function why(io: Pick<Io, "fetch">, node: Node, ref: string, json: boolean, host?: (repo: string, task?: string) => Reason[], now = Date.now()) {
  const r = await call(io, node, "GET", `/v1/why?${new URLSearchParams({ ref })}`);
  const here = host && r.repo ? host(r.repo, r.task ?? undefined) : undefined;
  if (json) return show({ ...r, ...(here && { host: here }) });
  const line = (x: Reason) => `  ${clean(x.code)}: ${clean(x.text, 1000)}`;
  return [
    r.task ? `${clean(r.task)} ${clean(r.repo)} ${clean(r.state)}` : `${clean(r.ref)}${r.repo ? ` ${clean(r.repo)}` : ""}: no task`,
    ...(r.reasons as Reason[]).map(line),
    ...(r.runners as Wire[]).flatMap((x) => [`runner ${clean(x.name)}${x.owner ? ` (${clean(x.owner)})` : ""}${x.pool ? ` pool ${clean(x.pool)}` : ""}, seen ${ago(now, x.last_seen_at)}${authLine(x.auth) ? `: ${authLine(x.auth)}` : ""}`, ...(x.reasons as Reason[]).map(line)]),
    ...(here ? ["this host:", ...here.map(line)] : []),
  ].join("\n");
}

/** Posts a `kind` message with `body` on task `id` (`tender msg`, and `tender task status` for a status). */
export const say = async (io: Pick<Io, "fetch">, node: Node, id: string, kind: string, body: string, opts: Opts = {}, wait: Sleep = sleep) =>
  show(await call(io, node, "POST", `${at(id)}/messages`, { kind, body, reply_to: opts["--reply-to"] === undefined ? undefined : Number(opts["--reply-to"]), mentions: opts["--mention"]?.split(",") }, undefined, undefined, undefined, { retry: true, wait }));

/** Prints task `id`'s messages, oldest first, one `[<message id>] <kind> from <who> (<trust>)[ re <reply id>]: <body as a JSON string>` each (`tender msg ls`). */
export const thread = (io: Pick<Io, "fetch">, node: Node, id: string, print: (line: string) => void = console.log, wait: Sleep = sleep) =>
  feed(io, node, 0, false, (line) => {
    const e = JSON.parse(line);
    const m = e.payload;
    if (e.kind === "task.message") print(`[${m.message_id}] ${m.kind} from ${m.from} (${m.trust})${m.reply_to === null ? "" : ` re ${m.reply_to}`}: ${json(m.body)}`);
  }, id, wait);

/** Runs `tender asks`: the open asks for (or from) the token's identity, or with `answer` or `release` the owner's answer to one. */
export async function asks(io: Pick<Io, "fetch">, node: Node, sub: string | undefined, args: string[], wait: Sleep = sleep) {
  const retry: CallOpts = { retry: true, wait };
  if (sub === undefined) return ((await call(io, node, "GET", "/v1/asks?state=open", undefined, undefined, undefined, undefined, retry)).asks as Wire[]).map((a) => `${a.id}\t${a.kind}\t${a.task}\t${a.from}\t${clean(a.question)}`).join("\n");
  return show(await call(io, node, "POST", `/v1/asks/${args[0]}/answer`, sub === "answer" ? { answer: args[1] } : {}, undefined, undefined, undefined, retry));
}

/** Prints the caller's feed (only task `of`'s events, when given) as JSON lines from `after` (default: its read position); with `follow` it long-polls forever, else stops when caught up. Following without `of`, a failed poll other than a `fatal` refusal is retried from the same cursor with `node`'s backoff. */
export async function feed(io: Pick<Io, "fetch"> & Partial<Pick<Io, "log">>, node: Node, after: number | undefined, follow: boolean, print: (line: string) => void = console.log, of?: string, wait: Sleep = sleep) {
  const bearer = token(node);
  const callOpts: CallOpts = { retry: true, wait };
  const only = of && Number((await call(io, node, "GET", at(of), undefined, bearer, undefined, undefined, callOpts)).task.id.slice(2));
  const retries = follow && !of;
  for (let cursor = after, retry = RETRY_MS; ; ) {
    const q = new URLSearchParams({ wait: String(follow ? FEED_WAIT : 0), ...(cursor !== undefined && { after: String(cursor) }) });
    let page: Wire;
    try {
      page = await call(io, node, "GET", `/v1/feed?${q}`, undefined, bearer, undefined, undefined, callOpts);
      if (!Array.isArray(page.events) || typeof page.next !== "number") throw new Error("hub: the feed page was cut off");
    } catch (e) {
      if (!retries || fatal(e)) throw e;
      (io.log ?? console.error)(`feed: ${(e as Error).message}; retrying in ${retry / 1000}s`);
      await wait(retry);
      retry = Math.min(retry * 2, MAX_RETRY_MS);
      continue;
    }
    retry = RETRY_MS;
    for (const e of page.events) if (!only || (e.subject_type === "task" && e.subject_id === only)) print(json(e));
    cursor = page.next as number;
    if (!follow && !page.events.length) return cursor;
  }
}
