import type { Io, Tracker } from "../types";
import { defang, retryAfter, truncate } from "../util";

const REPO_LINE = /^repo:[ \t]*(.*[^ \t\r\n\u2028\u2029]|)/im;

const repoLabel = (labels: string[]) => labels.find((x) => /^repo:/i.test(x))?.slice(5).trim();
// Markdown trackers may send `my_repo` as `my\_repo`; with a code fence anywhere, escapes may be literal, so keep them.
function repoLine(t?: string | null) {
  const repo = REPO_LINE.exec(t ?? "")?.[1];
  return repo === undefined || /```|~~~/.test(t!) ? repo : repo.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

/** Untrusted repo string named by the ticket itself: its `repo:` label, else the first `repo:` line of its description. */
export const ticketRepo = (labels: string[], description?: string | null) => repoLabel(labels) ?? repoLine(description);

export type Marked = NonNullable<Tracker["markerTickets"]>;

/** A cut-off search (`cut` says how) may hide tender's own ticket behind a stranger's, so it throws unless one of tender's was read. */
export async function markOwn(exact: { url: string; body: string; by?: string }[], viewer: () => Promise<string>, cut?: string | false) {
  const me = exact.length ? await viewer() : "";
  const found = exact.map(({ by, ...t }) => ({ ...t, own: by === me }));
  if (cut && !found.some((t) => t.own)) throw new Error(`${cut}, none read is tender's own; cannot rule out a duplicate`);
  return found;
}

const MAX_WAIT_MS = 60_000;
/** One request, body included; a read of many pages gets it for each. */
export const REQUEST_MS = 60_000;

/** A read's 429 waits as told (at most a minute) and is retried once; a write's is not, so it never outlives its caller's guard. */
export async function restJson(io: Io, name: string, base: string, path: string, init: { method: string; headers: Record<string, string>; body?: object }, mutate = init.method !== "GET", wait = (ms: number) => Bun.sleep(ms)): Promise<any> {
  if (mutate) io.log(`${io.dry ? "dry: " : ""}${name} ${init.method} ${path}${init.body ? ` ${JSON.stringify(init.body)}` : ""}`);
  if (mutate && io.dry) return {};
  const send = () => io.fetch(`${base}${path}`, { method: init.method, headers: init.headers, ...(init.body && { body: JSON.stringify(init.body) }), signal: AbortSignal.timeout(REQUEST_MS) });
  let r = await send();
  if (r.status === 429) {
    const ms = retryAfter(r, Date.now());
    if (mutate || ms === undefined || ms > MAX_WAIT_MS) throw new Error(`${name} 429: rate limited${ms === undefined ? "" : `, retry in ${Math.ceil(ms / 1000)}s`}`);
    await wait(ms);
    r = await send();
  }
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`${name} ${r.status}: ${truncate(text, 300)}`), { response: { status: r.status, text } });
  return text ? JSON.parse(text) : {};
}

/** The list `answer[key]`; one that is missing throws, since read as empty it would pass for "nothing there". */
export function listIn(answer: any, key: string, what: string): any[] {
  if (!Array.isArray(answer?.[key])) throw new Error(`${what}: the answer has no ${key} list`);
  return answer[key];
}

/** Throws once a server hands out the same page place twice, as following it would never end. */
export function newPlaces(what: string) {
  const seen = new Set<string>();
  return (place: string) => {
    if (seen.has(place)) throw new Error(`${what}: the server gave the same page twice`);
    seen.add(place);
    return place;
  };
}

/** For trackers whose comments take no Markdown; a tender marker that dropping marks would form is broken. */
export function plainText(md: string) {
  const parts: string[] = [];
  let at = 0;
  // A fence closes with its own run of ``` or ~~~, or runs to the end.
  for (const m of md.matchAll(/^(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?^\1[ \t]*$|[\s\S]*$)/gm)) {
    parts.push(flatten(md.slice(at, m.index)), m[0]);
    at = m.index + m[0].length;
  }
  const own = new Set(md.split("\n"));
  return [...parts, flatten(md.slice(at))].join("").split("\n").map((l) => (own.has(l) ? l : defang(l))).join("\n");
}

// Each pass stays linear on long text: an opener with no closer settles the later ones that would look for the same closer.
function flatten(text: string) {
  const urls: string[] = [];
  const keep = (url: string) => `\0${urls.push(url) - 1}\0`;
  return text
    .replaceAll("\0", "")
    .replace(/!?\[([^\]\n]*)(?:\]\((?:<?([^)\s>]+)>?(?:\s+"[^"]*")?\)|[^)\s>]*\]))?/g, (all, label: string, url?: string) => (!url ? all : label && label !== url ? `${label} (${keep(url)})` : keep(url)))
    .replace(/<(https?:\/\/[^>\s]+)(>?)/g, (all, url: string, end: string) => (end ? keep(url) : all))
    .replace(/https?:\/\/[^\s<>()\0]+/g, keep)
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/[^\n]+/g, unbold)
    .replace(/(^|[^\w*_])([*_])(?=\S)([^\n*_]*?\S)\2(?![\w*_])/g, "$1$3")
    .replace(/~~(?=\S)([^\n~]*?\S)~~/g, "$1")
    .replace(/\0(\d+)\0/g, (_, n: string) => urls[Number(n)]!);
}

function unbold(line: string) {
  const open = /(?:^|[^\w*_])(\*\*|__)(?=\S)/g;
  const closers: Record<string, RegExp> = { "**": /(?<=\S)\*\*(?![\w*_])/g, __: /(?<=\S)__(?![\w*_])/g };
  let [out, at] = ["", 0];
  for (let o; (o = open.exec(line)); ) {
    const close = closers[o[1]!];
    if (!close) continue;
    close.lastIndex = open.lastIndex + 1;
    const c = close.exec(line);
    if (!c) {
      delete closers[o[1]!];
      continue;
    }
    out += line.slice(at, open.lastIndex - 2) + line.slice(open.lastIndex, c.index);
    at = open.lastIndex = close.lastIndex;
  }
  return out + line.slice(at);
}
