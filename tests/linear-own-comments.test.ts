import { expect, test } from "bun:test";
import { linear } from "../src/trackers/linear";
import { config, fakeIo, lin, src, useTempRoot, withLinearKey } from "./helpers";

useTempRoot();

test("linear adapter: own comments are the viewer's by user id, also when a comment has no email", async () => {
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const { query } = JSON.parse(init.body);
    if (query.includes("viewer")) return Response.json({ data: { viewer: { id: "u-me" } } });
    const user = (id: string, email?: string) => (query.includes("user { id }") ? { id } : { email });
    return Response.json({ data: { issue: { comments: { nodes: [{ id: "c1", body: "mine", createdAt: "2026-01-01T10:00:00Z", user: user("u-me") }, { id: "c2", body: "theirs", createdAt: "2026-01-01T11:00:00Z", user: user("u-other", "me@x.y") }] } } } });
  }) as any;
  const own = await withLinearKey(() => linear(l, io).ownComments({ id: "ENG-1", ref: "u-1", title: "", body: "", url: "" }, 0));
  expect(own.map((c) => c.id)).toEqual(["c1"]);
});
