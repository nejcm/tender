import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Io, Ticket, Tracker } from "../types";
import { clean, put, readRun, readIn, strip } from "../util";

export interface Finding {
  title: string;
  body: string;
}
export const MAX_FINDINGS = 5;
const MAX_FINDINGS_BYTES = 64 * 1024;

const MAX_FILED_BYTES = 16 * 1024;

// Percent-escape runs decoded as UTF-8 until stable, NFKC, default-ignorables dropped, ideographic dots as `.`.
const normalized = (w: string) => {
  for (let p = ""; p !== w; ) [p, w] = [w, w.replace(/(?:%[0-9a-f]{2})+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } })];
  return w.normalize("NFKC").replace(/\p{DI}/gu, "").replace(/[\u3002\uff0e\uff61]/g, ".");
};
const host = (u: string) => { try { return new URL(u).hostname; } catch { return ""; } };
const linearLink = (w: string) =>
  /linear\.app/i.test(normalized(w)) ||
  [w, ...[...w.matchAll(/http/gi)].map((m) => w.slice(m.index))].some((c) => [host(c), host(`https://${c}`)].some((h) => h.endsWith("linear.app")));
// Linear turns its profile URLs into mentions, so a word that resolves to linear.app is replaced whole (never decoded,
// which could reintroduce controls); a zero-width space follows `@`. So filing pings no one.
export const unmention = (s: string) => s.replace(/\S+/g, (w) => (linearLink(w) ? "[linear[.]app link removed]" : w)).replace(/(?<!\w)@(?=\w)/g, "@\u200b");

/** Untrusted ticket text: one-line title of at most 120 chars, body of at most 4000, controls stripped, mentions and Linear links neutralized. */
export const sanitized = (title: string, body: string) => ({
  title: unmention(clean(title, 120)).slice(0, 120),
  body: unmention(body.split("\n").map((l) => strip(l).trimEnd()).join("\n").trim().slice(0, 4000)).slice(0, 4000),
});

/** Validates the agent-written findings file and sanitizes each entry; it is untrusted, so a wrong shape throws. */
export function parseFindings(raw: string): Finding[] {
  const a = JSON.parse(raw);
  if (!Array.isArray(a) || a.length > MAX_FINDINGS) throw new Error(`findings: must be an array of at most ${MAX_FINDINGS}`);
  return a.flatMap((f, i) => {
    const ok = f && typeof f === "object" && Object.keys(f).every((k) => k === "title" || k === "body") && typeof f.title === "string" && typeof (f.body ?? "") === "string";
    if (!ok) throw new Error(`findings[${i}]: invalid`);
    const s = sanitized(f.title, f.body ?? "");
    return s.title ? [s] : [];
  });
}

// url null: the create failed or its result was lost; posted: the linking comment listed it.
interface Filed {
  h: string;
  title: string;
  url: string | null;
  posted: boolean;
}

const HASH = /^[0-9a-f]{64}$/;
const issueUrl = (u: string, origin: string) =>
  u.startsWith(`${origin}/`) && /^\/(?:[\w.-]+\/(?:[\w.-]+\/issues\/\d+|issue\/[A-Za-z0-9]+-\d+(?:\/[\w-]*)?)|(?:[\w.-]+\/)*browse\/[A-Z][A-Z0-9_]*-\d+)$/.test(u.slice(origin.length));

// The sidecar is tender-written and outside the sandbox; still, anything off throws, so nothing is filed or posted (fail closed).
function readFiled(dir: string, id: string, origin: string): Filed[] {
  const raw = readIn(dir, `${id}.findings`, MAX_FILED_BYTES);
  if (raw === undefined) return [];
  const a = JSON.parse(raw);
  const ok = (r: any) =>
    (typeof r === "string" && HASH.test(r)) ||
    (r && typeof r.h === "string" && HASH.test(r.h) && typeof r.title === "string" && r.title.length <= 120 && (r.url === null || (typeof r.url === "string" && issueUrl(r.url, origin))) && typeof r.posted === "boolean");
  if (!Array.isArray(a) || a.length > MAX_FINDINGS || !a.every(ok)) throw new Error(`${id}.findings: invalid`);
  // Older sidecars hold bare hashes, already linked.
  return a.map((r) => (typeof r === "string" ? { h: r, title: "", url: null, posted: true } : r));
}

const hashOf = (f: Finding) => createHash("sha256").update(`${f.title}\n${f.body}`).digest("hex");

// Each entry is recorded before its create and never removed: a crash or lost response loses a finding rather than filing it twice.
export async function fileFindings(t: Ticket, tr: Tracker, io: Io, dir: string) {
  // The hub files no tickets for a host whose writes it sends.
  if (tr.outbox) return;
  const file = join(dir, `${t.id}.findings`);
  const origin = new URL(t.url).origin;
  const filed = readFiled(dir, t.id, origin);
  try {
    const raw = readRun(join(dir, t.id), "findings.json", MAX_FINDINGS_BYTES);
    for (const f of raw === undefined ? [] : parseFindings(raw)) {
      const h = hashOf(f);
      if (filed.some((r) => r.h === h)) continue;
      if (filed.length >= MAX_FINDINGS) return io.log(`findings ${t.id}: ${MAX_FINDINGS} already filed, rest ignored`);
      const r: Filed = { h, title: f.title, url: null, posted: false };
      filed.push(r);
      put(io, file, JSON.stringify(filed));
      const body = `${f.body}\n\n---\nFiled by tender from the agent session on ${t.id} (${t.url}): agent-written, not reviewed by a human.`.trimStart();
      const url = await tr.createTicket(t, f.title, body);
      if (issueUrl(url, origin)) r.url = url;
      else io.log(`findings ${t.id}: unexpected ticket URL ${clean(url)}, recorded as not confirmed filed`);
      put(io, file, JSON.stringify(filed));
    }
  } finally {
    if (filed.some((r) => !r.posted)) await postLinks(t, tr, io, file, filed);
  }
}

const LINKS = "out-of-scope findings from this session, filed as new tickets (not picked up automatically):";

// The marker line lets a retry see a comment that posted though its response or the sidecar write was lost. Reads aw's pre-rename comments too.
async function postLinks(t: Ticket, tr: Tracker, io: Io, file: string, filed: Filed[]) {
  const seen = new Set(
    (await tr.comments(t, 0)).filter((c) => ["aw", "tender"].some((p) => c.body.trimStart().startsWith(`${p}: ${LINKS}`))).flatMap((c) => [...c.body.matchAll(/^(?:aw|tender)-findings((?: [0-9a-f]{12})+)[ \t]*$/gm)].flatMap((m) => m[1]!.trim().split(" "))),
  );
  for (const r of filed) if (seen.has(r.h.slice(0, 12))) r.posted = true;
  const pending = filed.filter((r) => !r.posted);
  if (pending.length) {
    const lines = pending.map((r) => `- ${r.url ? `${r.url} ` : "not confirmed filed: "}${unmention(clean(r.title, 120))}`);
    const marker = `tender-findings ${pending.map((r) => r.h.slice(0, 12)).join(" ")}`;
    await tr.comment(t, `${LINKS}\n${lines.join("\n")}\n\n${marker}`);
    for (const r of pending) r.posted = true;
  }
  put(io, file, JSON.stringify(filed));
}
