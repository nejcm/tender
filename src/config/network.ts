/** Hosts a nono session never reaches, even under `"open"`. */
export const DENY = ["pastebin.com", "*.pastebin.com", "webhook.site", "*.webhook.site", "requestbin.com", "*.requestbin.com", "*.ngrok.io", "*.ngrok-free.app", "transfer.sh", "*.trycloudflare.com"];

/** Package registries and docs hosts a `"curated"` or listed session reaches, with the forge's `contentHosts`: each serves content with no sink an attacker can read back (no user-deployable sites, request logs its owner sees, or anonymous write). */
export const CURATED = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "rubygems.org",
  "bun.sh",
  "nodejs.org",
  "developer.mozilla.org",
  "docs.python.org",
  "docs.rs",
];
