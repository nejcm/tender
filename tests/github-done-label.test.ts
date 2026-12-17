import { expect, test } from "bun:test";
import { github } from "../src/trackers/github";
import { fakeIo, gh, ticket, useTempRoot } from "./helpers";

useTempRoot();

test("done on a Ready to merge issue closes it and removes the ready-to-merge label", async () => {
  const g = fakeIo();
  await github(gh(), g.io, ["acme/web"]).done({ ...ticket(3), readyToMerge: true });
  expect(g.cmds).toEqual(["gh issue close 3 --repo acme/web", "gh issue edit 3 --repo acme/web --remove-label ready-to-merge"]);
});

test("done: a failed label removal still counts the issue as closed", async () => {
  const g = fakeIo((a) => (a[2] === "edit" ? { code: 1, err: "boom" } : undefined));
  await github(gh(), g.io, ["acme/web"]).done({ ...ticket(3), readyToMerge: true });
  expect(g.cmds[0]).toBe("gh issue close 3 --repo acme/web");
  expect(g.logs.some((l) => l.includes("ready-to-merge label not removed"))).toBe(true);
});

test("done: the hub gate's ticket carries the label, not the flag", async () => {
  const g = fakeIo();
  const tr = github(gh(), g.io, ["acme/web"]);
  await tr.done({ ...ticket(3), labels: ["Ready-To-Merge"] });
  await tr.done(ticket(4));
  expect(g.cmds).toEqual(["gh issue close 3 --repo acme/web", "gh issue edit 3 --repo acme/web --remove-label ready-to-merge", "gh issue close 4 --repo acme/web"]);
});

test("done: an issue merged straight from In Review loses every tender state label", async () => {
  const g = fakeIo();
  await github(gh(), g.io, ["acme/web"]).done({ ...ticket(3), labels: ["in-review", "In-Progress", "bug"] });
  expect(g.cmds).toEqual(["gh issue close 3 --repo acme/web", "gh issue edit 3 --repo acme/web --remove-label in-progress --remove-label in-review"]);
});

test("removeLabels removes the named labels in one edit and leaves the issue open or closed as it is", async () => {
  const g = fakeIo();
  await github(gh(), g.io, ["acme/web"]).removeLabels(ticket(3), ["in-progress", "needs-human"]);
  expect(g.cmds).toEqual(["gh issue edit 3 --repo acme/web --remove-label in-progress --remove-label needs-human"]);
});
