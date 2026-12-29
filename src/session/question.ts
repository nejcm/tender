import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENTS, type AgentName, recordedAgent } from "../agents";
import type { Lookup } from "../agents/agent";
import { stamp } from "../ui/tail";
import { resolve, type State } from "./state";
import type { Io, NotifyAbout, RunnerTracker, Ticket, TicketComment } from "../types";
import { attr, INVISIBLE, mtime, strip, put, quote, read, readRun, remove, removeRun, runMtime, step, SYSTEMD, write, writeRun, truncate } from "../util";

const MAX_QUESTION_BYTES = 64 * 1024;
export const MAX_QUESTION_CHARS = 8000;
const MAX_ANSWER_CHARS = 8000;
const MAX_HISTORY_CHARS = 32_000;
const OWN = /^\s*tender:\s*/i;
export const POINTER = "Your question was answered by the operator: read .tender/run/answer.md";
export const MESSAGE_POINTER = "The operator commented on the ticket: read .tender/run/message.md";
export const INTERRUPT_POINTER = "The operator interrupted you with a comment on the ticket: read .tender/run/message.md";
export const EARLY_PR_POINTER = "The operator commented on the ticket before tender took your PR file: read .tender/run/message.md, push what it changes, then write .tender/run/pr.md again";
export const HUB_POINTER = "New messages on this task: read .tender/run/message.md";
const INTERRUPT_PAUSE_MS = 300;

export interface QuestionSidecar {
  hash: string;
  postedAt: number;
  mtime?: number;
  askId?: number;
  answerId?: string;
  /** Its answer could not be written, which the ticket was told. */
  unwritten?: boolean;
}

export function byOperator(authors: string[]) {
  const allowed = new Set(authors.map((a) => a.toLowerCase()));
  return (c: TicketComment) => !!c.author && allowed.has(c.author.toLowerCase()) && !/^\s*tender:/i.test(c.body);
}

export const fromOperator = (c: TicketComment) => (c.trust === "owner" || c.trust === "allowlisted") && !OWN.test(c.body);
/** An operator comment's `from`; some trackers name its author only by id. */
export const authorAttr = (c: TicketComment) => attr(c.author ?? "operator");

export function readQuestionSidecar(file: string): QuestionSidecar | undefined {
  if (!existsSync(file)) return undefined;
  const o = JSON.parse(readFileSync(file, "utf8"));
  if (!o || typeof o.hash !== "string" || !Number.isFinite(o.postedAt) || (o.askId !== undefined && !Number.isSafeInteger(o.askId)) || (o.mtime !== undefined && !Number.isFinite(o.mtime)) || (o.answerId !== undefined && typeof o.answerId !== "string")) throw new Error(`${file}: invalid`);
  return o;
}

function readSteer(file: string): number {
  const o = JSON.parse(readFileSync(file, "utf8"));
  if (!Number.isSafeInteger(o?.seq)) throw new Error(`${file}: invalid`);
  return o.seq;
}

export const givenComments = (dir: string, id: string) => (existsSync(join(dir, `${id}.steer`)) ? readSteer(join(dir, `${id}.steer`)) : undefined);

/** Blank counts as none; one that cannot be read throws. */
export const readQuestion = (wt: string) => readRun(wt, "question.md", MAX_QUESTION_BYTES)?.replace(/\r\n?/g, "\n").trim();
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** An unreadable sidecar counts as none. */
export function openQuestion(dir: string, id: string) {
  try {
    const q = readQuestionSidecar(join(dir, `${id}.question`));
    return !!q && q.answerId === undefined;
  } catch {
    return false;
  }
}

export async function stillWaits(dir: string, id: string, ms: number, state: () => Promise<State>, hub: (askId: number) => Promise<TicketComment | undefined>) {
  const q = readQuestionSidecar(join(dir, `${id}.question`));
  if (q?.askId === undefined || q.answerId !== undefined || Date.now() - q.postedAt < ms) return false;
  const text = readQuestion(join(dir, id));
  return !!text && hashOf(text) === q.hash && !(await hub(q.askId)) && (await state()) === "idle";
}

