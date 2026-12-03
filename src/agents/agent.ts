import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Live } from "../session/state";
import type { Io } from "../types";
import { clean } from "../util";

export type Lookup = (wt: string, since: number, now: number) => Live | undefined;

export interface Agent {
  /** The script's env line and command; every argument is already a shell word, and `model` and `effort` are quoted here. */
  launch(wt: string, prompt: string, nono: boolean, a?: { model?: string; effort?: string }): [env: string, argv: string[]];
  /** The ticket's config dir and its subdir that holds every transcript of `wt`. */
  store(wt: string): [home: string, sub: string];
  /** Transcript files that may belong to `wt`; the caller matches them on the recorded cwd. */
  transcripts(wt: string, home: string): string[];
  /** The cwd a transcript line records, if any. */
  cwd(entry: any): unknown;
  /** Once per snapshot for the worktrees in `wts`; the lookup gives a worktree's live state. */
  live(home: string, wts: string[]): Promise<Lookup>;
  /** Valid `effort` values. */
  efforts: string[];
  /** The session's own config dir, a sidecar of its worktree. */
  home(wt: string): string;
  /** Env prefixes a repo script secret may not use. */
  envPrefixes: string[];
  /** Makes the session's config dir fresh at each start; `primary` when the session runs this agent, `login` is what `login` returned. */
  seed(io: Io, wt: string, root: string, o: { primary: boolean; nono: boolean; login?: string }): void;
  /** One transcript line as tail events, [kind, detail]; [] for any other shape. */
  events(o: any): [kind: string, detail: string][];
  /** One transcript line's assistant text; "" for any other shape. */
  say(o: any): string;
  /** A transcript path relative to the store's subdir; the capture is the session id `resume` takes. */
  transcriptId: RegExp;
  /** What continues `session` in the person's own CLI, or starts one told `prompt`. */
  resume(session: string | undefined, prompt: string): string[];
  /** Host env the nono box unsets. */
  hostSecrets?: string[];
  /** As the primary agent, before the session's old scope stops: throws, or logs a warning, on a missing login. */
  check?(io: Io, nono: boolean): void;
  /** After the old scope stops and before the clone: the credential `seed` writes; throws only when `primary`. */
  login?(io: Io, primary: boolean): Promise<string | undefined>;
  /** pgrep -f pattern of an in-session waiter that takes nudges through `.tender/run/inbox`. */
  inboxWaiter?: string;
  /** Once per pass, with the sessions whose windows are listed and a fresh window listing. */
  passRefresh?(io: Io, live: () => LiveSession[], windows: () => Promise<{ listed: boolean; get(win: string): string | undefined }>): Promise<void>;
}

export type LiveSession = { win: string; wid: string; wt: string };

export const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The session's TMPDIR, made fresh on the host at each start; a sidecar, so nothing in it shows in the clone. */
export const tmpHome = (wt: string) => `${wt}.tmpdir`;

export const pick = (o: any, keys: string[]) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

// Hand-walked: Bun's recursive readdir follows symlinked dirs, so a planted link could loop or walk the whole disk.
export function jsonl(dir: string, recursive = false): string[] {
  try {
    if (!lstatSync(dir).isDirectory()) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = join(dir, e.name);
      return recursive && e.isDirectory() ? jsonl(p, true) : e.isFile() && e.name.endsWith(".jsonl") ? [p] : [];
    });
  } catch {
    return [];
  }
}

const prim = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "");
const KEYS = ["command", "cmd", "file_path", "path", "pattern", "url", "query", "skill", "description", "prompt"];

export function argSummary(input: unknown): string {
  if (typeof input === "string") {
    const s = input;
    try {
      input = JSON.parse(s);
    } catch {
      return clean(s, 120);
    }
  }
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    const k = KEYS.find((k) => o[k] !== undefined);
    const v = k ? o[k] : o;
    return clean(typeof v === "string" ? v : Array.isArray(v) ? v.map(prim).join(" ") : JSON.stringify(v), 120);
  }
  return clean(String(input ?? ""), 120);
}

export const textOf = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === "string" ? b.text : "")).join(" ") : "");
