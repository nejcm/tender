import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { adapter, register, sourceSystems } from ".";
import type { Adapter } from "./adapter";

// A leading letter, as hub and CLI refs take; `pr` is the hub's namespace for PR refs.
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const RESERVED = ["pr"];
const ENV = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FUNCS = ["parse", "make", "ticket", "ownsId", "label"] as const;

let loaded: { system: string; file: string; code: string[]; off: () => void }[] = [];

export const plugins = () => loaded.map(({ system, file }) => ({ system, file }));
export const pluginLines = () => loaded.map((p) => `plugin ${p.system}  ${p.file}`);

const uid = () => process.getuid!();
// 65534: the uid Linux shows for an owner the user namespace does not map.
const foreign = (p: string, owner: number) =>
  new Error(`${p}: owned by uid ${owner}, neither root nor the user running tender, so it could swap the plugin; ${owner === 65534 ? "in a user namespace (a sandbox or rootless container) that is any owner not mapped into it: run tender outside it, or map root in" : "chown it, or move the plugins"}`);
const trusted = (p: string) => {
  const st = statSync(p);
  if (st.uid !== uid()) throw new Error(`${p}: not owned by the user running tender`);
  if (st.mode & 0o022) throw new Error(`${p}: group- or world-writable; run chmod go-w on it`);
  return st;
};
// As OpenSSH's StrictModes: no other user may rename a directory on the way down, save under a sticky one.
// A trailing slash would make lstat follow a final link, so it is dropped.
const linked = (p: string) => (readlinkSync(p).startsWith("/") ? readlinkSync(p) : `${dirname(p)}/${readlinkSync(p)}`).replace(/(?<=.)\/+$/, "");
// A symlinked directory on the way has its target checked too, chain and all (`/.` keeps the target itself in the walk), unnormalized so `..` hops count.
const ancestors = (root: string, hops = 0) => {
  for (let child = root, p = dirname(root); child !== p; child = p, p = dirname(p)) {
    if (hops < 40 && lstatSync(p).isSymbolicLink()) ancestors(`${linked(p)}/.`, hops + 1);
    const st = statSync(p);
    const mine = (u: number) => u === 0 || u === uid();
    if (!mine(st.uid)) throw foreign(p, st.uid);
    if (!(st.mode & 0o022)) continue;
    if (!(st.mode & 0o1000)) throw new Error(`${p}: writable by another user, so it could swap the plugin; run chmod go-w on it`);
    const owner = lstatSync(child).uid;
    if (!mine(owner)) throw foreign(child, owner);
  }
};
// A symlink's target may sit anywhere, so its whole path is checked as the plugin root's is.
const tree = (p: string, seen: Set<string>) => {
  const real = realpathSync(p);
  // Every path to a file is checked, even one already seen by another path.
  for (let q = p, hops = 0; lstatSync(q).isSymbolicLink() && hops < 40; hops++) ancestors((q = linked(q)));
  if (seen.has(real)) return;
  seen.add(real);
  if (real !== p) ancestors(real);
  if (trusted(real).isDirectory()) for (const e of readdirSync(real)) tree(join(real, e), seen);
};

export const said = (e: unknown) => {
  try {
    return (e instanceof Error ? String(e.message ?? "") : String(e)) || "threw with no message";
  } catch {
    return "threw a value with no message";
  }
};

/** An Error as it is; anything else a plugin threw as one, so every handler can read its `message`. */
export const asError = (e: unknown) => (e instanceof Error && typeof e.message === "string" ? e : new Error(said(e)));

const FRAME = /^\s+at .*\/.*:\d+/;
// A plugin folder may link to tender's checkout (for its types, say); an error from there is tender's.
const OWN = [resolve(import.meta.dir, "..") + sep, `${resolve(import.meta.dir, "../../tender.ts")}:`];
/** The plugin a stray error came from; one with no file in its stack (a `null`, an unawaited `fetch`) can be from any. */
export function strayFrom(e: unknown) {
  // Without its message, which may quote a stack of its own.
  const frames = e instanceof Error ? String(e.stack ?? "").replace(String(e.message ?? ""), "").split("\n").filter((l) => FRAME.test(l)) : [];
  const files = frames.map((l) => l.slice(l.indexOf("/"))).filter((f) => !OWN.some((o) => f.startsWith(o)));
  const p = loaded.find((p) => files.some((f) => p.code.some((c) => f.startsWith(c))));
  return p ? `plugin ${p.system}` : loaded.length && !frames.length ? `a plugin (${loaded.map((p) => p.system).join(", ")})` : undefined;
}

