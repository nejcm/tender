import type { Database } from "bun:sqlite";
import { validRepo } from "./config/config";
import { redact } from "./redact";
import type { Io } from "./types";

/** A tender-side problem code: closed `data` enums only, so no free text reaches the store. */
export type Warning = { data: Record<string, readonly string[]>; title: string; hint: string; trust: "trusted" };

const REPRODUCE = "Reproduce the failure first; if you cannot, change nothing and ask.";

// Why one of tender's own steps failed, as `faultOf` tells it; `refused` is only set by hand.
const CAUSES = {
  file: { why: "a file operation failed", data: { errno: ["EACCES", "EPERM", "ENOENT", "ENOSPC", "EROFS", "EIO", "EMFILE", "other"] } },
  store: { why: "a SQLite store failed", data: { sqlite: ["busy", "full", "readonly", "constraint", "corrupt", "other"] } },
  crash: { why: "tender's code threw", data: { error: ["TypeError", "ReferenceError", "RangeError"] } },
  git: { why: "a local git command failed", data: { how: ["failed", "timed_out"] } },
  tool: { why: "a local command failed", data: { tool: ["rm", "tmux"] } },
  refused: { why: "the hub refused it", data: { by: ["hub"] } },
} as const;
type Cause = keyof typeof CAUSES;

// One code per cause, as intake files one ticket per code.
const causes = <S extends string, C extends Cause>(site: S, title: string, hint: string, ...cs: C[]) =>
  Object.fromEntries(cs.map((c) => [`${site}.${c}`, { data: CAUSES[c].data, title: `${title}: ${CAUSES[c].why}`, hint: `${hint} ${REPRODUCE}`, trust: "trusted" }])) as {
    [K in C as `${S}.${K}`]: { data: (typeof CAUSES)[K]["data"]; title: string; hint: string; trust: "trusted" };
  };

export const WARNINGS = {
  "run_file.invalid": {
    data: { file: ["parked", "type", "phase-times"] },
    title: "A run file tender wrote did not read back",
    hint: `The workspace's \`<ID>.parked\`, \`<ID>.type\` or \`<ID>.phase-times.json\` opened but was oversize, unparseable or the wrong shape, so tender read it as absent. No log line is written: look at \`readParked\` in \`src/session/parked.ts\`, and \`savedType\` and \`readPhaseTimes\` in \`src/review/phases.ts\`. ${REPRODUCE}`,
    trust: "trusted",
  },
  ...causes("session_start", "A session did not start", "Search the runner's log for `start <ID> failed`, `restart <ID> failed` or `start failed`, written by `startGrant`, `reconcileSource` and `startAll` in `src/pass.ts`.", "file", "store", "crash", "git", "tool"),
  ...causes("clone_cleanup", "A session's clone was not checked or cleaned up", "Search the runner's log for `cleanup <repo>/<ID> failed`, written by `pass` in `src/pass.ts`, or `clone check failed`, written by `checkFeedbackClone` in `src/session/dispose.ts`.", "file", "store", "crash", "git", "tool"),
  ...causes("gate_check", "A gate check of a task threw", "Search the hub's log for `gate T-<n> failed`, written by `gate` in `src/hub/gate.ts`.", "file", "store", "crash"),
  ...causes("source_pass", "The runner's whole pass over its tasks failed", "Search the runner's log for `source failed` or `list in-progress failed`, written by `pass` and `reconcileSource` in `src/pass.ts`; the repo is only the runner's first one.", "file", "store", "crash"),
  ...causes("event_record", "An event was not recorded", "Search the hub's log for `event <kind> <repo>/<ID> not recorded`, written by `hubEvents` in `src/hub/runs.ts`.", "file", "store", "crash"),
  ...causes("intake_result", "An intake run's result was not recorded", "Search the runner's log for `in place of the refused answer`, `answer not recorded yet` or `intake T-<n>:`, written by `deliver` and `intake` in `src/node/intake-run.ts`.", "crash", "refused"),
  ...causes("tracker_write", "A tracker write kept failing", "Search the hub's log for `outbox <n> (T-<n> <op>) failed` or `unconfirmed`, written by `drain` in `src/hub/outbox.ts`.", "file", "store", "crash"),
  "token_file.kept": {
    data: { file: ["app", "login", "session"] },
    title: "A claim's token file was not emptied or removed",
    hint: `Search the runner's log for \`token file not emptied\`, \`token file not removed\`, \`login files not removed\`, \`its files were not cleared\` or \`stop <repo>/<ID> failed\`, written by \`claimFiles\` in \`src/node/claim-files.ts\` and \`worker\` in \`src/node/worker.ts\`. ${REPRODUCE}`,
    trust: "trusted",
  },
} as const satisfies Record<string, Warning>;

export type WarningCode = keyof typeof WARNINGS;

