// `bun scripts/soak.ts [--minutes N]`: compiles dist/tender, runs its `hub serve` and `node` over 127.0.0.1 under a steady task load, and samples their RSS every minute (Linux).
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, renewed } from "../src/node/cli";

const ROOT = join(import.meta.dir, "..");
const BIN = join(ROOT, "dist", "tender");
const CYCLE_MS = 4000;
const SAMPLE_MS = 60_000;
// ~4,500 writes an hour: retaining ~0.7 KB per write crosses it, while JSC's heap creep between full GCs measured 0.9-1.9 MB/h.
const MAX_MB_PER_HOUR = 3;

type Sample = { minute: number; hubMb: number; nodeMb: number; hubAnon: number; nodeAnon: number };

function minutesArg(argv: string[]) {
  const i = argv.indexOf("--minutes");
  const minutes = i < 0 ? 120 : Number(argv[i + 1]);
  if (!Number.isInteger(minutes) || minutes < 3) throw new Error("--minutes must be an integer >= 3");
  return minutes;
}

function memMb(pid: number, field: "VmRSS" | "RssAnon") {
  const kb = Number(new RegExp(`${field}:\\s+(\\d+)`).exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
  return Math.round((kb / 1024) * 10) / 10;
}

// Least-squares growth over the fitted span; flat when it stays within twice the residual spread or MAX_MB_PER_HOUR.
function trend(points: [number, number][]) {
  const n = points.length;
  const mx = points.reduce((s, [x]) => s + x, 0) / n;
  const my = points.reduce((s, [, y]) => s + y, 0) / n;
  const sxx = points.reduce((s, [x]) => s + (x - mx) ** 2, 0);
  const slope = points.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0) / sxx;
  const noise = Math.sqrt(points.reduce((s, [x, y]) => s + (y - my - slope * (x - mx)) ** 2, 0) / n);
  const growth = slope * (points[n - 1]![0] - points[0]![0]);
  const r = (v: number) => Math.round(v * 100) / 100;
  return { mbPerHour: r(slope * 60), growthMb: r(growth), noiseMb: r(noise), flat: growth <= Math.max(2 * noise, (MAX_MB_PER_HOUR * (points[n - 1]![0] - points[0]![0])) / 60) };
}

const steady: [number, number][] = [0, 1, 2, 3, 4, 5].map((x) => [x, 50 + (x % 2) * 0.4]);
const leaking: [number, number][] = [0, 1, 2, 3, 4, 5].map((x) => [x, 50 + x * 2]);
const creeping: [number, number][] = Array.from({ length: 61 }, (_, x) => [x, 12 + (x * 1.9) / 60 + (x % 7 === 6 ? -1 : 0)]);
const slow: [number, number][] = Array.from({ length: 61 }, (_, x) => [x, 12 + (x * 4.4) / 60]);
if (!trend(steady).flat || trend(leaking).flat || !trend(creeping).flat || trend(slow).flat) throw new Error("trend self-check failed");

async function lines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void) {
  const text = new TextDecoder();
  let buf = "";
  for await (const chunk of stream) {
    buf += text.decode(chunk, { stream: true });
    for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
      onLine(buf.slice(0, at));
      buf = buf.slice(at + 1);
    }
  }
}

async function until(what: string, ms: number, ok: () => Promise<boolean>) {
  for (const end = performance.now() + ms; performance.now() < end; await Bun.sleep(200)) if (await ok().catch(() => false)) return;
  throw new Error(`${what}: not within ${ms / 1000}s`);
}

const minutes = minutesArg(Bun.argv);
const dir = mkdtempSync(join(tmpdir(), "tender-soak-"));
const procs: Bun.Subprocess[] = [];
const cleanup = () => {
  for (const p of procs) p.kill();
  rmSync(dir, { recursive: true, force: true });
};
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (cleanup(), process.exit(130)));

