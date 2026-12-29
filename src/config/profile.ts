import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { AGENT_NAMES, AGENTS, type AgentName, DEFAULT_AGENT, MODEL } from "../agents";
import type { AgentConfig, Check, Needs, Profile, TaskType } from "../types";
import { COMPILED, hasLabel, TENDER_DIR, yaml } from "../util";

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const TYPE_KEYS = ["name", "match", "instructions", "agent", "needs", "output", "ends", "mirrorPhases"];
const NAMES = AGENT_NAMES.map((n) => `"${n}"`).join(" | ");
const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

export function agentConfig(a: unknown, at: string, check: Check): AgentConfig {
  if (typeof a === "string") return (check(AGENT_NAMES.includes(a as AgentName), `${at}: ${NAMES} or { name, model, effort }`), { name: a as AgentName });
  if (!obj(a)) return (check(false, `${at}: ${NAMES} or { name, model, effort }`), { name: DEFAULT_AGENT });
  check(Object.keys(a).every((k) => ["name", "model", "effort"].includes(k)), `${at}: mapping with name, model and effort`);
  const known = AGENT_NAMES.includes(a.name);
  check(known, `${at}.name: ${NAMES}`);
  check(a.model === undefined || (typeof a.model === "string" && MODEL.test(a.model)), `${at}.model: model name like sonnet or gpt-5 ([A-Za-z0-9._:[]/-], at most 100 chars)`);
  if (known) check(a.effort === undefined || AGENTS[a.name as AgentName].efforts.includes(a.effort), `${at}.effort: ${AGENTS[a.name as AgentName].efforts.join(" | ")} for ${a.name}`);
  return { name: a.name, model: a.model, effort: a.effort };
}

export const repoPath = (p: unknown) => typeof p === "string" && p.length <= 200 && p.split("/").every((x) => /^[A-Za-z0-9_.-]+$/.test(x) && x !== "." && x !== "..") && !p.startsWith("-");

export function parseNeeds(v: unknown, at: string, check: Check): Needs | undefined {
  if (v === undefined) return undefined;
  const o: Record<string, any> = obj(v) ? v : {};
  check(obj(v) && Object.keys(v).every((k) => k === "ports" || k === "compose"), `${at}: mapping with ports and compose`);
  check(Number.isInteger(o.ports) && o.ports >= 1 && o.ports <= 10, `${at}.ports: integer 1-10`);
  check(o.compose === undefined || repoPath(o.compose), `${at}.compose: a path inside the repo`);
  return { ports: o.ports, ...(o.compose !== undefined && { compose: o.compose }) };
}

// realpath, so neither `..` nor a symlink reaches outside the profile.
function instructionFile(dir: string, p: unknown, at: string, check: Check) {
  const shaped = typeof p === "string" && p.length <= 200 && p.endsWith(".md") && p.split("/").every((x) => /^[A-Za-z0-9_.-]+$/.test(x) && x !== "." && x !== "..");
  let file: string | undefined;
  try {
    file = shaped ? realpathSync(join(dir, p)) : undefined;
  } catch {}
  const inside = !!file && !/^\.\.(\/|$)/.test(relative(realpathSync(dir), file)) && statSync(file).isFile();
  check(inside, `${at}: ${JSON.stringify(p)} is not a .md file in the profile ${dir}${typeof p === "string" && /[^\w./-]/.test(p) ? "; its path may hold only A-Z, a-z, 0-9, _ . - and /" : ""}`);
  if (!inside) return "";
  try {
    const text = readFileSync(file!, "utf8");
    check(text.trim() && !text.includes("\0"), `${at}: ${JSON.stringify(p)} is ${text.trim() ? "not text" : "empty"}`);
  } catch (e) {
    check(false, `${at}: ${JSON.stringify(p)} cannot be read: ${(e as NodeJS.ErrnoException).code}`);
  }
  return file!;
}

