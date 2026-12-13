---- MODULE HubTask ----
\* One hub task (src/hub/tasks.ts, gate.ts, outbox.ts) and two worker nodes (src/node/worker.ts), at main after #142.
\* v6 plus the label-only hand-off: `open` labels the ticket itself, `resume` keeps the label, only a human removes it;
\* the outbox keeps only a holder's park; a start needs a live lease (standing() holder and live).
\* reserve(): a human reserves only an open, unclaimed task. A developer's session ("dev") claims with `session`, and the sweep
\* reopens its lapsed claim, reserved for its owner, instead of orphaning it; a worker's (any node) lapses as before.
\* A worker's renew takes its lapsed lease, and revives its orphan, until the sweep requeues the task.
\* Phase 7a: a PR report releases the claim and stops the session; feedback reopens a worker's reviewed task as a round any node may claim.
EXTENDS Naturals, FiniteSets, TLC

CONSTANT Nodes
NodeSymmetry == Permutations(Nodes)
MaxFence == 3
MaxOrphaned == 2
Holding == {"claimed"}
Reviewing == {"in_review", "verifying"}
Closed == {"done", "failed", "canceled"}
Workable == {"open", "claimed", "orphaned"}

VARIABLES
  st, fence, holder, lease, requeueOk, orphans, lastBy, prMerged,
  needsHuman, q, qfence,
  row, nfence, key, sess, handoff, hfence,
  doneBy, staleHit, mergedOver, humanCanceled, startedAfterCancel, twiceBlocked, intent, reqs, cleared,
  reserved, reservedHeld, devFence, pinFence, round, roundOverHold, roundBy, roundFence

hub == <<st, fence, holder, lease, requeueOk, orphans, lastBy, prMerged>>
trk == <<needsHuman, q, qfence>>
node == <<row, nfence, key, sess, handoff, hfence>>
ghosts == <<doneBy, staleHit, mergedOver, humanCanceled, startedAfterCancel, twiceBlocked, intent, reqs, cleared>>
rsv == <<reserved, reservedHeld, devFence>>
vars == <<hub, trk, node, ghosts, rsv, pinFence, round, roundOverHold, roundBy, roundFence>>
\* What Requeue sets.
rq == <<st, requeueOk, orphans, lease, lastBy, twiceBlocked, intent, reqs>>

Init ==
  /\ st = "open" /\ fence = 0 /\ holder = "none" /\ lease = "none" /\ requeueOk = FALSE /\ orphans = 0 /\ lastBy = "none" /\ prMerged = FALSE
  /\ needsHuman = FALSE /\ q = "none" /\ qfence = 0
  /\ row = [n \in Nodes |-> "none"] /\ nfence = [n \in Nodes |-> 0] /\ key = [n \in Nodes |-> 0] /\ sess = [n \in Nodes |-> "none"]
  /\ handoff = "none" /\ hfence = 0
  /\ doneBy = "nobody" /\ staleHit = FALSE /\ mergedOver = FALSE /\ humanCanceled = FALSE /\ startedAfterCancel = FALSE
  /\ twiceBlocked = FALSE /\ intent = FALSE /\ reqs = 0 /\ cleared = FALSE
  /\ reserved = FALSE /\ reservedHeld = FALSE /\ devFence = 0 /\ pinFence = 0 /\ round = FALSE /\ roundOverHold = FALSE /\ roundBy = "none" /\ roundFence = 0

HoldsF(n, f) == holder = n /\ f = fence /\ st \in Holding /\ lease = "live"
Holds(n) == HoldsF(n, nfence[n])
\* held(..., expired): proof of exit is also taken after the lease ran out.
HoldsExpiredF(n, f) == holder = n /\ f = fence /\ st \in Holding \cup {"orphaned"}
\* holdsOf's park target: the live holder, or the attempt whose PR the gate reviews.
Accepts(n) == Holds(n) \/ (st \in Reviewing /\ holder = n /\ nfence[n] = fence)
Claimable == st = "open" \/ (st = "orphaned" /\ requeueOk)
\* parkQueued(): an undelivered park of the current attempt holds the gate as the label does.
Parked == needsHuman \/ (q = "park" /\ qfence = fence)
Ours == st \in {"canceled", "blocked"} /\ lastBy = "tracker"
\* tasks.ts pinBlocked: blocked by PinUnmergeable on the current attempt.
PinBlocked == st = "blocked" /\ lastBy = "hub" /\ pinFence = fence

