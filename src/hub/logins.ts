import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { HubLoginState, LoginBroker } from "../protocol";
import type { Io } from "../types";

export const LOGIN_RETRY_MS = 3_600_000;
// Past the broker's 45 s refresh timeout, which the hub holds the lock across.
const STORE_WAIT_MS = 60_000;

/** The 0600 file beside the hub store `db` that holds `agent`'s login; outside the store, so `hub backup` never copies it. */
export const loginFile = (db: string, agent: string) => `${db}.${agent}-login.json`;

/** Takes a kernel lock on a file without waiting: its fd, undefined when another process holds it. */
export type Lock = (file: string) => number | undefined;

const readLogin = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
};

const writeLogin = (file: string, login: string, log: (m: string) => void = console.error, sync: (fd: number) => void = fsyncSync) => {
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, login);
    try {
      sync(fd);
    } catch (e) {
      log(`${file}: written, but not synced: ${(e as Error).message}`);
    }
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  try {
    const dir = openSync(dirname(file), "r");
    try {
      sync(dir);
    } finally {
      closeSync(dir);
    }
  } catch (e) {
    log(`${file}: written, but its directory not synced: ${(e as Error).message}`);
  }
};

/** Replaces the login `file` for `tender auth`, waiting out a refresh the hub holds its lock across; false when the lock stayed held. */
export function commitLogin(file: string, login: string, lock: Lock) {
  let fd = lock(`${file}.lock`);
  for (let i = 0; fd === undefined && i < STORE_WAIT_MS / 100; i++) Bun.sleepSync(100), (fd = lock(`${file}.lock`));
  if (fd === undefined) return false;
  try {
    writeLogin(file, login);
    return true;
  } finally {
    closeSync(fd);
  }
}

/** The agent logins this hub holds beside its store `db`, refreshed by `brokers` through `io`, one refresh per agent at a time; each refresh reads, exchanges and writes under `lock`, so a rotated login is on disk before it is served and `tender auth` waits for it. */
export function hubLogins(db: string, brokers: Record<string, LoginBroker>, io: Pick<Io, "fetch" | "log">, lock: Lock, sync: (fd: number) => void = fsyncSync) {
  const log = io.log;
  const busy = new Map<string, Promise<string | undefined>>();
  // A failed refresh of the same stored login waits an hour; a login stored again is tried at once.
  const failed = new Map<string, { login: string; until: number }>();
  const read = (agent: string) => readLogin(loginFile(db, agent));
  const due = (agent: string, login: string, now: number) => {
    const f = failed.get(agent);
    return brokers[agent]!.due(login, now) && !(f?.login === login && now < f.until);
  };
  const refresh = async (agent: string, now: number) => {
    const file = loginFile(db, agent);
    const fd = lock(`${file}.lock`);
    // `tender auth` is storing a login: served as stored, refreshed at a later tick.
    if (fd === undefined) return read(agent);
    try {
      const login = readLogin(file);
      if (login === undefined || !due(agent, login, now)) return login;
      try {
        const next = await brokers[agent]!.refresh(login, io, now);
        writeLogin(file, next, log, sync);
        failed.delete(agent);
        log(`${agent} login refreshed`);
        return next;
      } catch (e) {
        failed.set(agent, { login, until: now + LOGIN_RETRY_MS });
        log(`${agent} login not refreshed, tried again in an hour: ${(e as Error).message}`);
        return login;
      }
    } finally {
      closeSync(fd);
    }
  };
  const current = async (agent: string, now: number) => {
    const login = read(agent);
    if (login === undefined || !due(agent, login, now)) return login;
    let p = busy.get(agent);
    if (!p) busy.set(agent, (p = refresh(agent, now).finally(() => busy.delete(agent))));
    return p;
  };
  return {
    has: (agent: string) => Object.hasOwn(brokers, agent),
    /** `agent`'s login as a claim is served it, refreshed first when due; undefined when the hub holds none. */
    async serve(agent: string, now: number) {
      const login = await current(agent, now);
      return login === undefined ? undefined : brokers[agent]!.serve(login, now);
    },
    /** Each held login's state, as every renew answers it: `broken` with why when a claim would be served none. */
    states(now: number) {
      return Object.fromEntries(
        Object.keys(brokers).map((a) => {
          try {
            const login = read(a);
            if (login === undefined) return [a, { status: "broken", reason: `this hub holds no ${a} login: run \`tender auth ${a}\` on the hub host` }];
            brokers[a]!.serve(login, now);
            return [a, { status: "ok" }];
          } catch (e) {
            return [a, { status: "broken", reason: (e as Error).message }];
          }
        }),
      ) as Record<string, HubLoginState>;
    },
    /** Refreshes each login that is due. */
    tick: (now: number) => Promise.all(Object.keys(brokers).map((a) => current(a, now).catch((e) => log(`${a} login unreadable: ${(e as Error).message}`)))),
  };
}

export type HubLogins = ReturnType<typeof hubLogins>;
