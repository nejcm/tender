import { expect, test } from "bun:test";
import { constants as OS } from "node:os";
import { type Pidfd, processGroup } from "../src/util";

function fake(open: number, answer: number) {
  const calls: string[] = [];
  const sys: Pidfd = { open: (pid) => (calls.push(`open ${pid}`), open), send: (fd, sig) => (calls.push(`send ${fd} ${sig}`), answer), close: (fd) => void calls.push(`close ${fd}`), grouped: true };
  return { sys, calls };
}
const alive = (pid: number) => {
  try {
    return process.kill(-pid, 0);
  } catch {
    return false;
  }
};
const sleeper = () => Bun.spawn(["sleep", "30"], { detached: true });

test("a delivered pidfd signal, signal 0 included, takes no fallback; the fd closes once", async () => {
  const p = sleeper();
  const { sys, calls } = fake(7, 0);
  const g = processGroup(p.pid, sys);
  expect(g.signal(0)).toBe("pidfd");
  expect(g.signal(9)).toBe("pidfd");
  g.close();
  g.close();
  expect(calls).toEqual([`open ${p.pid}`, "send 7 0", "send 7 9", "close 7"]);
  expect(alive(p.pid)).toBe(true);
  p.kill(9);
});

test("ESRCH is an empty group: nothing else is signaled", () => {
  const p = sleeper();
  const g = processGroup(p.pid, fake(7, 3).sys);
  expect(g.signal(9)).toBeUndefined();
  expect(alive(p.pid)).toBe(true);
  p.kill(9);
});

test("a failed pidfd_open, EINVAL or ENOSYS falls back to kill(-pid); a missing flag is remembered", async () => {
  const a = sleeper();
  const { sys: failed, calls } = fake(-1, 0);
  const g = processGroup(a.pid, failed);
  expect(g.signal(0)).toBe("kill");
  g.close();
  expect(calls).toEqual([`open ${a.pid}`]);
  expect(g.signal(9)).toBe("kill");
  await a.exited;
  expect(processGroup(a.pid, failed).signal(0)).toBeUndefined();
  for (const errno of [OS.errno.EINVAL, OS.errno.ENOSYS]) {
    const p = sleeper();
    const f = fake(7, errno);
    expect(processGroup(p.pid, f.sys).signal(9)).toBe("kill");
    await p.exited;
    expect(f.sys.grouped).toBe(false);
    processGroup(p.pid, f.sys).close();
    expect(f.calls).toEqual([`open ${p.pid}`, "send 7 9"]);
  }
});

test.skipIf(process.platform !== "linux")("on this kernel the pidfd path signals a group whose leader was reaped", async () => {
  const p = Bun.spawn(["sh", "-c", "sleep 30 >/dev/null 2>&1 & exit 0"], { detached: true });
  const g = processGroup(p.pid);
  await p.exited;
  const via = g.signal(9);
  g.close();
  expect(via === "pidfd" || via === "kill").toBe(true);
  for (let i = 0; alive(p.pid) && i < 200; i++) await Bun.sleep(10);
  expect(alive(p.pid)).toBe(false);
});
