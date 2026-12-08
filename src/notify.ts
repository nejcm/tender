import type { Config, EventKind, Io } from "./types";
import { processGroup } from "./util";

const KINDS: readonly EventKind[] = ["park", "question", "ready-to-merge"];
const TIMEOUT_MS = 10_000;

/** `event`, plus `cfg.notify` run once per park, question and ready-to-merge with the event's JSON on stdin: detached, killed after 10 s, a failure logged and never retried. */
export function notifying(event: Io["event"], cfg: Pick<Config, "host" | "notify">, log: (m: string) => void, timeout = TIMEOUT_MS): Io["event"] {
  const argv = cfg.notify;
  if (!event || !argv) return event;
  return (kind, repo, ticket, data, once) => {
    event(kind, repo, ticket, data, once);
    if (!KINDS.includes(kind)) return;
    const fail = (why: string) => log(`notify ${kind} ${repo}/${ticket} failed: ${why}`);
    try {
      const stdin = new Blob([JSON.stringify({ kind, host: cfg.host, repo, ticket, at: new Date().toISOString(), data: data ?? null })]);
      const p = Bun.spawn(argv, { stdin, stdout: "ignore", stderr: "ignore", detached: true });
      // Its own process group, so an `sh -c` wrapper's children die with it.
      const group = processGroup(p.pid);
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        // The leader already exited 0, so nothing else reports the worker this kills.
        if (group.signal(9) && p.exitCode === 0) fail(`timed out after ${timeout / 1000}s`);
        group.close();
      }, timeout);
      void p.exited.then((code) => {
        // A worker it backgrounded keeps the group, and so the deadline, alive.
        if (!late && !group.signal(0)) {
          clearTimeout(timer);
          group.close();
        }
        if (code) fail(late ? `timed out after ${timeout / 1000}s` : p.signalCode ? `killed by ${p.signalCode}` : `exit ${code}`);
      });
    } catch (e) {
      fail((e as Error).message);
    }
  };
}
