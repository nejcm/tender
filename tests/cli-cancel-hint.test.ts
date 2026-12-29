import { expect, test } from "bun:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { asks, task } from "../src/node/cli";
import { root, useTempRoot } from "./helpers";

useTempRoot();

test("cancel, reopen and asks with an agent's token say how to run them as the owner", async () => {
  const db = memoryDb();
  const api = hub(db);
  const io = { fetch: ((r: Request) => api.fetch(r)) as typeof fetch };
  const owner = { hub: "http://hub.test", tokenFile: join(root, "owner.token") };
  const agent = { hub: "http://hub.test", tokenFile: join(root, "node.token") };
  writeFileSync(owner.tokenFile, `${ownerToken(db, Date.now(), "nejc")}\n`);
  writeFileSync(agent.tokenFile, `${redeem(db, Date.now(), newAgent(db, Date.now(), "vps", "nejc")).token}\n`);
  await task(io, owner, "new", ["acme/web", "Fix login"], {});

  for (const sub of ["cancel", "reopen"]) {
    const err = await task(io, agent, sub, ["T-1"], {}).catch((e: Error & { code?: string }) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toStartWith(`hub: forbidden: only a human can ${sub} a task`);
    expect((err as Error).message).toContain("tender hub owner-token");
    expect((err as Error).message).toContain("--config");
    expect(err).toMatchObject({ code: "forbidden", status: 403 });
  }
  const refuse = { fetch: (async () => Response.json({ error: "forbidden", message: "only the owner it is for can answer ask 1" }, { status: 403 })) as unknown as typeof fetch };
  for (const [sub, args, command] of [["answer", ["1", "use mysecret"], "asks answer 1 <text>"], ["release", ["1"], "asks release 1"], ["refuse", ["1"], "asks refuse 1"]] as const) {
    const err = (await asks(refuse, agent, sub, [...args]).catch((e: Error) => e)) as Error;
    expect(err.message).toContain(`run \`tender ${command} --config <that file>\``);
    expect(err.message).not.toContain("mysecret");
  }
  await task(io, owner, "new", ["acme/web", "Other"], { "--ref": "custom:ticket 7" });
  await expect(task(io, agent, "cancel", ["custom:ticket 7"], {})).rejects.toThrow("tender task cancel 'custom:ticket 7' --config");
  await expect(task(io, owner, "cancel", ["T-9"], {})).rejects.toThrow(/^hub: not_found: [^;]*$/);
  await expect(task(io, owner, "reopen", ["T-1"], {})).rejects.toThrow(/^hub: not_blocked: [^;]*$/);
});
