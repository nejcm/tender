import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { capturePath, install, render, which, type Job, type Schedule } from "@nejcm/oncue";
import { AGENT_NAMES, AGENTS } from "./agents";
import { forgeOf } from "./forges";

export const JOBS: Record<string, { description: string; schedule: Schedule; hint: string; args?: string[] }> = {
  run: {
    description: "tender: start agent sessions for ready tickets",
    schedule: { kind: "keepAlive", restart: "on-failure", delaySeconds: 30 },
    hint: "systemctl --user status tender-run; sessions: tmux attach -t tender",
    args: ["runner", "run"],
  },
  intake: {
    description: "tender: schedule the hub's intake rules and file their results",
    schedule: { kind: "interval", minutes: 15 },
    hint: "systemctl --user list-timers tender-intake; logs: journalctl --user -u tender-intake",
  },
  prs: {
    description: "tender: close orphan agent PRs, report the rest",
    schedule: { kind: "calendar", at: [{ weekday: "mon", hour: 9, minute: 0 }] },
    hint: "systemctl --user list-timers tender-prs; logs: journalctl --user -u tender-prs",
  },
  hub: {
    description: "tender: serve the hub API and run its sweeper, intake and gate",
    schedule: { kind: "keepAlive", restart: "on-failure", delaySeconds: 30 },
    hint: "systemctl --user status tender-hub; logs: journalctl --user -u tender-hub",
    args: ["hub", "serve"],
  },
  node: {
    description: "tender: follow the hub feed and deliver to this machine's sessions",
    schedule: { kind: "keepAlive", restart: "on-failure", delaySeconds: 30 },
    hint: "systemctl --user status tender-node; logs: journalctl --user -u tender-node",
  },
  backup: {
    description: "tender: copy the hub store to <store>.bak with VACUUM INTO",
    schedule: { kind: "interval", minutes: 60 },
    hint: "systemctl --user list-timers tender-backup; logs: journalctl --user -u tender-backup",
    args: ["hub", "backup"],
  },
};

const mac = process.platform === "darwin";

/** The PATH a service job runs with: each tool's directory on this process's PATH, in that PATH's order, then the system defaults. */
export function runnerPath() {
  const dirs = (process.env.PATH ?? "").split(":");
  // capturePath lists dirs in tool order; in PATH order no earlier dir can shadow a later tool's own copy.
  const rank = (tool: string) => dirs.findIndex((d) => d && which(tool, d));
  const tools = ["bun", ...AGENT_NAMES.map((n) => AGENTS[n].binary), ...forgeOf().tools, "nono", "tmux", "git", ...(mac ? ["gtimeout", "flock"] : [])];
  return capturePath(tools.toSorted((a, b) => rank(a) - rank(b)));
}

/** The service job `name` running `tender` (its argv, before the subcommand) with `config` from `cwd`; without `plugins` the job loads none. */
export function serviceJob(name: string, tender: [string, ...string[]], config: string, cwd: string, plugins: boolean): Job {
  const spec = JOBS[name]!;
  return {
    namespace: "tender",
    name,
    description: spec.description,
    command: [...tender, ...(spec.args ?? [name]), "--config", config, ...(plugins ? [] : ["--no-plugins"])],
    cwd,
    env: { PATH: runnerPath() },
    schedule: spec.schedule,
    // On Linux tmux and each agent run in their own scopes, so a restart may kill everything left in the unit's cgroup, intake commands included.
    ...(name === "run" && mac && { leaveChildrenOnStop: true }),
  };
}

/** Installs `job` as a systemd or launchd service, or with `print` returns its unit files instead; returns the lines to print. */
export function installService(job: Job, print: boolean, warn: (line: string) => void = console.warn) {
  if (print) {
    const { files, warnings } = render(job);
    for (const w of warnings) warn(`warning: ${w}`);
    return files.map((f) => `# ${f.path}\n${f.content}`);
  }
  // oncue creates the log directory only for a custom `log` path.
  if (mac) mkdirSync(join(homedir(), "Library/Logs"), { recursive: true });
  const { changed, warnings } = install(job);
  for (const w of warnings) warn(`warning: ${w}`);
  return [`tender-${job.name} changed: ${changed}`, mac ? `log: ~/Library/Logs/tender-${job.name}.log` : JOBS[job.name]!.hint];
}