try {
  const built = Bun.spawnSync(["bun", "build", "--compile", "tender.ts", "--outfile", BIN], { cwd: ROOT, stdout: "ignore" });
  if (built.exitCode !== 0) throw new Error(`compile failed: ${built.stderr.toString()}`);

  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  const hub = `http://127.0.0.1:${port}`;
  const cfg = join(dir, "tender.json");
  const nodeToken = join(dir, "node.token");
  // An offline `gh` that knows the repo and lists nothing keeps the hub's GitHub poll running, off the network.
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "gh"), `#!/bin/sh\n[ "$1" = repo ] && echo '{"nameWithOwner":"soak/app"}'\nexit 0\n`);
  chmodSync(join(dir, "bin", "gh"), 0o755);
  const env = { ...process.env, HOME: dir, PATH: `${join(dir, "bin")}:${process.env.PATH}` };
  writeFileSync(cfg, JSON.stringify({ host: "soak", workspaceRoot: join(dir, "ws"), defaults: { sandbox: "none" }, repos: [{ name: "soak/app", path: join(dir, "app") }], sources: [{ name: "gh", tracker: "github" }], hub: { listen: `127.0.0.1:${port}`, db: join(dir, "hub.db") }, node: { hub, token: `file:${nodeToken}` } }));
  const tender = (...args: string[]) => {
    const r = Bun.spawnSync([BIN, ...args, "--config", cfg], { env });
    if (r.exitCode !== 0) throw new Error(`tender ${args.join(" ")}: ${r.stderr.toString().trim()}`);
    return r.stdout.toString().trim();
  };

  const owner = tender("hub", "owner-token", "soak");
  const hubProc = Bun.spawn([BIN, "hub", "serve", "--config", cfg], { env, stdout: "inherit", stderr: "inherit" });
  procs.push(hubProc);
  await until("hub health", 10_000, async () => (await fetch(`${hub}/v1/health`)).ok);
  tender("join", tender("agent", "new", "soak-node"));
  const nodeProc = Bun.spawn([BIN, "node", "--config", cfg], { env, stdout: "pipe", stderr: "inherit" });
  procs.push(nodeProc);
  const seen = { deliveries: 0, last: 0, disorder: 0 };
  const nodeDone = lines(nodeProc.stdout, (l) => {
    const id = Number(JSON.parse(l).id);
    seen.deliveries++;
    if (id <= seen.last) seen.disorder++;
    seen.last = Math.max(seen.last, id);
  });

  let crash = "";
  let stopping = false;
  for (const [name, p] of [["hub", hubProc], ["node", nodeProc]] as const)
    void p.exited.then((code) => stopping || (crash ||= `${name} exited with ${code} (signal ${p.signalCode})`));

  const as = (bearer: string) => (method: "GET" | "POST", path: string, body?: object) => call({ fetch }, { hub, tokenFile: "" }, method, path, body, bearer);
  const api = as(owner);
  const load = { cycles: 0, errors: 0, lastError: "" };
  let loading = true;
  const driver = (async () => {
    for (let i = 1; loading && !crash; i++) {
      const next = performance.now() + CYCLE_MS;
      try {
        const { task } = await api("POST", "/v1/tasks/propose", { repo: "soak/app", title: `soak ${i}` });
        const at = `/v1/tasks/${task.id}`;
        const { attempt_id, fence } = await api("POST", `${at}/claim`, {});
        renewed((await api("POST", "/v1/renew", { holds: [{ task: task.id, attempt_id, fence }] })).leases[0]);
        await api("POST", `${at}/messages`, { kind: "status", body: `cycle ${i}` });
        await api("POST", `${at}/report`, { outcome: "failed", attempt_id, fence });
        load.cycles++;
      } catch (e) {
        load.errors++;
        load.lastError = (e as Error).message;
      }
      await Bun.sleep(Math.max(0, next - performance.now()));
    }
  })();

  const samples: Sample[] = [];
  const started = performance.now();
  console.log(`soak: ${minutes} min, one task cycle (5 writes) every ${CYCLE_MS / 1000}s, binary ${Math.round(Bun.file(BIN).size / 1e6)} MB, bun ${Bun.version}, hub ${hub}`);
  console.log("minute\thub_mb\tnode_mb\thub_anon_mb\tnode_anon_mb\tcycles\terrors\tdeliveries");
  for (let minute = 0; minute <= minutes && !crash; minute++) {
    await Bun.sleep(Math.max(0, started + minute * SAMPLE_MS - performance.now()));
    if (crash) break;
    const s = { minute, hubMb: memMb(hubProc.pid, "VmRSS"), nodeMb: memMb(nodeProc.pid, "VmRSS"), hubAnon: memMb(hubProc.pid, "RssAnon"), nodeAnon: memMb(nodeProc.pid, "RssAnon") };
    samples.push(s);
    console.log([s.minute, s.hubMb, s.nodeMb, s.hubAnon, s.nodeAnon, load.cycles, load.errors, seen.deliveries].join("\t"));
  }

  loading = false;
  await driver;
  let caughtUp = false;
  if (!crash) {
    const asNode = as(readFileSync(nodeToken, "utf8").trim());
    caughtUp = await until("node catch-up", 30_000, async () => seen.last > 0 && !(await asNode("GET", `/v1/feed?after=${seen.last}`)).events.length).then(() => true, () => false);
    stopping = true;
    nodeProc.kill("SIGTERM");
    await nodeDone;
  }
  // The heap grows to its working size first; anonymous memory only, since the binary's code pages in from its file all of hour 1.
  const warm = Math.min(60, Math.floor(minutes / 2));
  const fitted = samples.filter((s) => s.minute >= warm);
  const hubTrend = fitted.length > 1 ? trend(fitted.map((s) => [s.minute, s.hubAnon])) : undefined;
  const nodeTrend = fitted.length > 1 ? trend(fitted.map((s) => [s.minute, s.nodeAnon])) : undefined;
  const ok = !crash && caughtUp && load.errors === 0 && seen.disorder === 0 && !!hubTrend?.flat && !!nodeTrend?.flat;
  console.log(JSON.stringify({ ok, crash: crash || null, load, node: seen, caughtUp, warmupMinutes: warm, hub: hubTrend ?? null, nodeRss: nodeTrend ?? null }, null, 2));
  process.exitCode = ok ? 0 : 1;
} finally {
  cleanup();
}
