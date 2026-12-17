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
