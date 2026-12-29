import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { which } from "@nejcm/oncue";
import { installService, serviceJob } from "../src/service";
import { root, useTempRoot } from "./helpers";

useTempRoot();

test.skipIf(process.platform !== "linux")("the runner's systemd unit keeps the default KillMode, so a restart kills what its last run left in its cgroup", () => {
  const unit = installService(serviceJob("run", ["/bin/tender"], "/c/tender.json", "/c", false), true).join("\n");
  expect(unit).toContain("[Service]");
  expect(unit).not.toMatch(/KillMode=(process|none)/);
});

test.skipIf(process.platform !== "linux")("the runner's and the node's units stay stopped once the hub refused their token; the hub's restarts on any failure", () => {
  const stops = (name: string) => /^RestartPreventExitStatus=(.*)$/m.exec(installService(serviceJob(name, ["/bin/tender"], "/c/t.json", "/c", false), true).join("\n"))?.[1];
  expect(["run", "node", "hub"].map(stops)).toEqual(["3 4 6", "3 4 6", undefined]);
});

test("the service PATH resolves every tool to the copy the installing shell does, though an earlier tool's dir holds another copy", () => {
  const bin = (dir: string, ...names: string[]) => {
    mkdirSync(join(root, dir), { recursive: true });
    for (const n of names) writeFileSync(join(root, dir, n), "#!/bin/sh\n", { mode: 0o755 });
    return join(root, dir);
  };
  const shell = [bin("git", "git"), bin("agents", "claude", "codex", "gh"), bin("bun", "bun", "git", "claude", "gh")].join(":");
  process.env.PATH = shell;
  const path = serviceJob("run", ["/bin/tender"], "/c/t.json", "/c", false).env!.PATH!;
  for (const tool of ["bun", "claude", "codex", "gh", "git"]) expect(which(tool, path)).toBe(which(tool, shell)!);
});

test("the service gets the two CA variables only when set at install, as absolute paths", () => {
  const vars = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];
  const was = vars.map((k) => process.env[k]);
  const env = () => serviceJob("run", ["/bin/tender"], "/c/t.json", "/c", false).env!;
  try {
    for (const k of vars) delete process.env[k];
    expect(Object.keys(env())).toEqual(["PATH"]);
    process.env.NODE_EXTRA_CA_CERTS = "certs/ca.pem";
    process.env.SSL_CERT_FILE = "";
    expect(env()).toEqual({ PATH: expect.any(String), NODE_EXTRA_CA_CERTS: join(process.cwd(), "certs/ca.pem") });
    process.env.SSL_CERT_FILE = "/etc/ssl/bundle.pem";
    expect(env().SSL_CERT_FILE).toBe("/etc/ssl/bundle.pem");
    const unit = installService(serviceJob("run", ["/bin/tender"], "/c/t.json", "/c", false), true, () => {}).join("\n");
    expect(unit).toContain("NODE_EXTRA_CA_CERTS");
    expect(unit).toContain("/etc/ssl/bundle.pem");
  } finally {
    vars.forEach((k, i) => (was[i] === undefined ? delete process.env[k] : (process.env[k] = was[i])));
  }
});