export function parseTypes(raw: unknown, at: string, dir: string, check: Check): TaskType[] {
  check(Array.isArray(raw) && raw.length <= 50, `${at}: list of at most 50 types`);
  const types = (Array.isArray(raw) ? raw : []).map((t, i): TaskType => {
    const where = `${at}[${i}]${obj(t) && typeof t.name === "string" ? ` (${t.name})` : ""}`;
    check(obj(t), `${where}: mapping`);
    const o: Record<string, any> = obj(t) ? t : {};
    for (const k of Object.keys(o)) check(TYPE_KEYS.includes(k), `${where}.${k}: unknown key`);
    check(typeof o.name === "string" && NAME.test(o.name), `${where}.name: required, [a-z0-9-]`);
    const m = o.match;
    if (o.name === "default") check(m === undefined, `${where}.match: default takes every ticket no other type matches, so it has no match`);
    else check(obj(m) && Object.keys(m).every((k) => k === "labels") && Array.isArray(m.labels) && m.labels.length > 0 && m.labels.length <= 20 && m.labels.every((l: unknown) => typeof l === "string" && l.trim() !== "" && l.length <= 100), `${where}.match: { labels: [label, …] }, 1-20 labels`);
    check(o.output === undefined || o.output === "pr", `${where}.output: "pr"`);
    check(o.ends === undefined || o.ends === "tasks", `${where}.ends: "tasks"`);
    check(o.ends === undefined || o.output === undefined, `${where}: ends: tasks replaces output: pr`);
    check(o.mirrorPhases === undefined || typeof o.mirrorPhases === "boolean", `${where}.mirrorPhases: true or false`);
    return { name: o.name, ...(obj(m) && { match: { labels: m.labels } }), instructions: instructionFile(dir, o.instructions, `${where}.instructions`, check), ...(o.agent !== undefined && { agent: agentConfig(o.agent, `${where}.agent`, check) }), ...(o.needs !== undefined && { needs: parseNeeds(o.needs, `${where}.needs`, check) }), output: o.ends === "tasks" ? "tasks" : "pr", ...(o.mirrorPhases === true && { mirrorPhases: true }) };
  });
  check(new Set(types.map((t) => t.name)).size === types.length, `${at}: names must be unique`);
  return types;
}

export function loadProfile(dir: string): Profile {
  const errs: string[] = [];
  const check: Check = (ok, msg) => ok || errs.push(msg);
  let raw: unknown;
  try {
    raw = yaml(readFileSync(join(dir, "types.yaml"), "utf8"));
  } catch (e) {
    throw new Error(`profile ${dir}: ${(e as Error).message}`);
  }
  check(obj(raw) && Object.keys(raw).every((k) => k === "types"), "types.yaml: mapping with types");
  const types = parseTypes(obj(raw) ? raw.types : undefined, "types", dir, check);
  check(types.at(-1)?.name === "default", "types: default must be the last type");
  if (errs.length) throw new Error(`profile ${dir} is invalid:\n  ${errs.join("\n  ")}`);
  return { dir, types };
}

let shipped: Profile | undefined;
export const defaultProfile = () => {
  const dir = join(TENDER_DIR, "profile");
  if (COMPILED && !shipped && !existsSync(dir)) throw new Error(`${dir} is missing: the tender binary reads its default profile from its checkout, so run it from <checkout>/dist or through a symlink to it there`);
  return (shipped ??= loadProfile(dir));
};

/** A repo type replaces the profile's of the same name in place; a new one goes before `default`. */
export function mergeTypes(base: TaskType[], over: TaskType[]) {
  const kept = base.map((t) => over.find((o) => o.name === t.name) ?? t);
  return [...kept.slice(0, -1), ...over.filter((o) => !base.some((t) => t.name === o.name)), kept.at(-1)!];
}

export const findingLabels = (types: TaskType[]) => Object.fromEntries(types.flatMap((t) => (t.match ? [[t.name, t.match.labels[0]!]] : [])));

export const typeFor = (types: TaskType[], labels: string[] = []) => types.find((t) => !t.match || t.match.labels.some((l) => hasLabel(labels, l)))!;

export function labelAgent(a: AgentConfig, labels: string[] = []): { agent: AgentConfig; error?: string } {
  const values = (k: string) => labels.flatMap((l) => (l.toLowerCase().startsWith(`${k}:`) ? [l.slice(k.length + 1).trim()] : []));
  const [model, effort] = [values("agent-model"), values("agent-effort")];
  if (!model.length && !effort.length) return { agent: a };
  const errs: string[] = [];
  const check: Check = (ok, msg) => ok || errs.push(msg);
  check(model.length <= 1 && effort.length <= 1, "labels: at most one agent-model: and one agent-effort: label");
  const agent = agentConfig({ name: a.name, model: model[0] ?? a.model, effort: effort[0]?.toLowerCase() ?? a.effort }, "label", check);
  return errs.length ? { agent: a, error: errs.join("; ") } : { agent };
}

export const SKILL_NAME = /^[a-z0-9][a-z0-9:_-]{0,63}$/;
const MAX_LABEL_SKILLS = 5;

export function labelSkills(labels: string[] = [], allowed: string[] = []): { skills: string[]; ignored: { name: string; reason: string }[] } {
  const allow = new Set(allowed);
  const skills: string[] = [];
  const ignored: { name: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const l of labels) {
    if (!l.toLowerCase().startsWith("skill:")) continue;
    const name = l.slice(6).trim().toLowerCase();
    if (seen.has(name)) continue;
    seen.add(name);
    if (!SKILL_NAME.test(name)) ignored.push({ name, reason: "invalid name" });
    else if (!allow.has(name)) ignored.push({ name, reason: "not allowed on this host" });
    else if (skills.length >= MAX_LABEL_SKILLS) ignored.push({ name, reason: `at most ${MAX_LABEL_SKILLS} skills per ticket` });
    else skills.push(name);
  }
  return { skills, ignored };
}