/** With plugins loaded, an error one throws outside any call tender awaits is logged; any other still ends the process. */
export function survivePlugins(log: (m: string) => void) {
  if (!loaded.length) return;
  for (const kind of ["uncaughtException", "unhandledRejection"] as const)
    process.on(kind, (e: unknown) => {
      const from = strayFrom(e);
      if (from) return log(`WARN ${from} threw outside a call tender waits for: ${said(e)}`);
      console.error(e);
      process.exit(1);
    });
}

const invalid = (a: any, name: string) => {
  if (!a || typeof a !== "object") return "no default export";
  if (a.apiVersion !== 1) return "apiVersion must be 1";
  if (a.system !== name) return `system must be "${name}", its file name`;
  const missing = FUNCS.find((f) => typeof a[f] !== "function");
  if (missing) return `${missing} must be a function`;
  if (!Array.isArray(a.secretEnv) || !a.secretEnv.every((k: unknown) => typeof k === "string" && ENV.test(k))) return "secretEnv must be an array of environment variable names";
};

/** With no `dir` none load, so a cwd config runs no code. */
export async function loadPlugins(dir: string | undefined, names: unknown[]) {
  for (const p of loaded) p.off();
  loaded = [];
  if (!dir) return;
  const builtIn = () => `; built in: ${sourceSystems().join(", ")}`;
  for (const name of new Set(names.filter((n): n is string => typeof n === "string"))) {
    if (!NAME.test(name) || RESERVED.includes(name)) throw new Error(`${dir}/${name}: a tracker plugin name is [a-z0-9-] starting with a letter, up to 32 characters, and not ${RESERVED.join(", ")}${builtIn()}`);
    const file = [`${name}.ts`, `${name}.js`, `${name}/index.ts`, `${name}/index.js`].map((f) => join(dir, f)).find((f) => existsSync(f));
    const folder = file?.startsWith(join(dir, name) + sep);
    if (adapter(name)) {
      if (file) throw new Error(`${file}: "${name}" is a built-in tracker; a plugin cannot take its name`);
      continue;
    }
    if (!file) throw new Error(`${dir}: no plugin for tracker "${name}" (${name}.ts, ${name}.js or ${name}/index.ts|js)${builtIn()}`);
    let real: string;
    const visited = new Set<string>();
    try {
      const root = realpathSync(dir);
      real = realpathSync(file);
      const rel = relative(root, real);
      if (/^\.\.(\/|$)/.test(rel)) throw new Error(`${file}: resolves outside ${dir}`);
      ancestors(resolve(dir));
      ancestors(root);
      const parts = rel.split(sep);
      for (let i = 0; i <= parts.length; i++) trusted(join(root, ...parts.slice(0, i)));
      // The imported entry's own folder, wherever the selected folder's index points.
      if (folder) for (const d of new Set([realpathSync(join(dir, name)), dirname(real)])) tree(d, visited);
      if (!statSync(real).isFile()) throw new Error(`${file}: not a regular file`);
    } catch (e) {
      // A filesystem error's code would read as a missing tender.json to the CLI.
      throw (e as NodeJS.ErrnoException).code ? new Error(`${file}: ${said(e)}`) : e;
    }
    let a: Adapter<any>;
    try {
      a = (await import(real)).default;
    } catch (e) {
      throw new Error(`${real}: ${said(e)}`);
    }
    let off: () => void;
    try {
      const why = invalid(a, name);
      if (why) throw new Error(why);
      off = register(a);
    } catch (e) {
      throw new Error(`${real}: ${said(e)}`);
    }
    loaded.push({ system: name, file: real, code: folder ? [dirname(real) + sep, ...[...visited].map((f) => `${f}:`)] : [`${real}:`], off });
  }
}
