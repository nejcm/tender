import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Adapter, adapter, adapterOf, adapters, type SourceBase } from "../trackers";
import { NATIVE } from "../trackers/tender";
import type { Io, Ticket, Tracker } from "../types";
import { can, clean, put, readRun, readIn, strip } from "../util";

export interface Finding {
  title: string;
  body: string;
}
export const MAX_FINDINGS = 5;
const MAX_FINDINGS_BYTES = 64 * 1024;

const MAX_FILED_BYTES = 16 * 1024;

// The destination tracker's mention and link escaping, then a zero-width space after `@`, so posting pings no one.
export const unmention = (s: string, to?: string) => (adapter(to ?? "")?.escape?.(s) ?? s).replace(/(?<!\w)@(?=\w)/g, "@\u200b");

/** Untrusted ticket text: one-line title of at most 120 chars, body of at most 4000, controls stripped, mentions and the links tracker `to` would turn into mentions neutralized. */
export const sanitized = (title: string, body: string, to?: string) => ({
  title: unmention(clean(title, 120), to).slice(0, 120),
  body: unmention(body.split("\n").map((l) => strip(l).trimEnd()).join("\n").trim().slice(0, 4000), to).slice(0, 4000),
});

/** Validates the agent-written findings file and sanitizes each entry; it is untrusted, so a wrong shape throws. */
export function parseFindings(raw: string, to?: string): Finding[] {
  const a = JSON.parse(raw);
  if (!Array.isArray(a) || a.length > MAX_FINDINGS) throw new Error(`findings: must be an array of at most ${MAX_FINDINGS}`);
  return a.flatMap((f, i) => {
    const ok = f && typeof f === "object" && Object.keys(f).every((k) => k === "title" || k === "body") && typeof f.title === "string" && typeof (f.body ?? "") === "string";
    if (!ok) throw new Error(`findings[${i}]: invalid`);
    const s = sanitized(f.title, f.body ?? "", to);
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
const originOf = (u: string) => (URL.canParse(u) ? new URL(u).origin : undefined);
// On the parent's origin when it has one, with a ticket path of `s`'s tracker (any tracker's without `s`), or a URL `s`'s tracker returns for a ticket.
const issueUrl = (u: string, t: Ticket, s?: SourceBase) => {
  const origin = originOf(t.url);
  if (origin !== undefined && !u.startsWith(`${origin}/`)) return false;
  const shaped = (a?: Adapter) => origin !== undefined && !!a?.issuePath?.test(u.slice(origin.length));
  const from = s && adapter(s.tracker)?.fromUrl;
  return (s ? shaped(adapter(s.tracker)) : adapters().some(shaped)) || (!!from && from(s, u, t.repo ?? "") !== undefined);
};

// The sidecar is tender-written and outside the sandbox; still, anything off throws, so nothing is filed or posted (fail closed).
function readFiled(dir: string, t: Ticket, s?: SourceBase): Filed[] {
  const id = t.id;
  const raw = readIn(dir, `${id}.findings`, MAX_FILED_BYTES);
  if (raw === undefined) return [];
  const a = JSON.parse(raw);
  const ok = (r: any) =>
    r && typeof r.h === "string" && HASH.test(r.h) && typeof r.title === "string" && r.title.length <= 120 && (r.url === null || (typeof r.url === "string" && issueUrl(r.url, t, s))) && typeof r.posted === "boolean";
  if (!Array.isArray(a) || a.length > MAX_FINDINGS || !a.every(ok)) throw new Error(`${id}.findings: invalid`);
  return a;
}

const hashOf = (f: Finding) => createHash("sha256").update(`${f.title}\n${f.body}`).digest("hex");

// Each entry is recorded before its create and never removed: a crash or lost response loses a finding rather than filing it twice.
export async function fileFindings(t: Ticket, tr: Tracker, io: Io, dir: string, s?: SourceBase) {
  // The hub files no tickets for a host whose writes it sends.
  if (s?.name === NATIVE.name || !can(io, tr, s?.name ?? tr.describe(), "findings filing", "createTicket") || tr.outbox) return;
  const file = join(dir, `${t.id}.findings`);
  const filed = readFiled(dir, t, s);
  const to = adapterOf(t.id, s)?.system;
  try {
    const raw = readRun(join(dir, t.id), "findings.json", MAX_FINDINGS_BYTES);
    for (const f of raw === undefined ? [] : parseFindings(raw, to)) {
      const h = hashOf(f);
      if (filed.some((r) => r.h === h)) continue;
      if (filed.length >= MAX_FINDINGS) return io.log(`findings ${t.id}: ${MAX_FINDINGS} already filed, rest ignored`);
      const r: Filed = { h, title: f.title, url: null, posted: false };
      filed.push(r);
      put(io, file, JSON.stringify(filed));
      const body = `${f.body}\n\n---\nFiled by tender from the agent session on ${t.id} (${t.url}): agent-written, not reviewed by a human.`.trimStart();
      const url = await tr.createTicket(t, f.title, body);
      if (issueUrl(url, t, s)) r.url = url;
      else io.log(`findings ${t.id}: unexpected ticket URL ${clean(url)}, recorded as not confirmed filed`);
      put(io, file, JSON.stringify(filed));
    }
  } finally {
    if (filed.some((r) => !r.posted)) await postLinks(t, tr, io, file, filed, to);
  }
}

const LINKS = "out-of-scope findings from this session, filed as new tickets (not picked up automatically):";

// The marker line lets a retry see a comment that posted though its response or the sidecar write was lost.
async function postLinks(t: Ticket, tr: Tracker, io: Io, file: string, filed: Filed[], to?: string) {
  const seen = new Set(
    (await tr.comments(t, 0)).filter((c) => c.body.trimStart().startsWith(`tender: ${LINKS}`)).flatMap((c) => [...c.body.matchAll(/^tender-findings((?: [0-9a-f]{12})+)[ \t]*$/gm)].flatMap((m) => m[1]!.trim().split(" "))),
  );
  for (const r of filed) if (seen.has(r.h.slice(0, 12))) r.posted = true;
  const pending = filed.filter((r) => !r.posted);
  if (pending.length) {
    const lines = pending.map((r) => `- ${r.url ? `${r.url} ` : "not confirmed filed: "}${unmention(clean(r.title, 120), to)}`);
    const marker = `tender-findings ${pending.map((r) => r.h.slice(0, 12)).join(" ")}`;
    await tr.comment(t, `${LINKS}\n${lines.join("\n")}\n\n${marker}`);
    for (const r of pending) r.posted = true;
  }
  put(io, file, JSON.stringify(filed));
}
