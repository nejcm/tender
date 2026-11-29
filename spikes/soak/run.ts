// Throwaway P0d spike: `bun spikes/soak/run.ts [--minutes N]` soaks a compiled hub/node stand-in and samples RSS every minute.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLIENTS = 20;
const RATE = 10;
const SAMPLE_MS = 60_000;
const FLOOR_MB = 1;

type NodeStats = { deliveries: number; gaps: number; errors: number; maxLagMs: number; minCursor: number };
type Sample = { minute: number; hubMb: number; nodeMb: number };

function minutesArg(argv: string[]) {
  const i = argv.indexOf("--minutes");
  const minutes = i < 0 ? 120 : Number(argv[i + 1]);
  if (!Number.isInteger(minutes) || minutes < 3) throw new Error("--minutes must be an integer >= 3");
  return minutes;
}

function rssMb(pid: number) {
  const kb = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
  return Math.round((kb / 1024) * 10) / 10;
}

// Least-squares growth over the fitted span; flat when it stays within twice the residual spread (or FLOOR_MB).
function trend(points: [number, number][]) {
  const n = points.length;
  const mx = points.reduce((s, [x]) => s + x, 0) / n;
  const my = points.reduce((s, [, y]) => s + y, 0) / n;
  const sxx = points.reduce((s, [x]) => s + (x - mx) ** 2, 0);
  const slope = points.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0) / sxx;
  const noise = Math.sqrt(points.reduce((s, [x, y]) => s + (y - my - slope * (x - mx)) ** 2, 0) / n);
  const growth = slope * (points[n - 1]![0] - points[0]![0]);
  const r = (v: number) => Math.round(v * 100) / 100;
  return { mbPerHour: r(slope * 60), growthMb: r(growth), noiseMb: r(noise), flat: growth <= Math.max(2 * noise, FLOOR_MB) };
}

const steady: [number, number][] = [0, 1, 2, 3, 4, 5].map((x) => [x, 50 + (x % 2) * 0.4]);
const leaking: [number, number][] = [0, 1, 2, 3, 4, 5].map((x) => [x, 50 + x * 2]);
if (!trend(steady).flat || trend(leaking).flat) throw new Error("trend self-check failed");

async function lines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void) {
  let buf = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    buf += chunk;
    for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
      onLine(buf.slice(0, at));
      buf = buf.slice(at + 1);
    }
  }
}

const minutes = minutesArg(Bun.argv);
const dir = mkdtempSync(join(tmpdir(), "tender-soak-"));
const bin = join(dir, "standin");
const procs: Bun.Subprocess[] = [];
try {
  const built = Bun.spawnSync(["bun", "build", "--compile", join(import.meta.dir, "standin.ts"), "--outfile", bin], { stdout: "ignore" });
  if (built.exitCode !== 0) throw new Error(`compile failed: ${built.stderr.toString()}`);

  const hub = Bun.spawn([bin, "hub", join(dir, "soak.db"), String(RATE)], { stdout: "pipe", stderr: "inherit" });
  procs.push(hub);
  const port = await new Promise<number>((resolve) => void lines(hub.stdout, (l) => resolve(Number(l))));
  let nodeStats: NodeStats | undefined;
  const node = Bun.spawn([bin, "node", String(port), String(CLIENTS)], { stdout: "pipe", stderr: "inherit" });
  procs.push(node);
  const nodeDone = lines(node.stdout, (l) => (nodeStats = JSON.parse(l)));

  let crash = "";
  let stopping = false;
  for (const [name, p] of [["hub", hub], ["node", node]] as const)
    void p.exited.then((code) => stopping || (crash ||= `${name} exited with ${code} (signal ${p.signalCode})`));

  const samples: Sample[] = [];
  const started = performance.now();
  console.log(`soak: ${minutes} min, ${CLIENTS} long-poll clients, ${RATE} events/s, binary ${Math.round(Bun.file(bin).size / 1e6)} MB, bun ${Bun.version}`);
  console.log("minute\thub_mb\tnode_mb\tdeliveries\tgaps\terrors\tmax_lag_ms");
  for (let minute = 0; minute <= minutes && !crash; minute++) {
    await Bun.sleep(Math.max(0, started + minute * SAMPLE_MS - performance.now()));
    if (crash) break;
    const s = { minute, hubMb: rssMb(hub.pid), nodeMb: rssMb(node.pid) };
    samples.push(s);
    const t = nodeStats;
    console.log([s.minute, s.hubMb, s.nodeMb, t?.deliveries ?? 0, t?.gaps ?? 0, t?.errors ?? 0, t?.maxLagMs ?? 0].join("\t"));
  }

  let last = 0;
  if (!crash) {
    last = ((await (await fetch(`http://127.0.0.1:${port}/pause`, { method: "POST" })).json()) as { last: number }).last;
    await Bun.sleep(2000);
    stopping = true;
    node.kill("SIGTERM");
    await nodeDone;
  }
  const warm = Math.min(10, Math.floor(minutes / 3));
  const fitted = samples.filter((s) => s.minute >= warm);
  const hubTrend = trend(fitted.map((s) => [s.minute, s.hubMb]));
  const nodeTrend = trend(fitted.map((s) => [s.minute, s.nodeMb]));
  const caughtUp = nodeStats?.minCursor === last && last > 0;
  const ok = !crash && caughtUp && nodeStats!.gaps === 0 && hubTrend.flat && nodeTrend.flat;
  console.log(JSON.stringify({ ok, crash: crash || null, events: last, caughtUp, node: nodeStats, warmupMinutes: warm, hub: hubTrend, nodeRss: nodeTrend }, null, 2));
  process.exitCode = ok ? 0 : 1;
} finally {
  for (const p of procs) p.kill();
  rmSync(dir, { recursive: true, force: true });
}
