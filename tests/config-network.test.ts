import { expect, test } from "bun:test";
import { validHost } from "../src/config/config";
import { AGENT_CLIS, AGENTS } from "../src/agents";
import { forgeOf } from "../src/forges";
import { CURATED, DENY } from "../src/config/network";
import { covers } from "../src/agents/agent";

const HOSTING = ["github.io", "vercel.app", "netlify.app", "pages.dev", "workers.dev", "readthedocs.io", "herokuapp.com", "glitch.me", "fly.dev", "onrender.com", "web.app", "firebaseapp.com", "surge.sh", "gitlab.io", "ngrok.io", "trycloudflare.com"];

const sessionAndContent = [...Object.values(AGENTS).flatMap((a) => a.sessionHosts ?? []), ...forgeOf().sessionHosts.map((d) => (typeof d === "string" ? d : d.domain)), ...forgeOf().contentHosts];
const allowed = [...CURATED, ...Object.values(AGENT_CLIS).flatMap((c) => c.hosts), ...sessionAndContent];
const wildcardOrHosting = (h: string) => h.includes("*") || HOSTING.some((p) => covers(`*.${p}`, h) || h === p);

test("every listed host passes the host validator", () => {
  const hosts = [...DENY, ...allowed];
  expect(hosts.filter((h) => !validHost(h))).toEqual([]);
});

test("no curated host is a wildcard or a hosting platform anyone can deploy to", () => {
  expect(CURATED.filter(wildcardOrHosting)).toEqual([]);
});

test("no forge content host or agent or forge session host is a wildcard or a hosting platform anyone can deploy to", () => {
  expect(sessionAndContent.filter(wildcardOrHosting)).toEqual([]);
});

test("no allowed host is also denied", () => {
  expect(allowed.filter((h) => DENY.some((d) => covers(d, h)))).toEqual([]);
});