\* requeue(): orphans counts requeues since the owner's last reopen only.
Requeue ==
  IF orphans + 1 < MaxOrphaned
  THEN /\ st' = "orphaned" /\ requeueOk' = TRUE /\ orphans' = orphans + 1 /\ reqs' = reqs + 1
       /\ UNCHANGED <<lease, lastBy, twiceBlocked, intent>>
  ELSE /\ st' = "blocked" /\ requeueOk' = FALSE /\ lease' = "none" /\ lastBy' = "hub" /\ twiceBlocked' = TRUE /\ intent' = FALSE
       /\ UNCHANGED <<orphans, reqs>>

\* exited(): requeues a task still on that attempt; acks a cancel; otherwise refused and nothing changes.
ExitProof(n, f) ==
  IF HoldsExpiredF(n, f) /\ ~requeueOk
  THEN Requeue /\ staleHit' = (staleHit \/ f # fence)
  ELSE UNCHANGED <<rq, staleHit>>

ClaimHub(n) ==
  /\ Claimable /\ fence < MaxFence
  /\ row[n] # "held" /\ key[n] = 0 /\ sess[n] = "none" /\ handoff # n
  \* A round's claim works on the PR already in review, so a merge of it still counts.
  /\ st' = "claimed" /\ holder' = n /\ fence' = fence + 1 /\ lease' = "live" /\ requeueOk' = FALSE /\ prMerged' = (round /\ prMerged)
  /\ UNCHANGED <<orphans, lastBy, trk, handoff, hfence, ghosts>>

\* The grant is recorded and the start begins.
Claim(n) ==
  /\ ClaimHub(n)
  /\ row' = [row EXCEPT ![n] = "held"] /\ nfence' = [nfence EXCEPT ![n] = fence + 1] /\ sess' = [sess EXCEPT ![n] = "starting"]
  /\ UNCHANGED key

\* The hub grants it but the answer is lost; node.db keeps the claim's idempotency key.
ClaimAnswerLost(n) ==
  /\ ClaimHub(n)
  /\ key' = [key EXCEPT ![n] = fence + 1]
  /\ UNCHANGED <<row, nfence, sess>>

\* The same key replays the grant; it is renewed at once, or given back with proof of exit.
Replay(n) ==
  /\ key[n] > 0 /\ sess[n] = "none"
  /\ key' = [key EXCEPT ![n] = 0] /\ nfence' = [nfence EXCEPT ![n] = key[n]]
  /\ IF HoldsF(n, key[n])
     THEN /\ row' = [row EXCEPT ![n] = "held"] /\ sess' = [sess EXCEPT ![n] = "starting"]
          /\ UNCHANGED <<rq, staleHit>>
     ELSE /\ row' = [row EXCEPT ![n] = "lost"] /\ ExitProof(n, key[n])
          /\ UNCHANGED sess
  /\ UNCHANGED <<fence, holder, prMerged, trk, handoff, hfence, doneBy, mergedOver, humanCanceled, startedAfterCancel, cleared>>

\* confirmed(): the window opens only right after the hub answers holds (a live lease); else the claim is given up.
Start(n) ==
  /\ sess[n] = "starting" /\ row[n] = "held"
  /\ IF Holds(n)
     THEN /\ sess' = [sess EXCEPT ![n] = "running"] /\ startedAfterCancel' = (startedAfterCancel \/ humanCanceled)
          /\ UNCHANGED <<row, rq, staleHit>>
     ELSE /\ sess' = [sess EXCEPT ![n] = "none"] /\ row' = [row EXCEPT ![n] = "lost"] /\ ExitProof(n, nfence[n])
          /\ UNCHANGED startedAfterCancel
  /\ UNCHANGED <<fence, holder, prMerged, trk, nfence, key, handoff, hfence, doneBy, mergedOver, humanCanceled, cleared>>

\* A renew refused (task requeued, attempt ended, canceled), or the runner's own deadline, stops the session and sends proof of exit.
Lose(n) ==
  /\ row[n] = "held" /\ ~Holds(n)
  /\ sess' = [sess EXCEPT ![n] = "none"] /\ row' = [row EXCEPT ![n] = "lost"] /\ ExitProof(n, nfence[n])
  /\ UNCHANGED <<fence, holder, prMerged, trk, nfence, key, handoff, hfence, doneBy, mergedOver, humanCanceled, startedAfterCancel, cleared>>

