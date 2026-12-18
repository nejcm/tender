import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Worker } from "../node/worker";
import { adapter } from "../trackers";
import { refused, savedType } from "./phases";
import { MAX_ARTIFACT } from "../protocol";
import type { Io, Ticket } from "../types";
import { clean, put, readRun, readIn, strip } from "../util";
import { invalidRunFile } from "../warnings";

export interface Finding {
  title: string;
  body: string;
  /** The agent's classification, unchecked: only a key lookup in the configured types may use it. */
  type?: unknown;
}
export const MAX_FINDINGS = 5;
/** The labels the hub files a finding with: 1-100 characters of well-formed UTF-16, trimmed, with no control or line-break characters. */
export const fileableLabel = (l: string) => l.isWellFormed() && l.length >= 1 && l.length <= 100 && l === l.trim() && !/[\p{Cc}\u2028\u2029]/u.test(l);
const MAX_FINDINGS_BYTES = 64 * 1024;

const MAX_SENT_BYTES = 16 * 1024;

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
    const ok = f && typeof f === "object" && Object.keys(f).every((k) => ["title", "body", "type"].includes(k)) && typeof f.title === "string" && typeof (f.body ?? "") === "string";
    if (!ok) throw new Error(`findings[${i}]: invalid`);
    const s = sanitized(f.title, f.body ?? "", to);
    return s.title ? [{ ...s, ...(f.type !== undefined && { type: f.type }) }] : [];
  });
}

const hashOf = (f: Finding) => createHash("sha256").update(`${f.title}\n${f.body}`).digest("hex");

// The hashes sent, so a finding goes to the hub once; the hub files each content once whatever is sent.
function readSent(dir: string, id: string): string[] {
  const raw = readIn(dir, `${id}.findings`, MAX_SENT_BYTES);
  if (raw === undefined) return [];
  const a = JSON.parse(raw);
  if (!Array.isArray(a) || a.length > MAX_FINDINGS || !a.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) throw new Error(`${id}.findings: invalid`);
  return a;
}

/** Sends the agent's out-of-scope findings to the hub, which files each once on its ticket's tracker and links it from the ticket. */
export async function fileFindings(t: Ticket & { repo: string }, io: Io, dir: string, worker: Pick<Worker, "attach">) {
  if (!t.hub?.filing) return;
  const raw = readRun(join(dir, t.id), "findings.json", MAX_FINDINGS_BYTES);
  if (raw === undefined) return;
  const file = join(dir, `${t.id}.findings`);
  const sent = readSent(dir, t.id);
  const labels = savedType(dir, t.id, invalidRunFile(io, t.repo, t.id, "type"))?.labels ?? {};
  for (const { type, ...f } of parseFindings(raw)) {
    const h = hashOf(f);
    if (sent.includes(h)) continue;
    if (sent.length >= MAX_FINDINGS) return io.log(`findings ${t.id}: ${MAX_FINDINGS} already sent, rest ignored`);
    const typed = typeof type === "string" && Object.hasOwn(labels, type) ? labels[type] : undefined;
    const unfit = typed === undefined ? undefined : !fileableLabel(typed) ? "is not 1-100 trimmed characters of well-formed text without control characters" : JSON.stringify({ ...f, label: typed }).length > MAX_ARTIFACT ? `would take the finding over ${MAX_ARTIFACT} characters of JSON` : undefined;
    const label = unfit ? undefined : typed;
    if (type !== undefined && typed === undefined) io.log(`finding ${t.id}: type ${clean(String(JSON.stringify(type)), 40)} is not a configured type, filed without a label`);
    if (unfit) io.log(`finding ${t.id}: label ${clean(JSON.stringify(typed), 120)} of type ${clean(String(type), 40)} ${unfit}, filed without a label`);
    await worker.attach(t.repo, t.id, "finding", { ...f, ...(label && { label }) }).catch((e) => refused(io, `finding ${t.id}`, e));
    sent.push(h);
    put(io, file, JSON.stringify(sent));
  }
}
