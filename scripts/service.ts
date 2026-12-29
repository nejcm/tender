import { which } from "@nejcm/oncue";
import { installService, JOBS, serviceJob } from "../src/service";
import { TENDER_DIR } from "../src/util";

const [name = "", ...extra] = process.argv.slice(2);
const print = extra.length === 1 && extra[0] === "--print";
const spec = Object.hasOwn(JOBS, name) && (print || !extra.length) ? JOBS[name] : undefined;
const bun = which("bun");
if (!spec || !bun) {
  console.error(spec ? "bun not found on PATH" : "usage: bun scripts/service.ts <run|intake|prs|hub|node|backup> [--print]");
  process.exit(1);
}
try {
  for (const line of installService(serviceJob(name, [bun, "tender.ts"], "tender.json", TENDER_DIR, false), print)) console.log(line);
} catch (e) {
  console.error(`service ${name}: ${(e as Error).message}`);
  process.exit(1);
}
