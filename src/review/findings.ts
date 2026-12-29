import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Worker } from "../node/worker";
import { adapter } from "../trackers";
import { refused, savedType } from "./phases";
import { FINDINGS_CAP, MAX_ARTIFACT, MAX_FINDINGS } from "../protocol";
import { redact } from "../redact";
import type { Io, RunnerTracker, Ticket } from "../types";
import { clean, NO_RUN_DIR, put, readRun, readIn, runMtime, strip, truncate } from "../util";
import { invalidRunFile } from "../warnings";

export interface Finding {
  title: string;
  body: string;
  /** The agent's classification, unchecked: only a key lookup in the configured types may use it. */
  type?: unknown;
}
export const fileableLabel = (l: string) => l.isWellFormed() && l.length >= 1 && l.length <= 100 && l === l.trim() && !/[\p{Cc}\u2028\u2029]/u.test(l);
const MAX_FINDINGS_BYTES = 64 * 1024;

const MAX_SENT_BYTES = 16 * 1024;

export const unmention = (s: string, to?: string) => (adapter(to ?? "")?.escape?.(s) ?? s).replace(/(?<!\w)@(?=\w)/g, "@\u200b");

export const sanitized = (title: string, body: string, to?: string) => ({
  title: truncate(unmention(clean(title, 120), to), 120),
  body: truncate(unmention(truncate(body.split("\n").map((l) => strip(l).trimEnd()).join("\n").trim(), 4000), to), 4000),
});

/** Agent-written, so untrusted: a wrong shape throws. */
export function parseFindings(raw: string, to?: string): Finding[] {
  let a: any;
  try {
    a = JSON.parse(raw);
  } catch {
    // The parser's own message quotes the agent's text.
    throw new Error("findings: must be JSON");
  }
  if (!Array.isArray(a) || a.length > FINDINGS_CAP) throw new Error(`findings: must be an array of at most ${FINDINGS_CAP}`);
  return a.flatMap((f, i) => {
    const ok = f && typeof f === "object" && Object.keys(f).every((k) => ["title", "body", "type"].includes(k)) && typeof f.title === "string" && typeof (f.body ?? "") === "string";
    if (!ok) throw new Error(`findings[${i}]: invalid`);
    const s = sanitized(redact(f.title), redact(f.body ?? ""), to);
    return s.title ? [{ ...s, ...(f.type !== undefined && { type: f.type }) }] : [];
  });
}

const hashOf = (f: Finding) => createHash("sha256").update(`${f.title}\n${f.body}`).digest("hex");

// Only saves a call when the hub files: it files each content once whatever is sent. Listed ones are deduplicated only here, so per runner.
function readSent(dir: string, id: string): string[] {
  const raw = readIn(dir, `${id}.findings`, MAX_SENT_BYTES);
  if (raw === undefined) return [];
  const a = JSON.parse(raw);
  if (!Array.isArray(a) || a.length > FINDINGS_CAP || !a.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) throw new Error(`${id}.findings: invalid`);
  return a;
}

class BadFindings extends Error {}
const agentFile = <T>(read: () => T) => {
  try {
    return read();
  } catch (e) {
    // An errno message names /proc/self/fd/<n> or host paths.
    throw new BadFindings((e as NodeJS.ErrnoException).code ?? (e as Error).message.replace(/^findings(\.json)?: /, ""));
  }
};

/** For what `fileFindings` threw: a file it could not take is told once per write of it. Throws `e` again, to log. */
export async function tellUnfiled(t: Ticket, tr: Pick<RunnerTracker, "comment">, io: Io, dir: string, e: unknown): Promise<never> {
  // `.tender/run` is no directory, so there is no file to tell of.
  if (e instanceof BadFindings && e.message !== NO_RUN_DIR) {
    const file = `${t.id}.unfiled`;
    const seen = `${e.message}\n${runMtime(join(dir, t.id), "findings.json")}`;
    if (readIn(dir, file, MAX_SENT_BYTES) !== seen) {
      await tr.comment(t, `findings from agent not filed (.tender/run/findings.json: ${e.message}); the file is in the session's clone`);
      put(io, join(dir, file), seen);
    }
  }
  throw e;
}

export async function fileFindings(t: Ticket & { repo: string }, io: Io, dir: string, worker: Pick<Worker, "attach" | "track">) {
  if (!t.hub) return;
  const raw = agentFile(() => readRun(join(dir, t.id), "findings.json", MAX_FINDINGS_BYTES));
  if (raw === undefined) return;
  const file = join(dir, `${t.id}.findings`);
  const sent = readSent(dir, t.id);
  if (!t.hub.filing) {
    const fresh = [...new Map(agentFile(() => parseFindings(raw)).map((f) => [hashOf(f), f]))].filter(([h]) => !sent.includes(h));
    const listed = fresh.slice(0, Math.max(0, MAX_FINDINGS - sent.length));
    const over = () => fresh.length > listed.length && io.log(`findings ${t.id}: ${MAX_FINDINGS} already sent, rest ignored`);
    if (!listed.length) return void over();
    const text = listed.map(([, f]) => sanitized(f.title, f.body, t.hub!.system)).map((f) => `**${f.title}**${f.body && `\n\n${f.body}`}`);
    await worker.track(t.repo, t.id, { op: "comment", body: ["out-of-scope findings from this session, not fixed and not filed as tickets:", ...text].join("\n\n"), escape: true });
    put(io, file, JSON.stringify([...sent, ...listed.map(([h]) => h)]));
    return void over();
  }
  const labels = savedType(dir, t.id, invalidRunFile(io, t.repo, t.id, "type"))?.labels ?? {};
  for (const { type, ...f } of agentFile(() => parseFindings(raw))) {
    const h = hashOf(f);
    if (sent.includes(h)) continue;
    if (sent.length >= t.hub.filing) return io.log(`findings ${t.id}: ${t.hub.filing} already sent, rest ignored`);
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