const object = (v: unknown, what: string) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${what} must be a JSON object`);
  return v as Record<string, unknown>;
};

/** A `warning` event's `{code, data}`, checked against the registry, with `data`'s keys sorted; throws on anything else. */
export function checkWarning(v: unknown): { code: WarningCode; data: Record<string, string> } {
  const o = object(v, "data");
  if (Object.keys(o).some((k) => k !== "code" && k !== "data")) throw new Error("data takes only code and data");
  if (typeof o.code !== "string" || !Object.hasOwn(WARNINGS, o.code)) throw new Error(`data.code must be one of ${Object.keys(WARNINGS).join(", ")}`);
  const code = o.code as WarningCode;
  const spec: Warning["data"] = WARNINGS[code].data;
  const given = object(o.data, "data.data");
  if (Object.keys(given).some((k) => !Object.hasOwn(spec, k))) throw new Error(`data.data takes only ${Object.keys(spec).join(", ")} for ${code}`);
  const data = Object.fromEntries(
    Object.keys(spec)
      .sort()
      .map((k) => {
        const value = given[k];
        if (typeof value !== "string" || !spec[k]!.includes(value)) throw new Error(`data.data.${k} must be one of ${spec[k]!.join(", ")}`);
        return [k, value];
      }),
  );
  return { code, data };
}

/** Records a registry-checked `warning` event; never throws, and a failure here only logs, so reporting cannot report itself. */
export function warn(io: Pick<Io, "event" | "log">, code: WarningCode, repo: string, ticket: string, data: Record<string, string>) {
  try {
    const w = checkWarning({ code, data });
    // The hub route keys bound and unbound rows itself; this hour bucket is for the local store and the hub's own process.
    io.event?.("warning", repo, ticket, w, `${code}:${JSON.stringify(w.data)}:h${new Date().toISOString().slice(0, 13)}`);
  } catch (e) {
    io.log(`warning ${code} ${repo}/${ticket} not recorded: ${(e as Error).message}`);
  }
}

/** The `invalid` callback a run-file reader calls when `<ID>.<file>` opened but did not read back. */
export const invalidRunFile = (io: Pick<Io, "event" | "log">, repo: string, ticket: string, file: (typeof WARNINGS)["run_file.invalid"]["data"]["file"][number]) => () => warn(io, "run_file.invalid", repo, ticket, { file });

type Site = "session_start" | "clone_cleanup" | "gate_check" | "source_pass" | "event_record" | "intake_result" | "tracker_write";
type Reporter = Pick<Io, "event" | "log">;

// A socket's EACCES or EPERM is the network's.
const SOCKET = ["socket", "connect", "bind", "listen", "accept", "send", "sendto", "recv", "recvfrom", "getaddrinfo"];
const FILE_CODES = [...CAUSES.file.data.errno, "EBUSY", "EDQUOT", "EEXIST", "EFBIG", "EISDIR", "ELOOP", "ENAMETOOLONG", "ENFILE", "ENOTDIR", "ENOTEMPTY", "EXDEV", "ERR_FS_EISDIR"] as readonly string[];
const pick = (values: readonly string[], v: string) => (values.includes(v) ? v : "other");

/** Why `e` is tender's own failure, with its closed data; undefined for a network, provider, login or lease error, an expected refusal, and any error whose cause its type does not show. */
export function faultOf(e: unknown): { cause: Cause; data: Record<string, string> } | undefined {
  const seen = new Set<unknown>();
  // One that is not extensible could not take the `ours` tag.
  while (e instanceof Error && Object.isExtensible(e) && !seen.has(e)) {
    seen.add(e);
    const x = e as Error & { ours?: string | false; exit?: number; code?: unknown; syscall?: unknown };
    // `timeout` and `sh` exit 126 or 127 for a command that is not executable or missing.
    if (x.ours === false || x.exit === 126 || x.exit === 127) return;
    if (x.ours === "git") return { cause: "git", data: { how: / timed out after \d+s/.test(x.message) ? "timed_out" : "failed" } };
    if (x.ours) return { cause: "tool", data: { tool: x.ours } };
    const code = typeof x.code === "string" ? x.code : "";
    if (x.name === "SQLiteError") return { cause: "store", data: { sqlite: pick(CAUSES.store.data.sqlite, /^SQLITE_([A-Z]+)/.exec(code)?.[1]?.toLowerCase() ?? "") } };
    if (typeof x.syscall === "string" && !SOCKET.includes(x.syscall) && FILE_CODES.includes(code)) return { cause: "file", data: { errno: pick(CAUSES.file.data.errno, code) } };
    // A failed fetch is a TypeError too, but carries a code.
    if (x.cause === undefined) return x.code === undefined && (CAUSES.crash.data.error as readonly string[]).includes(x.name) ? { cause: "crash", data: { error: x.name } } : undefined;
    e = x.cause;
  }
}

// An error that passes through two reporting steps is one failure.
const reported = new WeakSet<object>();

/** Records `e` at `site` when it is tender's own failure (`faultOf`), once per error; anything else records nothing. */
export function fault(io: Reporter, site: Site, repo: string, ticket: string, e: unknown) {
  const f = faultOf(e);
  if (!f || reported.has(e as object)) return;
  const code = `${site}.${f.cause}`;
  if (!Object.hasOwn(WARNINGS, code)) return;
  reported.add(e as object);
  warn(io, code as WarningCode, repo, ticket, f.data);
}

/** Runs `fn`, recording a failure of tender's own at `site` before it goes on to the caller. */
export async function reporting<T>(io: Reporter, site: Site, repo: string, ticket: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    fault(io, site, repo, ticket, e);
    throw e;
  }
}

/** Runs `fn`, which empties or removes a claim's token file, recording a file error before it goes on to the caller. */
export function clearing(io: Reporter, file: (typeof WARNINGS)["token_file.kept"]["data"]["file"][number], repo: string, ticket: string, fn: () => void) {
  try {
    fn();
  } catch (e) {
    if (faultOf(e)?.cause === "file" && !reported.has(e as object)) reported.add(e as object), warn(io, "token_file.kept", repo, ticket, { file });
    throw e;
  }
}

/** SQL columns over `warning` rows: `attempts`, distinct bound attempts, and `unbound`, distinct unbound (identity, UTC hour). */
export const WARNING_COUNTS = "count(DISTINCT json_extract(data, '$.attempt_id')) AS attempts, count(DISTINCT iif(json_extract(data, '$.attempt_id') IS NULL, coalesce('i' || actor_id, 'h' || host) || ' ' || substr(at, 1, 13), NULL)) AS unbound";

/** SQL: per code, `warning` rows at or after `?1` in repo `?2` (null: every repo), `WARNING_COUNTS`, the latest. */
export const WARNING_VOLUME = `SELECT json_extract(data, '$.code') AS code, count(*) AS events, ${WARNING_COUNTS}, max(at) AS last FROM events WHERE kind = 'warning' AND at >= ?1 AND (?2 IS NULL OR repo = ?2) GROUP BY 1 ORDER BY 1`;

export type WarningVolume = { code: WarningCode; events: number; attempts: number; unbound: number; last: string };

/** The `WARNING_VOLUME` rows whose code is in the registry, so no stored text reaches a view. */
export const warningVolume = (db: Database, since: string, repo: string | null = null) =>
  db.query<WarningVolume, [string, string | null]>(WARNING_VOLUME).all(since, repo).filter((r) => typeof r.code === "string" && Object.hasOwn(WARNINGS, r.code));

export const SNAPSHOT_DAYS = 90;
export const SNAPSHOT_MAX = 10_000;

const SNAPSHOT_ROWS = `SELECT e.at, e.host, e.repo, e.ticket, e.data, iif(e.subject_type = 'run', (SELECT json_array(system, external_id) FROM external_refs WHERE task_id = e.subject_id AND kind = 'ticket' ORDER BY role <> 'origin', rowid LIMIT 1)) AS ref
  FROM events e WHERE e.kind = 'warning' AND e.at >= ?1 AND json_extract(e.data, '$.code') IN (SELECT value FROM json_each(?2)) ORDER BY e.at DESC, e.id DESC`;

type SnapshotRow = { at: string; host: string; repo: string; ticket: string; data: string; ref: string | null };

export type Occurrence = { code: WarningCode; data: Record<string, string>; at: string; repo: string; ticket: string; attempt_id: number | null; host: string; ref?: string };

/** An operator rule's `inputs: [warnings]`: the last `SNAPSHOT_DAYS` of registry-checked `warning` rows in valid repos, newest first, at most `SNAPSHOT_MAX`, with no stored text; a task's ticket ref only when `ticketId` takes it. */
export function warningsSnapshot(db: Database, now: number, ticketId: (system: string, id: string) => boolean) {
  const since = new Date(now - SNAPSHOT_DAYS * 86_400_000).toISOString();
  const occurrences: Occurrence[] = [];
  let truncated = false;
  for (const r of db.query<SnapshotRow, [string, string]>(SNAPSHOT_ROWS).iterate(since, JSON.stringify(Object.keys(WARNINGS)))) {
    const d = JSON.parse(r.data) as Record<string, unknown>;
    let w: ReturnType<typeof checkWarning>;
    try {
      w = checkWarning({ code: d.code, data: d.data });
    } catch {
      continue;
    }
    if (!validRepo(r.repo)) continue;
    if (occurrences.length === SNAPSHOT_MAX) {
      truncated = true;
      break;
    }
    const attempt = d.attempt_id;
    const [system, id] = r.ref === null ? [] : (JSON.parse(r.ref) as [string, string]);
    // A task's linker or proposer sets its refs and repo, so only identifier-shaped values leave the store.
    const ref = system !== undefined && id !== undefined && redact(id) === id && ticketId(system, id) ? `${system}:${id}` : undefined;
    occurrences.push({ ...w, at: r.at, repo: r.repo, ticket: /^T-\d+$/.test(r.ticket) ? r.ticket : "-", attempt_id: Number.isInteger(attempt) ? (attempt as number) : null, host: r.host, ...(ref && { ref }) });
  }
  const codes = Object.fromEntries(Object.entries(WARNINGS).map(([code, { title, hint }]) => [code, { title, hint }]));
  return { since, codes, occurrences, ...(truncated && { truncated: true as const }) };
}
