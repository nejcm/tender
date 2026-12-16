import { realpathSync } from "node:fs";
import { delimiter, isAbsolute, relative, sep } from "node:path";

/** What a tool sees of a hand-off: ids and paths only, never a token or ticket text. */
export interface HandoffContext {
  clone: string;
  repo: string;
  id: string;
  branch: string;
  agent: string | undefined;
  prompt: string;
  session?: string;
  editor: string | undefined;
  bin(name: string): string;
}

/** A way to continue a handed-off clone: `check` before anything is parked, `argv` once after the stop; `[]` prints the clone path. */
export interface HandoffTool {
  name: string;
  summary: string;
  check?(ctx: HandoffContext): void;
  argv(ctx: HandoffContext): string[];
}

const inside = (dir: string, p: string) => {
  const r = relative(dir, p);
  return !(r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r));
};

/** `name`'s absolute path on `path`, skipping relative entries and any inside `clone`, which the sandboxed agent wrote. */
export function findBin(name: string, clone: string, path = "") {
  if (name.includes("/")) throw new Error(`${name} is not a command name`);
  const dirs = path.split(delimiter).filter((d) => isAbsolute(d) && !inside(clone, d));
  const found = dirs.length ? Bun.which(name, { PATH: dirs.join(delimiter) }) : null;
  if (!found || inside(realpathSync(clone), realpathSync(found))) throw new Error(`${name} is not on PATH`);
  return found;
}

/** `argv` as `tool` returned it, refused unless every word is a string without NUL and the first is not empty. */
export function checkArgv(tool: string, argv: unknown): string[] {
  if (!Array.isArray(argv)) throw new Error(`${tool}: the command is not a list`);
  if (argv.some((w) => typeof w !== "string" || w.includes("\0"))) throw new Error(`${tool}: every word of the command must be a string without NUL`);
  if (argv.length && !argv[0]) throw new Error(`${tool}: the command's first word is empty`);
  return argv;
}
