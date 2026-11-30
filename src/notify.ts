import type { Config, EventKind, Io } from "./types";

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
      let late = false;
      // Its own process group, so an `sh -c` wrapper's children die with it.
      const timer = setTimeout(() => {
        late = true;
        try {
          // shortcut: a group that empties and whose id becomes a new group's before the deadline gets this kill; a group-safe kill needs pidfd_send_signal (Linux 6.9+), which Bun does not expose.
          process.kill(-p.pid, "SIGKILL");
          // The leader already exited 0, so nothing else reports the worker this kills.
          if (p.exitCode === 0) fail(`timed out after ${timeout / 1000}s`);
        } catch {}
      }, timeout);
      void p.exited.then((code) => {
        // A worker it backgrounded keeps the group, and so the deadline, alive.
        try {
          process.kill(-p.pid, 0);
        } catch {
          clearTimeout(timer);
        }
        if (code) fail(late ? `timed out after ${timeout / 1000}s` : p.signalCode ? `killed by ${p.signalCode}` : `exit ${code}`);
      });
    } catch (e) {
      fail((e as Error).message);
    }
  };
}
