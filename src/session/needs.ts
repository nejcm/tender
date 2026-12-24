import { dlopen, FFIType } from "bun:ffi";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { repoDir } from "../config/config";
import { isCritical } from "../review/merge";
import type { Config, Io } from "../types";
import { GIT, Kept, read, SLOW_SECS } from "../util";
import { scopePrefix } from "./launcher";

/** What `<ID>.compose/job.json` records before `up`, so a crash still knows what to tear down. */
export type ComposeJob = { project: string; repo: string; sha: string; file: string; ports: number[]; critical: string[] };

// Below Linux's ephemeral range (32768+), so an outgoing connection never takes one.
const FIRST = 20000;
const LAST = 29999;
const ENV = ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "XDG_RUNTIME_DIR"];

/** The kernel's Landlock ABI, 0 without Landlock; TCP port rules need 4 (Linux 6.7). */
export function landlockAbi() {
  try {
    const { symbols, close } = dlopen("libc.so.6", { syscall: { args: [FFIType.i64, FFIType.u64, FFIType.u64, FFIType.u32], returns: FFIType.i64 } });
    // landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION); 444 on every architecture.
    const v = Number(symbols.syscall(444, 0, 0, 1));
    close();
    return v > 0 ? v : 0;
  } catch {
    return 0;
  }
}

export const landlockProblem = (abi: number) => (abi >= 4 ? undefined : `Landlock ABI ${abi || "unavailable"}: port grants need ABI 4 or newer (Linux 6.7+)`);

/** Fails closed: without Landlock TCP rules nono cannot grant just these ports. */
export function requireLandlock(abi = landlockAbi()) {
  const p = landlockProblem(abi);
  if (p) throw new Kept(`${p}, so nothing that needs ports starts`);
}

export const portEnv = (ports: number[]) => Object.fromEntries(ports.map((p, i) => [`TENDER_PORT_${i}`, String(p)]));
/** nono grants per port, not per address: a granted port is reachable on any host, not only loopback. */
export const portGrants = (ports: number[]): [string, string][] => ports.map((p) => ["--open-port", String(p)]);

const readJson = (f: string) => JSON.parse(readFileSync(f, "utf8"));

// A file removed since the scan held nothing.
const held = (f: string) => {
  try {
    return readJson(f).ports ?? [];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
};

/** Every port a session (`<ID>.needs`) in this workspace holds; a file that cannot be read throws. */
export function reservedPorts(cfg: Config) {
  const used = new Set<number>();
  for (const r of Object.values(cfg.repos)) {
    const dir = repoDir(cfg, r.key);
    if (!existsSync(dir)) continue;
    const files = [...new Bun.Glob("*.needs").scanSync({ cwd: dir, onlyFiles: true })].map((f) => join(dir, f));
    for (const f of files) for (const p of held(f)) used.add(p);
  }
  return used;
}

export function portFree(port: number) {
  try {
    Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true);
    return true;
  } catch {
    return false;
  }
}

/** `n` ports no session holds and nothing listens on now; call under the pass lock. */
export function allocatePorts(cfg: Config, n: number, free = portFree) {
  const used = reservedPorts(cfg);
  const out: number[] = [];
  for (let p = FIRST; p <= LAST && out.length < n; p++) if (!used.has(p) && free(p)) out.push(p);
  if (out.length < n) throw new Error(`no ${n} free ports in ${FIRST}-${LAST}`);
  return out;
}

/** Docker-safe and unique per workspace, repo and ticket, with the ticket readable. */
export const composeProject = (cfg: Config, key: string, id: string) => `${scopePrefix(cfg)}-${id.toLowerCase()}-${createHash("sha256").update(`${key}\0${id}\0session`).digest("hex").slice(0, 8)}`;

const dockerEnv = (io: Io, ports: number[]) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: io.home, ...Object.fromEntries(ENV.flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []))), ...portEnv(ports) });

// cwd `/`: compose looks for a compose file in the cwd and its parents.
// Far past the note's 1500-char cut, and from a line start, so the cut cannot split a value from its name or shrink into the note once redacted.
const ERROR_MAX = 65_536;
const errorTail = (s: string) => {
  if (s.length <= ERROR_MAX) return s;
  const nl = s.indexOf("\n", s.length - ERROR_MAX);
  return nl < 0 ? s.slice(-ERROR_MAX) : s.slice(nl + 1);
};

