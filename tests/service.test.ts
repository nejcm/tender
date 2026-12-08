import { expect, test } from "bun:test";
import { installService, serviceJob } from "../src/service";

test.skipIf(process.platform !== "linux")("the runner's systemd unit keeps the default KillMode, so a restart kills what its last run left in its cgroup", () => {
  const unit = installService(serviceJob("run", ["/bin/tender"], "/c/tender.json", "/c", false), true).join("\n");
  expect(unit).toContain("[Service]");
  expect(unit).not.toMatch(/KillMode=(process|none)/);
});