SessionEnds(n) ==
  /\ row[n] = "held" /\ sess[n] = "running"
  /\ sess' = [sess EXCEPT ![n] = "none"] /\ row' = [row EXCEPT ![n] = "none"] /\ ExitProof(n, nfence[n])
  /\ UNCHANGED <<fence, holder, prMerged, trk, nfence, key, handoff, hfence, doneBy, mergedOver, humanCanceled, startedAfterCancel, cleared>>

\* A worker node's report ends its claim and stops its session, keeping the clone; a session claim's attempt goes to review by DevLinksPR instead.
ReportsPR(n) ==
  /\ row[n] = "held" /\ Holds(n) /\ (sess[n] = "running" \/ handoff = n)
  /\ st' = "in_review" /\ lease' = "none" /\ row' = [row EXCEPT ![n] = "reviewing"] /\ sess' = [sess EXCEPT ![n] = "none"]
  /\ UNCHANGED <<fence, holder, requeueOk, orphans, lastBy, prMerged, trk, nfence, key, handoff, hfence, ghosts>>

ReportsFailed(n) ==
  /\ row[n] = "held" /\ Holds(n) /\ sess[n] = "running"
  /\ st' = "failed" /\ lease' = "none" /\ row' = [row EXCEPT ![n] = "none"] /\ sess' = [sess EXCEPT ![n] = "none"]
  /\ UNCHANGED <<fence, holder, requeueOk, orphans, lastBy, prMerged, trk, nfence, key, handoff, hfence, ghosts>>

\* check(): a reviewing ticket the hub no longer counts as this node's is let go.
LetsGo(n) ==
  /\ row[n] = "reviewing" /\ ~(st \in Reviewing /\ holder = n /\ fence = nfence[n])
  /\ row' = [row EXCEPT ![n] = "none"] /\ sess' = [sess EXCEPT ![n] = "none"]
  /\ UNCHANGED <<hub, trk, nfence, key, handoff, hfence, ghosts>>

\* No renew lands for a lease (the node is down), and later the sweep sees it.
LeaseExpires ==
  /\ st \in Holding /\ lease = "live" /\ lease' = "expired"
  /\ UNCHANGED <<st, fence, holder, requeueOk, orphans, lastBy, prMerged, trk, node, ghosts>>

\* renew(): a lapsed lease, or its orphan before the requeue, is renewed for the same holder and fence; the orphan holds again.
Renews(n) ==
  /\ row[n] = "held" /\ holder = n /\ nfence[n] = fence /\ lease = "expired"
  /\ (st \in Holding \/ (st = "orphaned" /\ ~requeueOk))
  /\ st' = (IF st = "orphaned" THEN "claimed" ELSE st) /\ lease' = "live"
  /\ UNCHANGED <<fence, holder, requeueOk, orphans, lastBy, prMerged, trk, node, ghosts>>

SweepOrphans ==
  /\ st \in Holding /\ lease = "expired" /\ holder # "dev" /\ st' = "orphaned"
  /\ UNCHANGED <<fence, holder, lease, requeueOk, orphans, lastBy, prMerged, trk, node, ghosts>>

SweepRequeues ==
  /\ st = "orphaned" /\ ~requeueOk
  /\ Requeue
  /\ UNCHANGED <<fence, holder, prMerged, trk, node, doneBy, staleHit, mergedOver, humanCanceled, startedAfterCancel, cleared>>

\* `tender runner open`: only with a park target from the hub does the node label the ticket, write the marker and stop the session.
TakesOver(n) ==
  /\ handoff = "none" /\ row[n] \in {"held", "reviewing"} /\ Accepts(n)
  /\ handoff' = n /\ hfence' = fence /\ sess' = [sess EXCEPT ![n] = "none"] /\ needsHuman' = TRUE /\ cleared' = FALSE
  /\ UNCHANGED <<hub, q, qfence, row, nfence, key, doneBy, staleHit, mergedOver, humanCanceled, startedAfterCancel, twiceBlocked, intent, reqs>>

\* `tender runner resume` keeps the label: a holder reopens past a start's check, the reviewed attempt only drops its hand-off; else the marker stays.
Resumes(n) ==
  /\ handoff = n /\ row[n] \in {"held", "reviewing"}
  /\ \/ /\ row[n] = "held" /\ Holds(n)
        /\ handoff' = "none" /\ sess' = [sess EXCEPT ![n] = "running"] /\ startedAfterCancel' = (startedAfterCancel \/ humanCanceled)
        /\ UNCHANGED <<doneBy, staleHit, mergedOver, humanCanceled, twiceBlocked, intent, reqs, cleared>>
     \/ /\ st \in Reviewing /\ holder = n /\ nfence[n] = fence
        /\ handoff' = "none"
        /\ UNCHANGED <<sess, ghosts>>
  /\ UNCHANGED <<hub, trk, row, nfence, key, hfence>>