async function compose(io: Io, args: string[], secs: number, ports: number[] = []) {
  io.log(`${io.dry ? "dry: " : ""}docker compose ${args.join(" ")}`);
  if (io.dry) return "";
  const r = await io.run(["docker", "compose", ...args], "/", secs, { env: dockerEnv(io, ports) });
  if (r.code !== 0) throw new Error(`docker compose ${args.find((a) => ["config", "up", "down"].includes(a))}: ${errorTail(r.err.trim()) || `exit ${r.code}`}`);
  return r.out;
}

/** Throws unless every published port is on 127.0.0.1 and one of `ports`, and no service uses the host's network. */
export function checkMappings(json: string, ports: number[]) {
  const services: Record<string, any> = JSON.parse(json).services ?? {};
  for (const [name, s] of Object.entries(services)) {
    if (s.network_mode === "host") throw new Error(`compose: service ${name} uses network_mode: host; publish ports on 127.0.0.1 instead`);
    for (const p of s.ports ?? [])
      if (p.host_ip !== "127.0.0.1" || !ports.includes(Number(p.published))) throw new Error(`compose: service ${name} publishes ${p.host_ip ?? "0.0.0.0"}:${p.published ?? "(random)"}; publish each port as 127.0.0.1:\${TENDER_PORT_<n>} (${ports.join(", ")})`);
  }
}

/** Throws if the file pulls in another (`include`, `extends.file`): only the declared file is a critical path. */
export function checkSources(yaml: string) {
  const doc = Bun.YAML.parse(yaml) as Record<string, any> | null;
  if (doc?.include !== undefined) throw new Error("compose: include is not allowed; keep the services in the declared file");
  for (const [name, s] of Object.entries<any>(doc?.services ?? {})) if (s?.extends?.file !== undefined) throw new Error(`compose: service ${name} extends another file; keep the services in the declared file`);
}

const filesIn = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesIn(join(dir, e.name)) : [join(dir, e.name)]));

function checkInput(what: string, path: string, tree: string, critical: string[]) {
  const rel = relative(tree, path);
  if (rel === ".." || rel.startsWith("../")) throw new Error(`compose: ${what} uses ${path}, which is outside the repo; use a named volume or a path in the repo`);
  let at = tree;
  for (const part of rel.split("/").filter(Boolean)) {
    at = join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink()) throw new Error(`compose: ${what} uses ${rel}, but ${relative(tree, at)} is a symlink; name the real path`);
  }
  const loose = (lstatSync(at).isDirectory() ? filesIn(at) : [at]).map((f) => relative(tree, f)).find((f) => !isCritical(f, critical));
  if (loose) throw new Error(`compose: ${what} uses ${loose}, which is not a critical path, so it could change without review; add "${rel ? `/${rel}` : "**"}" to criticalPaths in .tender/config.yaml`);
}

// Buildx reads a comma-separated list; spaces and quotes it would refuse are dropped here, so no spelling passes.
const localCache = (v: string) => v.split(/[,\r\n]/).some((f) => /^type=local$/i.test(f.replace(/[^\w=]/g, "")));

