import type { Io, Repo } from "../types";
import type { Forge } from "./forge";
import { githubForge } from "./github";

/** The forge hosting `repo`; GitHub until a second forge exists. */
export const forgeOf = (_repo?: string): Forge => githubForge;

/** `baseBranch` from tender.json, else the remote's default branch (cached with the repo's name). */
export async function baseBranch(io: Io, r: Repo) {
  if (r.baseBranch) return r.baseBranch;
  const branch = await forgeOf(r.key).defaultBranch(io, r.key);
  if (!branch) throw new Error(`${r.key}: default branch unknown`);
  return branch;
}
