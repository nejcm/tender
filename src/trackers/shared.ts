import type { Io } from "../types";

const REPO_LINE = /^repo:[ \t]*([^\r\n]*?)[ \t\r]*$/im;

const repoLabel = (labels: string[]) => labels.find((x) => /^repo:/i.test(x))?.slice(5).trim();
// Markdown trackers may send `my_repo` as `my\_repo`; with a code fence anywhere, escapes may be literal, so keep them.
function repoLine(t?: string | null) {
  const repo = REPO_LINE.exec(t ?? "")?.[1];
  return repo === undefined || /```|~~~/.test(t!) ? repo : repo.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

/** Untrusted repo string named by the ticket itself: its `repo:` label, else the first `repo:` line of its description. */
export const ticketRepo = (labels: string[], description?: string | null) => repoLabel(labels) ?? repoLine(description);

const MAX_WAIT_MS = 60_000;

function retryAfter(r: Response, now: number) {
  const secs = r.headers.get("retry-after");
  if (secs !== null && /^\d+$/.test(secs.trim())) return Number(secs) * 1000;
  const raw = r.headers.get("x-ratelimit-reset")?.trim() ?? "";
  // A number is a Unix time, in seconds or milliseconds; anything else an HTTP date.
  const reset = /^\d+$/.test(raw) ? Number(raw) * (raw.length > 11 ? 1 : 1000) : Date.parse(raw);
  return Number.isNaN(reset) ? undefined : Math.max(0, reset - now);
}

/** A JSON REST call of `base` + `path`, named `name` in logs and errors. A mutation is logged, and skipped in dry runs; a read's 429 waits as told (at most a minute) and is retried once; a write's is not, so it never outlives its caller's guard. */
export async function restJson(io: Io, name: string, base: string, path: string, init: { method: string; headers: Record<string, string>; body?: object }, mutate = init.method !== "GET", wait = (ms: number) => Bun.sleep(ms)): Promise<any> {
  if (mutate) io.log(`${io.dry ? "dry: " : ""}${name} ${init.method} ${path}${init.body ? ` ${JSON.stringify(init.body)}` : ""}`);
  if (mutate && io.dry) return {};
  const send = () => io.fetch(`${base}${path}`, { method: init.method, headers: init.headers, ...(init.body && { body: JSON.stringify(init.body) }) });
  let r = await send();
  if (r.status === 429) {
    const ms = retryAfter(r, Date.now());
    if (mutate || ms === undefined || ms > MAX_WAIT_MS) throw new Error(`${name} 429: rate limited${ms === undefined ? "" : `, retry in ${Math.ceil(ms / 1000)}s`}`);
    await wait(ms);
    r = await send();
  }
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`${name} ${r.status}: ${text.slice(0, 300)}`), { response: { status: r.status, text } });
  return text ? JSON.parse(text) : {};
}

/** Markdown as plain text for trackers whose comments take no Markdown: fenced code and link URLs kept, emphasis markers and heading marks dropped. */
export function plainText(md: string) {
  const parts: string[] = [];
  let at = 0;
  // A fence closes with its own run of ``` or ~~~, or runs to the end.
  for (const m of md.matchAll(/^(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?^\1[ \t]*$|[\s\S]*$)/gm)) {
    parts.push(flatten(md.slice(at, m.index)), m[0]);
    at = m.index + m[0].length;
  }
  return [...parts, flatten(md.slice(at))].join("");
}

function flatten(text: string) {
  const urls: string[] = [];
  const keep = (url: string) => `\0${urls.push(url) - 1}\0`;
  return text
    .replace(/!?\[([^\]\n]*)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g, (_, label: string, url: string) => (label && label !== url ? `${label} (${keep(url)})` : keep(url)))
    .replace(/<(https?:\/\/[^>\s]+)>/g, (_, url: string) => keep(url))
    .replace(/https?:\/\/[^\s<>()\0]+/g, keep)
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/(^|[^\w*_])(\*\*|__)(?=\S)([^\n]*?\S)\2(?![\w*_])/g, "$1$3")
    .replace(/(^|[^\w*_])([*_])(?=\S)([^\n*_]*?\S)\2(?![\w*_])/g, "$1$3")
    .replace(/~~(?=\S)([^\n~]*?\S)~~/g, "$1")
    .replace(/\0(\d+)\0/g, (_, n: string) => urls[Number(n)]!);
}
