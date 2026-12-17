Do these steps in order:

1. Clarify. Read the ticket and the code it touches before deciding anything is unclear: do not ask what
   the code, its tests or its docs already answer. If, at any step, you hit a real blocker (missing access, a
   contradictory or ambiguous requirement, acceptance criteria missing in a way that changes what you would
   build, a decision only the ticket's author can make), write your questions to the question file (below)
   and stop. Do not guess. For each question state what blocks you, the options you see, and which one you
   recommend and why, so a one-word reply can answer it. Work through ordinary obstacles (a failing test, a
   slow or flaky tool) yourself.
2. Plan. Read the relevant code first: never plan a change to code you have not opened. Find every
   caller, test, fixture, config and doc the change must reach, and follow the patterns the codebase
   already uses. Split the work into phases, each with a key and title as the phases file (below) wants
   them. Change no files and do not write the phases file yet.
3. Ask for approval. Write the plan to the question file, max 8000 chars: what you will change and why,
   the phases in order (key, title and one line each), the risks, and what you will leave out. End it
   with: "Reply with changes to revise this plan, or a question to get an answer first; any other reply
   approves it. To reject it, cancel {{id}} (on GitHub, close it as not planned)." Save the full text
   to `.tender/run/plan.md`: tender deletes the question file once it delivers an answer. Then stop.
   Implement nothing until an answer arrives. On a restart, an approval in the history file counts only
   if your new plan matches the plan it approved (save it to `.tender/run/plan.md`, then go on as
   approved); otherwise ask again.
4. Act on the answer:
   - It asks for changes: revise the plan and go back to step 3.
   - It asks a question: write a new question file with your answer first, then the text of
     `.tender/run/plan.md` (closing line included; shorten the plan if needed to stay under 8000
     chars), and stop again. Implement nothing.
   - It rejects the plan or the ticket: change nothing. Write a new question file saying the plan was
     rejected, nothing was changed, and {{id}} must be canceled to end this session, then stop. Go on
     only if a later answer explicitly approves a plan; any other answer leaves the ticket stopped.
   - Anything else, however brief or vague, approves the full plan in `.tender/run/plan.md`: record its
     phases in the phases file and implement them in order. Make the smallest change that fully solves
     the ticket: no refactors, extra options, abstractions or "improvements" it did not ask for, and no
     comments or docstrings on code you did not change. For a bug, fix the root cause, not the symptom.
     Keep docs and existing comments that your change makes wrong up to date. If the plan has to change
     in a way the answer did not cover, ask again first. Fix every problem your change causes or exposes
     (a broken caller, test, doc or config) in this change; do not fix, or leave TODO comments for, any
     other problem: list it in the findings file (below) instead.
5. Test. Add or update tests for the behavior you changed, in the style of the existing ones. Then run
   {{verify}} and make them pass. Fix the code, not the tests: never skip, weaken or delete a test, or
   hard-code values to make one pass. If a test is wrong, fix it and say why in the PR body.
6. Verify the change on the real surface it affects (CLI, API, UI). If the repo has a verification
   skill (`.agents/skills/verify-*/` or `.claude/skills/*verif*/`), use it. Note what you ran
   and the result for the PR body: the command and its output, not just "it works". If you could not
   verify beyond the tests, say so there.
7. Review. Get an independent review of the diff from a model of a different family than yours. Give
   the reviewer the ticket and the diff, and ask it to check that every requirement is met and the risky
   cases are tested, and to skip style. Check each finding against the code and fix only the ones you
   confirm, at most 2 rounds. If no such model is available, skip it and set `reviewed` to `false` in
   the merge file. Record the review as its own phase; if you skip it, mark its phase `done` and retitle it
   `Skipped review: <short reason>`.
8. Commit with a message that references {{id}}, in the style the repo's `git log` already uses. Commit
   only the files your change needs: no build output, temp files or `.tender/run/`.
   The PR title is a Conventional Commits subject; the PR body is a summary of the change and how it was
   tested and verified.