// The hub has the answer and nobody would hear that the session does not, so the ticket is told, once per ask.
async function writeAnswer(t: Ticket, tr: RunnerTracker, io: Io, dir: string, q: QuestionSidecar, text: string) {
  try {
    if (!io.dry) writeRun(join(dir, t.id), "answer.md", text);
  } catch (e) {
    if (!q.unwritten) {
      await tr.comment(t, `the answer could not be written to .tender/run/answer.md (${(e as NodeJS.ErrnoException).code ?? (e as Error).message.replace(/^answer\.md: /, "")}); tender tries again at every poll`);
      put(io, join(dir, `${t.id}.question`), JSON.stringify({ ...q, unwritten: true } satisfies QuestionSidecar));
    }
    throw e;
  }
}

/** answer.md goes first: once answerId is recorded the hub is not asked again. */
export async function takeAnswer(t: Ticket, tr: RunnerTracker, io: Io, dir: string, hub: (askId: number) => Promise<TicketComment | undefined>) {
  const { id } = t;
  const file = join(dir, `${id}.question`);
  const q = readQuestionSidecar(file);
  if (q?.askId === undefined) return false;
  const wt = join(dir, id);
  const text = readQuestion(wt);
  const asked = text && hashOf(text) === q.hash ? text : undefined;
  if (q.answerId === undefined) {
    const a = await hub(q.askId);
    if (!a) return false;
    io.log(`${io.dry ? "dry: " : ""}answer ${id} from ${a.author} to ${wt}/.tender/run/answer.md`);
    await writeAnswer(t, tr, io, dir, q, `${asked ? `<question ticket="${id}">\n${asked.replace(/<(\s*\/?\s*)(question|answer)\b/gi, "&lt;$1$2")}\n</question>\n` : ""}${answerFrame(a, id)}`);
    put(io, file, JSON.stringify({ ...q, answerId: a.id } satisfies QuestionSidecar));
  }
  if (!io.dry && asked) removeRun(wt, "question.md");
  return true;
}

