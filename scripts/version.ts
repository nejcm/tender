// `bun scripts/version.ts`: prints the next `vX.Y.Z` tag from the Conventional Commits since the last tag, or nothing when HEAD is already in one.
import { spawnSync } from "node:child_process";

const BREAKING = /^\w+(\(.+\))?!:|^BREAKING[ -]CHANGE:/m;
const FEAT = /^feat(\(.+\))?!?:/;

export function next(last: string, messages: string[]): string {
  if (!messages.length) return "";
  const [major, minor, patch] = last.replace(/^v/, "").split(".").map(Number);
  const rank = Math.max(...messages.map((m) => (BREAKING.test(m) ? 2 : FEAT.test(m) ? 1 : 0)));
  if (rank === 2 && major > 0) return `v${major + 1}.0.0`;
  if (rank >= 1) return `v${major}.${minor + 1}.0`;
  return `v${major}.${minor}.${patch + 1}`;
}

const git = (...args: string[]) => spawnSync("git", args, { encoding: "utf8" });

if (import.meta.main) {
  if (git("tag", "--contains", "HEAD", "--list", "v*").stdout.trim()) process.exit(0);
  const found = git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "HEAD");
  const last = found.status === 0 ? found.stdout.trim() : "v0.0.0";
  const log = git("log", "--format=%B%x00", ...(found.status === 0 ? [`${last}..HEAD`] : ["HEAD"]));
  if (log.status !== 0) throw new Error(`git log: ${log.stderr}`);
  const tag = next(last, log.stdout.split("\0").map((m) => m.trim()).filter(Boolean));
  if (tag) console.log(tag);
}
