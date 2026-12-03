import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Live } from "../session/state";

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
}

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
