import type { Run } from "./types";
import { processGroup } from "./util";

// `git rev-parse --local-env-vars` minus the config ones: inherited, they would point every git call at another repository.
const LOCAL_GIT = new Set(["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR"]);

// Per stream, for a command given no `max`: git in a session's clone runs the session's filters and hooks, which can print without end.
const MAX_OUTPUT = 64 * 1024 * 1024;

/** GNU or uutils `timeout`; Homebrew's coreutils prefixes it on macOS. */
export const TIMEOUT = process.platform === "darwin" ? "gtimeout" : "timeout";

// timeout signals its whole group and still fires if tender is killed. The drain bound covers what outlives it holding the pipes.
export const spawnRun: Run = async (argv, cwd, secs = 60, { env, max = MAX_OUTPUT, signal, detached, input, lock } = {}) => {
  const start = performance.now();
  const cmd = argv.slice(0, 3).join(" ");
  const clean = Object.fromEntries(Object.entries(env ?? process.env).filter(([k]) => !LOCAL_GIT.has(k)));
  signal?.throwIfAborted();
  // uutils `timeout` (Ubuntu 25.10+) does not ignore TTIN/TTOU as GNU's does, so a command reading the terminal would stop it with its group.
  const p = Bun.spawn(["sh", "-c", 'trap "" TTIN TTOU; exec "$@"', "sh", TIMEOUT, "-k", "5", String(secs), ...argv], { cwd, env: clean, stdio: [input === undefined ? "ignore" : Buffer.from(input), "pipe", "pipe", ...(lock === undefined ? [] : [lock])], detached });
  // `timeout` leads its own process group; killing it too covers the moment before its setpgid.
  const group = processGroup(p.pid);
  const stop = () => {
    group.signal(9);
    p.kill("SIGKILL");
  };
  signal?.addEventListener("abort", stop);
  const readers = [p.stdout.getReader(), p.stderr.getReader()];
  let over = false;
  const text = async (r: ReadableStreamDefaultReader<Uint8Array>) => {
    const d = new TextDecoder();
    let s = "";
    let bytes = 0;
    for (let c = await r.read(); !c.done; c = await r.read()) {
      bytes += c.value.length;
      if (bytes > max) {
        over = true;
        p.kill();
        r.cancel().catch(() => {});
        return "";
      }
      s += d.decode(c.value, { stream: true });
    }
    return s + d.decode();
  };
  const output = Promise.all(readers.map(text));
  // A background child that ignored TERM would outlive the command otherwise.
  const code = await p.exited.finally(() => {
    signal?.removeEventListener("abort", stop);
    stop();
    group.close();
  });
  const timedOut = (code === 124 || code === 137) && performance.now() - start >= secs * 1000;
  let timer: number | undefined;
  const drained = await Promise.race([output, new Promise<undefined>((r) => (timer = setTimeout(r, 5000)))]).finally(() => clearTimeout(timer));
  if (!drained) {
    for (const r of readers) r.cancel().catch(() => {});
    return { code: code || 1, out: "", err: timedOut ? `${cmd} timed out after ${secs}s` : `${cmd} exited ${code} but left its output open` };
  }
  const [out, err] = drained;
  if (over) return { code: code || 1, out: "", err: `${cmd} printed over ${max} bytes` };
  return { code, out, err: timedOut ? `${cmd} timed out after ${secs}s ${err.trim()}`.trim() : err };
};