/** Throws if a build uses an SSH key path, a local cache or an oci-layout context, and unless every local path the services use is in `tree`, free of symlinks and covered by a critical path; `json` needs `--no-env-resolution`, which keeps `env_file`. */
export function checkInputs(json: string, tree: string, critical: string[]) {
  const c = JSON.parse(json);
  const each = (kind: string, of: Record<string, any> | undefined, paths: (v: any) => string[]) => {
    for (const [name, v] of Object.entries(of ?? {})) for (const p of paths(v)) checkInput(`${kind} ${name}`, resolve(tree, p), tree, critical);
  };
  // Compose leaves these paths relative or points them at a key on the host, so none can be checked as a repo file.
  for (const [name, { build: b }] of Object.entries<any>(c.services ?? {})) {
    const bad = [...(b?.ssh ?? []).filter((v: string) => v.includes("=")), ...[...(b?.cache_from ?? []), ...(b?.cache_to ?? [])].filter(localCache), ...Object.values<string>(b?.additional_contexts ?? {}).filter((v) => /^oci-layout:/i.test(v))][0];
    if (bad) throw new Error(`compose: service ${name} builds with ${bad}; an SSH key path, a local cache or an oci-layout context is not allowed`);
  }
  // Compose prints every other local path as absolute, except the Dockerfile and a seccomp profile.
  const local = (p: string) => p.startsWith("/");
  each("service", c.services, ({ build: b, ...s }) => [
    ...(s.volumes ?? []).filter((v: any) => v.type === "bind").map((v: any) => v.source),
    ...(s.env_file ?? []).map((e: any) => e.path),
    ...(s.label_file ?? []),
    ...(s.security_opt ?? []).flatMap((o: string) => /^seccomp[=:](.+)$/.exec(o)?.[1] ?? []),
    ...(b?.context && local(b.context) ? [b.context, ...(b.dockerfile ? [resolve(b.context, b.dockerfile)] : [])] : []),
    ...Object.values<string>(b?.additional_contexts ?? {}).filter(local),
  ]);
  for (const kind of ["config", "secret"]) each(kind, c[`${kind}s`], (v) => (v.file ? [v.file] : []));
  each("volume", c.volumes, ({ driver_opts: o }) => (/\br?bind\b/.test(o?.o ?? "") ? [resolve("/", o.device ?? "")] : []));
}

/** Removes the project's containers, networks and volumes by name alone; a no-op when it has none. */
export const composeDown = (io: Io, project: string) => compose(io, ["-p", project, "down", "-v"], 120);

/** `docker compose up -d --wait` from the base commit's tree, never a session clone, with a clean env; the project is taken down first. */
export async function composeUp(io: Io, j: ComposeJob, dir: string, secs: number) {
  await composeDown(io, j.project);
  const tree = join(dir, "tree");
  const tar = join(dir, "tree.tar");
  rmSync(tree, { recursive: true, force: true });
  mkdirSync(tree, { recursive: true });
  await read(io, [...GIT, "-C", j.repo, "archive", "--format=tar", "-o", tar, j.sha], undefined, SLOW_SECS);
  await read(io, ["tar", "-x", "-f", tar, "-C", tree], undefined, SLOW_SECS);
  rmSync(tar, { force: true });
  const real = realpathSync(tree);
  const file = join(real, j.file);
  if (!existsSync(file) || realpathSync(file) !== file || !statSync(file).isFile()) throw new Error(`compose: ${j.file} is not a regular file in ${j.sha.slice(0, 12)}`);
  checkSources(readFileSync(file, "utf8"));
  // `--env-file /dev/null`: a committed `.env` is not critical, so it must not feed interpolation.
  const f = ["-p", j.project, "--project-directory", real, "-f", file, "--env-file", "/dev/null"];
  const json = await compose(io, [...f, "config", "--no-env-resolution", "--format", "json"], 60, j.ports);
  checkMappings(json, j.ports);
  checkInputs(json, real, j.critical);
  await compose(io, [...f, "up", "-d", "--wait"], secs, j.ports);
}

/** Takes down a session's services and deletes `<ID>.compose`; throws, keeping it, if `down` fails. */
export async function composeTeardown(io: Io, dir: string) {
  if (!existsSync(join(dir, "job.json"))) return;
  await composeDown(io, (readJson(join(dir, "job.json")) as ComposeJob).project);
  // A container can leave root-owned files in a bind mount; that keeps only this dir.
  if (!io.dry) try {
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    io.log(`${dir}: ${(e as Error).message}`);
  }
}

/** Why a session's services did not start, as the launcher's `up` recorded it. */
export const composeError = (dir: string) => {
  try {
    return errorTail(readFileSync(join(dir, "error"), "utf8")) || undefined;
  } catch {
    return undefined;
  }
};

if (import.meta.main) {
  const dir = process.argv[2]!;
  const { spawnRun } = await import("../../tender");
  rmSync(join(dir, "error"), { force: true });
  try {
    await composeUp({ run: spawnRun, fetch, dry: false, log: console.log, home: homedir() }, readJson(join(dir, "job.json")), dir, SLOW_SECS);
  } catch (e) {
    const msg = `tender: services did not start: ${(e as Error).message}`;
    writeFileSync(join(dir, "error"), msg);
    console.error(msg);
    process.exit(1);
  }
}
