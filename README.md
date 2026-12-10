# Orders module

An orders module for an e-commerce system: customers order products with coupons and VAT, pay through a simulated bank, unpaid orders expire by themselves, a confirmation email is sent in the background, and a paid order can be refunded in full. It is a TypeScript monorepo: a Fastify and PostgreSQL API, a separate worker process (pg-boss jobs on the same database), and a React single-page app.

Payments, refunds and email delivery are **simulated** behind ports that production would replace (a payment provider, a refund provider, a mail provider). Everything else is implemented and tested against a real PostgreSQL. The most important design idea is that every state change is one guarded `UPDATE ... RETURNING` inside a transaction that also writes the background job it needs, so nothing is lost, doubled or half done when processes crash, retry or race.

- [Architecture](#architecture)
- [Run it locally](#run-it-locally)
- [Key decisions and why](#key-decisions-and-why)
- [Business assumptions](#business-assumptions)
- [Known limitations](#known-limitations)
- [Tests](#tests)
- [From here to production](#from-here-to-production)
- [AI usage](#ai-usage)

## Architecture

### Production shape

This is the shape the design targets. The local setup (next diagram) runs the same API and worker code with Docker for the database and the mail catcher.

```mermaid
flowchart LR
  user(["Customer browser"])

  subgraph edge["Edge"]
    cdn["CDN: static web app"]
    lb["Load balancer: TLS, routing, health checks"]
  end

  subgraph services["Application services"]
    api["API service, N instances: validate, price, write, serve reads, accept webhooks"]
    worker["Worker service, N instances: expiry, email, refunds, cron"]
  end

  pg[("Managed PostgreSQL: orders, outbox rows, pg-boss queues")]

  subgraph providers["External providers"]
    pay["Payment and refund provider"]
    mail["Transactional mail provider"]
  end

  ops["Secrets manager, central logs, metrics, alerts"]

  user -->|"HTTPS: static files"| cdn
  user -->|"HTTPS: /api"| lb
  lb --> api
  api -->|"one transaction: business rows plus job rows"| pg
  worker -->|"claim jobs with SKIP LOCKED, run cron"| pg
  api -->|"create payment, outside any transaction"| pay
  worker -->|"refund, outside any transaction, key is the refund id"| pay
  pay -.->|"signed webhook"| lb
  worker -->|"send confirmation, Message-ID from the order"| mail
  api -.-> ops
  worker -.-> ops

  classDef implemented fill:#e6f4ea,stroke:#2e7d32,color:#111
  classDef simulated fill:#fff4d6,stroke:#b26a00,stroke-dasharray:5 3,color:#111
  classDef introduce fill:#eceff1,stroke:#607d8b,stroke-dasharray:2 3,color:#111
  class api,worker,pg implemented
  class pay,mail simulated
  class cdn,lb,ops introduce
```

Green is implemented, amber (dashed) is simulated locally behind a port, grey (dotted) is not built and has to be introduced before production. The browser app itself is implemented (Vite serves it locally; a CDN would serve the built files).

| Component                            | Responsibility                                                                                                                                                                                                  | Talks to                                    | Status                                            |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------- |
| Web app (React SPA)                  | Shop, order page, orders list. No business maths: it shows what the server computed.                                                                                                                            | API over HTTPS                              | Implemented                                       |
| Load balancer                        | TLS, routing of `/api`, health checks (`/api/health/live`, `/api/health/ready`).                                                                                                                                | API instances                               | To introduce                                      |
| API service (N instances, stateless) | Validate input, price carts, create orders and payment attempts under row locks, serve reads, accept signed webhooks, request refunds, write job rows in the same transaction as the change.                    | PostgreSQL, payment provider                | Implemented                                       |
| Worker service (N instances)         | Consume jobs: order expiry (delayed job plus a one-minute sweeper), confirmation email, refunds, dead-letter handling, daily cleanup, webhook delivery (simulator only). Recovers the jobs of a crashed worker. | PostgreSQL, mail provider, payment provider | Implemented                                       |
| PostgreSQL 18 (with pg-boss)         | System of record, job queue and outbox in one transaction scope. Constraints encode the invariants (allowed status pairs, one open attempt per order, stock never negative without backorders).                 | API, workers                                | Implemented (managed and backed up in production) |
| Payment and refund provider          | Take and refund money, send signed webhooks.                                                                                                                                                                    | API webhook endpoint, worker                | Simulated                                         |
| Mail provider                        | Deliver the confirmation email.                                                                                                                                                                                 | Worker                                      | Simulated (Mailpit locally)                       |
| Secrets, logs, metrics, alerts       | Hold secrets; show queue depth, oldest job age, dead-letter count, expiry lag.                                                                                                                                  | API, workers                                | To introduce                                      |

### What runs locally

```mermaid
flowchart LR
  browser["Browser"] -->|"localhost:5173"| web["Vite dev server"]
  web -->|"proxies /api"| api["API, port 3000, includes the simulator routes"]
  api -->|"SQL"| pg[("PostgreSQL 18 in Docker, host port 5433")]
  worker["Worker process"] -->|"SQL and job claims"| pg
  worker -->|"signed webhook, simulator only"| api
  worker -->|"SMTP, port 1025"| mailpit["Mailpit in Docker, inbox on port 8025"]
```

### Main data flows

```mermaid
sequenceDiagram
  autonumber
  actor C as Customer
  participant API
  participant DB as PostgreSQL
  participant W as Worker
  participant Bank as Payment provider, simulated
  participant Mail as Mail provider, Mailpit

  C->>API: POST /api/orders with an Idempotency-Key
  API->>DB: one transaction: order, lines, stock reserved, expiry job
  C->>API: POST /api/orders/:id/payment-attempts
  API->>Bank: create payment, outside any transaction
  C->>API: Approve in the simulated bank
  API->>DB: decision row and webhook delivery job
  W->>DB: claim the delivery job
  W->>API: POST /api/webhooks/payments, signed
  API->>DB: one transaction: dedupe row, order paid, notification row, email job
  W->>DB: claim the email job
  W->>Mail: send the confirmation from the order snapshot
  W->>DB: notification marked sent
```

- **Create order:** the order, its lines, the stock reservation, the idempotency key and a delayed `order.expire` job are written in one transaction.
- **Payment:** the provider calls the signed webhook. One transaction records the event id (a duplicate is ignored), locks the order, decides from the database clock and, if the order is still payable, marks it paid and writes the notification row and the email job. The payment never waits for email.
- **Expiry:** the delayed job and a once-a-minute sweeper both call one function that expires a pending order whose deadline has passed, cancels its open attempt, puts the stock back and counts the abandoned order. A payment that arrives after the deadline is never applied: it is refunded automatically.
- **Refund:** `POST /api/orders/:id/refund` moves the order to `refund_pending` and queues a job. The worker calls the refund provider outside any transaction with the refund id as its key, then applies the result in one guarded transaction (success restocks the lines). A refund that cannot get a definite answer stays flagged on the order and is never reverted to paid.

```mermaid
stateDiagram-v2
  [*] --> pending: order created
  pending --> paid: payment succeeded before expires_at
  pending --> expired: expires_at passed
  paid --> refund_pending: refund requested
  refund_pending --> refunded: refund succeeded
  refund_pending --> paid: refund declined
  expired --> [*]
  refunded --> [*]
```

More detail: [docs/design.md](docs/design.md), sections 5 (architecture and the consistency model), 8 (flows) and 17 (production architecture).

## Run it locally

**Prerequisites:** Node.js `^24.15` or `26` and newer (`.nvmrc` pins 26; `nvm use` picks it up), npm, and Docker with Compose v2. No cloud account and no real third-party service is needed.

```bash
cp .env.example .env              # development values; the payment secret in it is a fake
docker compose up -d --wait       # PostgreSQL 18 (host port 5433) and Mailpit
npm ci
npm run db:migrate                # application schema, then the pg-boss schema and queues
npm run db:seed                   # 6 customers, 9 coupons, 14 products (safe to run twice)
npm run dev                       # API, worker and web app together
```

| What                       | Where                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------- |
| Web app                    | http://localhost:5173 (Vite forwards `/api` to the API, so there is no CORS setup) |
| API                        | http://127.0.0.1:3000, readiness at `/api/health/ready`                            |
| Mailpit inbox (all emails) | http://localhost:8025                                                              |

Stop with Ctrl+C. To start again from nothing, run `docker compose down -v` and repeat the steps above. `npm run start:api` and `npm run start:worker` start the two server processes without file watching.

### Seed data

The seed data is ours (only the data structures were specified). It is built so that every rule has a case: a core set in `apps/api/seed`, which the automated tests use, and an extra layer in `apps/api/seed/extra` with the edge cases, and `npm run db:seed` loads both. On the shop screen you identify yourself by typing a customer's email address and choosing **Continue**; there is no password (authentication is out of scope), and **Switch customer** lets you try the next one.

| Customer | Email                   | Country, currency | Coupons                                                                       |
| -------- | ----------------------- | ----------------- | ----------------------------------------------------------------------------- |
| Alice    | alice@example.com       | GB, GBP           | `SAVE10` 10% off everything, `FURN15` 15% off furniture, `OLD20` expired      |
| Brian    | brian@example.com       | IE, EUR           | `ELEC5` 5% off electronics, `HALF` 12.5% off everything                       |
| Ciara    | ciara@example.com       | IE, GBP           | none (Irish VAT, priced in pounds)                                            |
| David    | david@example.com       | GB, EUR           | `NOMATCH` 10% off furniture (rejected on an electronics-only cart)            |
| Emma     | emma@example.com        | GB, GBP           | none                                                                          |
| Frank    | frank.walsh@example.com | IE, EUR           | `ALMOSTFREE` 99.99%, `TINY` 0.01%, `WELCOME5` 5% (the extra edge cases below) |

Products worth trying: Armchair (stock 1, the last-unit race), Cable (stock 0 but backorders allowed), Monitor (sold out), Laptop (priced in GBP only, so hidden from euro customers) and Gift wrap (EUR only). Sofa, Desk, Headphones and Notebook are ordinary.

The extra layer adds the cases that are hard to build by hand:

| Try                                   | What it shows                                                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Frank, typed in any case              | His address is stored as `Frank.Walsh@Example.com` and is found by any spelling. `ALMOSTFREE` is the highest legal coupon, 99.99%. |
| Cushion (stock 3, backorders allowed) | Backorder with stock above zero: order five and the stock goes to -2.                                                              |
| Pencil                                | At 23% VAT the tax on one is exactly half a cent, so the half-up rule is visible: 250 + 58 = 308.                                  |
| Sticker (one penny or cent)           | A coupon on it is refused: `TINY` rounds to nothing and `ALMOSTFREE` would make the order free.                                    |
| Workstation (5,000.00, stock 120)     | The highest price the system accepts: 99 of them still fit inside the integer range.                                               |
| Prototype (no price in any currency)  | Never listed for any customer, and an order for it by API is refused as `product_not_purchasable`.                                 |

### Demo orders: every state in one command

An empty Orders screen shows nothing to look at. With `npm run dev` running and a freshly seeded shop, open a second terminal and run:

```bash
npm run demo:orders
```

It creates ten orders through the public API, as a customer would, and prints each one (it waits a few seconds if the API is still starting, and takes about half a minute). Nothing is inserted by hand, so stock, counters, emails and the timeline are exactly what the code produces. Two steps need the clock, so it moves an order's deadline back and runs the real expiry, and one needs a failing mailbox, so it switches Mailpit's chaos mode on for one payment and off again.

| Order      | State                                                                          | Customer |
| ---------- | ------------------------------------------------------------------------------ | -------- |
| ORD-100001 | paid, `FURN15` on a mixed cart (GB, GBP)                                       | Alice    |
| ORD-100002 | paid in euros with Irish VAT and `ELEC5` (IE, EUR)                             | Brian    |
| ORD-100003 | paid, then fully refunded (the stock is back)                                  | Emma     |
| ORD-100004 | pending, no payment started: **Pay now** is offered                            | Ciara    |
| ORD-100005 | pending, a payment waiting for the bank: **Approve** or **Decline**            | David    |
| ORD-100006 | payment declined, still payable                                                | Emma     |
| ORD-100007 | declined, then paid on a second attempt (address and coupon typed in odd case) | Frank    |
| ORD-100008 | expired unpaid: the stock is back and the abandoned count is up                | Brian    |
| ORD-100009 | expired; a late payment was not applied and was refunded on its own            | Ciara    |
| ORD-100010 | paid, but the confirmation email is `dead`: re-drive it (below)                | Alice    |

The two pending orders expire ten minutes after the command ran, which is also worth watching. The command refuses to run if any order exists (start again with `docker compose down -v`), and it never orders the Armchair, Desk, Monitor, Cable or Cushion, so their stock cases stay as seeded. It finds Mailpit at `http://localhost:8025`; set `MAILPIT_URL` if yours is elsewhere. A declined refund and an unresolved refund depend on the refund simulator's mode, which the worker reads once at start, so the command cannot make them; the steps are under "Operating the simulated parts".

### Try the whole flow

1. Open the web app, type `alice@example.com` and choose **Continue**. Add a Sofa and a Cable with the quantity steppers, type `SAVE10` in **Coupon code**, and choose **Place order** once the cart shows its total. The totals come from the server (discount first, then VAT at the delivery country's rate).
2. On the order page choose **Pay now**. A clearly labelled **Simulated bank** panel appears with **Approve payment** and **Decline payment**. Declining leaves the order payable; approving sends a signed webhook through the worker.
3. The order becomes `paid` and confirmed within a couple of seconds. The confirmation email is in Mailpit.
4. Choose **Request refund** on the order page (a confirmation dialog comes first). The worker refunds it, restocks the lines and the order becomes `refunded`.
5. The **Orders** page lists orders with payment and order status filters, a **Show only my orders** toggle and **Load more** paging.
6. To watch expiry, put `ORDER_EXPIRY_SECONDS=30` in `.env` before `npm run dev`, create an order, and leave it unpaid. Close the browser if you like: the worker expires it, the stock goes back, and the order page then offers no pay action.

### Operating the simulated parts

- **Email failures:** Mailpit's chaos mode makes sends fail on demand. For a temporary failure (the worker retries with backoff, the order is unaffected): `curl -X PUT http://localhost:8025/api/v1/chaos -H 'Content-Type: application/json' -d '{"Recipient":{"ErrorCode":451,"Probability":100}}'`. Use `ErrorCode` 550 for a permanent one (the notification becomes `dead`). Switch it off with `-d '{}'` (the call replaces the whole configuration).
- **Re-drive a dead email:** find it with `docker compose exec postgres psql -U orders -d orders -c "select id, order_id from email_notifications where status = 'dead'"`, then `npm run email:redrive -- <notificationId>`.
- **Refund simulator mode:** `REFUND_SIMULATOR_MODE` in `.env` is `success` (default), `decline` (a definite decline: the order returns to `paid`) or `timeout` (no answer: retried with the same key, then flagged). The worker reads it at start, so restart `npm run dev` after changing it.
- **See a declined or an unresolved refund** (the demo command cannot make them): stop `npm run dev`, set `REFUND_SIMULATOR_MODE=decline` (or `timeout`) in `.env`, start it again, pay an order and choose **Request refund**. A decline returns the order to `paid` with the refund marked failed. With `timeout` the worker retries with the same key and then flags the refund as unresolved; at the default retry budget that takes a long time, so for a quick look also set `JOB_RETRY_LIMIT=2`, `JOB_RETRY_BASE_SECONDS=1` and `JOB_RETRY_MAX_DELAY_SECONDS=1` in `.env` and run `npm run db:migrate` again before starting (the delays are stored in the queue rows); the refund is then flagged within about ten seconds.
- **Re-drive an unresolved refund** (retries exhausted, or a declined refund of a late payment): `docker compose exec postgres psql -U orders -d orders -c "select id, order_id from refunds where unresolved_at is not null"`, then `npm run refund:redrive -- <refundId>`.
- **The simulator** is mounted only when `SIMULATOR_ENABLED=true`. Both processes refuse to start with it enabled when `NODE_ENV=production`.

## Key decisions and why

Each decision has its alternatives and reasons in [docs/design.md](docs/design.md) (section 4 for the main choices, section 3 for the technology table).

- **Money is integer minor units end to end.** No floats, and no price or VAT maths in the browser. Discounts are rounded per line and VAT once per order, both half-up; a test oracle written independently with exact big-integer arithmetic checks 4,000 random carts.
- **Every write is a guarded `UPDATE ... WHERE <guard> RETURNING`; side effects run only if a row came back.** Where several rows are involved the transaction locks the order first, always in the same row order, so double delivery, two workers and the pay-versus-expire race are safe.
- **Time decisions use the database clock only.** No instance clocks, and no `setTimeout` as a business mechanism. A payment is applied only if the order is still pending at an instant read after the order lock is won.
- **Email and refunds leave the system only through an outbox.** The job row is written in the same transaction as the state change (pg-boss on the same PostgreSQL), so a job exists if and only if the change committed, and a slow mail server can never delay a payment. Handlers are idempotent because delivery is at-least-once.
- **Payments use a signed-webhook loop**, like a real provider: an Approve click enqueues a delivery, a worker posts an HMAC-signed event, and the API verifies the signature on the raw body, deduplicates by event id and applies the outcome. All of it lives in one simulator module that is deleted in production.
- **A refund calls the provider outside any database transaction**, with a key derived from our own row id, and applies the answer afterwards in one guarded transaction. A retry after a crash repeats the call with the same key and applies once.
- **No saga framework.** All local state is in one database, so ACID already gives rollback and isolation; a saga would add hand-written compensations for no requirement. The saga ideas are used only at the three external boundaries (payment, refund, mail).
- **Idempotency keys** (required on create and refund) make a repeated click or a network retry replay the first answer instead of making a second order.
- **Prices, names, VAT rate and coupon are snapshotted on the order**, so later catalogue changes never alter a placed order or its confirmation email.
- **Native Node type stripping, no build step** for the API and worker (erasable TypeScript only), pg-boss instead of a hand-rolled outbox, and PostgreSQL 18 constraints as the backstop for every invariant.

### Technology choices

| Choice                                                  | Why                                                                                                                                                                |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node 26, native type stripping, TypeScript 6.0          | No build step to maintain. TypeScript 7 has no compiler API yet, so the type-aware linter cannot support it; the version is pinned.                                |
| Fastify 5, Zod 4, pino                                  | Schema-first validation at every boundary with one official provider, and structured logs with a request id.                                                       |
| PostgreSQL 18, Kysely                                   | Row locks, partial unique indexes and CHECK constraints are what the concurrency guarantees rest on. Kysely is typed SQL that keeps each guarded `UPDATE` visible. |
| pg-boss                                                 | Queue, retry, dead-letter and cron inside the same database, with the job written in the caller's transaction (no separate broker to lose a job between).          |
| nodemailer, Mailpit                                     | Real SMTP locally, an inbox to look at, and a way to make sends fail on demand.                                                                                    |
| React 19, Vite, React Router, TanStack Query, plain CSS | A light toolchain for three screens, polling and caching of server state without hand-written effects, and no UI framework to defend.                              |
| Vitest, Testcontainers                                  | Concurrency and crash recovery are proven against a real PostgreSQL, not mocks.                                                                                    |
| npm workspaces (`api`, `web`, `shared`)                 | One repository, with the Zod schemas and error codes shared between the API and the browser.                                                                       |

## Business assumptions

The brief leaves gaps; these are the calls made (the full list, with reasons, is section 16 of [docs/design.md](docs/design.md)).

- **Currency and country come from the customer** and cannot be overridden. VAT follows the delivery country (GB 20%, IE 23%, standard rates), the currency follows the customer, so an Irish customer paying in pounds is valid. Ciara in the seed data is that case.
- **Discount before VAT** (checked against HMRC and Irish guidance; the one thing no source settles is how Ireland expects VAT to be rounded, so per-order half-up is an assumption there).
- **Coupons** belong to one customer, one per order, are case-insensitive, and are reusable until marked expired (the source data has no usage state). A coupon that would change nothing or make the total zero is rejected with a reason.
- **Stock is reserved when the order is created** and released when it expires, so the ten-minute window means something; a full refund restocks the lines (no fulfilment module exists). Backorder is a negative stock level, allowed only for products that permit it.
- **An unpaid order expires after 10 minutes** (`ORDER_EXPIRY_SECONDS`), even if nobody has the page open. A payment that arrives after the deadline is never applied to the order and is refunded automatically.
- **One open payment attempt per order.** A declined payment leaves the order payable until it expires.
- **Counters:** `completed_orders_count` goes up on payment and `abandoned_orders_count` on expiry; a refund does not decrement them.
- **Email retries:** exponential backoff from 30 seconds up to an hour, 24 attempts, which survives a mail outage of at least 17 hours; after that the notification is marked `dead` and one command re-drives it.
- **Limits:** 1 to 99 per line, 20 lines per order, unit prices up to 5,000.00 (keeps every total inside a 32-bit integer). Order numbers start at `ORD-100001`. No email is sent for refunds.
- **The orders list shows all orders** and can be filtered by customer (no authentication).
- **Changes to the provided data structures:** coupons moved from a nested list into their own table with the percentage stored as integer basis points (12.5% is 1250), the price list became two nullable price columns, and new tables hold orders, lines, payment attempts, refunds, email notifications, an append-only event trail, idempotency keys and webhook events. The seed loader still reads files in the original nested shape.

## Known limitations

The complete list, with reasons, is section 20 of [docs/design.md](docs/design.md). The ones to know first:

- **No authentication or access control** (out of scope): anyone who knows an order id can view it or request its refund, the orders list shows every order, and the customer lookup reveals whether an email is registered.
- **Provider, refund and email are simulated.** There is no reconciliation job against a real provider. A webhook delivery that exhausts its retries (the API down for longer than the budget) would leave an approved payment unapplied.
- **Stock is held by unpaid orders** for up to 10 minutes, and with no authentication anyone can hold scarce stock.
- **Coupons are reusable**, and there is no usage tracking.
- **Expiry stalls while no worker runs** (a payment is still never applied after the deadline). The usual lag is seconds; the stated worst case is about a minute. With the simulator, paying also needs a running worker, because the webhook is a worker job.
- **At-least-once email:** a crash between a successful send and the `sent` update could send twice. The deterministic Message-ID makes a duplicate detectable.
- **Refunds are full only**, with no partial refund and no refund email. A refund whose provider never answers stays flagged until `npm run refund:redrive`.
- **Keyset paging** can miss a row that commits late; "load more" is exact only until the next refresh. Order numbers have gaps.
- **Personal data** (email addresses in orders and notifications) has no retention or erasure policy, and there is no rate limiting.
- **pg-boss has a single maintainer.** The version is pinned and its behaviour is covered by a characterisation test.

## Tests

One command runs the unit, integration and component tests, and it needs Docker running (the integration tests start their own PostgreSQL 18 and Mailpit containers with Testcontainers, so the Compose services do not have to be up). The browser tests are a separate command, described below.

```bash
npm test                 # about five minutes on the author's laptop
npm run typecheck        # tsc --noEmit in every workspace and in the e2e project
npm run lint             # ESLint with type-aware rules, then Prettier
```

| Project           | What it covers                                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared-unit`     | Money helpers, the error catalogue, the Zod schemas for every API body.                                                                                                   |
| `api-unit`        | Pure code: pricing and coupon rules, the transition table, payment-event decision, webhook signature, email renderer and error classifier, configuration validation.      |
| `api-integration` | The guarantees, against a real PostgreSQL 18 (and a real Mailpit, real worker and API processes where it matters). Files run one at a time because they share a database. |
| `web`             | Component tests in jsdom, including accessibility checks with axe.                                                                                                        |

Run one project or one file:

```bash
npx vitest run --project api-unit
npx vitest run --project api-integration apps/api/test/integration/payExpireRace.test.ts
```

**End-to-end tests** drive a real browser with Playwright. They are not part of `npm test`, because they start containers and three processes:

```bash
npm run test:e2e         # about 80 seconds
```

- The run builds its own stack: a Compose project named `orders-e2e` (PostgreSQL and Mailpit), then migrate and seed, the API, the worker and the web app as host processes, and it stops and removes all of it afterwards. It never touches the `orders` project of the development setup.
- It needs ports 5433, 1025, 8025, 3000 and 5173 free, so stop the development stack first (`docker compose down` and the `npm run dev` processes). If a port is taken the run says which one and stops; it kills nothing it did not start.
- The browser is the installed Google Chrome. Without it, run `npx playwright install chromium` and remove the `channel: 'chrome'` line from `e2e/playwright.config.ts`.
- Orders live for 45 seconds in this stack (`ORDER_EXPIRY_SECONDS`), so the expiry test can wait it out. Everything else runs with the values of `.env.example`. The HTML report and the process logs are written under `e2e/.artifacts/`.
- **E1:** identify as a seeded customer, build a two-line cart with a coupon (the expected total is worked out by hand in the test), place the order, approve the payment in the simulated bank, see `Paid`, find exactly one confirmation email in Mailpit that names the order and carries the total, then refund through the confirmation dialog and see `Refunded` with no second email.
- **E2:** place an order, close the page, wait until the server has expired the order by itself, then open it again: expired and cancelled, nothing to pay or refund, and the reserved unit is back in stock. Expiry never depended on the browser being open.
- **E3:** decline a payment, see the order still payable, pay it on a second attempt, and see both attempts in the history and one confirmation email.
- `npm run e2e:stack` starts the same stack and keeps it running for work by hand (a Lighthouse run, a check at 320 px), with no `.env` needed: it prints the web, API and Mailpit addresses and the seeded customers, orders expire after 45 seconds, and Ctrl-C stops everything and removes the `orders-e2e` containers and volume. It uses the same five ports, so do not run it beside `npm run test:e2e` or the development stack.
- A smoke test first proves the harness itself: the web app and the API behind its proxy answer, and an order can be created, paid through the signed webhook and confirmed by email.

**Why these scenarios.** The grading question for an orders module is not "does the happy path work" but "what happens when two things happen at once, or a process dies half way". So the effort went to the guarantees that mocks cannot show, and every one runs against a real database:

- **Money:** 51 hand-written pricing cases checked against an independent exact oracle, plus thousands of seeded random carts, so rounding and coupon rules cannot drift.
- **Concurrency:** the last unit of stock with many simultaneous buyers; opposite-order carts (no deadlock); a payment racing the expiry in both lock-queue orders, including a lock wait that crosses the deadline; a late payment is refunded, never applied. Races wait on `pg_stat_activity` lock states, never on sleeps.
- **Idempotency and duplicates:** the same key twice and ten times at once; the same webhook event delivered concurrently; two real API processes sharing one database.
- **Outbox atomicity:** a forced failure after the payment write leaves no state change and no job; a producer that returns nothing or throws aborts the transaction.
- **Failure and recovery with real processes:** retries and dead-lettering through the real queue library; a worker killed with SIGKILL in the middle of sending an email is recovered and exactly one message arrives; graceful shutdown on SIGTERM; a database outage that neither process dies from.
- **Isolation of side effects:** a hung or failing mail server never delays or changes a payment.
- **Safety and hygiene:** no email address in any log line or stored error, every error is `application/problem+json` with a stable code, every table constraint rejects a violating row.
- **Interface:** components render actions only from what the server offers, the polling lifecycle with fake timers, axe on the three screens.

An invariant checker also runs after every integration test that creates orders: stock equals the starting stock minus the units held by live orders, counters equal their start plus the orders paid or expired, a paid order has exactly one succeeded attempt and one notification, and so on. Each task's tests were also mutation-checked by hand: the code was deliberately broken in a scratch copy, one defect at a time, to confirm that a test fails (those scripts are not kept in the repository). No coverage percentage is targeted. The reasoning and the full scenario table are in section 13 of [docs/design.md](docs/design.md). GitHub Actions (`.github/workflows/ci.yml`) runs typecheck, lint, the tests and the web build on every push.

## From here to production

Nothing below is built; section 17 of [docs/design.md](docs/design.md) has the detail.

- **Identity and access:** authentication and authorisation, so a customer sees only their own orders; rate limiting, TLS termination and a WAF at the edge.
- **Real providers:** a payment and refund adapter behind the existing ports (a fresh provider key after a definite decline), the provider's webhook secret in a secrets manager, a reconciliation job that finds payments or refunds the system missed, a real mail provider with bounce and complaint handling.
- **Data:** managed PostgreSQL with multi-AZ, backups and point-in-time recovery, connection pooling, migrations run as a release step, and a retention and erasure policy for personal data. Read replicas for the list if it gets heavy.
- **Operations:** container images and a deployment pipeline with the API and worker scaled separately, central structured logs, metrics and alerts on queue depth, oldest job age, dead-letter count and expiry lag, and a runbook for the two re-drive commands.
- **Scale:** at much higher load, move job transport from PostgreSQL to a managed queue and the cron to a managed scheduler. The stateless API and the guarded writes already allow more instances today.
- **Product gaps:** coupon usage tracking, partial refunds, customer cancellation of unpaid orders, a refund email.

## AI usage

AI tools (Claude, through Claude Code) were used throughout, for research, design review, planning, implementation and test hardening, with the author deciding scope, checking facts against primary sources and verifying every change before accepting it. [docs/ai-log.md](docs/ai-log.md) describes the workflow and gives representative examples, including several where the AI was wrong and how it was caught. Project rules, phases, the decision log and a session log are in [AGENTS.md](AGENTS.md).

## Repository layout

```
apps/api/        Fastify API (src/server.ts), worker (src/worker.ts), migrations, seed files, tests
apps/web/        React single-page app (Vite)
packages/shared/ Zod schemas, error catalogue and money helpers used by both
docs/design.md   Design: rules, flows, API, tests, calls made, production notes
docs/ai-log.md   How AI was used
AGENTS.md        Project rules, phases and decision log
```