\* A holder's own park through the outbox (`/tracker` op park), queued only under a live lease.
HolderParks(n) ==
  /\ q = "none" /\ Holds(n)
  /\ q' = "park" /\ qfence' = fence
  /\ UNCHANGED <<hub, needsHuman, node, ghosts>>

\* drain(): a park goes out while its attempt still holds the task (an orphan not yet requeued included), is in review or is blocked on its PR; otherwise it is superseded.
Deliver ==
  /\ q = "park"
  /\ q' = "none" /\ qfence' = 0
  /\ needsHuman' = (needsHuman \/ (qfence = fence /\ (st \in Holding \cup Reviewing \/ PinBlocked \/ (st = "orphaned" /\ ~requeueOk))))
  /\ UNCHANGED <<hub, node, ghosts>>

\* Only a human ends a hand-off's hold, by removing the label.
HumanUnlabels ==
  /\ needsHuman /\ needsHuman' = FALSE /\ cleared' = TRUE
  /\ UNCHANGED <<hub, q, qfence, node, doneBy, staleHit, mergedOver, humanCanceled, startedAfterCancel, twiceBlocked, intent, reqs>>

GateApproves ==
  /\ st = "in_review" /\ ~Parked /\ ~prMerged
  /\ st' = "verifying"
  /\ UNCHANGED <<fence, holder, lease, requeueOk, orphans, lastBy, prMerged, trk, node, ghosts>>

\* autoMerge rechecks parking and the state just before each merge call.
GateMerges ==
  /\ st = "verifying" /\ ~Parked /\ ~prMerged
  /\ st' = "done" /\ prMerged' = TRUE /\ doneBy' = "gate"
  /\ mergedOver' = (mergedOver \/ (hfence = fence /\ ~cleared) \/ (q = "park" /\ qfence = fence))
  /\ UNCHANGED <<fence, holder, lease, requeueOk, orphans, lastBy, trk, node, staleHit, humanCanceled, startedAfterCancel, twiceBlocked, intent, reqs, cleared>>

GateSendsBack ==
  /\ st = "verifying" /\ st' = "in_review"
  /\ UNCHANGED <<fence, holder, lease, requeueOk, orphans, lastBy, prMerged, trk, node, ghosts>>

HumanMergesPR ==
  /\ (st \in Reviewing \/ PinBlocked \/ (round /\ st \notin Closed)) /\ ~prMerged /\ prMerged' = TRUE
  /\ UNCHANGED <<st, fence, holder, lease, requeueOk, orphans, lastBy, trk, node, ghosts>>

GateCloses ==
  /\ st \in Reviewing /\ prMerged
  /\ st' = "done" /\ doneBy' = "gate"
  /\ UNCHANGED <<fence, holder, lease, requeueOk, orphans, lastBy, prMerged, trk, node, staleHit, mergedOver, humanCanceled, startedAfterCancel, twiceBlocked, intent, reqs, cleared>>

Cancel ==
  /\ st \notin Closed
  /\ st' = "canceled" /\ lease' = "none" /\ lastBy' = "human" /\ humanCanceled' = TRUE
  /\ UNCHANGED <<fence, holder, requeueOk, orphans, prMerged, trk, node, doneBy, staleHit, mergedOver, startedAfterCancel, twiceBlocked, intent, reqs, cleared>>

Reopen ==
  /\ st = "blocked"
  /\ st' = "open" /\ holder' = "none" /\ requeueOk' = FALSE /\ lease' = "none" /\ orphans' = 0 /\ reqs' = 0 /\ twiceBlocked' = FALSE /\ intent' = FALSE
  /\ UNCHANGED <<fence, lastBy, prMerged, trk, node, doneBy, staleHit, mergedOver, humanCanceled, startedAfterCancel, cleared>>

\* follow(): the gate resolves a closed ticket in review or blocked on its PR, and a round by its drop, so closed acts on the rest only.
TrackerClosed ==
  /\ st \notin Closed \cup Reviewing /\ ~PinBlocked /\ ~round
  /\ st' = "canceled" /\ lease' = "none" /\ lastBy' = "tracker"
  /\ UNCHANGED <<fence, holder, requeueOk, orphans, prMerged, trk, node, ghosts>>

