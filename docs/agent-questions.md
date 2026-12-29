# Agent questions via ticket comments

An agent that is blocked asks on the ticket instead of only in its tmux session. `tender` posts the question as a comment, waits for an allowlisted reply, and hands it to the live session. It uses an injection primitive (idle gate, text in a file, one pasted pointer line) that PR feedback reuses.

## Decisions

- GitHub and Linear. Several question rounds per ticket. No timeout, no reminders, ticket state unchanged.
- The agent writes `.tender/run/question.md` (Markdown, ≤ 8000 chars, no control characters but newline and tab; temp file + rename) and stops, at any point it is blocked. This replaces "ask in this session". The shipped instruction files ask each question to state the blocker, the options and the recommended one.
- No `needs-human` while a question is open: tender never removes that label, so it would have to tell its own park from a human's or a stall's, and a failed removal would leave stall checks, findings, feedback and auto-merge off. The `question` state in `tender status` / `tender watch` is the signal.
- Posting: new or changed content hash, or the same question still there after its answer was recorded (a new round) → hub ask opened first (it queues the comment `tender: question from agent:\n\n<text>` on the hub's outbox, under a key of the round and text, so a retry replays it; the round is the file's mtime, plus the recorded answer's id when the same file is asked again after its answer, so a lost sidecar asks again under the key it was posted with; after a failed answer.md write the lost sidecar drops the suffix and replays the first round's ask instead, and the answer comes from the later ask of the same question, below), then sidecar `<dir>/<ID>.question` `{hash, postedAt, mtime, askId}` written, `askId` the id the hub answered (the same on a replay). Over the cap, control characters or unreadable (over 64 KiB): not posted; the ticket is parked with one `question from agent not posted` comment, then a `park` event, per content (`<ID>.unposted` holds its hash, or the unreadable file's mtime; a valid question removes it), since the session would otherwise wait unseen. `postedAt` never moves back across rounds. A question rewritten after the hub took an answer to the round before is not posted until that answer is delivered (the hub is asked for the answer of the sidecar's `askId`, by the rule `deliverAnswer` uses below; a rewrite whose ask reply or sidecar write was lost is therefore asked again, recovering its own ask id, before anything is delivered), so the answer is never lost to the rewrite; the rewritten question is then a new round.
- Every `tender` comment starts with `tender:`; a comment starting with `tender:` is never an answer (tender posts with the operator's credentials).
- Answer = the hub ask's answer: `tender asks answer`, or the first ticket comment the hub's intake reads with `createdAt` after the ask, author a tracker user linked to the owner (`owner` or `allowlisted`) or, on GitHub and Linear only, in the repo's `feedbackAuthors`, body not starting with `tender:`. The comment's `createdAt` is the tracker's clock and the ask's time the hub's, so with the hub's clock ahead, a reply made within that skew of the question is delivered as a message instead and the ask stays open until answered again. A linked user answers only when linked to the human the question is for: on a [local hub](config.md#local-hub) that human is `owner` (`tender hub link owner <tracker> <user> owner`). The sidecar records that comment's id as `answerId`; the hub's comments route marks it `answer: true`, so it is never sent again as an operator message. Edits are ignored; other comments are operator messages (below).
- `feedbackAuthors: string[]` per repo, matched case-insensitively against the GitHub login or the Linear user email. The hub applies it to ticket comments at intake only on those two trackers, whose author is a handle only its user holds; Jira, Plane and ClickUp author names are user-editable, so there users are mapped with `tender hub link`; the hub logs at start each such source with no linked user (`<source>: no <tracker> user is linked …`). A GitHub login freed by a rename or deletion can be registered by someone else, who is then allowlisted wherever `feedbackAuthors` names it; `hub link` stores the numeric user id and does not have that gap. Empty (default) = questions are posted, and ticket replies answer and reach the session only from a linked user. Shared with PR feedback, where it applies on every tracker.
- Delivery only while the tmux window exists, and when the live state is `idle` (`waiting` can be a permission prompt; `unknown` retries next poll) or, for a Claude session with a live inbox waiter and no PR, any state but `ended`, so background agents that keep it `working` do not hold the answer back. A Claude session with a live inbox waiter in its scope gets the pointer line through `.tender/run/inbox`, read by its `asyncRewake` `Stop` hook (docs/lifecycle.md "Questions"); no pane, no keys. Otherwise (Codex, or Claude without a waiter): keys go by `%id` to the pane whose `#{pane_start_command}` is `exec` and the ticket's launcher script (the script alone in a window an older version opened), skipped while it is in copy mode. A session is started again for its answer only when tender stopped it to free its slot (below). That delivery writes `answer.md` before `answerId`, since the restarted session reads the file and no paste can be repeated.
- The answer goes to `.tender/run/answer.md` (truncated to 8000 chars + `[truncated]`), wrapped as `<answer from="<author>" ticket="<ID>">…</answer>` (`operator` when the tracker gives its author only by id). The session gets one line, via `.tender/run/inbox` (Claude) or pasted to the `%id` of the pane in window `@N` whose start command is the ticket's launcher script (Codex; a window started this pass has no `@N` yet and waits): `Your question was answered by the operator: read .tender/run/answer.md`. Answer text never goes through keystrokes.
- Order: write `.tender/run/answer.md` → remove `.tender/run/question.md` if its hash still matches → `answerId` into the sidecar → inbox or paste. A crash or failure before `answerId` is recorded is tried again at the next poll, and a failed `answer.md` write is also said on the ticket, once per ask; one after it loses the paste, never repeats it, and the question is not asked again: `answer.md` is there, and the line an [idle](lifecycle.md#idle) session is told points to it.
- Waiting costs a slot. With `runner.releaseWaitingAfter` set, the session is stopped after that long, its claim and clone kept, and the answer starts a new session in the clone ([Questions](lifecycle.md#questions)).
- `tender status` / `tender watch` show `question` while a posted question is unanswered, the session is `idle` and there is no PR (`working`, `waiting` and `unknown` stay visible).
- Operator messages: other comments the hub took in as `owner` or `allowlisted` after the `<ID>.steer` cursor (`{seq}`, the hub event id of the last one delivered; written at a fresh start) go to `.tender/run/message.md` the same way, until the PR exists (also while busy when a Claude inbox waiter is live, and with one `Escape` first for a comment starting with `!`, the pointer then pasted, never through the inbox, see [Interrupt](lifecycle.md#interrupt)), in the order the hub took them in, so a comment the hub takes in late is still delivered. A comment the hub took as an answer (`answer: true`) is never delivered as a message. One made after the PR opened starts a [feedback round](lifecycle.md#pr-feedback) instead. The hub's task messages for the ticket, queued in `node.db`, go into the same file once.
- The question is a hub [ask](hub-api.md#asks-and-holds), which blocks the task `awaiting_human` (its claim kept) until the owner answers with `tender asks answer` or a ticket reply answers it (above). Only the hub's answer, matched to the question by the ask id the sidecar keeps, answers it, with the answerer's name; every other trusted comment goes out as a message, answered or not.
- A hub task with no ticket: before its PR, the hub ask is the only channel (`tender asks`; an ask raises no owner alert, and the ticket comment is only logged). As for every task, a question written once the PR exists is not delivered; the owner's comments on the open PR reach the session as ordinary [PR feedback](lifecycle.md#pr-feedback), only from a login in the repo's `feedbackAuthors` (empty, the default, delivers none), under the ordinary feedback rules and round budget.
- Storage stays sidecar files (no SQLite).

Out of scope: a fresh session sees earlier Q&A only as `.tender/run/history.md` (docs/lifecycle.md "Restarts"), never as a live answer; several answer comments are never merged; PR review feedback (built separately: docs/lifecycle.md "PR feedback", `src/hub/feedback.ts`).

## Phases

Each phase is one commit with its tests passing (`bun test`, `bun run typecheck`). Phases 1–4 change no behaviour an agent can trigger; phase 5 switches the prompt on, so they ship as one PR.

### 1. Groundwork

- `src/trackers/github.ts`, `src/trackers/linear.ts`: `comment()` prefixes `tender: `. `src/pass.ts` drops its own `tender: `.
- `src/util.ts`: `readRun(wt, file, max)` takes the full file name; callers in `phases.ts`, `merge.ts`, `agents.ts` pass `phases.json` etc. Add `writeRun(wt, file, text)` and `removeRun(wt, file)` through `inRun` (`O_NOFOLLOW`; the agent controls `.tender/run/`).
- `src/types.ts`, `src/config/config.ts`: `Repo.feedbackAuthors: string[]`, default `[]`, validated as strings. `tender.example.json` shows it.
- Tests: comment prefix in `github.test.ts` / `linear.test.ts`; config default and validation; `writeRun` refuses a symlinked `.tender/run` / target.

Done when: existing tests pass with the renamed `readRun` and the new comment text.

### 2. Reading comments

- `Tracker.comments(t, since): Promise<{ id, body, createdAt, author? }[]>`.
  - GitHub: `gh issue view <n> --repo <r> --json comments` → `author.login`.
  - Linear: `issue(id) { comments(filter: { createdAt: { gt: $since } }, last: 100) { nodes { id body createdAt user { email } } } }` (`first` is newest first); `user` null → no author.
- `src/session/question.ts`: pure `pickAnswer(comments, postedAt, authors)` implementing the answer rule.
- Tests: `pickAnswer` (too early, unlisted author, `tender:` prefix, case-insensitive match, first wins, missing author); fake `gh`/GraphQL output parsing.

### 3. Posting questions

- `src/session/question.ts`: `syncQuestion(t, tr, io, dir, wt)`: read `.tender/run/question.md` (8000-char cap), hash, compare with `<ID>.question`, write sidecar then comment. Unchanged hash → nothing.
- `src/pass.ts`: in the in-progress branch, after `syncPhases`, when there is no PR and the window exists. Cleanup in `pass()` removes `<ID>.question` with the other `<ID>.*` files.
- Tests (`pass.test.ts` / new `question.test.ts`): posts once; same content twice → one comment; changed content → second comment; oversized → logged, no comment; sidecar written before comment (fail the comment, sidecar exists, no retry).

### 4. Delivering answers

- Live state for `pass`: reuse the feed from `src/agents/` (Claude's session records once per pass, Codex `.tender/run/codex-state.json`), queried only when some sidecar has no `answerId`.
- `deliverAnswer`: sidecar with an `askId` and without `answerId` → the answer of that ask; once that ask is answered, the task's latest question ask's instead when it asks the same question, so a replayed earlier ask never delivers its old answer, and a dismissed one never takes a newer answer → window `@N` exists, state `idle` with a live Claude waiter or (paste) its launcher pane not in copy mode, or any state but `ended` with a live Claude waiter and no PR → `writeRun(answer.md)` → `removeRun(question.md)` if its hash still matches → record `answerId` → `nudge`: `writeRun(inbox)` (live Claude waiter) or `tmux set-buffer` + `paste-buffer -p -t <%pane>` (pointer line) + `send-keys Enter`.
- Tests: no answer → nothing; answer while `working`/`waiting`/`unknown` → retried next pass, except through a live Claude waiter with no PR; window gone → nothing; happy path order (file, remove, sidecar, keys); a delivered answer is never re-sent; a new question after delivery starts a new round.
- Manual check, once per agent (paste transport, before the Claude inbox): done. Both submit with the bracketed paste; Codex turned an `Enter` right after `send-keys -l` into a newline.

### 5. Prompt, status, docs

- `prompts/header.md`: to ask, write `.tender/run/question.md` and stop. The clarify step of tender's shipped instruction files: ask only on a real blocker (not an ordinary obstacle), with the options and a recommendation; answers arrive in `.tender/run/answer.md`, from the operator, and may change the plan.
- `src/ui/status.ts` / `src/session/state.ts`: state `question` when the sidecar has no `answerId` and there is no `<ID>.pr`, taking precedence over `idle` only; dashboard tone in `src/ui/spans.ts`.
- `docs/lifecycle.md`: lifecycle diagram line, `feedbackAuthors` config, the `tender:` prefix, the `.tender/run/question.md` / `.tender/run/answer.md` contract.
- Tests: `status.test.ts` / `state.test.ts` for `question`.

### 6. Operator messages

- `src/session/question.ts`: `deliverMessages`: cursor `<ID>.steer` → question window → live state (`idle`, or busy for an agent with an `interrupt` key or inbox waiter) → comments after the cursor, by `seq` → pane (busy: a live waiter, or a `!` comment and the agent's `interrupt` key with its launcher pane) → record cursor and drop the queued hub messages → `writeRun(message.md)` → `send-keys <interrupt>` for a busy `!`, a 300 ms pause (`io.sleep`) and the pointer pasted into the launcher pane → otherwise nudge. `src/pass.ts` runs it before `deliverAnswer`; an answer waits a pass behind a message, and both a pass behind a resume prompt sent through the inbox. `src/session/launcher.ts` writes the cursor at a fresh start and drops a stale `message.md`.
- `prompts/protocol.md`: the message file paragraph.
- Tests: batching, cursor, author filter, question split, lagging clock, at most once, parked, PR, dry run, copy mode, fresh start.

## Risks

- `gh issue view --json comments` cost grows with comment count; only paid for tickets with an open question or a steerable session (`<ID>.steer`, no PR; busy too), and once per start.
- Under nono the agent's GitHub API token is read-only, so it cannot post its own "answer" or operator message. With `sandbox: "none"` it runs as the operator, can use the operator's `gh` login and could; the allowlist stops that only if the agent's token belongs to a different login than the operator, otherwise it is a prompt rule, as with phases. On a host with an owner token it can also answer through the owner CLI ([Without a sandbox](sandbox.md#without-a-sandbox)).
