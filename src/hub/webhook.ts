import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { HubError } from "./auth";
import { adapterIdentity, apply, serial, type Watch } from "./intake";

const DELIVERY = /^[\w-]{1,100}$/;

const delivered = (db: Database, once: string) => db.query("SELECT 1 FROM events WHERE kind = 'hook.delivered' AND repo = '' AND ticket = '' AND once = ?").get(once) !== null;

/** `POST /v1/hooks/:system`: a signed delivery is applied like a poll for each source in `ws`, in order, once per delivery id; a bad or missing signature is refused before the body is parsed or anything written. */
export async function webhook(db: Database, now: () => number, ws: Watch[], req: Request, log: (m: string) => void) {
  if (!(await Promise.all(ws.map((w) => w.tracker.verifyWebhook?.(req)))).every(Boolean)) throw new HubError("signature_invalid", 401, "the webhook signature is missing or wrong");
  let changed: number | undefined;
  for (const [q, group] of Map.groupBy(ws, (w) => w.queue ?? w)) {
    const hooks = await Promise.all(
      group.map(async (w) => {
        const hook = await w.tracker.webhook!(req.clone()).catch(() => {
          throw new HubError("bad_request", 400, "the webhook body is not JSON");
        });
        if (!DELIVERY.test(hook.delivery)) throw new HubError("bad_request", 400, "the delivery id is missing or malformed");
        const keys = [w.adapter, ...(w.forge?.cursorFrom ?? [])].map((a) => `${a}:${hook.delivery}`);
        return { w, hook, keys, applied: () => keys.some((k) => delivered(db, k)) };
      }),
    );
    let failed: unknown;
    const n = await serial(q, async () => {
      const todo = hooks.filter((h) => !h.applied());
      const seen: (Parameters<typeof apply>[3] | undefined)[] = [];
      for (const h of todo) seen.push(await h.hook.changes().catch((e) => void (failed ??= e)));
      // A source's receipt without its feed's reads as one made before the feed existed, so none is written while the feed's read failed; the feed's waits for all.
      const feedOk = !todo.some((h, i) => h.w.forge && !seen[i]);
      return tx(db, () => {
        const fresh = todo.flatMap((h, i) => (h.applied() || !seen[i] ? [] : [{ ...h, seen: seen[i]! }]));
        if (!fresh.length) return;
        const at = now();
        // Every change lands before any receipt, as a source's one apply did before the feed.
        const counts = fresh.map(({ w, seen }) => apply(db, at, w, seen, log));
        fresh.forEach(({ w, hook, keys }, i) => (w.forge ? !failed : feedOk) && append(db, { at, actorId: null, kind: "hook.delivered", subjectType: "identity", subjectId: adapterIdentity(db, at, w.adapter), payload: { delivery: hook.delivery, changed: counts[i] }, once: keys[0] }));
        return counts.reduce((a, c) => a + c, 0);
      });
    });
    // Reads that succeeded keep their apply and receipt, as each source committed its own before; the delivery still fails.
    if (failed) throw failed;
    if (n !== undefined) changed = (changed ?? 0) + n;
  }
  return changed === undefined ? { result: "replayed" } : { result: "applied", changed };
}