// The hub `ask` goes first, under a key that replays; the sidecar then marks it sent.
export async function syncQuestion(t: Ticket, tr: RunnerTracker, io: Io, dir: string, wt: string, ask: (question: string, round: string) => Promise<number | undefined>, answered: (askId: number) => Promise<unknown>, about: NotifyAbout = { title: t.title, url: t.url }, alertLine?: (question: string) => string | undefined) {
  let text: string | undefined;
  try {
    text = readQuestion(wt);
  } catch (e) {
    // Unread, so keyed by its mtime: a rewrite is reported again. An errno message names /proc/self/fd/<n> or host paths.
    const why = (e as NodeJS.ErrnoException).code ?? (e as Error).message.replace(/^question\.md: /, "");
    return unposted(t, tr, io, dir, hashOf(`${why}\n${runMtime(wt, "question.md")}`), why, about);
  }
  if (!text) return;
  const hash = hashOf(text);
  const bad = text.length > MAX_QUESTION_CHARS ? `over ${MAX_QUESTION_CHARS} chars (${text.length}); shorten .tender/run/question.md` : /[^\P{Cc}\n\t]|[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(text) ? "control characters" : undefined;
  if (bad) return unposted(t, tr, io, dir, hash, bad, about);
  remove(io, join(dir, `${t.id}.unposted`));
  const file = join(dir, `${t.id}.question`);
  const prev = readQuestionSidecar(file);
  if (prev?.hash === hash && prev.answerId === undefined) return;
  // A rewrite after the hub took an answer would hide it from deliverAnswer, which looks it up by the sidecar's ask id.
  if (prev?.askId !== undefined && prev.answerId === undefined && (await answered(prev.askId))) return;
  // The round is the file's generation, its mtime, so a lost sidecar asks again under the same key; the same file asked again after its answer adds that answer.
  const at = runMtime(wt, "question.md");
  const askId = await ask(text, `${at}${prev?.mtime === at && prev?.answerId ? `:${prev.answerId}` : ""}`);
  const postedAt = Math.max(Date.now(), prev?.postedAt ?? 0);
  put(io, file, JSON.stringify({ hash, postedAt, ...(at !== undefined && { mtime: at }), ...(askId !== undefined && { askId }) } satisfies QuestionSidecar));
  const question = alertLine?.(text);
  io.event?.("question", t.repo!, t.id, { round: postedAt }, String(postedAt), { ...about, ...(question && { question }) });
}

// Parks once per question content: the session waits on it, so the operator must hear of it. `<ID>.unposted` is written last, so a failed comment is retried.
async function unposted(t: Ticket, tr: RunnerTracker, io: Io, dir: string, hash: string, why: string, about: NotifyAbout) {
  const file = join(dir, `${t.id}.unposted`);
  if (existsSync(file) && readFileSync(file, "utf8") === hash) return;
  io.log(`question ${t.id}: question.md: ${why}, not posted`);
  await tr.park(t);
  await tr.comment(t, `question from agent not posted (.tender/run/question.md: ${why}); parked, left running`);
  io.event?.("park", t.repo!, t.id, { why: "unposted question" }, `unposted:${hash}`, about);
  put(io, file, hash);
}

/** Ask only for a session with a window, which counts as running whatever its markers say. `raw` gives the feed's own state, where a stale `working` stays; `fresh` reads a feed again that this pass has read. */
export function liveStates(home = homedir(), prepare = (a: AgentName, wts: string[]) => AGENTS[a].live(home, wts)) {
  const feeds = new Map<string, Promise<Lookup>>();
  return async (dir: string, id: string, now = Date.now(), raw = false, fresh = false): Promise<State> => {
    const wt = join(dir, id);
    if (fresh || !feeds.has(wt)) {
      const agent = recordedAgent(dir, id);
      feeds.set(wt, agent ? prepare(agent, [wt]) : Promise.resolve(() => undefined));
    }
    const live = (await feeds.get(wt)!)(wt, mtime(join(dir, `${id}.sh`)) ?? mtime(wt) ?? 0, now);
    return raw ? live?.state ?? "unknown" : resolve("running", live, null, now).state;
  };
}

/** The agent has shown no state (`raw`) and written nothing since launch: its CLI may be at a sign-in menu, where any key picks an entry. */
export function unstarted(dir: string, id: string, raw: State, home = homedir()) {
  const agent = recordedAgent(dir, id);
  const wt = join(dir, id);
  const since = mtime(`${wt}.sh`) ?? mtime(wt) ?? 0;
  // Only a session seen idle is told anything.
  return raw === "unknown" && !!agent && !existsSync(`${wt}.told`) && lastWrite(wt, agent, home, since) < since;
}

/** `stamp` with the agent's stores: an agent's hooks may not report, and it can read idle while a subagent works. 0 when there is none. */
export const lastWrite = (wt: string, agent: AgentName | undefined, home = homedir(), since = 0) =>
  Math.max(stamp(wt, agent, home, since) ?? 0, ...(agent ? AGENTS[agent].transcripts(wt, home).flatMap((f) => [mtime(f) ?? 0, mtime(`${f}-wal`) ?? 0]) : []));

/** What tmux passes to the user's shell with `-c`. Without `exec`, fish stays as the pane's process outside the session's scope, and sweepScopes takes the session for an orphan. */
export const paneCommand = (script: string) => `exec ${quote(script)}`;

// tmux shows the command in double quotes if it has a space or a shell character, with backslashes that differ between versions.
const unquoted = (command: string) => command.replace(/["\\]/g, "");

async function launcherPane(io: Io, win: string, script: string) {
  // The script alone: a window opened by a version without `exec`.
  const ours = [paneCommand(script), script].map(unquoted);
  const panes = (await read(io, ["tmux", "list-panes", "-t", win, "-F", "#{pane_id} #{pane_in_mode} #{pane_start_command}"])).split("\n").map((l) => /^(%\d+) (\d) (.*)$/.exec(l)).filter((m) => m && ours.includes(unquoted(m[3]!)));
  return panes.length === 1 ? { pane: panes[0]![1]!, copying: panes[0]![2] !== "0" } : undefined;
}

/** Found by the launcher script, not pane order; none while in copy mode, where keys would run as bindings. */
export async function agentPane(io: Io, win: string, script: string) {
  const p = await launcherPane(io, win, script);
  return p && !p.copying ? p.pane : undefined;
}

/** Whether a person may have typed in the window within `quietMs`, also one who went on to another window or detached: tmux keeps a key's time per session only. A terminal left attached types nothing. */
export async function typing(io: Io, win: string, quietMs: number) {
  const recent = (at?: string) => !(Date.now() - Number(at) * 1000 >= quietMs);
  const rows = (await read(io, ["tmux", "list-windows", "-a", "-F", "#{window_id} #{window_active} #{window_stack_index} #{window_activity} #{session_activity}"])).split("\n").map((l) => l.split(" "));
  // The stack holds the windows left for another one; a key typed there showed as output.
  return rows.some(([w, active, stack, output, key]) => w === win && recent(key) && (active === "1" || (stack !== "0" && recent(output))));
}

// A session with working hooks has shown a state this long after its launch.
const STATELESS_MS = 600_000;

// How long a draft in the window holds back an answer or a comment, which would send it along.
const DRAFT_MS = 120_000;

// A bracketed paste: an agent CLI can read fast typed keys as a paste and turn the Enter after them into a newline.
export async function paste(io: Io, id: string, pane: string, line: string, ready: () => Promise<boolean> = async () => true) {
  await write(io, ["tmux", "set-buffer", "-b", `tender-${id}`, "--", line]);
  if (!(await ready())) return false;
  await write(io, ["tmux", "paste-buffer", "-p", "-d", "-b", `tender-${id}`, "-t", pane]);
  await write(io, ["tmux", "send-keys", "-t", pane, "Enter"]);
  return true;
}

/** A null `pane` is a live inbox waiter, which reads `.tender/run/inbox` even at an idle prompt. `ready`, asked right before the line can be seen, may still hold it back. */
export async function nudge(io: Io, id: string, wt: string, pane: string | null, line: string, ready: () => Promise<boolean> = async () => true) {
  if (pane) return paste(io, id, pane, line, ready);
  if (!(await ready())) return false;
  io.log(`${io.dry ? "dry: " : ""}inbox ${id}: ${line}`);
  if (!io.dry) writeRun(wt, "inbox", `${line}\n`);
  return true;
}

/** Tells an idle session `line` while nobody types in its window; true when it was sent. `mark` records it right before, so a failed send never repeats. */
export async function tell(io: Io, dir: string, id: string, win: string, unit: string, line: string, quietMs: number, state: () => Promise<State>, mark: () => void) {
  const wt = join(dir, id);
  if (!/^@\d+$/.test(win) || (await state()) !== "idle" || (await typing(io, win, quietMs))) return false;
  const pane = await deliveryPane(io, recordedAgent(dir, id), win, `${wt}.sh`, unit);
  if (pane === undefined) return false;
  const sent = await nudge(io, id, wt, pane, line, async () => !(await typing(io, win, quietMs)) && (mark(), true));
  if (sent) io.log(`tell ${id}: ${line}`);
  return sent;
}

/** `tell`, once per launch (`<ID>.told`). */
export async function tellOnce(io: Io, dir: string, id: string, win: string, unit: string, line: string, quietMs: number, state: () => Promise<State>) {
  const file = join(dir, `${id}.told`);
  const told = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const key = hashOf(line);
  return !told.includes(key) && tell(io, dir, id, win, unit, line, quietMs, state, () => put(io, file, [...told, key].join("\n")));
}

/** Null when the agent's inbox waiter runs in the session's scope; undefined when the pane is missing or in copy mode. */
export async function deliveryPane(io: Io, agent: AgentName | undefined, win: string, script: string, unit: string) {
  return (await waiterLive(io, unit, agent)) ? null : agentPane(io, win, script);
}

// Seen from the host: a session launched without the hook, or whose last turn ended without Stop, has no waiter and gets the paste.
async function waiterLive(io: Io, unit: string, agent: AgentName | undefined) {
  const waiter = agent && AGENTS[agent].inboxWaiter;
  if (!waiter || !SYSTEMD) return false;
  const cg = (await io.run(["systemctl", "--user", "show", "-P", "ControlGroup", unit])).out.trim();
  return cg.startsWith("/") && (await io.run(["pgrep", "-f", "--cgroup", cg, waiter])).code === 0;
}

export function answerFrame(c: TicketComment, id: string, tag: "answer" | "message" = "answer") {
  const body = c.body.length > MAX_ANSWER_CHARS ? `${truncate(c.body, MAX_ANSWER_CHARS)}\n[truncated]` : c.body;
  return `<${tag} from="${authorAttr(c)}" ticket="${id}">\n${body.replace(new RegExp(`</(${tag})`, "gi"), "&lt;/$1")}\n</${tag}>\n`;
}

export function historyFrame(comments: TicketComment[], id: string) {
  const at = (c: TicketComment) => Date.parse(c.createdAt) || 0;
  const items = comments.filter((c) => c.trust === "hub" || fromOperator(c)).sort((a, b) => at(a) - at(b)).map((c) => {
    const own = c.trust === "hub";
    const raw = own ? c.body.replace(OWN, "") : c.body;
    const cut = raw.length > MAX_ANSWER_CHARS ? `${truncate(raw, MAX_ANSWER_CHARS)}\n[truncated]` : raw;
    const body = cut.replace(new RegExp(`[${INVISIBLE}]`, "gu"), "").replace(/<(\s*\/?\s*)(history|operator|tender)\b/gi, "&lt;$1$2");
    const when = at(c) ? ` at="${new Date(at(c)).toISOString()}"` : "";
    return own ? `<tender${when}>\n${body}\n</tender>\n` : `<operator from="${authorAttr(c)}"${when}>\n${body}\n</operator>\n`;
  });
  let n = items.length, size = 0;
  while (n && size + items[n - 1]!.length <= MAX_HISTORY_CHARS) size += items[--n]!.length;
  const omitted = n ? `[${n} earlier comment${n === 1 ? "" : "s"} omitted: read them on the ticket]\n` : "";
  return `<history ticket="${id}">\n${omitted}${items.slice(n).join("")}</history>\n`;
}

/** Agent-written, so stripped and every tag a run file trusts escaped. */
export function notesFrame(n: { handoff: string }, id: string) {
  const text = n.handoff.split("\n").map((l) => strip(l).trimEnd()).join("\n").replace(/<(\s*\/?\s*)(run-notes|history|operator|tender|answer|message|hub-message|feedback)\b/gi, "&lt;$1$2");
  return `<run-notes ticket="${id}">\n${text}\n</run-notes>\n`;
}

// answerId is recorded right before the paste: a crash or failure before it tries again, one after it loses the paste, never repeats it. Text never goes through keys. Only the hub's answer counts: the owner's, or the ticket reply it took as one.
export async function deliverAnswer(t: Ticket, tr: RunnerTracker, io: Io, dir: string, win: string, unit: string, state: (raw?: boolean) => Promise<State>, hub: (askId: number) => Promise<TicketComment | undefined>, busyOk = true) {
  const file = join(dir, `${t.id}.question`);
  const q = readQuestionSidecar(file);
  if (!q || q.askId === undefined || q.answerId !== undefined || !/^@\d+$/.test(win)) return;
  const a = await hub(q.askId);
  if (!a) return;
  const agent = recordedAgent(dir, t.id);
  const live = await state();
  // A busy session takes the answer only through a live inbox waiter, as deliverMessages does.
  const byInbox = busyOk && agent && AGENTS[agent].inboxWaiter;
  if (live === "ended" || (live !== "idle" && live !== "unknown" && !byInbox)) return;
  const pane = live === "idle" || byInbox ? await deliveryPane(io, agent, win, `${join(dir, t.id)}.sh`, unit) : undefined;
  if (live === "unknown" && pane !== null) {
    if (Date.now() - (mtime(`${join(dir, t.id)}.sh`) ?? Date.now()) < STATELESS_MS || (await state(true)) !== "unknown" || !(await takeAnswer(t, tr, io, dir, hub))) return;
    return tr.comment(t, "the answer is in .tender/run/answer.md, but its session reports no state, so it was not told; type in its window: read .tender/run/answer.md");
  }
  if (pane === undefined || (live !== "idle" && pane !== null) || (pane !== null && (await typing(io, win, DRAFT_MS)))) return;
  const wt = join(dir, t.id);
  io.log(`${io.dry ? "dry: " : ""}answer ${t.id} from ${a.author} to ${wt}/.tender/run/answer.md`);
  await writeAnswer(t, tr, io, dir, q, answerFrame(a, t.id));
  // Before the pointer, as the agent may write its next question right after it. One rewritten since it was posted is a new round; leave it for syncQuestion.
  await step(io, `question ${t.id}`, async () => {
    const text = readQuestion(wt);
    if (!io.dry && text && hashOf(text) === q.hash) removeRun(wt, "question.md");
  });
  put(io, file, JSON.stringify({ ...q, answerId: a.id } satisfies QuestionSidecar));
  await nudge(io, t.id, wt, pane, POINTER);
}

export type Pending = { list(): { seq: number; text: string }[]; drop(through: number): void };

type Comments = (after: number) => Promise<TicketComment[]>;
const undelivered = async (comments: Comments, cursor: number) => (await comments(cursor)).filter((c) => c.seq! > cursor && fromOperator(c) && !c.answer).sort((a, b) => a.seq! - b.seq!);

export const prWritten = (dir: string, id: string) => runMtime(join(dir, id), "pr.md") !== undefined;

export async function commentsBeforePr(id: string, io: Io, dir: string, win: string, unit: string, state: () => Promise<State>, comments: Comments) {
  const file = join(dir, `${id}.steer`);
  if (!existsSync(file) || ["ended", "unknown"].includes(await state()) || !(await undelivered(comments, readSteer(file))).length) return false;
  return (await waiterLive(io, unit, recordedAgent(dir, id))) || !!(await launcherPane(io, win, `${join(dir, id)}.sh`));
}

/** True when a delivery was attempted. */
export async function deliverMessages(t: Ticket, io: Io, dir: string, win: string, unit: string, state: (raw?: boolean) => Promise<State>, comments: Comments, hub?: Pending, busyOk = true) {
  const file = join(dir, `${t.id}.steer`);
  const queued = hub?.list() ?? [];
  const steering = existsSync(file);
  if ((!steering && !queued.length) || !/^@\d+$/.test(win)) return false;
  const cursor = steering ? readSteer(file) : 0;
  const agent = recordedAgent(dir, t.id);
  const live = await state();
  if (live === "unknown" && unstarted(dir, t.id, await state(true), io.home)) return false;
  // A busy session can still take a `!` comment (interrupt) or, with a live inbox waiter, any message, so the comments are read first.
  if (live === "ended" || (live !== "idle" && !(busyOk && agent && (AGENTS[agent].interrupt || AGENTS[agent].inboxWaiter)))) return false;
  const due = steering ? await undelivered(comments, cursor) : [];
  if (!due.length && !queued.length) return false;
  const script = `${join(dir, t.id)}.sh`;
  const key = live !== "idle" && due.some((c) => /^\s*!(?!\[)/.test(c.body)) ? agent && AGENTS[agent].interrupt : undefined;
  if (live !== "idle" && !key && !(agent && AGENTS[agent].inboxWaiter)) return false;
  const pane = await deliveryPane(io, agent, win, script, unit);
  if (pane === undefined || (live !== "idle" && pane !== null && !key)) return false;
  const target = key && (pane ?? (await agentPane(io, win, script)));
  if (key && !target) return false;
  // Interrupting a busy session is urgent, so it waits for no draft.
  if (!key && pane !== null && (await typing(io, win, DRAFT_MS))) return false;
  // Cursor first, as answerId: a failure after it loses the delivery, never repeats it, so one comment interrupts at most once.
  if (due.length) put(io, file, JSON.stringify({ seq: due.at(-1)!.seq }));
  if (queued.length && !io.dry) hub!.drop(queued.at(-1)!.seq);
  const wt = join(dir, t.id);
  const early = due.length > 0 && prWritten(dir, t.id);
  io.log(`${io.dry ? "dry: " : ""}message ${t.id} from ${[...new Set(due.map((c) => c.author)), ...(queued.length ? ["the hub"] : [])].join(", ")} to ${wt}/.tender/run/message.md`);
  try {
    const byDate = due.toSorted((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));
    if (!io.dry) writeRun(wt, "message.md", byDate.map((c) => answerFrame(c, t.id, "message")).join("") + queued.map((m) => `${m.text}\n`).join(""));
    // After the key, a pause so the CLI never reads Escape and paste as one Alt+Esc, and a paste, not the inbox: the key may cancel its waiter, and no Stop hook starts another.
    if (key) {
      await write(io, ["tmux", "send-keys", "-t", target!, key]);
      await (io.sleep ?? Bun.sleep)(INTERRUPT_PAUSE_MS);
    }
    await nudge(io, t.id, wt, key ? target! : pane, early ? EARLY_PR_POINTER : key ? INTERRUPT_POINTER : due.length ? MESSAGE_POINTER : HUB_POINTER);
    // Last: without the line, no one would write the file again.
    if (early && !io.dry) removeRun(wt, "pr.md");
  } catch (e) {
    io.log(`message ${t.id} not delivered: ${(e as Error).message}`);
  }
  return true;
}
