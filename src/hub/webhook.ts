import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { asError } from "../trackers/plugins";
import { within } from "../util";
import { HubError } from "./auth";
import { adapterIdentity, apply, serial, type Watch } from "./intake";

// A read that never ends would hold up every other read of its tracker.
const READ_MS = 2 * 60_000;
const DELIVERY = /^[\w-]{1,100}$/;

const delivered = (db: Database, once: string) => db.query("SELECT 1 FROM events WHERE kind = 'hook.delivered' AND repo = '' AND ticket = '' AND once = ?").get(once) !== null;

/** A bad or missing signature is refused before the body is parsed or anything written. */
export async function webhook(db: Database, now: () => number, ws: Watch[], req: Request, log: (m: string) => void) {
  if (!(await Promise.all(ws.map((w) => w.tracker.verifyWebhook?.(req)))).every(Boolean)) throw new HubError("signature_invalid", 401, "the webhook signature is missing or wrong");
  let changed: number | undefined;
  for (const w of ws) {
    const hook = await w.tracker.webhook!(req.clone()).catch(() => {
      throw new HubError("bad_request", 400, "the webhook body is not JSON");
    });
    if (!DELIVERY.test(hook.delivery)) throw new HubError("bad_request", 400, "the delivery id is missing or malformed");
    const once = `${w.adapter}:${hook.delivery}`;
    const n = await serial(w, async () => {
      if (delivered(db, once)) return;
      const readAt = now();
      const seen = await within(READ_MS, Promise.resolve().then(() => hook.changes())).catch((e) => Promise.reject(asError(e)));
      return tx(db, () => {
        if (delivered(db, once)) return;
        const at = now();
        const n = apply(db, at, w, seen, log, readAt);
        append(db, { at, actorId: null, kind: "hook.delivered", subjectType: "identity", subjectId: adapterIdentity(db, at, w.adapter), payload: { delivery: hook.delivery, changed: n }, once });
        return n;
      });
    });
    if (n !== undefined) changed = (changed ?? 0) + n;
  }
  return changed === undefined ? { result: "replayed" } : { result: "applied", changed };
}