TrackerTaken ==
  /\ st \in Workable \/ (Ours /\ st = "canceled")
  /\ st' = "blocked" /\ holder' = "none" /\ lease' = "none" /\ lastBy' = "tracker"
  /\ UNCHANGED <<fence, requeueOk, orphans, prMerged, trk, node, ghosts>>

\* A twice-orphaned task reopened through its ticket is read as a human's intent.
TrackerReady ==
  /\ Ours
  /\ st' = "open" /\ holder' = "none" /\ lease' = "none" /\ intent' = (intent \/ twiceBlocked)
  /\ UNCHANGED <<fence, requeueOk, orphans, lastBy, prMerged, trk, node, doneBy, staleHit, mergedOver, humanCanceled, startedAfterCancel, twiceBlocked, reqs, cleared>>

Reserve ==
  /\ st = "open" /\ ~reserved
  /\ reserved' = TRUE /\ reservedHeld' = (st \in Holding \/ \E n \in Nodes : Holds(n))
  /\ UNCHANGED <<hub, trk, node, ghosts, devFence>>

DevHolds == holder = "dev" /\ devFence = fence /\ st \in Holding /\ lease = "live"

\* The developer's node claims the task for the session on its branch, or `tender task claim` does.
DevClaim ==
  /\ Claimable /\ fence < MaxFence /\ devFence = 0
  /\ st' = "claimed" /\ holder' = "dev" /\ fence' = fence + 1 /\ lease' = "live" /\ requeueOk' = FALSE /\ prMerged' = (round /\ prMerged) /\ devFence' = fence + 1
  /\ UNCHANGED <<orphans, lastBy, trk, node, ghosts, reserved, reservedHeld>>

\* The session ends, goes private or leaves the branch: the node releases the claim.
DevReleases ==
  /\ DevHolds
  /\ st' = "open" /\ holder' = "none" /\ lease' = "none" /\ devFence' = 0
  /\ UNCHANGED <<fence, requeueOk, orphans, lastBy, prMerged, trk, node, ghosts, reserved, reservedHeld>>

\* A refused renew only unbinds the session; the node claims again from a clean branch.
DevUnbinds ==
  /\ devFence # 0 /\ ~DevHolds /\ devFence' = 0
  /\ UNCHANGED <<hub, trk, node, ghosts, reserved, reservedHeld>>

\* sweep(): an expired session claim reopens, reserved for its owner, rather than waiting orphaned for an exit proof.
SweepReopens ==
  /\ st \in Holding /\ lease = "expired" /\ holder = "dev"
  /\ st' = "open" /\ holder' = "none" /\ lease' = "none" /\ reserved' = TRUE
  /\ UNCHANGED <<fence, requeueOk, orphans, lastBy, prMerged, trk, node, ghosts, reservedHeld, devFence>>

\* intake.ts settle: the hub links the developer's eligible PR on the session's branch, moving its claim to review.
DevLinksPR ==
  /\ DevHolds /\ st' = "in_review" /\ lease' = "none"
  /\ UNCHANGED <<fence, holder, requeueOk, orphans, lastBy, prMerged, trk, node, ghosts, rsv, pinFence>>

\* tasks.ts pinned: the reviewed PR closes unmerged, goes draft or leaves the merge base; the review is never moved to another PR.
PinUnmergeable ==
  /\ st \in Reviewing /\ holder = "dev" /\ ~prMerged
  /\ st' = "blocked" /\ lastBy' = "hub" /\ pinFence' = fence
  /\ UNCHANGED <<fence, holder, lease, requeueOk, orphans, prMerged, trk, node, ghosts, rsv>>

\* The same PR can merge again (or merged): only the attempt it blocked goes back to review.
PinFixed ==
  /\ PinBlocked
  /\ st' = "in_review"
  /\ UNCHANGED <<fence, holder, lease, requeueOk, orphans, lastBy, prMerged, trk, node, ghosts, rsv, pinFence>>

\* prFeedback: feedback on a worker's PR in review, with no label or queued park, reopens it for any node; a session's PR gets none.
GateOpensRound ==
  /\ st = "in_review" /\ holder \in Nodes /\ ~Parked /\ ~prMerged
  /\ st' = "open" /\ holder' = "none" /\ round' = TRUE /\ roundBy' = holder /\ roundFence' = fence /\ roundOverHold' = (roundOverHold \/ (hfence = fence /\ ~cleared) \/ (q = "park" /\ qfence = fence))
  /\ UNCHANGED <<fence, lease, requeueOk, orphans, lastBy, prMerged, trk, node, ghosts, rsv, pinFence>>

