import { expect, test } from "bun:test";
import { validHost } from "../src/config/config";
import { AGENT_CLIS, AGENTS } from "../src/agents";
import { forgeOf } from "../src/forges";
import { CURATED, DENY } from "../src/config/network";
import { covers } from "../src/agents/agent";

const HOSTING = ["github.io", "vercel.app", "netlify.app", "pages.dev", "workers.dev", "readthedocs.io", "herokuapp.com", "glitch.me", "fly.dev", "onrender.com", "web.app", "firebaseapp.com", "surge.sh", "gitlab.io", "ngrok.io", "trycloudflare.com"];

const allowed = [...CURATED, ...Object.values(AGENT_CLIS).flatMap((c) => c.hosts), ...Object.values(AGENTS).flatMap((a) => a.sessionHosts ?? []), ...forgeOf().sessionHosts.map((d) => (typeof d === "string" ? d : d.domain)), ...forgeOf().contentHosts];

test("every listed host passes the host validator", () => {
  const hosts = [...DENY, ...allowed];
  expect(hosts.filter((h) => !validHost(h))).toEqual([]);
});

test("no curated host is a wildcard or a hosting platform anyone can deploy to", () => {
  expect(CURATED.filter((h) => h.includes("*") || HOSTING.some((p) => covers(`*.${p}`, h) || h === p))).toEqual([]);
});

test("no allowed host is also denied", () => {
  expect(allowed.filter((h) => DENY.some((d) => covers(d, h)))).toEqual([]);
});
