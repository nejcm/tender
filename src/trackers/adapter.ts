// The published contract tracker plugins implement, importing these types by path; see docs/tracker-plugins.md.
import type { Check, Io, Ticket, Tracker } from "../types";

export type { Check, Io, Ticket, Tracker };

export type SourceBase = { name: string; tracker: string; readyLabel: string; needsHumanLabel: string };

export type Context = {
  io: Io;
  repos: string[];
  /** Repo to base branch, for repos that set one. */
  bases: Record<string, string>;
  /** Each repo's `.tender/config.yaml` `tracker.<system>` block, as `parseRepo` returned it. */
  repoTargets(): Promise<{ repo: string; target: unknown }[]>;
};

/** A tracker integration. `parse` and `make` are absent for a built-in the core builds itself; a source cannot name one. */
export type Adapter<S extends SourceBase = SourceBase> = {
  apiVersion: 1;
  /** Hub ref system and wire name: `[a-z0-9-]+`, the name sources give as `tracker`. */
  system: string;
  parse?(raw: Record<string, unknown>, at: string, check: Check): Omit<S, keyof SourceBase>;
  /** Parses a repo's `.tender/config.yaml` `tracker.<system>` block; a repo with one files its intake tickets here. */
  parseRepo?(raw: unknown, at: string, check: Check): unknown;
  /** Tickets live in the repo itself, with external id `<owner/name>#<n>`: the intake target of a repo with no `tracker` block. */
  repoNative?: true;
  make?(s: S, ctx: Context): Tracker;
  /** The ticket a hub ref names, when it is one of `s`'s. */
  ticket(s: S, externalId: string): Ticket | undefined;
  /** Whether a local id or bare ticket key has this tracker's shape; with `s`, also whether it is one of `s`'s. */
  ownsId(id: string, s?: S): boolean;
  /** The ticket behind a URL this tracker returned for a ticket filed for `repo`. */
  fromUrl?(s: S, url: string, repo: string): Ticket | undefined;
  /** The path of any ticket URL on its tracker's origin, e.g. `/owner/name/issues/12`: how a stored link is checked. */
  issuePath?: RegExp;
  /** Human display, e.g. `#12`, `ENG-1`. */
  label(t: Ticket): string;
  site?(s: S): string;
  /** The key prefix of every ref `s` owns, e.g. its project key: refs carry no workspace, so no two sources of one system may share one. */
  keyPrefix?(s: S): string;
  /** Lifecycle labels beyond the ready and needs-human ones, which intake must not set. */
  ownLabels?(s: S): string[];
  /** For doctor: a line for each of `labels` that `repo` lacks and a claim or move would fail on, with its fix. */
  missingLabels?(s: S, io: Io, repo: string, labels: string[]): Promise<string[]>;
  /** Neutralizes text this tracker would turn into a mention or link. */
  escape?(text: string): string;
  /** Whether a repo's `tracker.<system>` block, as `parseRepo` returned it, files into `s`. */
  files?(s: S, target: unknown): boolean;
  /** The PR body line that closes `t` on merge. */
  closes?(t: Ticket): string | undefined;
  /** A comment's `author` is a handle only its user holds (a login, an email), so a repo's `feedbackAuthors` may name it. */
  stableAuthor?: true;
  /** A claimed or in-review ticket still lists as ready, so a restored hub that lost its task takes it again. */
  staysReady?: true;
  user?: { normalize(id: string): string; lookup?(io: Io, login: string): Promise<string> };
  /** Environment names this adapter reads secrets from, webhook secrets included; never passed to scripts or sessions. */
  secretEnv: string[];
};
