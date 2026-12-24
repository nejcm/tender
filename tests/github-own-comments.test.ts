import { expect, test } from "bun:test";
import { github } from "../src/trackers/github";
import type { GitHubSource } from "../src/types";
import { config, fakeIo, useTempRoot } from "./helpers";

useTempRoot();

const issue = { number: 7, title: "t", body: "", html_url: "https://github.com/acme/web/issues/7", state: "open", updated_at: "2026-11-28T10:00:00Z", labels: [], assignees: [] };

test("tender's own comments on a ticket are not read back as tracker comments; a human's that look alike are", async () => {
  const { io } = fakeIo((a) => (a[2] === "user" ? { out: "Tender-Bot\n" } : a[2] === "repos/acme/web/issues/7" ? { out: JSON.stringify(issue) } : undefined));
  const tr = github(config().sources[0] as GitHubSource, io, ["acme/web"]);
  const seen = async (login: string, body: string) => {
    const payload = { action: "created", issue: { ...issue, pull_request: undefined }, comment: { id: 1, body, created_at: "", user: { login, id: 9 } }, repository: { full_name: "acme/web" } };
    const req = new Request("http://hub", { method: "POST", headers: { "x-github-event": "issue_comment" }, body: JSON.stringify(payload) });
    return (await (await tr.webhook!(req)).changes()).comments.map((c) => c.body);
  };
  expect(await seen("tender-bot", "tender: picked up on box")).toEqual([]);
  expect(await seen("tender-bot", "please also fix the docs")).toEqual(["please also fix the docs"]);
  expect(await seen("ana", "tender: picked up on box")).toEqual(["tender: picked up on box"]);
});

test("a failed lookup of tender's own login is retried on the next comment, not kept", async () => {
  let up = false;
  const { io } = fakeIo((a) => (a[2] === "user" ? (up ? { out: "tender-bot\n" } : { code: 1, err: "HTTP 502" }) : a[2] === "repos/acme/web/issues/7" ? { out: JSON.stringify(issue) } : undefined));
  const tr = github(config().sources[0] as GitHubSource, io, ["acme/web"]);
  const payload = { action: "created", issue, comment: { id: 1, body: "tender: picked up on box", created_at: "", user: { login: "tender-bot", id: 9 } }, repository: { full_name: "acme/web" } };
  const seen = async () => (await (await tr.webhook!(new Request("http://hub", { method: "POST", headers: { "x-github-event": "issue_comment" }, body: JSON.stringify(payload) }))).changes()).comments;
  await expect(seen()).rejects.toThrow();
  up = true;
  expect(await seen()).toEqual([]);
});

test("own comments are the ones GitHub says the login wrote, so a renamed login keeps them", async () => {
  const c = (id: string, login: string, viewerDidAuthor: boolean) => ({ id, body: id, createdAt: "", author: { login }, viewerDidAuthor });
  const { io, cmds } = fakeIo((a) => (a[2] === "user" ? { out: "old-name\n" } : a[2] === "view" ? { out: JSON.stringify({ comments: [c("mine", "new-name", true), c("theirs", "old-name", false)] }) } : undefined));
  const own = await github(config().sources[0] as GitHubSource, io, ["acme/web"]).ownComments({ id: "gh-7", ref: "7", repo: "acme/web", title: "", body: "", url: "" }, 0);
  expect(own.map((x) => x.id)).toEqual(["mine"]);
  expect(cmds.some((x) => x.startsWith("gh api user"))).toBe(false);
});