\* gate.ts dropRound: a round in any state whose PR merged (not modeled: a closed ticket drops it the same way and the gate cancels it; a PR closed unmerged drops it and the gate blocks it the next round) goes back to review, held by its reporter, for the gate to close; the fence moves on once a claim since it opened moved the fence (gate.ts: `attempt_id` is no longer the reporter's).
DropRound ==
  /\ st \notin Closed /\ round /\ prMerged
  /\ st' = "in_review" /\ holder' = roundBy /\ fence' = (IF fence = roundFence THEN fence ELSE fence + 1) /\ requeueOk' = FALSE /\ lease' = "none" /\ round' = FALSE
  /\ UNCHANGED <<orphans, lastBy, prMerged, trk, node, ghosts, rsv, pinFence, roundOverHold, roundBy, roundFence>>

Finished ==
  /\ st \in Closed /\ q = "none" /\ \A n \in Nodes : row[n] \notin {"held", "reviewing"} /\ key[n] = 0 /\ sess[n] = "none"
  /\ UNCHANGED vars

Next ==
  \/ GateOpensRound \/ DropRound
  \* A PR report clears the round.
  \/ /\ round' = FALSE /\ UNCHANGED <<roundOverHold, roundBy, roundFence>>
     /\ \/ DevLinksPR
        \/ \E n \in Nodes : ReportsPR(n) /\ UNCHANGED <<rsv, pinFence>>
  \* A closed task's round is over (the tasks_round_closed trigger).
  \/ /\ Cancel /\ round' = FALSE /\ UNCHANGED <<roundOverHold, roundBy, roundFence, rsv, pinFence>>
  \/ /\ UNCHANGED <<round, roundOverHold, roundBy, roundFence>>
     /\ \/ PinUnmergeable \/ PinFixed
        \/ /\ (Reserve \/ DevClaim \/ DevReleases \/ DevUnbinds \/ SweepReopens) /\ UNCHANGED pinFence
        \/ /\ UNCHANGED <<rsv, pinFence>>
           /\ \/ \E n \in Nodes :
                   \/ Claim(n) \/ ClaimAnswerLost(n) \/ Replay(n) \/ Start(n) \/ Renews(n) \/ Lose(n) \/ SessionEnds(n)
                   \/ ReportsFailed(n) \/ LetsGo(n) \/ TakesOver(n) \/ Resumes(n) \/ HolderParks(n)
              \/ LeaseExpires \/ SweepOrphans \/ SweepRequeues \/ Deliver \/ HumanUnlabels
              \/ GateApproves \/ GateMerges \/ GateSendsBack \/ HumanMergesPR \/ GateCloses
              \/ Reopen \/ TrackerClosed \/ TrackerTaken \/ TrackerReady
              \/ Finished

Spec == Init /\ [][Next]_vars

OnlyGateSetsDone == st = "done" => doneBy = "gate"
OneLiveClaim == Cardinality({n \in Nodes : Holds(n)}) <= 1
OldFenceChangesNothing == ~staleHit
\* hfence outlives `resume`: an attempt once taken over is not merged until a human removes the label, nor ahead of its queued park.
TakenOverNeverMergedByGate == ~mergedOver
CanceledNeverStartsAgain == humanCanceled => (st \notin Holding /\ ~startedAfterCancel)
\* A blocked round whose PR a human merged leaves only through review to done.
TwiceOrphanedStaysBlocked == (twiceBlocked /\ ~intent) => (st \in {"blocked", "canceled"} \/ (prMerged /\ st \in Reviewing \cup {"done"}))
RequeuedOnceUntilOwnerReopens == reqs < MaxOrphaned
HeldNeverReserved == ~reservedHeld
OneLiveClaimWithDev == Cardinality({n \in Nodes : Holds(n)}) + (IF DevHolds THEN 1 ELSE 0) <= 1
SessionClaimNeverOrphaned == ~(st = "orphaned" /\ holder = "dev")
\* A requeued task is claimable until claimed again, so renew never revives it.
RequeuedNeverHeld == st \in Holding => ~requeueOk
\* A hand-off's label or a queued park of the reviewed attempt keeps its PR's feedback from reopening the task.
RoundNeverOverAHold == ~roundOverHold
\* A task in review is held by the attempt that reported, so its alerts, inbox and `runner open` reach that runner.
ReviewHasAHolder == st \in Reviewing => holder # "none"
====
