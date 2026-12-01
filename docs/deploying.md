# Deploying a hub

How to run the [hub](hub-api.md) on an always-on machine so several machines share one queue. Nothing here assumes a provider: any Linux host you can reach privately works, whether it is a VPS, a home server or a VM. Commands named below are tender's; the network and backup tools are examples, not requirements.

## Shape

- **One hub host** runs `tender hub serve`: the store (`hub.db`), the API, the lease sweeper, tracker polling, the merge gate and tracker writes. It can also be a worker.
- **Worker nodes** run `tender node` and `tender run`: a ticket starts only on the worker that claims its hub task. A worker takes unlabelled tickets and its own `host:<host>`, never another host's. Any number, on any machines, all using the hub's tracker account (the same `gh` login, `LINEAR_API_KEY`).
- **An interactive node** (a laptop) joins with `agent new <name> --interactive`: it claims only tasks reserved for you, and is where you `watch`, `open` and `resume`.

## Host requirements

- Linux with Landlock if sessions run in nono (`setup.md` lists the tools; `scripts/setup.sh` installs them and checks Landlock). A host that is itself the boundary, such as a dedicated VM, can use `sandbox: "none"`.
- Always on, with a clock in sync (leases and token expiry are time-based).
- Disk for one clone per live ticket plus the agent's build output; size it for `maxConcurrent` clones of your largest repo.
- The hub host needs `gh` and the tracker credentials: its gate merges PRs and closes tickets.
- Outbound HTTPS to GitHub (and Linear or Jira, if used) and to the agents' model APIs.

## Network

`hub.listen` is plain HTTP. Never expose it directly:

- **Private network (preferred):** keep `hub.listen` on loopback and put a private overlay in front, so only your machines reach it. For example, with Tailscale: `tailscale serve --bg 7420`, then `node.hub` is `https://<host>.<tailnet>.ts.net`.
- **Public with TLS:** a reverse proxy with TLS in front of loopback. Hub tokens are then the only protection, so keep them short-lived and scoped. For example, a Caddyfile:

  ```
  hub.example.com {
    reverse_proxy 127.0.0.1:7420
  }
  ```

**Webhooks** are optional; without them the hub polls every 20 seconds. A tracker must reach `POST /v1/hooks/github` or `/v1/hooks/linear`, so with a private network expose only that path publicly (for example a Tailscale Funnel or one proxy route), and set `GITHUB_WEBHOOK_SECRET` / `LINEAR_WEBHOOK_SECRET` in the hub host's `.env`. Every unsigned or wrongly signed delivery is refused before it is parsed.

## Install

On the hub host:

1. Install as in [Setup](setup.md): `scripts/setup.sh owner/repo …`, then set `hub` in `tender.json` (`hub.listen`, and `hub.db` before the first run; see [config](config.md#hub-and-node)).
2. `bun scripts/service.ts hub` installs `tender-hub.service`. If this host also runs agents, add `node` and `run` too (`bun scripts/service.ts node`, `scripts/run.sh service`).
3. `tender hub owner-token <you>` prints your owner token; keep it in a password manager.
4. `tender hub link <you> github <login> owner` so your ticket comments carry owner trust.

On each other machine:

1. Install as in [Setup](setup.md), set `node.hub` to the hub's URL and `node.token` to `file:~/.config/tender/node.token`.
2. On the hub host, `tender agent new <name>` (add `--interactive` for a laptop) prints a one-hour, one-use join code.
3. On the machine, `tender join <code>`, then install `node` (and `run` for a worker) as services.

## Agent logins on a headless host

Sign in once on the host, interactively over SSH: `claude auth login` (or `claude setup-token` for `sandbox: "none"`, see [Auth](auth.md)) and `CODEX_HOME=~/.codex-tender codex login`. `tender run` refreshes both before they expire; it warns 3 days before a Claude login's own limit. Every host signed in to the same subscription shares its rate limits, so set `maxConcurrent` per host with the total in mind.

## Backups

- `bun scripts/service.ts backup` installs an hourly `tender hub backup`, which writes `<store>.bak` with `VACUUM INTO` while the hub serves.
- Copy `<store>.bak` off the host on a schedule with any tool (rsync, restic, object storage). A backup on the same disk is not a backup.
- Restore: stop `tender-hub` and, on the hub host, `tender run` (with its sessions), intake and `prs`; `tender hub restore <file>` refuses while the hub, a run, an intake, a `prs`, an `open` or `resume`, or a `hub owner-token`, `agent new` or `hub link` holds its lock, and those three refuse while a restore runs. Then start them again. Work after the backup is lost. A node that saw newer events gets `cursor_unknown`, logs it, clears its cursor and resumes from its token's read position in the backup, passing over the events it already delivered. The restore marker lands past the newest id of the backup, of the store it replaces and of the clock (in milliseconds), so restoring the same backup twice never reuses an id.
- Run one restore drill on the real host before you rely on it.

## Verify a deployment

1. `tender status` on each machine lists every node, with `last_seen_at` recent.
2. A ready ticket on a throwaway repo goes through pickup, PR, review feedback, Ready to merge and done (see [Lifecycle](lifecycle.md)), with auto-merge `off` or `shadow`.
3. Stop one worker's network for 10 minutes: its claims lapse and are requeued, and the worker resumes from its cursor when it is back.
4. Run the restore drill.
5. Watch memory (`systemctl --user status tender-hub`) for a week under real load; `bun scripts/soak.ts` is the local version of this check.
