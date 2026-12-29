# Deploying a hub

How to run the [hub](hub-api.md) on an always-on machine so several machines share one queue. Nothing here assumes a provider: any Linux host you can reach privately works, whether it is a VPS, a home server or a VM. Commands named below are tender's; the network and backup tools are examples, not requirements.

## Scaling out

For more agents at once, add workers, not hubs: any number of machines, each taking up to its own [`runner.maxConcurrent`](config.md#runner), and no two ever hold one ticket.

**One hub per tracker.** Two hubs cannot see each other's claims, so both start the same ticket. On GitHub a ticket stays ready after its pickup (the ready label stays, and an assignment to the tender account itself does not count as someone else's), so a second hub takes it whenever it polls. On Linear, Jira, Plane and ClickUp a picked-up ticket leaves Todo, so only two hubs polling before either moves it collide. A runner with no `runner.hub` is [a hub of its own](config.md#local-hub); `tender runner run` logs this at start when it polls a tracker, and `tender runner doctor` prints it.

- **Fixed machines** (servers, VMs, laptops) each join once with a code: [Install](#install).
- **Pods and autoscaled containers** enroll with one shared secret: [Runner pools](#runner-pools).
- **One machine today:** [From a local hub to a served one](#from-a-local-hub-to-a-served-one).

What a growing fleet meets first:

- **Claims:** a worker holds at most 8 at once on a served hub, those parked for a human aside, whatever its `maxConcurrent` ([limits](hub-api.md#requests)). For more, add workers.
- **No fairness between workers:** each pull takes the most urgent, then oldest, task it may, so a worker that asks more often gets more. [Route](#routing-tickets-to-a-runner) tickets or limit tokens to keep work apart.
- **Pacing:** a repo at its [`maxInReview`](config.md#repos-and-defaults) starts nothing new, and `hub.limits.staggerSeconds` spaces out a planner's children, however many workers are idle.
- **Tracker reads:** without webhooks the hub polls every 20 seconds. Each poll reads the blockers of at most 5 tasks per tracker, and a ticket waits for that read before a worker may claim it, so a large batch reaches workers over several polls.
- **The hub itself:** ticket reads limit new work first, but with 200 busy simulated workers the hub also had almost no idle time left. [Measured capacity](#measured-capacity) has the numbers.
- **Shared budgets:** the hub's tracker account, the GitHub account or [App](#github-app-for-cloud-workers) the runners push with and each [model account](#agent-logins-on-a-headless-host) have rate limits that more workers use up faster.

### From a local hub to a served one

The machine that ran the local hub becomes the hub host, and its store, with every task and claim, becomes the served hub's. Run every machine on the same tender version: a store migrates when a newer version starts on it ([ADR 0010](adr/0010-store-migrations.md)), and the hub refuses a machine on another `major.minor` ([Version](hub-api.md#requests)).

If another machine's local hub polls any of the same tickets, [stop that one](#another-machine-with-a-local-hub) before anything else. Then, while the local runner still runs:

1. Optional: create the [GitHub App](#github-app-for-cloud-workers) and set `hub.githubApp` in `tender.json`; without it each worker pushes with its own `gh` login.
2. Give each open Linear ticket that goes to its repo by project a `repo:owner/name` label or a `repo: owner/name` description line: a served hub [does not route by project](lifecycle.md#which-repo-a-ticket-goes-to).

Next, in one go, from the tender checkout. Sessions keep running meanwhile, but once their leases run out, about 15 minutes after the runner stops (3.5 for a claim still starting), the hub requeues their tasks and another runner may start the same tickets:

3. `systemctl --user stop tender-run` (or end the foreground run).
4. In `tender.json`, keep the `hub` section and `workspaceRoot` as they are: `hub serve` opens the same store. Add to `runner`: `"hub": "http://127.0.0.1:7420"` (what `hub.listen` serves) and `"token": "file:~/.config/tender/node.token"`.
5. `bun scripts/service.ts hub`
6. `bun tender.ts agent new <host> --force`, with the `host` of `tender.json`, then `bun tender.ts join <code>`. `--force` replaces the local hub's own token for this machine; its claims stay, and the warning about limits does not apply, as that token had none.
7. `bun scripts/service.ts node`, then `scripts/run.sh service`.
8. `bun tender.ts status` lists this machine as a node and its claims as before.

Then:

- Your name on this hub is `owner`, which the local hub made: `bun tender.ts hub owner-token owner` prints your token, and `hub link owner …` links your login. Any other name adds a second human, and `agent new` then needs `--owner`.
- Put a [private network or TLS](#network) in front of the hub, and install the hourly [backup](#backups).
- Add each other machine as in [Install](#install), or a [pool](#runner-pools) for pods; one that has a local hub, as [below](#another-machine-with-a-local-hub).

To serve the hub from another host instead, move the store there with a [backup and restore](#backups) before step 5, never as a copy of the live file.

#### Another machine with a local hub

Its tasks live only in its own store and do not move. How it stops depends on what it polls:

- **Any of the same tickets as the hub host** (the same GitHub repo, or the same Linear team, Jira or Plane project or ClickUp Space): stop it before the cutover, sessions included, since the hubs already collide. `accept.routedOnly` is not enough: its hub would go on polling and writing.
  1. Note its tickets from `bun tender.ts status`. Take the ready label off each one with an open PR, so no hub starts it again; finish those PRs and tickets by hand.
  2. `systemctl --user stop tender-run`, then end its sessions, which outlive the runner, with the `tmux kill-session` and `systemctl --user kill` commands of step 1 in [Reset](e2e.md#reset).
  3. The other tickets start over under the remaining hub: GitHub ones are still ready, any other goes back to Todo by hand. Work not pushed stays in the clones under `workspaceRoot`.
- **None of them:** it can finish first, before or after the cutover. Set `"accept": {"routedOnly": true}` in its `runner` section and restart `tender-run`, so it takes no new tickets (nor a feedback round, unless the ticket has a `runner:<host>` label). Once its tickets are done, `systemctl --user stop tender-run` and remove `accept`.

Once it is stopped and the served hub runs:

1. On the hub host, add the `hub.sources` and `repos` it lacks to `tender.json`, and those sources' keys to `.env`, then `systemctl --user restart tender-hub`: the hub reads them only at start.
2. Join the machine as in [Install](#install): its `hub` section goes, its own `repos` stay.

### Measured capacity

One recorded run of `scripts/bench-hub.ts` on 2026-12-28, against the hub of commit `c15eae08`: real runner and node code for 10, 50 and 200 workers with 2 slots each, all in one process, and only the sessions, git, `gh` and the tracker simulated.

- **Machine:** AMD Ryzen 9 8945HS (16 threads), 31 GB RAM, Linux 7.3.10, Bun 1.5.0, the store on btrfs, with other work running on it, compile jobs and graphics benchmarks included. File-descriptor limit 524288. No proxy: hub and workers spoke over loopback.
- **Length:** 8 minutes a run, 14 runs, each on a fresh store with 2000 finished tasks. Simulated sessions lasted 1 to 6.4 minutes, and 5 to 20 seconds in the tracker runs.
- **Repeat it** (Linux, about 2 hours): `bun scripts/bench-hub.ts --workers 10,50,200 --scenario all --minutes 8 --seed 1`. It prints more columns than shown here, then every sample as JSON.

The hub has since stopped waiting for the disk on [a request's last use and an `ack`](hub-api.md#requests), and waiting workers no longer try tickets whose blockers are unread, so with many workers it now has more room than these numbers show. In 3-minute `tracker` runs with 200 workers and a tracker that answers in 50 ms, five each before and after, median hub CPU went from 55% to 29% and the median write from 551 to 47 ms. Grants stayed limited by the blocker reads.

What the recorded run means for sizing:

- **New tracker tickets: about 15 a minute per tracker system.** The hub reads the blockers of 5 tickets every 20 seconds (4 new ones while others wait on open blockers), and that was the first limit on new work: 200 workers had free slots all the while. A tracker that allows few requests lowers it further. To keep `S` slots busy with sessions of `M` minutes you need `S / M` tasks a minute. New tickets of one tracker supply at most 15; feedback rounds and tasks made on the hub do not wait for that read.
- **Tasks already on the hub: free slots limited the grants.** In `backlog` and `mixed`, grants grew with the workers, and a free slot got its task in under 0.8 seconds even with 200. That is not spare room on the hub.
- **Host: with 200 busy workers the hub was nearly full.** Its one main thread does the work and waits for commits to reach the disk, so about 60% CPU (of one core) can already be a full hub: in a repeat of `burst` with 200 workers (commit `ed8c1660`), a hub at 55% or more was computing in 101 of 193 one-second samples, waiting for the disk in 91 and idle in 1. No renewal was missed; latency rises first (median grant in `backlog`: 12 ms with 50 workers, 337 ms with 200). Give the store a fast disk as well as a fast core.
- **Memory and connections:** memory peaked at 123 MB. Each worker keeps two long polls open; its `node` and `runner run` also open connections for their other calls, which the simulated workers shared, so allow about four per worker in the limits of the host and any proxy.
- **Order:** claims go by priority, then age, so later tasks wait however many workers there are. In `mixed` with 200 workers, the repo queued first got 510 of its 960 tasks granted, the one queued last 32 of 240.

**Dispatch.** `idle`: 16 tasks over the run. `backlog`: more tasks than the slots can finish. `burst`: the hub is down for 60 seconds and comes back to two new tasks per worker. `mixed`: a backlog where half the workers may take only one repo or one label.

| Scenario | Workers | Grants a minute | Grant latency, ms | Missed renewals | 429 | Unanswered | Hub CPU, % | Hub RSS, MB | Connections |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `idle` | 10 | 2 | 62 / 66 / 66 | 0 | 0 | 0 | 1 / 3 | 67 | 24 |
| `idle` | 50 | 2 | 100 / 160 / 160 | 0 | 0 | 0 | 5 / 12 | 80 | 104 |
| `idle` | 200 | 2 | 455 / 546 / 546 | 0 | 0 | 0 | 25 / 47 | 102 | 411 |
| `backlog` | 10 | 5.1 | 8 / 35 / 38 | 0 | 0 | 0 | 1 / 3 | 66 | 14 |
| `backlog` | 50 | 25.4 | 12 / 132 / 175 | 0 | 0 | 0 | 11 / 29 | 76 | 58 |
| `backlog` | 200 | 102.5 | 337 / 452 / 784 | 0 | 11 | 1 | 56 / 65 | 123 | 249 |
| `burst` | 10 | 3.7 | 8 / 36 / 38 | 0 | 0 | 0 | 1 / 4 | 60 | 19 |
| `burst` | 50 | 18.7 | 10 / 83 / 184 | 0 | 38 | 0 | 7 / 26 | 78 | 86 |
| `burst` | 200 | 75.3 | 166 / 395 / 709 | 0 | 92 | 163 | 41 / 61 | 113 | 373 |
| `mixed` | 10 | 5.1 | 7 / 29 / 31 | 0 | 0 | 0 | 1 / 3 | 70 | 14 |
| `mixed` | 50 | 24 | 11 / 146 / 172 | 0 | 0 | 0 | 10 / 27 | 87 | 69 |
| `mixed` | 200 | 97.8 | 318 / 462 / 720 | 0 | 8 | 0 | 57 / 69 | 100 | 270 |

Three figures are p50 / p95 / max, two are mean / max. Grant latency counts from when a worker was asking and a task was free to claim. No task was granted twice, and no request failed on a busy store or a timeout.

- **429** is the limit of 120 writes a minute per worker, met mostly by feed acknowledgements, of which a node has since sent at most one every 10 seconds. The worker tries again later, and no lease was lost to it.
- **Unanswered** requests were over a second late when the run ended. The 163 all began in the last 30 seconds, long after the outage, when writes took up to 5.2 seconds; the slowest read of the run took 7.7. The repeat had 1, and no write over 0.9 seconds. The cause was not recorded; slow disk syncs are the likely one, since 5 ms added to each sync gave the same slow writes at low CPU.
- **After the outage** in `burst` with 200 workers, tasks waited 21 / 172 / 186 seconds, mostly for a free slot. Hub events reached some workers up to 61 seconds after the hub was back, because a worker that lost the hub waits longer between tries, up to a minute.

**Tracker throughput.** 115 tickets become ready at once on a fake Plane, with 200 workers (400 slots); figures cover the 7 minutes after that, hub CPU the whole 8-minute run.

| Tracker answers in | Its limit | Granted of ready | Grants a minute | First ticket listed after | Waiting for a blocker read | Waiting for a worker | Outbox at the end | Refused by the tracker | Hub CPU, % |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 50 ms | none | 100 of 115 | 14.3 | 26 s | 60 / 105 / 110 | 0 / 0 / 0 | 77 | 0 of 1023 | 66 / 87 |
| 200 ms | 60 a minute | 30 of 115 | 4.3 | 130 s | 90 / 110 / 115 | 0 / 0 / 0 | 35 | 29 of 449 | 62 / 100 |

The two waiting columns count tickets, sampled every 5 seconds. The outbox holds the hub's own writes to the tracker, and it grew through both runs; these short sessions fill it faster than real ones. Hub CPU was about 20% until the tickets were listed, then averaged 75% and 89%, so waiting tickets and idle workers load it too.

**Not measured:** more than 200 workers, runs over 8 minutes, a network or proxy between workers and hub, a real tracker, webhooks, or real sessions, git and GitHub. The numbers give no maximum worker count.

## Shape

- **One hub host** runs `tender hub serve`: the store (`hub.db`), the API, the lease sweeper, tracker polling, the merge gate and tracker writes. It can also be a worker.
- **Worker nodes** run `tender node` and `tender runner run`: a ticket starts only on the worker that claims its hub task. A worker takes any task its token's [scopes](hub-api.md#requests) cover (repos, kinds, labels) that is not [routed](#routing-tickets-to-a-runner) to another runner; `host:` is an ordinary label. Any number, on any machines; they hold no tracker credentials, since the hub makes every ticket write.
- **An interactive node** (a laptop) joins with `agent new <name> --interactive`: it claims only tasks reserved for you, and is where you `watch`, `open` and `resume`.
- **A developer's machine** joins as an interactive node without tender's sandbox or workers: see [Joining as a developer](#joining-as-a-developer).

## Host requirements

- Linux with Landlock if sessions run in nono (`setup.md` lists the tools; `scripts/setup.sh` installs them and checks Landlock). A pod or container usually has no systemd user manager: its sessions then run without [scopes](sandbox.md), and a stop kills only their tmux window; the pod itself bounds what is left. A host that is itself the boundary, such as a dedicated VM, can use `sandbox: "none"`.
- Always on, with a clock in sync (leases and token expiry are time-based).
- Disk for one clone per live ticket plus the agent's build output; size it for `maxConcurrent` clones of your largest repo.
- The hub host needs `gh` and the tracker credentials: its gate merges PRs and closes tickets.
- A runner host, a pod included, needs a `gh` login (`gh auth status`) that can read its repos and add labels: it clones and fetches the base, looks up repos and PRs, runs `runner doctor` and cleanup, and labels its PRs `tender` with it. With `hub.githubApp`, pushes and PR creation use the claim's App token instead, so that login needs only Contents and Metadata read and Pull requests read and write (for the label); without it, the login also pushes and opens PRs, so it needs Contents write too, and a session's `git push` can reach every repo and branch it can write. Runners may share one GitHub account or use one each: tender finds PRs by repo and `agent/<ID>` branch, never by author. A session can comment as that account, so keep it out of `feedbackAuthors`. Give each machine or cluster its own credential: a fine-grained or bot-account `GH_TOKEN` with access to its repos, or `gh auth login` on a single host; never a person's login on a shared fleet. For an HTTPS `github.com` origin, tender's own `git fetch` and `ls-remote` ignore any credential helper in the host's git config for that host and authenticate through `gh auth git-credential`, so a pod with only `GH_TOKEN` needs no `gh auth setup-git` for them (an SSH origin still uses the host's SSH keys); on a `sandbox: "none"` repo without `hub.githubApp`, though, the session's own `git push` and tender's WIP push use the host's git config, so such a pod needs a git credential helper, e.g. `gh auth setup-git`; `runner doctor` checks each existing base clone with one `git ls-remote`.
- Outbound HTTPS to GitHub (and Linear, Jira, ClickUp or your Plane, if used) and to the agents' model APIs.

## Network

`hub.listen` is plain HTTP. Never expose it directly:

- **Private network (preferred):** keep `hub.listen` on loopback and put a private overlay in front, so only your machines reach it. For example, with Tailscale: `tailscale serve --bg 7420`, then `runner.hub` (or `dev.hub`) is `https://<host>.<tailnet>.ts.net`.
- **Public with TLS:** a reverse proxy with TLS in front of loopback. Hub tokens are then the only protection, so keep them short-lived and scoped. For example, a Caddyfile:

  ```
  hub.example.com {
    reverse_proxy 127.0.0.1:7420
  }
  ```

**Private CA:** set two variables for each worker's `tender`, `NODE_EXTRA_CA_CERTS=<ca.pem>` for the runner and node themselves, and `SSL_CERT_FILE=<bundle.pem>` (the system roots plus that CA in one file) for nono, whose proxy checks the hub's certificate for a session's own `tender` commands. Bun ignores `NODE_EXTRA_CA_CERTS` in `.env`, so set both in the environment. For a service, set them, as absolute paths, in the shell that installs it, e.g. `NODE_EXTRA_CA_CERTS=/etc/tender/ca.pem SSL_CERT_FILE=/etc/tender/bundle.pem scripts/run.sh service`: every service installer (`tender service`, `scripts/service.ts` and `scripts/run.sh`) writes the ones set then into the service, `--print` shows them, and a later install without them drops them. A session gets `SSL_CERT_FILE` from the tmux server, so set it before that starts; one already running keeps its old value. The URL must not be `localhost` or `127.0.0.1`: a session reaches those without the proxy, so it sees the hub's own certificate and refuses it.

**Corporate proxy:** `tender` sends its hub calls through `HTTPS_PROXY` (`HTTP_PROXY` for an `http://` hub), loopback ones too, unless `NO_PROXY` names the hub's host: set it for `tender runner run` and `tender node`, e.g. `NO_PROXY=hub.example.com` (a domain also covers its subdomains, and `host:port` only that port). A session with `sandbox: "none"` takes these variables from the tmux server, so set them before that starts. Under nono a session's own `tender` calls ignore them: nono sets its own, and its proxy connects to the hub directly unless `NONO_UPSTREAM_PROXY` chains it to yours; then name the hub in `NONO_UPSTREAM_BYPASS`.

**Webhooks** are optional; without them the hub polls every 20 seconds. A tracker must reach `POST /v1/hooks/github`, `/v1/hooks/linear`, `/v1/hooks/plane` or `/v1/hooks/clickup`, so with a private network expose only that path publicly (for example a Tailscale Funnel or one proxy route), and set `GITHUB_WEBHOOK_SECRET` / `LINEAR_WEBHOOK_SECRET` / `PLANE_WEBHOOK_SECRET` / `CLICKUP_WEBHOOK_SECRET` in the hub host's `.env`. Every unsigned or wrongly signed delivery is refused before it is parsed.

## Install

On the hub host:

1. Install as in [Setup](setup.md): `scripts/setup.sh owner/repo …`, then set `hub` in `tender.json` (`hub.listen`, and `hub.db` before the first run; see [config](config.md#hub)).
2. `bun scripts/service.ts hub` installs `tender-hub.service`.
3. `tender hub owner-token <you>` prints your owner token; keep it in a password manager.
4. `tender hub link <you> github <login> owner` so your ticket comments carry owner trust.
5. If this host also runs agents, point its runner at the served hub: set `runner.hub` to the URL `hub.listen` serves (`http://127.0.0.1:7420` by default) and `runner.token` to `file:node.token`, run `tender agent new <host>` and `tender join <code>`, then install `node` and `run` (`bun scripts/service.ts node`, `scripts/run.sh service`). Without `runner.hub`, `node` has no hub URL to follow and `tender runner run` refuses the store lock `hub serve` holds. A `sandbox: "none"` session on this host can read the hub's store and keys.

The hub's service `gh` login posts the owner alerts of tasks with no ticket, all but `no_runner`, as PR comments, also with `githubApp` set, whose tokens cover only worker pushes and PR creation: give that login PR comment permission on the hub's repos.

On each other machine:

1. Install as in [Setup](setup.md), set `runner.hub` to the hub's URL and `runner.token` to `file:~/.config/tender/node.token`, and drop the `hub` section.
2. On the hub host, `tender agent new <name>` (add `--interactive` for a laptop) prints a one-hour, one-use join code.
3. On the machine, `tender join <code>`, then install `node` (and `run` for a worker) as services.

A joined token, a worker's or a laptop's, expires after 30 days unused, and 365 days after the join even in daily use. In the last 14 days, `tender status` (on the machine, and for its owner on any other that reaches the hub by URL, so not on a hub-only host) and `tender runner doctor` on the machine show the date; nothing alerts you if you run neither. <a id="refused-token"></a>When it expires, `tender runner run` stops its sessions and exits 3, like a pool runner whose token is refused, and `tender join` is refused while that run lives. On Linux the installed service then stays stopped (`systemctl --user status tender-run` shows it failed) until you join and start it, instead of trying every 30 seconds; so does `tender-node`. Before it expires: on the hub host, `tender agent new <name> --force` with every `--interactive`, `--repos`, `--kinds` and `--labels` the agent was made with, as the new token has only the limits this command names (a code without `--force` gets `409 session_live` while the old token lives); on the machine, stop `tender runner run`, `tender join` with that code, then start the worker again (`systemctl --user start tender-run`, and `tender-node`, where they run [as services](setup.md)); tmux sessions survive the restart and its startup call lists them; their session `tender` is refused from the join until the new run's first renew, about a minute.

- A token issued before these limits keeps its old ones (a day unused, 30 days in all) until its machine joins again.
- A machine that lost its token file is refused with `409 session_live` until the old token expires, up to 30 days, so mint its code with `--force`, or `tender agent revoke <name>` first.
- A copy of the token file works until the token expires or is revoked: `tender agent revoke <name>` as soon as a machine or a copy of its files is lost. A shorter limit, such as 90 days in all, would cut a thief off sooner for about four re-joins per machine per year. Swapping the token at each renewal would expose a theft, but needs handling for lost replies, processes that share a token file, read-only token mounts and claims tied to a token; it is worth another look if tokens leave trusted machines.

Every machine, a developer's and a pool's image included, must run the hub's `major.minor`: after a hub upgrade to a new minor, move them too ([Upgrading](setup.md#upgrading)). A copy of tender with no `.git` or no tags, such as an image, or a binary outside its checkout, does not know its version, and the hub refuses it: set `TENDER_VERSION` to the release it was built from (`0.28.0`). Set it per build, never to match the hub: a wrong value defeats the check. A hub that does not know its own version logs a warning at start and refuses nobody.

## Runner pools

> [!WARNING]
> A pool often runs ephemeral pods from one image and one secret. Do not put a Claude `setup-token` or one person's subscription login in a shared pod secret to clone across the fleet; use [API-key auth](auth.md#api-keys), or check your provider's terms and run one credential per pod/host ([Terms](auth.md#terms-of-service)).

For runners that come and go (autoscaled pods or containers), one pool secret replaces a join code per machine ([how enrolling works](hub-api.md#runner-pools)):

1. On the hub host: `tender pool new <name> --max <n>` (with `--repos`, `--kinds`, `--labels` as for `agent new`, and `--owner` once the hub has more than one human) prints the secret once.
2. Give each runner the secret as the secret env var `TENDER_POOL_SECRET` (e.g. from a Kubernetes Secret) and start it with `sh -c 'tender join --pool && unset TENDER_POOL_SECRET && { while :; do tender node; sleep 10; done & tender runner run; }'`, with its config at `~/.config/tender/tender.json`, or with `--config <path>` on all three `tender` commands. The image needs [git 2.49 or later](setup.md#1-requirements), newer than Debian 13's. `tender node` brings gate bounces and `tender msg` to the sessions; the loop starts it again 10 seconds after it exits, for any reason. The container ends when `tender runner run` does, with its exit code, and takes the node with it. `tender join --pool` reads the secret from `TENDER_POOL_SECRET`, or from stdin when that is unset, and refuses it as an argument, where any process on the host could read it. Each start enrolls the runner as its config's `host`, replacing that instance's older token, and saves the new one in `node.token`; `unset` keeps the secret out of both processes and the sessions the runner starts. Every replica needs its own `host`: render it into each runner's `tender.json` at start (e.g. from the pod name), never share one config between replicas. For enrolling it must be 1-64 letters, digits, `_`, `.` or `-`, starting with a letter or digit. `tender join --pool` refuses while a `tender runner run` of the same token is live, since swapping the token under it would end it. That `sh` is the container's PID 1 and does not handle `SIGTERM`, so a stop waits out the grace period and ends in `SIGKILL`: run the container with an init (`podman run --init`, `docker run --init`, or `tini` as the entrypoint; Kubernetes has no `--init`, so use `tini` there), and a stop ends it at once.
3. `tender pool ls` lists the instances heard from in the last 15 minutes; `tender pool revoke <name> <instance>` stops that runner and bars its name, `tender pool revoke <name>` the secret and all of them. Instance revoke does not contain a leaked secret: whoever holds it can still enroll under another name while a slot is free, or replace a sibling's token by enrolling under its name. For a runner that may have leaked the secret, revoke the pool.

To scale a pool, poll [`GET /v1/status?queue=1`](hub-api.md#queue) and read `queue.pools.<name>`: `unclaimed` is the work it could take now, also at zero instances, and `running` the work its instances hold. Scale on their sum: on `unclaimed` alone, a scaler stops pods that are busy.

- Poll with an owner token, or an agent token scoped to a label no ticket has (`tender agent new --labels`). Any other agent token may claim, so its polls count as a live runner in `tender why` and keep the [`no_runner` alert](#monitoring) from firing.
- `unclaimed` always ignores the pods' own [`runner.accept`](config.md#runner) and broken agent logins, so with `routedOnly` or `from: "owner"` it counts tickets they never take, and the scaler keeps idle pods. Narrow a scaled pool with `tender pool new --repos`, `--kinds` and `--labels` instead.

An idle runner still calls the hub every minute, so it keeps its slot and learns of a refused token. When the hub refuses a runner's token (revoked, evicted from a full pool, replaced, or idle a day), `tender runner run` stops its held sessions, and any an ended claim left running, at once, without waiting out their leases, then, once every stop succeeded, sends the hub each held claim's exit proof, best-effort (5 seconds each, so an unreachable hub delays no stop or retry), and once each is stopped (a session tmux confirms gone counts as stopped, and leftover files do not hold it up) exits with 4 (`token_revoked`), 6 (`token_replaced`) or 3 (`token_invalid`), so a supervisor that restarts it enrolls it again. Restart on any exit: a revoked instance's enrollment then fails with `403 instance_revoked`. The hub orphans a revoked or evicted instance's started claims at once; another runner can claim them ten minutes after the later of their lease expiry and the last use of the token recorded on their attempt (the one that claimed or last renewed them). A refused token cannot bring that forward: its startup call is refused too. Only a still-valid token gets the early requeue: a `tender runner run` restarted with the same live `node.token` sends a startup call, and each claim bound to that token that the call does not list is requeued at once. An instance enrolled again, or a replacement pod, gets a new token: with its `node.db` intact, its startup renews and lists the holds that survived, and only those renewed holds move to the new token; the rest wait out the deadline, since the old token's runner may still hold them. Their areas stay held until then. Once the token is refused, `tender runner run` starts no pass and waits out no pull; while a stop keeps failing (or the stop itself throws), it logs `a session stop failed, trying again` every 5 seconds and starts and pulls nothing; if that persists, kill the pod (or the host's `tender` tmux session), which ends its sessions.

The secret sits in every pod's environment for as long as the pool lives, and anyone holding it can enroll up to `max` runners with the pool's scopes: keep it in your platform's secret store, never in an image or a repo, scope the pool to the repos and kinds those runners need, and rotate it by revoking the pool and minting a new one, under the same name if you like: its instances enroll again under their old names as new agents, and the old ones keep their history. An instance's token is not in the environment, only in `node.token`, which must be a writable path: `tender join` refuses, before it spends anything, a token directory it cannot write. A token projected from a Kubernetes Secret (a join-code runner's) is a read-only input to `tender runner run` only; rotate it by updating the Secret and restarting the pod; a token `tender join --pool` could not save is never printed, so fix the file's directory and enroll again. Two runners enrolling under one `host` keep replacing each other's token, each ending the other's run.

## Routing tickets to a runner

Name your runners (`tender agent new alice-1`, `tender pool new alice-gpu --max 2`) and label a ticket `runner:alice-1` to send it to that one: only it takes the ticket, so it runs on that machine with that machine's agent logins. A pool's name routes to any of its instances. Names of agents outside pools and of live pools are unique on the hub in any case (`409 name_taken`), and `agent new` and `pool new` print the label to use. Labels match in any case, trimmed; several `runner:` labels mean any of them; one naming no runner leaves the ticket waiting, and `tender why <ticket>` says `route_unknown` ([rules](hub-api.md#routing)).

- Anyone who can label a ticket can route it to anyone's runner. Add `runner:` before or together with the ready label (`agent`), or an unrouted runner may take the ticket in between.
- Routing binds runners only: a human's claim and an interactive node's keep their rules, and a reserved ticket stays reserved.
- A child task (a planner's, or one a session proposes) follows its parent's `runner:` labels unless its own ticket carries one; relabelling the parent re-routes its open children. A relabel never moves a ticket a runner holds: it applies to its next claim (a requeue or a feedback round).
- GitHub and Linear cap a label at 50 characters, so keep `runner:<name>` within that; `agent new` and `pool new` warn when it is not.

A runner still takes unrouted tickets too. To keep one private, for work routed to it only, its owner sets `"accept": {"routedOnly": true}` in its own `tender.json`'s `runner` section ([`runner.accept`](config.md#runner)), no hub admin needed, also on a pool's instances:

```json
{ "host": "alice-1", "defaults": { "sandbox": "nono" }, "repos": ["acme/web"], "runner": { "hub": "http://hub.tailnet:7420", "token": "file:node.token", "accept": { "routedOnly": true } } }
```

- It then takes no intake runs or judge tasks, which are never routed: keep at least one runner without `runner.accept` (`routedOnly` or `from: "owner"`) for intake, or intake rules and the judge wait. A local hub whose only runner sets it runs no intake.
- The runner sends it with every `claim-next` and renew, and the hub keeps the last one: `tender why <ticket>` shows `routed_only` for that runner and `tender status` marks it `routed tickets only`, also while it is full; a runner that stops sending it clears it at its next renew.
- It narrows the runner's own pulls only; a `tender task claim` with that runner's token is still bound by `runner:` routing alone. `--labels` on `agent new` still narrows a token by any label, set by the hub admin.

Anyone can route a ticket to your runner, and it then runs on your logins. To take only your own tickets, set `"accept": {"from": "owner"}` (with or without `routedOnly`) in the runner's `tender.json`:

1. Link your tracker login first: `tender hub link <you> github <login> owner` on the hub host (or `allowlisted`; `other` does not count). A ticket is yours when its creator is linked to you, checked at each claim, so a link made later applies to tickets already waiting.
2. The author is who created the ticket, never who labelled or last edited it: a ticket someone else created stays theirs even when you route it to yourself, and someone allowed to edit a ticket you created can rewrite it and route it here. A hub task someone else proposes with your ticket, or links onto it, is not yours: it carries their body, so it is nobody's ("bob filed this one, not its ticket's author github:1001"). A child task is its parent's author's; a task with no ticket is its creator's (you, or one of your agents or nodes); a ticket the hub files itself is the hub's tracker user's, so nobody's unless linked.
3. It takes no intake runs or judge tasks either, as `routedOnly`. `tender why <ticket>` shows `not_owner` for that runner ("alice-1 takes only alice's tickets (runner.accept.from); this one is bob's", or "its author github:1001 is not linked as owner or allowlisted (hub link)"), and `tender status` marks it `owner's tickets only`. Unlike `routedOnly`, it also refuses a `tender task claim` with that runner's token (`409 not_owner`).

## Joining as a developer

A developer's own Claude Code, Codex or Antigravity sessions can work beside the workers through the hub, sharing tasks, changed paths and messages, without nono, tracker keys or `scripts/setup.sh`. Each developer's session uses their own CLI login; do not route developer sessions through a runner's subscription login. You need the `tender` binary (`bun run build` in a checkout; below, `tender` is it), `git` and `timeout` (on macOS `gtimeout`, from `brew install coreutils`), and network access to the hub.

1. On the hub host, if you have no owner there yet: `tender hub owner-token <you>`, which creates it. Then `tender agent new <you>-laptop --owner <you> --interactive --repos acme/web,acme/api` prints a one-hour, one-use join code. `--repos` limits the token to those repos (one in the hub's `repos` is saved in that spelling, whatever case you type), `--kinds` and `--labels` to tasks of those kinds carrying one of those labels; leave them out for all. With `--repos`, a Linear, Jira, Plane or ClickUp key links only a task the hub already has in those repos (`403 scope_denied` for any other), since a key names no repo.
2. On your machine, from any directory but tender's own checkout with a `tender.json` in it: `tender join <code> --hub <url>` writes a dev-only `~/.config/tender/tender.json` (`host` and `dev`, no repos) and the token beside it in `node.token`. Every `tender` command run from your projects uses that file, so the agent needs no `--config`; a `tender.json` in a project is ignored.
3. `tender hook install claude`, `tender hook install codex` and/or `tender hook install antigravity` add the node's session hooks to your own `~/.claude/settings.json`, `~/.codex/hooks.json` or `~/.gemini/config/hooks.json`, keeping your other settings and hooks. Run them again after moving the binary or the config; that replaces tender's older hooks. Codex skips new or changed hooks until you trust them: after each install, open `/hooks` in Codex and trust tender's hooks.
4. `tender service node` installs `tender-node.service` (launchd on macOS), which runs this binary's `tender node` with this `tender.json`; it delivers messages to your sessions and reports their presence and changed paths.
5. `tender team` lists the sessions, pool runners and claims of everyone working in your token's repos ([watching](watching.md)).

In a session, the agent uses the `tender-hub` skill: `tender task new acme/web "<title>" --for me --paths <glob,…>`, `tender task claim T-12` (which binds the task to the session, found through `/proc` on Linux and `ps` elsewhere, such as macOS), then `tender task status "<text>"` and `tender msg <kind> "<body>"` for that task, and `tender msg ls` to read its thread. `run`, `open`, `resume`, `intake`, `prs` and `stats` refuse this config. A message from another developer's agent, or from a worker's session, carries `cloud-agent` trust, so a session in `bypassPermissions` mode holds it for you: `tender asks` lists it, and releasing it needs your owner token (`tdo_…`), not this machine's agent token — keep an owner token only for a shell you run by hand (`tender asks release <id> --config <a tender.json whose dev.hub is this hub and whose dev.token is your owner token>`, see [config](config.md#cli)), never as an agent machine's default token (the CLI refuses hub writes with a `tdo_` token from inside a live agent session).

The token sits in a file the agent could read, since an unsandboxed session runs as you; the CLI handles it and refuses hub writes with a human's `tdo_` token inside a live session, but nothing enforces that; a real boundary, the node holding the token behind a socket, waits until this convention proves insufficient. The CLI is the agents' only way to the hub: `curl` would put the token, idempotency keys and fences in the transcript, and an MCP server would be a second surface with its own token handling.

## Agent logins on a headless host

For the default sources, on the host over SSH: `tender auth claude` stores a `claude setup-token` token (see [Auth](auth.md#claude-auth); it lasts a year, nothing refreshes it) and `tender auth codex` signs Codex in, which `tender runner run` refreshes before it expires. A pod with no terminal sets `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN_MINTED` (the date it was minted, `YYYY-MM-DD`; without it or `CLAUDE_CODE_OAUTH_TOKEN_EXPIRES`, the token's end date, the expiry is unknown and nothing warns) (or, with `api-key`, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`; for Antigravity, `GEMINI_API_KEY`) as secrets and starts with `sh -c 'tender auth --env && unset CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN_MINTED CLAUDE_CODE_OAUTH_TOKEN_EXPIRES OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY TENDER_POOL_SECRET && { while :; do tender node; sleep 10; done & tender runner run; }'` ([why both processes](#runner-pools); a pool pod adds `tender join --pool &&` before the `unset`; with no `runner.hub` there is no node to run, so end it with `exec tender runner run`). `tender auth --env` stores each agent's selected source from env, never runs a login or reads stdin, and exits non-zero naming each agent whose source has nothing there; `tender auth --env claude` imports Claude alone, for a Claude-only pod. Codex's `login` has no env path, so a pod that runs Codex selects `api-key` or `hub` for it (a `hub` source is skipped with a note, since the hub holds it). Bare `tender auth --env` imports Antigravity's key only when `runner.auth` or `hub.judge.agent` names it, so a pod that runs Antigravity sets `"auth": {"antigravity": "api-key"}`; its `login` has no env path ([Antigravity auth](auth.md#antigravity-auth)). Each secret lands in a mode-600 file, `unset` keeps it out of `tender runner run`, and under nono sessions only ever get its phantom. Every host signed in to the same subscription shares its rate limits, so set `maxConcurrent` per host with the total in mind. You can also select [API-key auth](auth.md#api-keys) per agent; on a `sandbox: "none"` repo the session sees the real key. For many runners or pods on one ChatGPT plan, sign Codex in once on the hub host instead and give each runner `"auth": {"codex": "hub"}`: a ChatGPT login has one refresh token, so only one process may refresh it ([Codex on the hub](auth.md#codex-on-the-hub)). This is for one person's runners over your own pods. On a hub with several humans, use `api-key` or a login per human: one `hub` login would serve several people's tasks.

## GitHub App for cloud workers

Optional: without it workers push and open PRs with their own host's `gh` login ([host requirements](#host-requirements)), so a session's `git push` can reach every repo and branch that login can write; `hub serve` logs one `WARN no hub.githubApp: …` line at start. With it, each claim gets a one-hour token for its repo alone, and pushes and PRs come from the App ([how sessions use it](sandbox.md)).

1. Create the App under your organization's (or account's) Settings → Developer settings → GitHub Apps → New GitHub App. Any name and homepage URL; turn the webhook off (tender does not use one). Repository permissions: **Contents** read and write, **Pull requests** read and write; Metadata read-only is added by GitHub. Nothing else: tender asks for exactly these two, and a token cannot get more than the App has. Install only on this account.
2. Note the App ID on its settings page, then generate a private key there and copy the downloaded `.pem` to the hub host, readable only by the user running `hub serve` (`chmod 600`).
3. Install the App (its Install App tab) on the repos tender works on; "Only select repositories" is enough. A repo without the installation fails its token request with `502 github_failed`, and so does one renamed or transferred on GitHub until tender's config has its new name.
4. On the hub host, add to `tender.json` and restart `hub serve`:

   ```json
   { "hub": { "githubApp": { "id": 123456, "key": "file:/etc/tender/app.pem" } } }
   ```

   `hub serve` reads and parses the key at start and refuses to start with a bad one.
5. For the `Co-authored-by` trailer, which only `commitAuthor: "agent"` repos get, link each developer's GitHub login: `tender hub link <name> github <login> <trust>` (see [CLI](config.md#cli)). Unlinked developers get no trailer. The same link lets [auto-merge](auto-merge.md) merge the PRs of their own sessions.

Check it: let a worker take a ticket; its PR shows the App (`<app-name>[bot]`) as author. The App token cannot push changes under `.github/workflows` (no `workflows` permission). Removing `hub.githubApp` and restarting `hub serve` puts the sessions workers start or resume from then on back on their own `gh` login (the hub answers `not_configured` and the claim's token file says `host`; a hub that is down or errors never does); one already running keeps its App token, and its pushes fail once that expires.

## Backups

- `bun scripts/service.ts backup` installs an hourly `tender hub backup`, which writes `<store>.bak` with `VACUUM INTO` while the hub serves.
- Earlier copies: the copy a backup replaces moves to `<store>.backups/<date>T<hour>.bak`, named by the UTC hour it was made in, so a store gone wrong can go back to before that. Only the first copy of an hour is kept, so repeated backups push no older one out. The newest 24 stay, and the first of each of the newest 7 days; with `<store>.bak` that is up to 31 whole copies of the store, so leave disk for them. Copies named past the current hour are neither counted nor deleted until that hour comes. Check `date` first: if the clock is behind, these are your good copies, so keep them. Copies made while it was behind carry old names, so the first backup after it is set right deletes most or all of them as the oldest: move any you want out of the directory first. If it ran ahead, delete them by hand once it is right, as each keeps the real copy of its hour from being made. Restore any of them the same way.
- Copy them off the host: a backup on the same disk is not a backup. Never copy the live store file itself: its newest writes are in its `-wal`. The store is not everything a new hub host needs; `tender hub backup` leaves these out, and all but `tender.json` are secrets, so encrypt the copy:
  - `tender.json`, and `.env` beside it (tracker keys, webhook secrets)
  - with `hub.githubApp`, the [App key](#github-app-for-cloud-workers), the file its `key` names
  - `<store>.codex-login.json`, with [Codex on the hub](auth.md#codex-on-the-hub). Its refresh token is replaced as it is used, so an old copy may be refused: then run `tender auth codex` again. Never let two hubs use one copy.

  For example with [restic](https://restic.net), which encrypts, after `restic init`, hourly from the hub host's own timer (`RESTIC_REPOSITORY` and `RESTIC_PASSWORD_FILE` set; keep that password somewhere else too):

  ```bash
  cd ~/tender   # the hub's checkout; the store here is the default one
  restic backup ~/.tender/ws/tender.db.bak ~/.tender/ws/tender.db.backups ~/.tender/ws/tender.db.codex-login.json tender.json .env /etc/tender/app.pem
  restic forget --keep-hourly 24 --keep-daily 7 --keep-weekly 8 --prune
  ```

  Leave out the files this hub does not have.
- Restore: stop `tender-hub` and, on the hub host, `tender runner run` (with its sessions), intake, `prs` and any `watch` or `status` reading a local hub; `tender hub restore <file>` refuses while any command on [the lock list](config.md#cli) holds its lock, and the admin commands there refuse while a restore runs. Then start them again. A restore works in `<store>.restoring` and needs free space beside the store for about twice the backup's size; without it the restore fails and the store stays as it was. In a container, mount the store's directory, not the file alone, which a restore cannot replace. A damaged store is kept as `<store>.damaged.<n>`, which takes its size again: once the restored hub runs well and you need nothing from it, delete it. Work after the backup is lost. A node that saw newer events gets `cursor_unknown`, logs it, clears its cursor and resumes from its token's read position in the backup, passing over the events it already delivered. Ticket comments the hub took in after the backup are taken in again under new ids, so a live session may get them twice. The restore marker lands past the newest id of the backup, of the store it replaces and of the clock (in milliseconds), so restoring the same backup twice never reuses an id.
- Tokens and links after a restore: the store is back as it was at the backup, tokens and linked tracker users included.
  - Always, before you start the hub, revoke again what was revoked since the backup: it works again, for up to 30 days unused from its last use before the backup. For a pool or an instance: `tender pool revoke <name> [<instance>]` (one that first enrolled after the backup gets `no instance`: revoke it once it has enrolled again). For any other agent, also one whose token a `--force` join replaced: `tender agent revoke <name>`. For an owner: `tender hub revoke-owner <name>`. Both revoke every token of that name, so then give it a new one as below. When the replaced store can still be read, the restore prints these commands (not for an instance that only enrolled again since the backup, which needs none: revoked, its name could not enroll again); an instance whose token had already expired in the backup is not listed either, though a revoked one can enroll again; join codes used or revoked since the backup are not listed, and work again until an hour after they were made.
  - Also before you start the hub, lower again the trust of each tracker user unlinked or lowered since the backup: `tender hub link <name> <tracker> <user> other` (or `allowlisted`). The restore prints these too.
  - A runner or laptop that joined since the backup is refused with `token_invalid` (`tender runner run` exits 3), and so is any whose token, in the backup, had gone 30 days unused by now or passed its 365 days. Start the hub, then on its host run `tender agent new <name> --force` with the flags the agent was made with: `--interactive` for a laptop, and any `--owner`, `--repos`, `--kinds` and `--labels`. Left out, the new token is not limited by them. On the machine, `tender join <code>` and start it again.
  - A pool instance enrolls again at its next start. If its pool was made since the backup, make it again with `tender pool new` and the same flags, and give its runners the new secret; if the backup brought back an older pool of that name, `tender pool revoke <name>` first.
  - An owner token made since the backup: `tender hub owner-token <name>` prints a new one.
- Tickets after a restore: the restored hub does not know what was claimed after the backup.
  - On Linear, Jira, Plane, ClickUp or a plugin's tracker (unless the plugin sets [`staysReady`](tracker-plugins.md)), a claimed ticket left Todo, and the hub takes tickets only from there. One whose task the backup lacks, or has as never claimed (also while it waits on another task's area), canceled or blocked by the tracker, sits in progress or in review with no one on it. When the replaced store can still be read, the restore prints these tickets, and now and then one a person already moved back, which needs nothing more. Once the hub runs, move each back to Todo by hand, and remove its `needs-human` label if it has one: a worker then starts it again and takes over its open PR. Commits never pushed are not carried over. The exception is a ticket linked since the backup to a task that had none: [link it again](hub-api.md) instead, as from Todo it would get a second task.
  - Not listed, as they need no move: tickets finished or taken over by someone else, those the backup has as claimed at least once (the hub goes on with their tasks), and those of a tracker whose claimed tickets stay ready (GitHub, or a plugin with `staysReady`), which are taken again on their own. The tickets of a plugin that is no longer loaded are listed. An unlisted ticket parked since the backup keeps `needs-human`, and no runner takes it until you remove the label. A task the backup has as blocked for another reason needs its `tender task reopen T-<n>` again.
  - When the restore prints the general warning (the replaced store is missing, unreadable or does not continue the backup), look by hand: start the hub, list the tracker's tickets in progress and in review that carry the ready label or are assigned to tender's account, and run `tender why <ID>` for each. Move back to Todo those with no task, and those whose task is blocked or canceled because of its ticket. Do the same for a ticket you moved out of Todo yourself since the backup: the restore lists only tickets tender moved.
  - A PR tender pushed to after the backup can be parked as someone else's: the backup knows only the older commit, so when feedback, a failed check or a conflict comes up, the gate takes tender's own later push for a stranger's, adds `needs-human` and comments `PR feedback waiting: agent/<ID> changed by someone else since tender's last push (now at <sha>) …`. Check that the commits are tender's, then remove the label (for a task with no ticket, which is paused without a comment: `tender task unpark T-<n>`). The hub then takes that commit as its own and feedback rounds go on.
- Upgrade: the first `hub serve` of a tag with a new store schema copies the store to `<store>.v<schema>.bak`, then [migrates it](config.md#cli); stop the hub host's other tender commands first, as for a restore. That copy is on the same disk too, and the hourly backup never overwrites it. An older backup restores on the new tag, migrated; a newer one is refused on an old tag. See [Upgrading](setup.md#upgrading) for the way back.
- Run one restore drill on the real host before you rely on it.

## Availability

The hub is a single instance on a local SQLite file: no failover, and recovery is a restore from the last backup. Runners ride out a short stop of the hub process: renewals retry, a claim stays renewable until the hub requeues it (an orphaned one is revived by its runner's next renew), and a running session is stopped only 10 seconds before the hub may requeue it (2 leases past its 5-minute lease; a claim still starting, at its 3.5-minute start lease). A runner cut off from a hub that keeps running gets the same grace, on the hub's clock. Planned: a remote database option and a quick restore of the service on another host.

## Monitoring

`GET /v1/health` answers `{ok: true}` whenever the process is up. `GET /v1/health?full=1` answers 200, or 503 when a check fails:

| Check | Fails when |
|---|---|
| `store` | the last test write, made every 10 seconds, failed: a read-only store or a full disk (the hub can go on writing into space its `-wal` file already holds; the check fails when its writes do). On a full disk reads still answer, writes get a 500, and the log says so once a minute |
| `tracker` | a polled source, or the forge's PR feed, had no good poll for over 5 minutes, counted from the hub's start at first. GitHub fails only when no repo could be read. Webhook-only sources are not checked |
| `backup` | `<store>.bak` is over 3 hours old, dated over a minute in the future, missing, empty, or not a readable file, so install the hourly [backup](#backups) first |
| `writes` | a tracker took no [write](hub-api.md#tracker-writes) since those of two or more tickets were queued, all tried 5 times or more over at least an hour, as with a token that lost its write access. One ticket that refuses its writes, such as a deleted one, does not fail it |

It also answers 503 when the checks themselves last ran over a minute ago. The route needs no token, so it names no source, path or error: `hub serve` logs those, one `health: <check> failing: <why>` line when a check starts failing and one `health: <check> recovered`. After such a stop it logs `health: the loop stood still for <n> s and runs again`.

- **Alerts:** set [`hub.heartbeat`](config.md#hub) to the ping URL of a dead man's switch service that expects a ping every minute; the first goes out 10 seconds after a start. The hub pings only while every check passes, so the service alerts on a failed check and on a dead host, process or network alike. A ping that fails (no answer in 10 seconds, or not a 2xx; redirects are not followed) is logged once as `health: heartbeat failing` and affects nothing else.
- **No runner:** when a task has been ready for 24 hours and no runner that may take it was heard from in that time, the hub comments on its ticket ([`no_runner`](hub-api.md#owner-alerts); only a feed event for a task with no ticket), once per repo while it lasts. `tender status` shows each repo's waiting tasks and the age of the oldest.
- **Kubernetes:** never use `?full=1` as a readiness or liveness probe: a tracker outage or a stale backup would take a working hub out of service. Use plain `/v1/health`.

## Verify a deployment

1. `tender status` on each machine lists every node, with `last_seen_at` recent (on a hub-only host with several owners, only through a config whose [`dev.hub`](config.md#local-hub) names the hub).
2. A ready ticket on a throwaway repo goes through pickup, PR, review feedback, Ready to merge and done (see [Lifecycle](lifecycle.md)), with auto-merge `off` or `shadow`.
3. Stop one worker's network for 20 minutes: about 15 minutes in, the worker stops its sessions and, 10 seconds later, the hub requeues its claims; when it is back, the worker resumes from its cursor.
4. Run the restore drill.
5. Watch memory (`systemctl --user status tender-hub`) for a week under real load; `bun scripts/soak.ts` is the local version of this check.
