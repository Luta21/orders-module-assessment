# How AI was used

This project was built with Claude (Claude Code) from the first requirements read to the last test. This page says how the work was organised, what the author decided and checked, and gives twelve concrete cases, grouped by the five areas the assessment asks about. Most of them are cases where the AI was wrong or incomplete, because those show the verification that kept the author in charge of the result. It is a summary, not a transcript. The author's own prompts at the points where they decided something are quoted exactly as typed in the section [The author's prompts, verbatim](#the-authors-prompts-verbatim); everything else is described. The full per-phase notes are in section 12 of [AGENTS.md](../AGENTS.md), which also has the decision log with who decided what.

## How the work was organised

1. **Requirements first.** The brief was read from its text, not from memory, and turned into a numbered list of requirements (kept out of the repository because it quotes the brief) that every later document is traced to. Open questions went to the author as interviews, and the answers were recorded as decisions.
2. **Research by several agents, then re-checked by hand.** Parallel research agents proposed the stack. The decisions that mattered (library choices, versions, how pg-boss and Mailpit behave) were re-verified against package metadata, official documentation or a small experiment before they went into the design.
3. **Design reviewed by agents that had no stake in it.** The design was audited by independent review agents (requirements coverage, implementation readiness, use cases, domain model, code level), each told to find faults, and the findings were triaged against the design text. The author approved the design before any code was written (decision D-026).
4. **Plans, then agent teams.** Each phase had a written plan. One implementing agent worked on one task at a time inside a file zone, with a commit per task that carries its evidence. An orchestrating agent verified every commit in a clean export of the repository (install, typecheck, lint, the whole test suite) and made its own deliberate breaks of the code ("mutants") to check that the tests could fail. Each phase ended with a gate: the evidence re-run, two real processes exercised by hand, and a scan for personal data.
5. **Rules written with the AI and approved by the author, so the work could not drift.** `AGENTS.md` fixes the scope, the engineering invariants, the phase gates and the rule that nothing is claimed without evidence. Decided choices are not reopened without the author, and when code and design disagree the design is changed first.

**What the author decided, not the AI** (all in the decision log): the quality bar (depth in the core, not breadth); pg-boss and native Node type stripping; Docker as a prerequisite; keeping the signed-webhook payment simulation after it was flagged as the likeliest gold-plating; refunding a late payment automatically instead of only flagging it; which documents ship; the seed data being our own; a commit after every task; and running the refund and read-API phases in parallel in separate worktrees.

An example of direction (the prompt itself is quoted below, number 11): the author asked for those two phases to run in parallel, with the read-API phase started first so that their first tasks do not overlap, one worktree per phase, and a merge at the end only after both were finished. The orchestrating agent then wrote the rules that made that safe (one suite run at a time through a lock, one owner for the shared files).

## The author's prompts, verbatim

These are the author's own messages, copied from the session transcript exactly as typed, typos included, with a screenshot shown as `[image]`. They are the messages in which the author set a direction, asked a question that changed the work, or made a decision; the many short replies (a "yes", a "keep going") and the messages that only relayed what a teammate agent had reported are left out. Each is followed by what it led to. The messages are in English; the dates are from the transcript.

1. **8 Dec, choosing the stack.**

   > lets use tinyfish, ruflo skills, /context-7 and web fetch to get the stack confirmed. undo the inits you did now and let's research for all the choices we have. we are fixing only these [image]. we are going to follow the rules of the guidelines mentioned here [image]

   Led to: the parallel research agents and the hand re-checks of Case 3. The brief fixes only Node.js with TypeScript and React; everything else was open and had to be argued with sources. The initialisers that had been run in the repository were undone, and `AGENTS.md` now forbids running them there.

2. **8 Dec, the control documents.**

   > write the docs/design.md, a agents.md file for tracking the progress along sessions and avoiding scope drifting

   Led to: `docs/design.md` and `AGENTS.md`, the scope-drift rules, the phase gates and the decision log that the rest of this page refers to.

3. **8 Dec, the non-negotiables.**

   > we also need to create a spec.md for all the non negotiables that will be made from the original task file [image] in downloads

   Led to: the numbered requirements list of Case 1, which is kept out of the repository because it quotes the brief.

4. **8 Dec, the interview.**

   > interview me about all of them

   Led to: the questions on quality bar, the payment simulator, what ships and whether the brief's text is published, and the decisions recorded as D-012 to D-016.

5. **8 Dec, the Saga pattern.**

   > also research for implementation The Saga pattern breaks a multi-step payment or checkout workflow into smaller, independent local transactions across services, using compensating actions to undo earlier steps if something fails.
   >
   > see if this would help us create a better solution

   Led to: Case 4 (rejected as a framework, and a real gap found in the refund worker) and decision D-017.

6. **8 Dec, a challenge to a choice.**

   > why dont we use any of Redis, RabbitMQ, or Kafka and we chose pg-boss?

   Led to: an answer from the AI that the deciding reason is atomicity (the job exists if and only if the transaction that wrote the payment commits, which a separate broker cannot give without an outbox table and a relay on top), and the choice of pg-boss stood.

7. **8 Dec, a second look at the brief.**

   > now i want you to re-check the task file from fena and look for other not covered requests, check that the current stack and plan covers everything and it's ready for implementation. use /model opus 5.5 and /effort max

   Led to: the two independent audits of Case 8 and decision D-018.

8. **8 Dec, edge cases before any code.**

   > use ruflo architect and ddd + coder to cover all the use and edge cases against the requirements and fullfill the design document before we start implementing

   Led to: the three independent passes of Case 2 (145 cases catalogued) and decisions D-024 and D-025.

9. **8 Dec, approving the design.**

   > approve the design and start the plan with /ultraplan

   Led to: decision D-026 (the design approved, which is the gate before any code) and the written plans in `docs/plans/`.

10. **8 Dec, how to execute.**

    > commits per task
    > keep it gitignored for now
    > we are going to implement using /ruflo-teams teams of agents

    Led to: decision D-028 (a commit after every task with its evidence, the plans kept out of the repository, and one implementing agent per task under an orchestrating agent).

11. **9 Dec, parallel phases.**

    > yes, i want to run them in parralel, first start with 10 so they don t overlap. create one worktree per phase and merge them at the end after each of them was finished

    Led to: decision D-036 and the rules the orchestrating agent wrote for it (see the example above).

12. **9 Dec, a constraint on the tools.**

    > dont use superpowers skills

    Led to: a standing rule, saved in the AI's persistent memory for the project and followed from then on.

13. **9 Dec, asking what the AI meant.**

    > what are these mutetions that you are talking about?

    Led to: an explanation of mutation checking (break the code on purpose and see whether a test fails, as in Case 9), and the practice continued unchanged; the README's Tests section describes it.

14. **10 Dec, a deadline.**

    > can we start p11 and p12 to finish this whole task? i need to send the link by 00

    Led to: decision D-039, "deadline mode": the frontend, the documentation and the security review ran in parallel on separate file zones, and the scripted mutation passes of the backend phases were replaced for the web tests by a smaller check (each test file shown to fail against a few deliberate breaks), which D-039 states as a departure.

15. **10 Dec, publishing.** Typed as the answer to a question the AI asked about the repository.

    > new public with me as the author, all commits, no co-authored by claude

    Led to: decision D-041. The history was rewritten once before the first push so that every commit carries the author's GitHub noreply address and no co-author line, with a backup branch kept locally. That is why the commits carry no `Co-Authored-By` line while the use of AI is stated on this page, in the README and in `AGENTS.md`.

16. **10 Dec, test data.**

    > so what is left to do
    > i also want a full data seed for them to test on covering all the cases

    Led to: decision D-042, a second seed layer with the edge cases and the command `npm run demo:orders`, which creates ten orders in the states worth looking at through the public API.

## 1. Analyse requirements and plan

**Case 1: the requirements list contradicted itself, and a key line had been under-weighted.** Turning the brief into numbered requirements, the first numbering scheme used the same identifiers as the integration tests (requirements 1 to 6 against tests 1 to 19). It was noticed while the list was being written and renamed before anything referred to it. Re-reading the brief from its text also surfaced the highlighted sentence that a perfect, production-ready implementation is not expected, which the earlier analysis had given too little weight. That sentence became the reason the design stresses depth in the core over extra infrastructure.

**Case 2: three independent passes found what two audits had missed.** The author asked for a use-case architect, a domain modeller and a code-level reviewer to work on the design separately. They catalogued 145 cases and found defects that the two earlier audits had missed, several of them independently by two or three of the reviewers: a coupon that rounds a very cheap line to zero could create a zero-value order that fails deep in the payment flow; the payment-success rules did not form a decision procedure; the deadline was checked with the transaction-start clock, so a wait for a lock could let a payment through after the order had expired; a late dead-letter delivery could overwrite a sent email with "dead"; an unresolved refund had nowhere to be stored; and the retry budget said "about a day" when a script showed 17 hours. Not everything was accepted: the findings were triaged, accepted ones were merged into the design, and gold-plating was parked and logged instead of built.

## 2. Research and explore technical solutions

**Case 3: the research agents recommended the wrong library.** For schema validation in Fastify they recommended a community Zod provider at version 7.0.0. Checking primary sources found the official Fastify provider package (`type-provider-zod`, published under the Fastify organisation), and the design uses that. The same pass resolved two disagreements between agents: the minimum Node version (one said 24.12, but a test dependency needs 24.15, checked in the package metadata) and the TypeScript version (the Vite template defaults to TypeScript 7, which has no compiler API and would break the linter, so TypeScript is pinned to 6.0). The research agents also could not reach the web tools in that run, so the decisive claims were re-verified by hand.

**Case 4: a question about the Saga pattern exposed a real gap.** The author asked whether the Saga pattern would give a better solution. It was researched in the Azure Architecture Center and on microservices.io and rejected as a framework: all local state is in one database, so a single transaction already gives rollback and isolation, and a saga would add hand-written compensations for no requirement. The question still paid off. Reading the design through the saga lens showed that the refund worker could have called the payment provider inside a database transaction, with no idempotency key and no rule for an unknown outcome. The design now says every outbound call happens outside any transaction with a key derived from our own row id, and exhausted refund retries are flagged and never reverted to paid.

**Case 5: facts written from memory were checked against the real thing, and several were wrong.** The plan said a refused SMTP connection raises `ECONNECTION`; a run against a closed port gave `ESOCKET` (the other code means a server that accepts and hangs up). A spike of pg-boss, run before the tests were written, changed three numbers in the design: retry backoff is jittered, so the email budget is 17.1 to 18.1 hours and not about 17; the dead-letter queue does not inherit the delay cap; and a killed worker's job is recovered by a monitor pass that has its own interval. A sentence drafted for the VAT call, saying that the Irish invoice rules imply one VAT figure per rate, went further than the source and was softened to "consistent with, but not requiring". The one thing no official source settles (how Ireland expects VAT to be rounded) is recorded as an assumption.

## 3. Implement functionality

**Case 6: wrong column types that every test run accepted.** Two phases earlier, the database types had wrapped Kysely's column type inside `Generated<>` for the `created_at` columns, so a `SELECT` was typed as that wrapper instead of a `Date`. Every test passed at runtime. It surfaced only when the order-creation phase read those columns and `npm run typecheck` failed. The fix is a types-only change, not a cast. The lesson: the typecheck is a gate in its own right, and passing tests do not show that types are right.

**Case 7: the plan assumed a lock queue that PostgreSQL does not have.** The plan for the expiry phase said that an order creation for the last unit of stock would queue behind an expiry holding the product row. The first run of the test showed it never does: a guarded `UPDATE ... WHERE in_stock >= q` judges its condition against the committed row and never locks a row that does not match, so the create is simply refused while the unit is held, which is correct. The plan's author, an AI, had assumed a lock queue where PostgreSQL has none, and only running the test found it. The test now holds the expiry at three known points and shows that the refused create leaves nothing behind and the same request succeeds once the expiry commits.

## 4. Review, validate and improve

**Case 8: two independent audits of the design found faults that the first draft's own review had missed.** At the author's request, two audit agents at maximum effort reviewed the design. They found an unsound refund interleaving (a stale retried decline could set an order back to paid while a second refund was pending), a payment success that could land on an attempt already marked failed, a late-payment path that left the customer charged and never refunded, a phase plan whose first payment phase could never pass its own definition of done, and library behaviour that had been assumed and not checked. Each finding was checked against the design text before it was accepted. An earlier cold read of the same design had returned "nothing important left", and a later pass still found one real defect: customer email addresses in query strings would have been written to the request logs, against the design's own no-personal-data rule. Addresses now travel only in request bodies, and a test fails if one reaches a log. One reader is a weak check.

**Case 9: green tests that could not fail.** Both the implementing agents and the orchestrating agent made deliberate breaks of the code to see whether the tests noticed. Three of them survived, and each pointed at a test that proved less than it seemed to. (a) A mutant of the webhook deadline check that read the clock from `now()` passed the first deadline test, because the test set the deadline before the request began, so even the wrong clock was already past it; the test now moves the deadline just ahead of the clock while the request waits. (b) A mutant that stopped redacting an address in double quotes passed every email-classifier row and the personal-data test, so nothing proved that a server reply quoting the refused recipient is redacted; seven rows were added and eight mutants of that function now fail. (c) A mutant of the refund re-drive that wrote its job through the connection pool instead of the transaction passed 90 tests, although it would let a worker see the refund before the reset committed and lose the re-drive; a new test uses a deferred constraint that refuses at commit, and the mutant now fails it. In each case the shipped source was already correct. What was missing was proof, which is what the tests are for.

## 5. Identify and correct potential issues

**Case 10: a shutdown defect found by a real-process test, not loosened to make it pass.** The test that sends SIGTERM to a real API with a request in flight failed on its first run: the process did not exit, because Fastify closes idle keep-alive connections only once when it starts to close, and a connection that was busy at that moment stays open for 72 seconds, past the 25-second grace period. The implementing agent reduced the failure to plain Fastify with the API's defaults (still pending after 30 seconds with a busy keep-alive connection, closed in 3.5 seconds with a short timeout), reported it with the design sentence it contradicted before touching any source, and kept the test on a keep-alive client, because a client that closes after each request would have hidden the defect. The fix is one hunk that closes idle connections every 200 milliseconds while the server is closing, and the shutdown section of the design now describes it.

Two smaller catches in the same area: the orchestrating agent's review of the order-creation phase noticed that the design said product rows are locked in "ascending id" order without saying which order, and that JavaScript's default sort (UTF-16 code units) and a SQL `ORDER BY` (the database collation) can disagree, which would let two code paths lock the same rows in opposite orders and deadlock; the code now has one comparator and the design says so. And a full test run that finished in 1012 seconds with two failures was not accepted as evidence, because its length showed that the machine had gone to sleep in the middle of it; the suite was re-run in quiet windows.

**Case 11: a manual check found what the automated accessibility test could not.** The component tests ran an accessibility engine (axe) on the three screens in many states, and it reported nothing. A teammate then used the screens in a real browser at 320 and 1280 pixels, with the keyboard, and found that keyboard focus fell to the page body after "Place order", "Pay now" and "Approve": the control that had focus disappeared (the route changed, or the button was replaced by the bank panel), and a keyboard or screen-reader user would restart from the top of the page. The engine cannot see this in a simulated browser. It was fixed with focus moving to the new page, the bank panel and the Payment heading, each with a test shown to fail without the fix, and three limits that were left (table semantics in the card layout, a focused button that becomes disabled, a flag that can leave a later panel taking focus) were written into the known limitations instead of being left out.

**Case 12: an independent security review found a leak that the author's own tests had been built not to see.** A read-only reviewer ran probes against real processes. One finding was that the error object of a database failure carries the whole failing row for a NOT NULL or CHECK violation, and the logger and the job library both copy every property of an error, so an email address could reach a log line and the stored output of a failed job. The earlier address-in-logs tests had never provoked such an error, because every write is guarded, so a violation only happens on a bug. The fix is an allow-list serializer and a sanitised rethrow, and the test provokes a real violation. The same review found that the webhook parsed its body before it judged the signature, although a decision-log entry and a test title both said the opposite: the test had sent valid JSON, so the broken case was never exercised, and the finding had been carried as an open item for several phases. Both are fixed, and what the review did not change (no pool or statement timeouts, the `NODE_ENV` default) is listed as limitations.

## Where the AI orchestration itself slipped

The orchestrating agent made mistakes of its own, and they were caught the same way: by reading the evidence instead of the summary.

- Its first mutant of the order lock matched the words in a comment and not the call, so "15 passed" would have wrongly cleared the test; the mutant was rebuilt on the real call, and the race file then hung, which is the expected failure.
- A harness that counted a timeout as a kill, and two commit messages that carried the wrong tally of killed mutants, were corrected before the work was reported.
- It asked for proof that a sender is never called after a claim, from a mistaken picture of the flow (there is no claim before the send, because a claim would lose the email if the process died after it). The implementing agent checked the design before agreeing, which avoided a design change that would have lost emails.
- A teammate's note predicted that a favicon fix would take a Lighthouse score from 96 to 100, and the commit message said so before anyone had measured it; the orchestrating agent re-measured on the final build (100 on all three screens) before it recorded the number, and the first Lighthouse run was the one that had found the 404 for the favicon.
- Two reports from teammates arrived after the orchestrating agent had already acted on what they repeated, and a refused "bind" turned out to be a task that was already closed, not a fault; reading the lease list, instead of retrying, showed which task id to use.
- A plan said to lower the retry delays with an environment variable for one hand run; checking where the value is read showed that the delays live in a queue row written by the migration, so the variable had to be set for the migration as well.

## Where to look for evidence

The commit message of each task states what was run and what the result was, including how many deliberate breaks of the code were killed by a test and which survivors were judged harmless and why. The commits carry no co-author trailer: the author chose to publish them under their own name, so the use of AI is stated here, in the README and in [AGENTS.md](../AGENTS.md) instead of in each commit. The gate evidence for each phase, and the AI-usage notes written at the time, are in sections 7 and 12 of [AGENTS.md](../AGENTS.md).
