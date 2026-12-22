import type { Config, EventKind, Io, NotifyAbout } from "./types";
import { clean, processGroup } from "./util";

const DEFAULT_KINDS: readonly EventKind[] = ["park", "question", "ready-to-merge", "agent-paused"];
/** What `runner.notifyOn` may list. */
export const NOTIFY_KINDS: readonly EventKind[] = [...DEFAULT_KINDS, "merged"];
const TIMEOUT_MS = 10_000;
const STDERR_WAIT_MS = 500;
const MESSAGE_ARG = "{message}";

export type NotifyEvent = { kind: EventKind; host: string; repo: string; ticket: string; title: string; url: string; pr?: string; message: string; at: string; data: object | null };

// By code point, so a cut never leaves half a surrogate pair.
const line = (s: string, max: number) => [...clean(s, Infinity)].slice(0, max).join("").trimEnd();

const headline = (kind: EventKind, data: object | undefined) => {
  if (kind === "ready-to-merge") return "ready to merge";
  if (kind === "question" || kind === "merged") return kind;
  if (kind === "agent-paused") {
    const { agent, cause, until } = data as { agent: string; cause: string; until: number };
    return `${agent} paused until ${new Date(until).toTimeString().slice(0, 5)} (${cause})`;
  }
  const why = (data as { why?: unknown } | undefined)?.why;
  return typeof why === "string" && why ? `parked (${line(why, 60)})` : "parked";
};

/** The JSON `runner.notify` gets: tracker text as one control-free line, capped. */
export function notifyEvent(kind: EventKind, host: string, repo: string, ticket: string, data?: object, about: NotifyAbout = {}, at = new Date()): NotifyEvent {
  const title = line(about.title ?? "", 120);
  const pr = line(about.pr ?? "", 2048);
  const question = line(about.question ?? "", 160);
  return {
    kind,
    host,
    repo,
    ticket,
    title,
    url: line(about.url ?? "", 2048),
    ...(pr && { pr }),
    message: line([`${headline(kind, data)}:`, repo, ticket, title].filter(Boolean).join(" "), 300) + (question && ` - ${question}`),
    at: at.toISOString(),
    data: data ?? null,
  };
}

// Drained to the end, so a chatty command never blocks on a full pipe.
function stderrHead(stream: ReadableStream<Uint8Array>) {
  let text = "";
  const first = () => text.split("\n").slice(0, -1).map((l) => line(l, 200)).find(Boolean);
  let seen = () => {};
  let found = false;
  const ready = new Promise<void>((r) => (seen = r));
  void (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) {
        if (text.length < 4096) text += decoder.decode(chunk, { stream: true });
        if (!found && (text.length >= 4096 || first())) (found = true), seen();
      }
    } catch {}
    seen();
  })();
  return async (ms: number) => {
    await Promise.race([ready, Bun.sleep(ms)]);
    return text.split("\n").map((l) => line(l, 200)).find(Boolean) ?? "";
  };
}

/** Runs `argv` once, detached, with `event` as JSON on stdin; its process group is killed after `timeout`. Resolves to why it failed, or undefined. */
export function sendNotify(argv: string[], event: NotifyEvent, timeout = TIMEOUT_MS): Promise<string | undefined> {
  const p = Bun.spawn(
    argv.map((a) => (a === MESSAGE_ARG ? event.message : a)),
    { stdin: new Blob([JSON.stringify(event)]), stdout: "ignore", stderr: "pipe", detached: true },
  );
  // Its own process group, so an `sh -c` wrapper's children die with it.
  const group = processGroup(p.pid);
  const said = stderrHead(p.stderr);
  const late = `timed out after ${timeout / 1000}s`;
  let expired = false;
  return new Promise((done) => {
    const timer = setTimeout(() => {
      expired = true;
      const killed = group.signal(9);
      group.close();
      // The leader already exited 0, so nothing else reports the worker this kills; a non-zero exit reports itself.
      if (p.exitCode === 0) done(killed ? late : undefined);
    }, timeout);
    void p.exited.then(async (code) => {
      // A worker it backgrounded keeps the group, and so the deadline, alive.
      const lingering = expired || group.signal(0);
      if (!lingering) {
        clearTimeout(timer);
        group.close();
      }
      if (!code) {
        if (!lingering || expired) done(undefined);
        return;
      }
      if (expired) return done(late);
      if (p.signalCode) return done(`killed by ${p.signalCode}`);
      const line = await said(STDERR_WAIT_MS);
      done(`exit ${code}${line ? `: ${line}` : ""}`);
    });
  });
}

/** `event`, plus `cfg.notify` sent once per event of a `cfg.notifyOn` kind through `sendNotify`, not awaited; a failure is logged and never retried. */
export function notifying(event: Io["event"], cfg: Pick<Config, "host" | "notify" | "notifyOn">, log: (m: string) => void, timeout = TIMEOUT_MS): Io["event"] {
  const argv = cfg.notify;
  if (!event || !argv) return event;
  const kinds = cfg.notifyOn ?? DEFAULT_KINDS;
  const merged = new Set<string>();
  return (kind, repo, ticket, data, once, about) => {
    event(kind, repo, ticket, data, once, about);
    if (!kinds.includes(kind)) return;
    // The gate can record one merge twice; the other kinds may reuse a `once` for a fresh alert, such as a PR ready again on the same head.
    if (kind === "merged" && once !== undefined) {
      const key = JSON.stringify([repo, ticket, once]);
      if (merged.has(key)) return;
      merged.add(key);
    }
    // A command may echo its arguments to stderr, and a question's text never reaches the log.
    const fail = (why: string) => log(`notify ${kind} ${repo}/${ticket} failed: ${about?.question ? why.replace(/^(exit \d+): .*/s, "$1 (stderr not logged: it may hold the question)") : why}`);
    try {
      void sendNotify(argv, notifyEvent(kind, cfg.host, repo, ticket, data, about), timeout).then((why) => why && fail(why));
    } catch (e) {
      fail((e as Error).message);
    }
  };
}

/** `runner notify-test`: sends a sample park event through `cfg.notify` and waits for it; false when unset or the command failed. */
export async function notifyTest(cfg: Pick<Config, "host" | "notify" | "repos">, print = console.log, fail = console.error, timeout = TIMEOUT_MS) {
  if (!cfg.notify) return fail("notify-test: runner.notify is not set"), false;
  const repo = Object.keys(cfg.repos)[0] ?? "owner/repo";
  const event = notifyEvent("park", cfg.host, repo, "notify-test", { why: "notify-test" }, { title: "sample event from tender runner notify-test" });
  let why: string | undefined;
  try {
    why = await sendNotify(cfg.notify, event, timeout);
  } catch (e) {
    why = (e as Error).message;
  }
  if (why) return fail(`notify-test: ${cfg.notify[0]} failed: ${why}`), false;
  print(`notify-test: ${cfg.notify[0]} exited 0 with message "${event.message}"; a command that exits 0 can still show nothing, so check that it arrived`);
  return true;
}
