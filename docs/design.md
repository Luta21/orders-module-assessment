# Orders module: design

**Status:** v1 (2026-12-08), independently reviewed (requirements coverage, implementation readiness, use cases, domain model, code-level contracts) and approved by the user on 2026-12-08. The user has confirmed the quality-bar reading (depth, not breadth) and calls C1, C2, C3, C7 and C12 (Section 16). No code exists yet; the implementation plan comes next.

**Requirements contract:** `docs/spec.md` holds the brief's non-negotiables as stable IDs (T, G, P, AR, M, X, DR, R, DL, AI, S). This design must satisfy every one; Section 15 maps each ID to a mechanism and a test. If they disagree, this design is wrong.

**Evidence docs (reference only; this document stands on its own):** `docs/analysis.md` (requirements analysis), `docs/stack-research.md` (technology research with sources). Progress and scope control live in `AGENTS.md`.

## 1. Intent

Design and build the **Orders module** of an existing e-commerce system for the Fena full-stack engineering assessment. Customers and products already exist (seeded); this module adds order creation (with coupons and VAT), simulated payments, automatic expiry of unpaid orders, an asynchronous confirmation email, full refunds, and order management screens.

Why it matters: the assessment grades how a feature goes from loosely specified business requirements to something that could run in production. The brief says requirements are "intentionally incomplete", asks for researched assumptions, a production-minded architecture (multiple instances, background work, failures, restarts), and prefers "a simple, well-thought-out solution" over "a complex solution without clear justification". The role (Product-Minded JavaScript Developer at a UK FCA-regulated Open Banking payments company) stresses idempotency, retries, webhooks, signed requests and partial failures. The quality bar set by the user is **production-ready, senior-developer grade, with no time constraint**. Read against the brief's own wording (it does not expect "a perfect or fully production-ready implementation" and prefers "a simple, well-thought-out solution"), the user confirmed on 2026-12-08 that this means **depth, not breadth**: correctness, concurrency safety, tests and clear explanations in the core; no operations tooling or extra infrastructure, with production needs described rather than built.

## 2. Goals, non-goals, anti-goals

**Goals**
1. Correct money: integer minor units, deterministic VAT and discount rounding, totals the customer reviewed equal what is charged.
2. Correct state under concurrency: no oversell, no double transitions, no lost updates, across multiple API and worker instances.
3. Background work that does not depend on any browser or request: expiry, email, refunds.
4. Failure isolation: a failing email never affects payment or order status; transient failures are retried without losing the notification.
5. A UI that is usable and consistent from phone to desktop (visual polish is explicitly not a priority).
6. Every requirement in the brief (§5, §7) traces to a mechanism and a named test (Section 15).
7. Documentation a teammate can follow: README, architecture diagram, decisions, limitations, production readiness, AI usage.

**Non-goals** (stated in the README as out of scope): authentication and access control, customer and product management, partial refunds, real payment or email providers, FX conversion, tax exemptions or reduced rates, fulfilment and shipping, invoices, multi-warehouse stock, coupon single-use enforcement, internationalisation, deployment and cloud provisioning.

**Anti-goals** (a failure even if it technically works)
- Floating-point money anywhere in the pricing path, or totals computed in the browser.
- In-process timers (`setTimeout`, `setInterval`) as the expiry mechanism.
- Sending email inside the payment request or transaction.
- Read-then-write state changes without a guard.
- A dependency, table, endpoint or screen that traces to no requirement and has no recorded reason.
- Infrastructure for its own sake: no Kubernetes, no Redis, no microservices, no message broker beyond Postgres.
- Silent failures, secrets in the repo, or behaviour the author cannot explain line by line.

## 3. Constraints

**Fixed by the brief:** Node.js + TypeScript backend; React frontend; must run locally; no deployment or cloud provisioning; no real third-party integrations; visual design not a priority but functionality, usability and consistency across devices matter; data structures may be modified or extended; assumptions must be documented briefly; reliable and maintainable beats unnecessary complexity.

**Decided by the user (2026-12-08):** pg-boss for jobs and the outbox; native Node type stripping with no build step; Docker is a prerequisite (Compose for Postgres and Mailpit, Testcontainers for tests). No seed data was supplied, only the data structures, so the seed is ours. No time or effort limit.

**Recommended in research and carried into this design** (the user was shown them and then asked for this design to be written; not an explicit sign-off): Node 26 LTS (`.nvmrc` 26; `engines` `^24.15 || >=26`, because jsdom 31 and Vitest 5 exclude Node 25), TypeScript `~6.0.3` pinned (TS 7.0 has no compiler API and typescript-eslint cannot support it), Fastify 5 + Zod 4 + `@fastify/type-provider-zod` (it lists `@fastify/swagger` and `openapi-types` as required peers; install them only if the provider needs them, and serve no documentation UI), PostgreSQL **18**, Kysely with its built-in migrator, nodemailer to Mailpit, Vite 8 SPA, React 19.3 (Compiler off), React Router 8 (declarative; package `react-router`), TanStack Query 5, plain CSS, Vitest 5, Testcontainers, Playwright (smoke), ESLint + typescript-eslint + Prettier, npm workspaces, concurrently, GitHub Actions, Mermaid.

### Technology choices and reasons

| Choice | Why (one line) |
|---|---|
| Node 26 LTS, native type stripping, TypeScript `~6.0.3` | No build step to maintain; TypeScript 7.0 has no compiler API yet, so typescript-eslint cannot support it |
| Fastify 5, Zod 4, `@fastify/type-provider-zod`, pino | Schema-first validation at every boundary with one official provider; structured logging built in |
| PostgreSQL 18 | Row locks, `SKIP LOCKED`, partial unique indexes and CHECK constraints are what the concurrency guarantees rest on |
| Kysely | Typed SQL that does not hide the guarded `UPDATE ... RETURNING` statements; official pg-boss adapter |
| pg-boss | Queue, retry, dead-letter and cron inside the same database, with transactional enqueue (Section 4) |
| nodemailer, Mailpit | Real SMTP locally with an inbox to look at and a way to make sends fail |
| Vite, React 19 (fixed by the brief), React Router 8, TanStack Query | Light SPA toolchain; three screens; server-state polling and caching without hand-written effects |
| Plain CSS | Visual design is not a priority; no framework to learn or defend |
| Vitest 5, Testcontainers, Playwright | Concurrency is proven against a real PostgreSQL; three end-to-end smoke paths |
| ESLint with typescript-eslint, Prettier | Floating-promise and misused-promise rules catch real bugs in worker code |
| npm workspaces (`api`, `web`, `shared`) | One repository, shared Zod schemas and error codes, no publishing step |
| Docker Compose, GitHub Actions, Mermaid | One-command local services; CI on every push; diagrams that render on GitHub |

## 4. Approaches considered

| Decision | Chosen | Alternatives and why not |
|---|---|---|
| Async work and atomic enqueue | **Postgres + pg-boss + Kysely.** The job row is written in the same transaction as the state change (`boss.send(q, data, { db: fromKysely(trx) })`), so a job exists if and only if the change commits. Retry, backoff, dead-letter, cron and crash recovery are library behaviour. | *Hand-rolled outbox table and poller:* every line ours, but we own lease recovery, backoff, dead-letter and cron correctness (about 120 to 200 lines, estimate); close to a tie, user chose pg-boss. *Redis + BullMQ:* enqueue cannot join the Postgres transaction, so a crash between commit and enqueue loses the job; extra infrastructure. |
| Process model | **Modular monolith, two entrypoints**: `api` (HTTP, stateless, N instances) and `worker` (jobs and cron, N instances). Same codebase and database. | *One process doing both:* contradicts §5 ("different workloads and responsibilities", "independently of incoming API requests"). *Microservices:* unjustified complexity at this size. |
| Payment simulation | **Isolated simulator module that behaves like an Open Banking provider**: the UI asks the simulator to approve or decline; the simulator enqueues a webhook delivery; a worker POSTs a **signed** event to `/webhooks/payments`; the webhook endpoint verifies the signature, de-duplicates by event id, and applies the result. | *Direct call from the "pay" button into the payment service:* simpler, but bypasses signature verification, event de-duplication, asynchronous arrival and retry, which are exactly what the real integration has and what the role stresses (webhooks, signed requests, idempotency). The simulator is one directory behind one flag and is deleted in production. This is the part most likely to look like gold-plating; it is kept because it traces to those role signals (Section 15, row J2). **Confirmed by the user (2026-12-08): keep the signed-webhook loop.** |
| Expiry | **`expires_at` column + one guarded UPDATE**, triggered by a delayed per-order job (precision) and a once-a-minute sweeper (correctness backstop). | *Timers in the API process:* lost on restart, duplicated across instances. *Only the sweeper:* up to a minute late. *Only the delayed job:* a lost job means a stuck order. |
| Consistency across steps | **One ACID transaction per step, a guarded state machine, and the outbox for outbound effects.** The order row is the process state (Section 5, "Consistency model"). | *Saga framework or orchestrator (saga log, step engine, durable-workflow engine):* it replaces one ACID transaction when a business operation spans separately owned databases. Here there is one database, so a saga would trade automatic rollback and isolation for hand-written compensations, and add a component that maps to no requirement (brief §5: "a simple, well-thought-out solution is preferable"). The saga vocabulary is kept to explain the design and to harden the three external boundaries. |
| Local run | **Docker Compose** (Postgres 18, Mailpit) + processes on the host. | *Embedded Postgres / PGlite / SQLite:* cannot demonstrate row locks and `SKIP LOCKED` across processes. |

## 5. Architecture

```mermaid
flowchart LR
  B["Browser: React SPA"] -->|"HTTP /api"| A["API process (Fastify), N instances"]
  A -->|"one transaction: business rows + job rows"| P[("PostgreSQL 18: app schema + pgboss schema")]
  W["Worker process, N instances: pg-boss consumers + cron"] -->|"claim jobs (SKIP LOCKED)"| P
  W -->|"SMTP"| M["Mailpit (local) / SES (prod)"]
  W -->|"signed webhook"| A
  S["Simulator module (stand-in for payment provider)"] -.->|"enqueue webhook delivery"| P
  A --- S
```

**Repo layout (npm workspaces):**
```
apps/api/        src/{config,db,http,modules/{catalog,customers,orders,payments,refunds,notifications},jobs,simulator}, server.ts, worker.ts, migrate.ts
apps/web/        Vite React SPA
packages/shared/ Zod schemas for API DTOs, status enums, money helpers (erasable-only TS)
docs/  AGENTS.md  docker-compose.yml  .github/workflows/ci.yml
```
- **Functional core / imperative shell.** Pricing and the state-transition table are pure functions with no I/O. Services open a transaction, call the core, then perform guarded writes.
- **Module boundary.** Customers and products belong to "another developer". The Orders module reads them and writes only two things back: `products.in_stock` (reserve, release, restock) and `customers.completed_orders_count` / `abandoned_orders_count`, through two narrow adapter modules (`catalog`, `customers`). In a real system these become calls or events to the owning module.
- **TypeScript convention (native type stripping).** All relative imports in `api`, `shared` and `web` use `.ts` extensions; `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `noEmit`. No enums, decorators or parameter properties (use string-literal unions and `as const` objects). `shared` is consumed as source through the workspace symlink (`exports` points at `src/index.ts`); a copied package would fail under `node_modules` stripping rules, so it must stay symlinked. CI runs `tsc --noEmit` and a start-up smoke (`node apps/api/src/server.ts` boots, `/health/ready` is 200), because Vitest compiles TS itself and would accept syntax Node rejects. Every workspace package declares `"type": "module"`, and `tsconfig` sets `"types": ["node"]` (TypeScript 6 defaults `types` to empty).

### Consistency model: why there is no saga framework

A saga stands in for a single ACID transaction when one business operation spans separately owned databases: each step commits on its own, and compensating transactions undo earlier steps on failure (Azure Architecture Center, "Saga design pattern"; microservices.io, "Pattern: Saga"). Both sources note what it costs: no automatic rollback and no isolation, so every compensation and every concurrency countermeasure is hand-written. Every local write here (order, lines, stock, counters, notification row, job row) lives in one PostgreSQL database, so one transaction gives rollback and isolation for free. We therefore use no orchestrator, saga log or framework. The saga ideas still apply at the three external boundaries (payment provider, refund provider, mail), and the design uses them on purpose:

- **Process state.** The order row is the state of the process. `pending` acts as a semantic lock (a countermeasure the sources name), and guarded UPDATEs stop two concurrent steps from clashing.
- **Compensable step.** Reserving stock at creation. Its compensation is expiry: release the stock and count the order as abandoned.
- **Pivot.** Payment success. After it nothing is rolled back; only forward steps remain.
- **Retryable steps after the pivot.** The confirmation email, and the refund (the compensation of the payment itself). Both are idempotent and are retried until they finish or are flagged.
- **Port rule.** Every outbound call through `PaymentProvider`, `RefundProvider` and `EmailSender` is made **outside any database transaction** and carries a key derived from our own row id (attempt id, refund id, notification id), so a duplicate call has no extra effect. The transaction records the intent before the call (outbox) and the outcome after it.
- **Compensation for money that cannot be applied.** A payment that arrives after expiry, or that otherwise cannot be applied, is refunded automatically through the refund worker (`unapplied_payment`, call C7); if that refund cannot complete, it is flagged for manual reconciliation (`refund_unresolved`).

The three ports, as types only (erasable TypeScript). Each outbound call has a timeout shorter than its job's expiry (Section 10), and a timeout or an unknown outcome is thrown, never returned as a result:
```ts
interface PaymentProvider { createPayment(i: { idempotencyKey: string; amountMinor: number; currency: Currency }): Promise<{ providerReference: string }> }  // throws ProviderUnavailable
type RefundOutcome = { kind: 'succeeded'; providerRefundRef: string } | { kind: 'declined'; reason: string }                // definite answers only; "already refunded" for a reused key is `succeeded`
interface RefundProvider { refund(i: { idempotencyKey: string; providerReference: string; amountMinor: number; currency: Currency }): Promise<RefundOutcome> }  // timeout or unknown: throws ProviderUnavailable, retried with the same key
interface EmailSender { send(m: { messageId: string; to: string; subject: string; text: string; html: string }): Promise<void> }  // throws EmailSendError { class: 'transient' | 'permanent'; smtpCode?: number }
```

## 6. Data model (PostgreSQL 18)

Seeded tables mirror the brief's structures, normalised (allowed by §3 "modify or extend"). New tables belong to the Orders module. Constraints encode invariants so a bug in code cannot corrupt state.

| Table | Columns (key points) | Invariants / indexes |
|---|---|---|
| `customers` | `id text pk, name, email, delivery_country, order_currency, completed_orders_count, abandoned_orders_count` | `delivery_country in ('GB','IE')`, `order_currency in ('GBP','EUR')`, counters `>= 0`, **unique index on `lower(email)`** |
| `discount_coupons` | `id, customer_id fk, code, expired bool, discount_bps integer, category null` | `category in ('furniture','electronics')` or null; unique `(customer_id, upper(code))`; `discount_bps between 1 and 9999` |
| `products` | `id text pk, name, short_description, in_stock int, allow_selling_when_out_of_stock bool, category null, price_gbp_minor int null, price_eur_minor int null` | prices `> 0` and `<= 500000` when present; **`CHECK (in_stock >= 0 OR allow_selling_when_out_of_stock)`** (negative stock means units on backorder) |
| `orders` | `id uuid pk, order_number integer generated always as identity (starts 100001), customer_id fk, customer_email, delivery_country, currency, order_status, payment_status, subtotal_net_minor, discount_minor, net_total_minor, vat_rate_bps, vat_minor, total_minor, coupon_code, coupon_discount_bps, coupon_category, created_at, expires_at, paid_at, expired_at, refunded_at` | allowed `(payment_status, order_status)` pairs enforced by CHECK: `(pending,pending) (paid,confirmed) (expired,cancelled) (refund_pending,confirmed) (refunded,refunded)`; `net_total = subtotal - discount`; `total = net_total + vat`; **`total_minor > 0`**; `delivery_country in ('GB','IE')` and `currency in ('GBP','EUR')`; `customer_id` references `customers` ON DELETE RESTRICT; partial index `(expires_at) WHERE payment_status='pending'` (sweeper); **`UNIQUE (order_number)`** (the keyset key) and index `(customer_id, order_number desc)` ("my orders") |
| `order_lines` | `id, order_id fk, product_id, product_name, category, quantity, unit_net_minor, line_net_minor, line_discount_minor` | `quantity between 1 and 99`; unique `(order_id, product_id)`; `product_id` references `products` ON DELETE RESTRICT (a refund must be able to restock); **price, name and category are snapshots** |
| `payment_attempts` | `id uuid, order_id fk, provider, provider_reference unique, status, amount_minor, currency, failure_reason, created_at, completed_at` | `status in ('initiated','succeeded','failed','succeeded_unapplied','cancelled')` (`cancelled` = closed by expiry; `succeeded_unapplied` = the provider reported money received that was not applied to the order); `amount_minor > 0`; **partial unique `(order_id) WHERE status='initiated'`** (one open attempt per order); **partial unique `(order_id) WHERE status='succeeded'`** (an order is paid once); index `(order_id)` |
| `refunds` | `id uuid, order_id fk, kind, attempt_id not null, amount_minor, currency, status, provider_reference, failure_reason, unresolved_at null, created_at, completed_at` | `status in ('requested','succeeded','failed')`; `kind in ('order','unapplied_payment')`; `attempt_id` is the payment being reversed, for both kinds (an order refund names the order's one `succeeded` attempt); `amount_minor > 0`; **partial unique `(order_id) WHERE kind='order' AND status in ('requested','succeeded')`**; **unique `(attempt_id) WHERE kind='unapplied_payment'`**; `unresolved_at` is a flag (retries exhausted, or an unapplied-payment refund declined), not a status, so a late definite answer from the provider can still apply and clears it; `CHECK (unresolved_at IS NULL OR status = 'requested' OR (kind = 'unapplied_payment' AND status = 'failed'))`; index `(order_id)` |
| `email_notifications` | `id uuid, order_id fk, kind, to_email, status, attempts, last_error, message_id, sent_at, created_at` | `status in ('queued','sent','dead')`; **unique `(order_id, kind)`** (dedupe key); `last_error` holds `{class, smtpCode, text}` with `text` cut to 200 characters and any address replaced by `[recipient]` |
| `order_events` | `id bigint, order_id fk, type, actor, data jsonb, created_at` | append-only audit trail: one row for every guarded write that returned a row, in the same transaction. `type` is a closed list in `shared` with a UI label each: `order_created`, `payment_attempt_started`, `payment_failed`, `payment_succeeded`, `payment_not_applied`, `payment_event_ignored`, `order_expired`, `refund_requested`, `refund_succeeded`, `refund_declined`, `refund_unresolved`, `refund_redriven`, `email_sent`, `email_dead`, `email_redriven`; `actor` is `customer`, `provider` or `system`; `data` holds ids and amounts, never an email address; index `(order_id, id)` |
| `idempotency_keys` | `scope, key, request_hash, order_id uuid null, created_at` | `PRIMARY KEY (scope, key)`; `order_id` is set in the creating transaction, so a committed row always has it; replays re-read the order through it (no stored response body) |
| `webhook_events` | `provider, event_id, received_at` | `PRIMARY KEY (provider, event_id)` |
| `simulator_decisions` | `provider_reference pk, decision, event_id, decided_at` | simulator namespace only, deleted with the simulator in production; one decision per reference; `event_id` is the id every delivery of that decision carries |

pg-boss installs and owns its own `pgboss` schema (Section 10). IDs for orders, attempts, refunds and notifications are UUIDs (`gen_random_uuid()`); lists use keyset pagination on `order_number`. Money columns are `integer`, kept safe by caps: unit price at most 500000 minor units, quantity 1 to 99, 20 lines, so the largest possible total with 23% VAT is about 1.22 billion (int4 holds 2.1 billion) and every intermediate product stays far below 2^53 (call C22).

**Lock ordering** (to avoid deadlocks): every transaction touches rows in the order `orders` (locked `FOR UPDATE` in a statement of its own) → `payment_attempts` / `refunds` → `products` (one statement per line, in ascending id compared by UTF-16 code unit, never by the database collation or a locale, so every caller agrees on one order: a multi-row UPDATE does not lock in id order, so reserve, release and restock all go line by line) → `customers`. The webhook, refund-result, dead-letter and email handlers follow it too, so they cannot deadlock with expiry. The rule is: any transaction that writes an order's attempts, refunds, notifications or events locks the order row first. Two inserts happen before the order lock and are safe because no holder of an order lock ever waits on them: the webhook dedupe row and the idempotency row. If a deadlock does occur, Postgres aborts one transaction (SQLSTATE 40P01): the API answers 503 and a job is retried.

## 7. Domain rules

**Customer and currency.** Email is trimmed and lower-cased before lookup. Currency and delivery country come from the customer record and cannot be overridden by the request. An IE customer paying in GBP, or a GB customer paying in EUR, is valid; VAT follows country, currency follows customer.

**Purchasable product.** A product can be bought by a customer only if it has a price in that customer's currency. Browsing hides others; the server rejects them (`product_not_purchasable`). Lines are normalised in a fixed order: Zod checks each line (quantity an integer 1 to 99) and the raw array (1 to 50 lines); duplicates by `productId` are merged by summing; then a merged quantity above 99 or more than 20 distinct lines is 400 `validation_error` naming the line; an unknown product id is 422 `product_not_purchasable` (reason `unknown_product`). A blank `couponCode` means no coupon; `couponCode` is at most 64 characters and `email` at most 254. For a request that is wrong in several ways the precedence is: 400 `validation_error`, 422 `customer_email_unknown`, 422 `product_not_purchasable`, 422 `coupon_invalid`, 409 `price_changed`, 409 `insufficient_stock`.

**Coupons.**
- Entered by the customer as a code (trimmed, case-insensitive); only codes in *that customer's* coupons are usable. One coupon per order. Coupons carry no usage state in the source data, so they are reusable until `expired` (limitation, Section 16 C3).
- Rejected with `coupon_invalid` and one reason from a closed list: `unknown` (no such code, or not that customer's; one reason for both, so the response does not reveal which codes exist), `expired`, `no_eligible_lines` (a category coupon matches no line), `no_effect` (the discounts round to zero on every line, for example 0.01% on one minor unit) or `zero_total` (the order total would be zero: a 100% coupon cannot be stored, and rounding can still free very cheap lines, for example 50% on a one-minor-unit line). A coupon is applied only if it changes the price and leaves a total above zero (call C23); without a coupon the net total is at least 1, because a unit price is at least 1.
- `category = null` applies to every line. `category = 'furniture' | 'electronics'` applies only to lines whose (snapshotted) product category equals it. A product with `category = null` never matches a category coupon.
- `discountPercentage` is converted to integer basis points by the seed loader; more than 2 decimals is rejected at load time, so the database stores `discount_bps` only (a `numeric(5,2)` column would silently round such data). A percentage outside `(0, 100)` cannot be stored (CHECK) and aborts the load, naming the coupon code; the pure core still refuses it.

**Money (all integers, minor units).**
```
line_net       = unit_net * qty
line_discount  = floor((line_net * discount_bps + 5000) / 10000)    // half-up, eligible lines only
net_total      = sum(line_net) - sum(line_discount)                  // discount is applied BEFORE VAT
vat            = floor((net_total * vat_bps + 5000) / 10000)         // once per order, half-up
total          = net_total + vat
```
VAT rates come from a typed config map `{ GB: 2000, IE: 2300 }` (standard rates; verified against gov.uk and revenue.ie, December 2026), snapshotted on the order. Adding a country is one entry and one migration (the country CHECK). Per-order VAT rounding and discount-before-VAT are call C6 (Section 16), checked against HMRC and Irish guidance on 2026-12-09; the one part no source settles is the Irish rounding rule.

**Stock.** Reserved at order creation, released on expiry, restocked on a completed full refund. Reserve, release and restock are each one statement per line, in ascending product id (Section 6). Reserve is one guarded statement per line:
`UPDATE products SET in_stock = in_stock - $q WHERE id = $id AND (in_stock >= $q OR allow_selling_when_out_of_stock) RETURNING in_stock` (zero rows means insufficient stock; the whole transaction rolls back, including earlier lines). The `CHECK` constraint is the backstop. Release and restock are `UPDATE products SET in_stock = in_stock + $q WHERE id = $id`. The owning module must adjust `in_stock` by deltas, never overwrite it, or a later release would create phantom stock (Section 20).

**Time.** All time decisions use the database clock, never application clocks, so instances cannot disagree. `expires_at = now() + ORDER_EXPIRY_SECONDS` (default 600). A decision that applies a payment or starts an attempt first locks the order row in a statement of its own, then reads `clock_timestamp()` in a later statement and uses that one instant `t` for the decision and its guards, carried as the database's own timestamp (never converted through a JavaScript `Date`, which drops microseconds): `now()` is the transaction start, which can precede the moment a lock wait ended, so it is never used for a deadline (it is fine for display values such as `availableActions`). Expiry compares `expires_at <= clock_timestamp()` inside its guarded UPDATE. The API returns `expiresAt` and `serverNow` so the UI can show a countdown without trusting the browser clock. The one comparison against an application clock is the webhook signature's replay window (Section 8).

### Statuses and transitions

`payment_status`: `pending | paid | expired | refund_pending | refunded`. `order_status`: `pending | confirmed | cancelled | refunded`. They change together in one UPDATE (the CHECK enforces the pairs).

```mermaid
stateDiagram-v2
  [*] --> pending: order created
  pending --> paid: payment succeeded before expires_at
  pending --> expired: expires_at passed (job or sweeper)
  paid --> refund_pending: refund requested
  refund_pending --> refunded: refund succeeded
  refund_pending --> paid: refund declined (definite)
  expired --> [*]
  refunded --> [*]
```

| Event | Guard (in the UPDATE's WHERE) | Result (`payment_status` / `order_status`) | Side effects, same transaction |
|---|---|---|---|
| Order created | valid request, stock reservable | `pending` / `pending` | reserve stock; insert order, lines; enqueue `order.expire` (delayed); event `order_created`; store idempotent response |
| Attempt started | order locked (`FOR UPDATE`); at the instant `t` read after the lock, `payment_status='pending' AND expires_at > t`; an open attempt is returned instead of a new one | unchanged | insert attempt `initiated` (the partial unique index is the backstop); event `payment_attempt_started` |
| Payment failed (webhook) | order locked; the attempt is `initiated` | unchanged (still payable until expiry) | attempt `failed`; event `payment_failed`. A decline for an attempt in any other status changes nothing; event `payment_event_ignored` (reason `decline_on_settled_attempt`) |
| **Payment succeeded (webhook), applied** | order locked; the attempt is `initiated` and the event's amount and currency equal the attempt's; the order is `payment_status='pending' AND expires_at > t` | `paid` / `confirmed` | attempt `succeeded`; `paid_at` and the attempt's `completed_at`, both set to `t` (the instant the deadline was judged at, so a payment is never dated after the deadline it was judged against); `completed_orders_count + 1`; insert `email_notifications(queued)`; enqueue `email.order-confirmation`; event `payment_succeeded` |
| Payment succeeded, **not applied** | order locked; at least one applied condition fails. The reason is the first that holds, in this order: `amount_mismatch`, `expired` (the order is `expired`, or still `pending` with `expires_at <= t`), `duplicate` (the order is already `paid`, `refund_pending` or `refunded`), `attempt_failed` (the attempt is `failed`); the order's state is judged before the attempt's, so each reason can be reached by a signed test event | unchanged | attempt (`initiated`, `cancelled` or `failed`) becomes `succeeded_unapplied`; insert refund (`kind='unapplied_payment'`, `attempt_id`, **the event's amount and currency**); enqueue `refund.process`; event `payment_not_applied` with the reason. **Never applied to the order; refunded automatically.** |
| Payment event ignored | the attempt is already `succeeded` or `succeeded_unapplied` (a replay of the same payment under a new event id; call C24) | unchanged | nothing written except event `payment_event_ignored` (reason `replay`) and a WARN log |
| Expire | `payment_status='pending' AND expires_at <= clock_timestamp()` | `expired` / `cancelled` | `expired_at`; open attempts `initiated` become `cancelled`; release stock (line by line, ascending product id); `abandoned_orders_count + 1`; event `order_expired` (actor `system`; its data is empty, or holds `cancelledAttemptId` when an open attempt was cancelled) |
| Refund requested | order locked; `payment_status='paid'` | `refund_pending` / `confirmed` | insert refund `requested` (`attempt_id` = the order's `succeeded` attempt; the partial unique index blocks a second); enqueue `refund.process`; event `refund_requested` |
| Refund succeeded (worker) | lock the order; claim the refund (`status='requested'`, whether or not `unresolved_at` is set: a late definite answer still applies); then `payment_status='refund_pending'` | `refunded` / `refunded` | refund `succeeded`, `unresolved_at` cleared; `refunded_at`; restock lines (line by line, ascending product id); event `refund_succeeded` |
| Refund declined (worker, definite decline) | lock the order; claim the refund (`status='requested'`); then `payment_status='refund_pending'` | back to `paid` / `confirmed` | refund `failed` with reason, `unresolved_at` cleared; event `refund_declined` (customer may request again). A declined `unapplied_payment` refund touches no order state: refund `failed`, `unresolved_at` set, event `refund_unresolved` (reason `declined`) |
| Refund unresolved (retries exhausted; dead-letter handler, which receives the refund id) | lock the order; then `refunds.id = $id AND status='requested' AND unresolved_at IS NULL` | unchanged (an order refund leaves `refund_pending` / `confirmed`; an `unapplied_payment` refund touches no order state) | `unresolved_at = now()`; event `refund_unresolved` (reason `retries_exhausted`; `declined` for an unapplied-payment refund) naming the refund, at most once (the guard includes `unresolved_at IS NULL`), shown on the order and flagged for manual reconciliation. The refund stays `requested`, so a late definite answer still applies. **Never reverted to `paid`**: the provider may already have moved money. Recovery: `npm run refund:redrive` (Section 8) |

Every write is a guarded `UPDATE ... WHERE <guard> RETURNING`, and **side effects run only if a row is returned.** Where an outcome involves several rows, the transaction locks the order first and decides from rows it holds locked; each write is still a guarded UPDATE, and a write that the decision says must succeed but returns no row is a bug that aborts the transaction. That is what makes double delivery, two workers, and the pay-versus-expire race safe, and it makes each counter change happen at most once.

**Own row first, decided under the order lock.** An outcome that arrives asynchronously (a webhook, a refund result) locks the order, then works on its own row (the attempt or the refund) before the order transition, and decides from rows it holds locked. A stale retry therefore cannot touch the state of a newer attempt or refund. For a refund of kind `unapplied_payment`, success or a decline touches no order state, restocks nothing and changes no counter; a decline writes `refund_unresolved`.

**Payment outcome procedure** (one webhook transaction; the decision is the pure function `decidePaymentEvent(order, attempt, event, t)`, table-driven in U5): (1) insert the dedupe row in `webhook_events`; a duplicate event id answers 200 and stops. (2) Find the attempt by `provider_reference`; unknown: roll back and answer 404. (3) Lock the order in a statement of its own, then read `t = clock_timestamp()` in a later one. (4) Reload the attempt (attempt rows are written only under their order's lock). (5) Decide with the table above and perform exactly the writes of the chosen row.

**Available actions** are computed on the server from this table plus the database time of the read (a display value; the guarded writes decide independently) and returned on every order DTO: `pay` when `payment_status='pending' AND expires_at > now()`; `refund` when `payment_status='paid'`. The UI renders only what the server offers.

## 8. Flows

**Create order (`POST /orders`, one transaction, READ COMMITTED).**
1. Validate body (Zod). Require `Idempotency-Key`. Normalise email; load customer (`customer_email_unknown`, 422). The body carries `email`, `lines`, an optional `couponCode` and an optional `expectedTotalMinor`; the idempotency scope `order.create:{customerId}` is derived on the server after the lookup.
2. Idempotency: `INSERT INTO idempotency_keys(scope, key, request_hash) ON CONFLICT DO NOTHING`. The hash is the SHA-256 of the normalised intent: customer id, merged lines sorted by product id, trimmed upper-cased coupon code (`expectedTotalMinor` is a guard, not intent, so it is left out). If the key already exists: a different hash gives 422 `idempotency_key_reuse`; otherwise the replay answers with the original status code and the **current** order representation, read through the key's `order_id` (so `serverNow` and `availableActions` are fresh). A concurrent duplicate blocks on the unique index until the first transaction finishes, so it never sees an in-flight row and a 409 for that case cannot occur. Only successful creations keep their idempotency row: if the first attempt fails and rolls back (for example `insufficient_stock`), the key rolls back with it and a retry with the same key runs again (refund requests behave the same way).
3. Load products and coupons; validate purchasability and the coupon; compute pricing with the pure core. If the request carries `expectedTotalMinor` (sent by the UI from its last quote) and it differs from the computed total, return 409 `price_changed` with the fresh quote. What the customer reviewed is what they pay.
4. Reserve stock for lines sorted by product id (guarded UPDATE each). A shortage answers 409 `insufficient_stock` naming the first short product (`productId`, `requested`, `available`).
5. Insert order (with `expires_at` from the DB clock), lines, event `order_created` (actor `customer`; its data holds only `customerId`, `totalMinor` and `currency`); enqueue the delayed `order.expire` job (`startAfter` = the order's `expires_at`) in the same transaction; set the idempotency row's `order_id`; commit. Respond 201 with the order DTO.

**Payment.**
1. `POST /orders/:id/payment-attempts` (no client key needed: the partial unique index makes it naturally idempotent). If the order is not payable (`payment_status` other than `pending`, or `expires_at` passed) it answers 409 `payment_not_allowed`; if it is payable and already has an open attempt, it returns that attempt (200). Otherwise it generates an attempt id, calls the `PaymentProvider` port **outside any transaction** with that id as the provider's idempotency key, then, in one short transaction, locks the order (`FOR UPDATE`), reads `t`, re-checks that the order is still payable, and either returns an open attempt that appeared meanwhile (the provider session this call created is never approved, so it is inert) or inserts the attempt with the returned provider reference and answers 201. Expiry cannot slip in between the check and the insert, because both hold the order lock.
2. The UI shows a clearly labelled "Simulated bank" panel with Approve and Decline. These call `POST /simulator/payments/:ref/decision`, which refuses a reference whose attempt is not `initiated` (409 `attempt_closed`), records one decision per reference in `simulator_decisions` together with a fresh `event_id` (the same decision again answers 202 and queues nothing; the other decision is 409 `decision_already_made`), and enqueues `provider.webhook-delivery` in the same transaction with the whole event as its job data (event id, type, reference, amount, currency, time of the decision), so every retry sends the identical body; an unknown reference is 404 `unknown_payment_reference`. The simulator does not look at `expires_at`: an approval clicked after the deadline but before the sweeper is accepted and then refunded as a late payment (call C7).
3. The worker POSTs the event to `WEBHOOK_TARGET_URL`, the full URL of the webhook route (default `http://127.0.0.1:<API_PORT>/api/webhooks/payments`). Body: `{ "id": "evt_<uuid>", "type": "payment.succeeded" | "payment.failed", "createdAt": ISO-8601, "data": { "providerReference", "amountMinor", "currency", "failureReason"? } }`. Header `Payment-Signature: t=<unix>,v1=<hmac>`: HMAC-SHA256 over `"<t>.<rawBody>"`, constant-time compare, replay window `WEBHOOK_TOLERANCE_SECONDS` (300; it compares the worker's clock with the API's, so it assumes synchronised hosts). The route belongs to one provider (`simulator`), so the dedupe key is (`simulator`, event id). Delivery is at-least-once; every attempt is signed afresh with the current timestamp, and every retry carries the same event id (it was stored with the decision). The delivery job classifies the answer: 2xx completes; 400, 401, 404 and any other 4xx except 429 are permanent (the job ends without retrying and logs at error level with the event id; how a handler ends a job without a retry is verified in Section 18); 5xx, 429, network errors and timeouts are retried. The budget is sized to survive a one-minute API restart (Section 10; pg-boss's default of two retries is not enough).
4. The webhook handler verifies the signature on the raw body, then in **one transaction**: inserts `webhook_events` (a duplicate event id means 200 and stop), and runs the payment outcome procedure of Section 7 (look up the attempt by `provider_reference`, unknown: roll back and answer 404; lock the order; decide from locked rows; guarded writes). A valid signature with an unknown event `type` answers 200 and logs a warning; an invalid body answers 400 `validation_error`. Every handled event answers 200 with `{ "result": "applied" | "failed_attempt" | "not_applied" | "ignored" | "duplicate" | "unknown_event_type" }`. A missing, malformed, mismatched or stale signature answers 401 `invalid_signature` and the body never says which of these it was (the reason is logged), and the check runs before the body is read, so an unsigned request learns nothing about the body, the secret or the clock. Any non-2xx answer rolls the transaction back, so a dedupe row never outlives an event that was not handled, and a crash does the same. Outcomes that need no further delivery (a duplicate event, an ignored replay, an unapplied payment already queued for refund) answer 200 so delivery stops retrying.
5. The UI polls the order every 2 seconds while an attempt is `initiated`, the payment status is `refund_pending`, or a confirmation email is `queued` (capped at about two minutes, then a manual refresh button), and every 15 seconds while the order is `pending` with no open attempt. At `expiresAt` (shifted by the `serverNow` offset) it refetches at once, then every 2 seconds until the server reports a status other than `pending`, giving up after 90 seconds with "still processing, refresh". It offers `pay` only while the latest response offers it and the countdown has not reached zero. `paid` with the email `sent` or `dead` is settled.

**Expiry.** `order.expire` (delayed, per order) and `orders.sweep-expired` (cron, every minute) both call one function, `expireOrder(id)`, a single short transaction of guarded writes (Section 7); on an order that is not yet due it does nothing. The sweeper reads overdue order ids in batches of 100 (a plain read that holds no locks, in `(expires_at, id)` order, each batch starting after the last row of the previous one, so an order that keeps failing cannot hold a run in a loop) and calls `expireOrder` for each in its own transaction, logging and isolating a failure so one bad order cannot block the rest; it repeats until a batch returns fewer than 100 ids or 50 seconds have passed (measured with a monotonic clock: a run-time limit, not a business time decision), and then throws if any order failed. A delayed job whose data names no valid order id is completed with an error log that holds the job id only: repeating it cannot help. Normal latency is seconds; worst case about a minute plus polling. A paid order is untouched; running it twice, or on two workers, changes nothing the second time.

**Confirmation email.**
1. The payment transaction inserts `email_notifications(order_id, 'order_confirmation', 'queued')` and enqueues `email.order-confirmation` (deduplication rests on the unique `(order_id, kind)` row, not on a queue key). This is the transactional outbox: the job exists if and only if the payment committed, and the payment never waits for SMTP.
2. The worker handler loads the order snapshot, renders subject, plain text and HTML, and sends through the `EmailSender` port with a deterministic `Message-ID` (`<order-confirmation-{orderId}@orders.local>`). The email is rendered from that snapshot and sent whatever happens to the order later (even if it was refunded in the meantime); the handler never reads `payment_status`. Product names are HTML-escaped and a plain-text alternative is always sent. If the notification is no longer `queued`, the handler completes without sending.
3. Every status change is a guarded UPDATE, in a short transaction that locks the order first and requires `status='queued'`: success marks `sent` (`sent_at`, `message_id`, event `email_sent`); a permanent failure (SMTP 5xx) marks `dead` and completes the job; exhausted retries land in the dead-letter queue, where a dead-letter handler marks the notification `dead` (event `email_dead`). A row that is no longer `queued` is left alone, so a late dead-letter delivery cannot overwrite a `sent` row. A transient failure (connection error, SMTP 4xx) records `attempts` and `last_error` and rethrows, so pg-boss retries with exponential backoff. `last_error` holds only the error class, the SMTP code and at most 200 characters of the reply with any address replaced by `[recipient]`; the order page shows the class, the SMTP code (when the server sent one) and the attempt count, never the reply text, which stays in the column (and in no log line), and nodemailer's own logging is off. Retry budget (call C19): exponential backoff from 30 seconds capped at 1 hour, 23 retries (24 attempts), so a mail outage of at least 17 hours is survived (the library jitters each delay, so the budget is 17.1 to 18.1 hours). A `dead` notification is re-driven with `npm run email:redrive -- <notificationId>`: one transaction, guarded on `status='dead'`, resets it to `queued` with `attempts=0`, writes `email_redriven` and enqueues a fresh job (no dependence on a pg-boss re-drive API); it sends once, with the same Message-ID.
4. Delivery is **at-least-once**: a crash between a successful SMTP send and the `sent` update could send twice; the deterministic Message-ID makes duplicates detectable, and exactly-once over SMTP is not achievable. The notification status is shown on the order page.
5. Implementations: `SmtpEmailSender` (nodemailer to Mailpit; Mailpit's chaos mode can fail sends on demand) and `FakeEmailSender` (tests; "fail the next N sends" or fail with a given error class).

**Refund (`POST /orders/:id/refund`, `Idempotency-Key` required).** One transaction applies the guarded `paid → refund_pending` update, inserts the refund (full `total_minor`, naming the order's `succeeded` attempt), and enqueues `refund.process`; a second request while one is active returns 409 `refund_not_allowed` (or replays when the same key is reused). The worker handler first loads the refund row and completes without calling the provider unless its status is `requested`; then it runs three steps: (1) call the `RefundProvider` port **outside any transaction**, with the refund id as the provider's idempotency key (the simulator is configurable `success | decline | timeout`, where `timeout` means the call does not answer before its timeout; the mode is read on every call, so it can change without a restart); (2) apply the outcome in one transaction that locks the order, claims the refund row (`status='requested'`) and then runs the order transition, so a stale retry changes nothing; (3) complete the job. Step 2 is a guarded UPDATE, so a retry after a crash between steps 1 and 2 repeats the call with the same key and applies the result once; completing the job after the commit is safe under at-least-once delivery. A definite decline returns the order to `paid` with the failure recorded. A transient failure or timeout is retried with the **same** key. When retries are exhausted the order stays `refund_pending`: the job lands in the dead-letter queue, a dead-letter handler (it receives the refund id) locks the order, sets `unresolved_at` on the refund if it is still `requested` and writes one `refund_unresolved` event naming it, and the order page shows it (for an `unapplied_payment` refund the order itself is untouched), because the provider may already have moved money and reverting to `paid` could invite a second refund (call C18). Recovery is `npm run refund:redrive -- <refundId>`: one transaction locks the order and, for a refund flagged unresolved (`requested` with `unresolved_at`, or a declined `unapplied_payment` refund, which becomes `requested` again), clears the flag, `failure_reason` and `completed_at`, writes `refund_redriven` and enqueues `refund.process` for the same refund id, so the provider key is unchanged and the guarded apply makes the retry safe. Payments that could not be applied (late or duplicate) are refunded through this same worker with `kind='unapplied_payment'`; those touch no order state. No refund email is sent (not requested; the outbox supports adding one).

## 9. API

JSON over HTTP. Every route is served under `/api` (the Vite dev server proxies `/api`; a load balancer routes it in production), so the browser needs no CORS and no API URL setting. Success codes: 201 for a new order or attempt, 200 for an existing attempt and for every handled webhook outcome, 202 for a refund request and a simulator decision (a replay returns the original code). Money is always `{ ...Minor: integer, currency }`, never a float. Timestamps are ISO-8601 UTC. Errors use `application/problem+json` with a stable machine-readable `code`: 400 malformed request or missing `Idempotency-Key`; 422 business validation; 409 state conflict; 404 not found; 401 bad webhook signature; 500 and 503 for failures on our side (no detail in the body). Request ids (`x-request-id`, generated server-side) are logged and echoed.

| Method and path | Purpose | Notes |
|---|---|---|
| `GET /health/live`, `GET /health/ready` | liveness; readiness (database reachable, pg-boss started; 503 until the database answers again after an outage) | |
| `POST /customers/lookup` `{email}` | identify the customer for the shop | returns `id`, name, country, currency, or 404. The id is used in later calls so **an email never appears in a URL**; email travels only in request bodies, which are not logged. Email enumeration risk noted in Section 14. |
| `GET /products?customerId=` | catalogue in the customer's currency | answers a bare JSON array (no envelope); each item has price, `availability` (`in_stock` when stock is above 0, `backorder` when stock is 0 or below and backorders are allowed, `sold_out` otherwise) and `maxQuantity` (0 when sold out, 99 for any product that allows backorders, otherwise `min(99, in_stock)`); products with no price in that currency are omitted; a missing `customerId` is 400, an unknown one 404 `customer_not_found` |
| `POST /orders/quote` | price a cart without side effects | lines, coupon, subtotal, discount, net, VAT rate and amount, total, warnings (`backorder`: part of a line would be backordered; a stock shortage is reported as the warning `insufficient_stock`, not an error); no reservation |
| `POST /orders` | create order | `Idempotency-Key` **required**, scope `order.create:{customerId}`; optional `expectedTotalMinor` |
| `GET /orders` | list | filters `customerId` (unknown: 404), `paymentStatus`, `orderStatus`; keyset on `order_number` (`cursor` is the last number seen, an invalid one is 400; `limit` 1 to 100, default 20); newest first; answers `{ items, nextCursor, serverNow }`; items carry the customer's name, never an email |
| `GET /orders/:id` | detail | lines, totals, both statuses, attempts, refunds (a list: the order's refund and any unapplied-payment refunds), notifications, event timeline, `availableActions`, `expiresAt`, `serverNow` |
| `POST /orders/:id/payment-attempts` | start or fetch the open payment attempt | 201 new, 200 existing; 409 `payment_not_allowed` when the order is not payable |
| `POST /orders/:id/refund` | request a full refund | `Idempotency-Key` **required**, scope `order.refund:{orderId}` |
| `POST /webhooks/payments` | provider callback | `Payment-Signature` header, HMAC over the raw body, event-id dedupe (Section 8) |
| `POST /simulator/payments/:ref/decision` | simulator control (approve or decline) | mounted only when `SIMULATOR_ENABLED=true` (otherwise the generic 404 `not_found`); neither process starts with it enabled when `NODE_ENV=production` |

`Idempotency-Key`: client-generated UUID, one per user intent (created once per checkout or refund click, reused on retry). The key is stored in lower case, so one UUID written in two cases is one key; a value that is not a UUID is 400 `validation_error` (the problem names the header, never its value). Stored with a SHA-256 of the normalised request (Section 8), retained 24 hours (cleaned by a daily job). Same key and same request replays (the original status code, the current order representation); same key and a different request is 422; a concurrent duplicate waits for the first transaction, then replays (or runs again if the first rolled back).

**Error catalogue** (one typed map in `shared`; stable `code`, HTTP status): 400 `validation_error`, `idempotency_key_required`; 401 `invalid_signature`; 404 `customer_not_found` (lookup and the customer-scoped reads), `order_not_found`, `unknown_payment_reference` (webhook and simulator decision), `not_found` (unknown route); 409 `insufficient_stock`, `price_changed`, `payment_not_allowed`, `refund_not_allowed`, `attempt_closed`, `decision_already_made`; 422 `customer_email_unknown` (quote and order creation), `product_not_purchasable` (`productId` and reason `no_price_in_currency` or `unknown_product`), `coupon_invalid` (reason: `unknown`, `expired`, `no_eligible_lines`, `no_effect`, `zero_total`), `idempotency_key_reuse`; 500 `internal_error`; 503 `service_unavailable` (with `Retry-After`). Problem details never echo request values. **Quote:** `POST /orders/quote` answers 200 for any valid cart; a coupon that cannot be applied comes back as `coupon: { applied: false, reason }` with the cart priced without it, whereas `POST /orders` with the same coupon answers 422 `coupon_invalid`.

## 10. Jobs and pg-boss roles

| Queue | Trigger | Handler | Retry | Notes |
|---|---|---|---|---|
| `order.expire` | enqueued at order creation, `startAfter` = the order's `expires_at` | `expireOrder(id)` | table below | precision only; the sweeper is the guarantee |
| `orders.sweep-expired` | cron, every minute | expire overdue orders in batches until none are left (Section 8) | no retry needed (next tick) | backstop |
| `email.order-confirmation` (+ dead-letter queue) | payment transaction | send and mark | table below | job expiry with a heartbeat, so a killed worker's job is back in the queue once the heartbeat window (at least 10 s) has run out plus one supervision pass (below; test PB-10) |
| `refund.process` (+ dead-letter queue) | refund transaction | call `RefundProvider` outside any transaction with the refund id as key, apply result in one guarded transaction, complete | table below; exhaustion leaves the refund `requested` (an order refund keeps the order `refund_pending`) and sets `unresolved_at` | provider call is retried with the same key |
| `email.order-confirmation` and `refund.process` dead-letter queues | pg-boss, after retries are exhausted | email: guarded `queued` to `dead`; refund (the payload carries the refund id): lock the order, set `unresolved_at` if the refund is still `requested`, write `refund_unresolved` once | table below | one handler each, so exhaustion is always recorded in our tables |
| `provider.webhook-delivery` | simulator decision | signed POST to `/api/webhooks/payments`; 4xx other than 429 is permanent | table below | simulator only |
| `maintenance.cleanup` | cron, daily at 03:17 (the constant `17 3 * * *`, not configuration) | delete idempotency keys older than 24 h and webhook events older than 30 days, each by one plain statement judged by the database clock, and nothing else | n/a (tomorrow's run is the retry) | |

**Retry budgets and call timeouts** (named constants; each job's expiry is longer than its call timeout, so a hung call is cut before the library re-delivers):

| Queue | Retries | Base delay | Delay cap | Total backoff (jitter range) | Job expiry | Call timeout |
|---|---|---|---|---|---|---|
| `order.expire` | 3 | 10 s | 60 s | 70 to 120 s | 60 s | n/a |
| `email.order-confirmation` | 23 (24 attempts) | 30 s | 1 h | 17.1 to 18.1 h | 120 s | SMTP connect, greeting and socket: 15 s |
| `refund.process` | 10 | 30 s | 15 min | 1.5 to 1.75 h | 120 s | provider call: 10 s |
| `provider.webhook-delivery` | 8 | 5 s | 2 min | 8.6 to 10.5 min | 30 s | HTTP POST: 10 s |
| dead-letter handlers | 5 | 10 s | none (not copied to the dead-letter job, test PB-8) | 5.2 to 10.3 min | 60 s | n/a |

`JOB_RETRY_BASE_SECONDS`, `JOB_RETRY_MAX_DELAY_SECONDS` and `JOB_RETRY_LIMIT`, when set, override every queue's own values (tests set 1, 1 and 3, so exhaustion and dead-lettering run through the real library in seconds). Verified against pg-boss 12.41.0 (test PB-6, PB-8): `retryLimit` counts retries, so 3 means four attempts. With `retryBackoff: true` the wait before retry n (n from 0) is `min(retryDelayMax, retryDelay * 2^n * (1 + random))` seconds, so the delay is jittered between one and two times its nominal value and **the "Total backoff" column is a range, not a figure**: the minimum is the sum of the nominal delays, the maximum doubles each one before the cap. `retryDelayMax` is a per-queue option and needs `retryBackoff: true`. The copy of an exhausted job in a dead-letter queue takes that queue's own retry limit, base delay and backoff but not its `retryDelayMax`, so the dead-letter handlers' delay has no cap (their last retry waits at most about 5 minutes either way).

**Roles.** The **API** process only produces: it creates a pg-boss instance configured as a producer (no migration, no supervision, no scheduling) and enqueues through the transaction adapter. The **worker** process runs the consumers, the cron schedules and pg-boss supervision. The pg-boss schema and the queues are installed by the `db:migrate` command (alongside the Kysely migrations), idempotently, never by a request-serving process. The version is pinned exactly (12.41.0) and its behaviour is pinned by the characterisation test `apps/api/test/integration/pgboss.characterisation.test.ts` (tests PB-1 to PB-13), which an upgrade must keep green. What it established: the installer is a short-lived instance with `migrate: true, supervise: false, schedule: false` that is started and stopped, and running it twice changes nothing (PB-1); the producer is `migrate: false, supervise: false, schedule: false, registerInstance: false` and must still call `start()` before `send()`, even when every call passes its own `db` (PB-2); the worker sets `supervise: true`, with `schedule: true` on the instance that owns the cron schedules. **Recovery of a killed worker's job (heartbeat lost or job expired) runs in the monitor pass, which each queue enters once per `monitorIntervalSeconds` (default 60) on a supervise tick (`superviseIntervalSeconds`, default 60, integer seconds, at least 1), so the worker sets both from `SUPERVISE_SECONDS`**: with only the supervise interval lowered, an expired job was not recovered within 40 s (PB-10). With both at 1 s a job whose worker was killed with SIGKILL was claimable again 10.0 s after the kill on a queue with `heartbeatSeconds: 10` and 6.0 s after on a queue with `expireInSeconds: 5`; at the default of 60 s a pass that finds a queue not yet due waits a whole interval for the next one, so recovery can take the heartbeat or expiry window plus up to two intervals (reasoned from the library source, not measured at 60 s), and "recovered within about a minute" no longer holds. `createQueue` on an existing queue is a silent no-op even with different options, so the installer creates each queue (its dead-letter queue first) and then calls `updateQueue` with the intended options (PB-7). `startAfter` accepts a `Date`, an ISO string, a number of seconds, or the text Postgres prints for a timestamp with time zone; `order.expire` passes the `expires_at` text read from the database, so no JavaScript `Date` is involved (PB-5). Every pg-boss instance has an `error` listener: during a database outage the library emits `error` events without throwing, and the same instance carried on with no restart once connections returned (PB-13). `fromKysely` cannot be the constructor `db` while pg-boss migrate or supervise is on, so the library uses its own pool and only the per-call `db` option uses the caller's transaction. **The API does not wait for pg-boss to listen.** It calls the producer's `start()` in the background with an unlimited number of attempts, so the library retries (waits of 1 s doubling to 30 s) while the database is down or the pg-boss schema is not installed yet, and a shutdown cancels the retries (test PB-14). Meanwhile the process serves liveness and readiness answers 503; it turns 200 by itself once the start has succeeded. Readiness checks the database and the producer: the producer must have started, and `select 1` through the producer's own pool must succeed, which fails during an outage and recovers with no restart (PB-13, PB-14). The worker does not retry: it cannot do useful work without the schema, so it exits 1 and names `npm run db:migrate`.

**Guarantees and their limits.** `SKIP LOCKED` stops two workers claiming one job but does not give exactly-once, so handlers are idempotent (the unique `(order_id, kind)` row, the guarded UPDATEs). We do not use `singletonKey`; deduplication rests on our own unique rows and guarded UPDATEs. Verified against pg-boss 12.41.0 (PB-3, PB-4): `send()` with the caller's transaction writes the job in that transaction (gone after a rollback, present after a commit); it throws on an SQL error or a missing queue but resolves `null` when no row is inserted (a duplicate job id, or a queue with the `short` policy that already holds a job), and the surrounding transaction would then commit without a job: producers treat `null` as a failure and throw so the transaction aborts (test I13). Known issue #870 concerns the `publish()` helper, which we do not call. Dead-letter queues are created before the queues that name them. Retry, exhaustion and dead-letter tests drive the real library with the lowered values above; they do not call a handler directly. The test database reset truncates application tables only, never `pgboss.queue` or `pgboss.schedule`.

## 11. Frontend

Vite SPA. React Router 8 (declarative, package `react-router`). TanStack Query for server state; money formatted only with `Intl.NumberFormat` using a fixed locale per currency (`en-GB` for GBP, `en-IE` for EUR); the UI never computes VAT or totals. Plain controlled forms validated with the shared Zod schemas (UX only; the server is authoritative). One plain CSS file: custom properties, mobile-first, tables collapse to stacked cards, native `<dialog>` for the refund confirmation. No component library.

| Screen | Content and behaviour |
|---|---|
| **Shop** `/` | Enter email; a lookup returns the customer id, kept in `localStorage` with the name and email (identification, not authentication; the email is sent in the bodies of the quote and order requests); then the catalogue in the customer's currency: availability badge (in stock, backorder, sold out), quantity stepper limited by `maxQuantity`, cart with coupon field and server-computed quote (debounced), "Place order" disabled while pending. The idempotency key lives in `sessionStorage` with a fingerprint of the cart; it is reused only after a network error, a timeout or a 5xx for the same cart, and any definite answer (2xx or 4xx) or a cart change mints a new one (each refund click mints its own). A "Switch customer" control clears the identification and the cart, so every seeded customer can be tried. |
| **Order** `/orders/:id` | Order and payment status badges (text, not colour alone); lines (stacked cards on narrow screens); totals (subtotal, discount, VAT at the stated rate, total); countdown to `expiresAt` using `serverNow` offset (display only; "expired" is shown only after the server says so); actions rendered from `availableActions`; payment panel (simulated bank: Approve, Decline); refund dialog; payment attempts; confirmation-email status; event timeline. Polls as described in Section 8 and stops when settled. An expired order with an unapplied-payment refund says "Your payment arrived after the order expired and is being refunded" (then "refunded"); a refund flagged unresolved says it needs attention. |
| **Orders** `/orders` | List with status filters and a "my orders" toggle (by customer id), "load more" keyset pagination, table that collapses to cards. |

**Error-to-behaviour map.** `price_changed`: show the fresh quote and ask the customer to confirm; `insufficient_stock`: refresh the catalogue and mark the short line; `coupon_invalid`: show the reason by the coupon field; `payment_not_allowed` and `refund_not_allowed`: refetch the order; `customer_not_found` and `customer_email_unknown`: clear the stored identification; `idempotency_key_reuse`: mint a new key; anything else: a banner carrying the request id. There is no cart persistence across reloads, and every list and panel has an empty and a failed state.

Accessibility baseline: semantic landmarks, labelled inputs, visible focus, status changes announced through one polite `role="status"` region (not the per-second countdown), touch targets at least 24 px, reflow at 320 px, checked with axe in component tests and a Lighthouse pass.

## 12. Seed data (ours, built from the §6 structures)

Designed so every rule above has a case. Final names and prices are a builder detail; the cases are fixed. Seed files use the brief's section 6 shape (camelCase, `priceList`, nested `discountCoupons`) and a loader converts them to the tables in Section 6; the data is ours (call C17). `db:seed` inserts missing rows only (`ON CONFLICT DO NOTHING`) and never touches orders, so running it twice changes nothing (to start over: `docker compose down -v`); `db:migrate` is idempotent. The loader rejects a coupon percentage outside (0, 100) or with more than two decimals, naming the coupon code.

| Customer | Country / currency | Counters | Coupons |
|---|---|---|---|
| Alice | GB / GBP | 3 completed, 1 abandoned | `SAVE10` 10% whole order; `FURN15` 15% furniture; `OLD20` 20% **expired** |
| Brian | IE / EUR | 0, 0 | `ELEC5` 5% electronics; `HALF` 12.5% whole order (fractional) |
| Ciara | IE / **GBP** | 0, 0 | none |
| David | GB / **EUR** | 0, 0 | `NOMATCH` 10% furniture (used on an electronics-only cart to test rejection) |
| Emma | GB / GBP | 0, 0 | none |

| Product | Category | Stock / backorder | Prices |
|---|---|---|---|
| Sofa | furniture | 5 / no | GBP and EUR |
| Desk | furniture | 2 / no | GBP and EUR |
| Armchair | furniture | **1** / no | GBP and EUR (last-unit race) |
| Laptop | electronics | 10 / no | **GBP only** |
| Headphones | electronics | 25 / no | GBP and EUR |
| Cable | electronics | **0 / backorder allowed** | GBP and EUR |
| Monitor | electronics | **0 / no** (sold out) | GBP and EUR |
| Notebook | **null** | 100 / no | GBP and EUR |
| Gift wrap | **null** | 50 / no | **EUR only** |

## 13. Testing

Principle: prove the guarantees against a **real Postgres**; mocks cannot show row locks, lost updates or races. Vitest 5 with three projects (`api-unit` parallel, `api-integration` serial against a Testcontainers Postgres with `TRUNCATE` between tests and a `TEST_DATABASE_URL` escape hatch, `web` jsdom). Time is controlled by **backdating `expires_at` and running the handler once**, never by sleeping; fake timers only for in-process loops; a short TTL only in end-to-end tests. The retry base delay and the supervise interval are configuration values (`JOB_RETRY_BASE_SECONDS`, `SUPERVISE_SECONDS`) that tests set to a second or less, so retry and exhaustion tests never wait on production values; `CALL_TIMEOUT_SECONDS` (tests set 1) shortens every outbound call timeout; crash recovery (I16) waits for the library's heartbeat (at least 10 seconds) and has a test timeout to match, and the integration project's test timeout is 60 seconds, not Vitest's 5. Race tests use two separate clients and wait on `pg_stat_activity` lock state, not `Promise.all` timing. A database outage is simulated by disallowing connections (`ALTER DATABASE ... ALLOW_CONNECTIONS false`, run from another database) and terminating every backend with `pg_terminate_backend`, then allowing connections again; the container is not restarted (its port can change) and the pool would otherwise reconnect at once. After every integration test an invariant checker asserts the cross-row identities: each product's stock equals its starting stock minus the units held by `pending`, `paid` and `refund_pending` orders; each customer's counters equal their starting values plus the orders that were paid (completed) or expired (abandoned); a paid-family order has exactly one `succeeded` attempt and one notification; a `refund_pending` order has exactly one `requested` order refund; no `initiated` attempt sits on a non-pending order. Test data comes from factories, not the demo seed.

| ID | Level | Scenario |
|---|---|---|
| U1 | unit | VAT 20% GB and 23% IE on the discounted net; half-up rounding at the cent: IE ties exactly (VAT on a net of 50 is 12), GB cannot tie (a net times 2000 never leaves a remainder of exactly 5000), so GB is tested at the .4 and .6 boundaries; coupon ties (12.5% on 4 gives 1, 10% on 5 gives 1); one-minor-unit prices; the maximum cart (20 lines of 99 at 500,000, 23% VAT) totals 1,217,700,000 and every intermediate stays below 2^53 |
| U2 | unit | category coupon discounts matching lines only; null-category coupon discounts all; null-category product never matches a category coupon |
| U3 | unit | coupon rejections: `unknown` (also another customer's), `expired`, `no_eligible_lines`, `no_effect` (0.01% on one minor unit), `zero_total` (50% on a one-minor-unit line, 99.99% on a line of 5,000), percentage `<= 0` or `>= 100` |
| U4 | unit | product without a price in the customer's currency is rejected |
| U5 | unit | transition table, table-driven, including forbidden transitions and the refund outcomes (decline, unresolved); `decidePaymentEvent` with every not-applied reason and the precedence between them; `availableActions` at each state and around `expires_at` |
| U6 | unit | basis-point conversion including rejection of more than 2 decimals; money formatting helper |
| U7 | unit | webhook signature: valid, tampered body, stale timestamp, wrong secret |
| U8 | unit | email error classification (retry vs dead); an SMTP reply containing an address is stored redacted |
| U9 | unit | confirmation email renderer: subject, order number, every line, discount, VAT rate and amount, and total appear in the text and HTML bodies; a product name containing `<` and `&` is escaped |
| U10 | unit | configuration validation, for both entrypoints: missing `DATABASE_URL`, a webhook secret under 32 characters, an invalid `SWEEP_CRON`, `SIMULATOR_ENABLED=true` with `NODE_ENV=production`; each exits non-zero with a message naming the variable |
| U11 | unit | line normalisation: duplicates merge by summing; 99 accepted, 100 rejected, a merge to 100 rejected; 20 distinct lines accepted, 21 rejected; quantity 0, -1, 1.5 and `"3"` rejected; a blank coupon equals none; the error precedence |
| I1 | integration | create order, one case per seeded customer: currency from the customer, VAT from the country; totals persisted, stock reserved, event written, expiry job enqueued; replay with the same key returns the same order; `expectedTotalMinor` mismatch gives 409 `price_changed` |
| I2 | integration | unknown email: 422 and no side effects; a missing or malformed email is 400; whitespace and case variants match, and the mail goes to the stored address |
| I3 | integration | **last unit**: N concurrent creates against stock 1 give exactly one success and stock never negative, and the 409 names the short line; exactly enough, one short and sold out; a backorder product goes below zero and the CHECK still holds; carts with the same products in opposite order both succeed (no deadlock), and so do a create and an expiry on overlapping products; a create for the last unit that an overdue order still holds is refused (409 `insufficient_stock`) for as long as the expiry has not committed, leaving no order, key or stock change, and the same request succeeds once it has (the guarded `UPDATE` tests its condition against the committed row, so the create never queues behind the expiry's lock on the product) |
| I4 | integration | idempotency: same key and body replays (also after the order is paid, with the current representation); same key and different body 422; concurrent same key creates one order; a missing key is 400 `idempotency_key_required`, a non-UUID key 400 `validation_error` |
| I5 | integration | multi-line order failing on the second line rolls back the first line's reservation |
| I6 | integration | payment success: `paid` / `confirmed`, `completed_orders_count + 1`, notification row and email job created in the same transaction |
| I7 | integration | payment failure leaves the order payable; a second attempt succeeds; one open attempt per order; a decline followed by an approval on the same reference is refused by the simulator, and a forced success on a `failed` attempt never makes the order paid and a refund is queued; paying a paid, expired, `refund_pending` or `refunded` order is 409 `payment_not_allowed` |
| I8 | integration | **pay versus expire race**, both orderings, via a held transaction and a blocked second client, including a lock wait that crosses `expires_at` (the webhook transaction began before the deadline and obtained the lock after it: not applied) |
| I9 | integration | payment approved after `expires_at` but before the sweeper (order still `pending` in the table) is not applied: attempt `succeeded_unapplied`, event `payment_not_applied`, a refund of the event's amount is created and queued; the order never becomes paid; also an approval given in time whose delivery was retried across the boundary |
| I10 | integration | expiry: only overdue pending orders expire; stock released (including a backorder product); `abandoned_orders_count` increments once when run twice or by two workers; 250 overdue orders are cleared in one sweeper run and one failing order does not block the rest |
| I11 | integration | webhook: bad signature 401; duplicate event id has no second effect, also when delivered concurrently by two clients; unknown reference 404 and the dedupe row is rolled back; one vector per not-applied reason (`amount_mismatch`, `expired`, and `duplicate` and `attempt_failed` through forged signed events, since no real flow reaches them) with a refund of the event's amount queued, and the precedence (expired plus a mismatch records `amount_mismatch`); a second success event under a new id on a settled attempt is ignored, writes `payment_event_ignored` and logs a warning; a decline on a settled attempt is ignored; a valid signature with an unknown type is 200, an invalid body 400; no-op outcomes answer 200; crash mid-handler leaves no dedupe row |
| I12 | integration | **two workers**: 50 queued jobs, no job is claimed by both (claims are exclusive; duplicates after a crash are covered by idempotency and I16) |
| I13 | integration | **outbox atomicity**: forced failure after the payment UPDATE leaves no state change and no job; a `send()` that resolves `null` or throws inside the transaction aborts it |
| I14 | integration | email: fails twice then succeeds (attempts 3, one email, order unchanged while failing); permanent failure marks `dead` and is visible; a dead-letter delivery on a `sent` row changes nothing; `npm run email:redrive` on a `dead` notification sends once with the same Message-ID, and on any other row does nothing; an order refunded while the email is queued still gets one email; a hung SMTP call is cut by its timeout and retried; exhaustion runs through the real library; payment and order never change because of email |
| I15 | integration | refund: only from `paid`; repeat request idempotent; two requests with different keys at once give one 202 and one 409; full amount; success restocks and sets `refunded`; a definite decline returns to `paid` with the failure recorded; a transient failure is retried with the **same** provider key (recording fake provider); a hung provider call is cut by its timeout; a crash after the provider succeeds but before the apply ends in one refund, not two; a stale retry of an old refund cannot change a newer refund's order state; exhausted retries (through the real library) leave `refund_pending` with a dead-letter entry, `unresolved_at` set and one `refund_unresolved` event, and a stale apply finishing after the handler still leaves the refund `succeeded`; `npm run refund:redrive` after the provider recovers completes the refund once; refund from pending, expired or already refunded is 409 |
| I16 | integration | **crash recovery**: SIGKILL a real worker process while a confirmation job is in flight (the sender is held before the SMTP send); the job is recovered and the email is sent once to the Mailpit container (same Message-ID) |
| I17 | integration | list and detail: filters, stable keyset pagination (a filter change restarts at the first page; a row inserted while paging neither duplicates nor drops rows already seen), an unknown `customerId` is 404, `availableActions` per state |
| I18 | integration | readiness fails when the database is unreachable |
| I19 | integration | **PII in logs and storage**: run the lookup, quote, create and list flows, an unknown-email 422, a malformed-email 400, a failing send and the dead-letter path with a seeded email, and assert no captured log line (API and worker), stored `last_error` or response body contains it (request serializer drops query strings) |
| I20 | integration | customer lookup (found, unknown, case-insensitive, a stored mixed-case email matches), product list in the customer's currency with availability and `maxQuantity` (and an empty catalogue), and quote (valid cart, coupon rejected with a reason, warnings) |
| I21 | integration | `maintenance.cleanup` deletes old idempotency keys and webhook events and nothing newer |
| I22 | integration | schema: migrate and seed from empty; migrate twice and seed twice leave row counts unchanged; every case in Section 12 is present; each CHECK and unique constraint in Section 6 rejects a violating row (including `total_minor > 0`, `amount_minor > 0`); the loader rejects a 0%, 100% or three-decimal coupon; the maximum cart inserts |
| I23 | integration | **email never delays payment**: with a sender that hangs forever, the payment request completes at normal speed and the order is `paid` |
| I24 | integration | unapplied payment: the refund created for a late payment is processed once and the order stays untouched; when the provider keeps timing out until retries are exhausted, the order's own status is irrelevant: the refund stays `requested` and a `refund_unresolved` event names it; a decline writes `refund_unresolved` |
| I25 | integration | attempt start versus expiry: starting an attempt on an order that expires in the same instant never leaves an `initiated` attempt on an expired order; expiry cancels open attempts (an attempt committed in time by a request that held the order lock past the deadline is cancelled by the expiry queued behind it, and an attempt request whose lock wait crosses the deadline is refused with 409 `payment_not_allowed` in both queue orders); the simulator refuses a decision on a cancelled attempt |
| I26 | integration | **graceful shutdown**: SIGTERM to a real worker holding an email job exits 0 within the grace period (25 s) and the job is complete or claimable again; SIGTERM to the API with a request in flight lets it finish, answers 503 on `/health/ready` while draining and exits 0 |
| I27 | integration | **database outage**: block connections and terminate every backend of a running API and worker; neither process exits, readiness answers 503 while blocked and 200 after connections are allowed again, and a job enqueued afterwards is processed |
| I28 | integration | **two API processes** on two ports against one database: create on A, replay the same key on B (same order), a webhook to B for an attempt created on A pays it, read on A; create and quote work with no worker running |
| I29 | integration | webhook delivery: with the API down and then up the payment is applied once; 401 and 404 answers are permanent (no retry), 503 and a timeout are retried |
| I30 | integration | every non-2xx answer, including an unknown route (404 `not_found`) and a thrown error (500 `internal_error` with no detail), is `application/problem+json` with a code from the catalogue, and `x-request-id` is echoed |
| E1 | e2e (Playwright) | shop, order, approve payment, "paid", email visible in Mailpit with the order total in its body, refund |
| E2 | e2e | create order, close the page, wait out a short TTL, reopen: "expired", no pay action (browser-independent expiry) |
| E3 | e2e | declined payment, then a successful retry |
| W1 | component | checkout shows server-quoted totals and coupon errors, maps each error code as in Section 11, and follows the idempotency key rule; W2 order detail renders actions only from `availableActions` and shows the late-payment and needs-attention messages; W3 axe passes on the three screens; W4 polling lifecycle with fake timers: 2 s while an attempt is open, a refund is pending or the email is queued, 15 s while pending with no attempt, stops when settled, the cap then a manual refresh, a forced refetch at `expiresAt` repeated until the server says `expired`, and no `pay` once the countdown reaches zero |

CI (GitHub Actions): install, `tsc --noEmit`, lint, unit and integration tests (Docker available on the runner), start-up smoke, web build; e2e as a separate job.

## 14. Operations, configuration and security

- **Config** (validated by Zod at start-up; process exits with a clear message on error): `DATABASE_URL`, `API_PORT`, `WEBHOOK_TARGET_URL` (where the worker posts the webhook), `WEBHOOK_TOLERANCE_SECONDS` (300), `ORDER_EXPIRY_SECONDS` (600), `SWEEP_CRON`, `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM`, `PAYMENT_WEBHOOK_SECRET` (at least 32 characters), `SIMULATOR_ENABLED`, `REFUND_SIMULATOR_MODE`, `LOG_LEVEL`, `NODE_ENV`, `SUPERVISE_SECONDS` (60; sets both the supervise and the monitor interval of the worker, Section 10), and the test overrides `JOB_RETRY_BASE_SECONDS`, `JOB_RETRY_MAX_DELAY_SECONDS`, `JOB_RETRY_LIMIT` and `CALL_TIMEOUT_SECONDS` (unset in production; Section 10) and `TEST_DATABASE_URL` (tests only: use an existing Postgres instead of starting a container). Both entrypoints (API and worker) validate the same config and refuse to start with `SIMULATOR_ENABLED=true` when `NODE_ENV=production`. `.env.example` is committed; `.env` is ignored.
- **Logging:** pino, structured, with request id; worker logs carry `jobId` and `orderId`; logs carry customer ids, not email addresses (PII); SMTP replies are stored and logged redacted (Section 8) and nodemailer's own logging is off. Emails travel only in request bodies (never logged), and the request serializer logs the path without the query string as a second line of defence, since Fastify's default logs `req.url`. A test asserts that no log line contains a seeded email address.
- **Lifecycle:** SIGTERM triggers graceful shutdown: the API sets a draining flag (readiness answers 503) and keeps listening for a short drain delay (3 seconds) so probes see it, then closes the server to finish in-flight requests; the worker stops fetching jobs; then `boss.stop` and the pool close within a 25-second grace period (`boss.stop` gets 20 seconds of it, so the pool can close before the grace timer would exit 1; a handler still running at 20 seconds is aborted and its job goes back to the queue, test PB-12). Both processes attach `error` listeners to the pg pool and the pg-boss instance, so a dropped connection is logged and survived rather than crashing the process.
- **Security posture:** no authentication (out of scope; limitation documented: anyone who knows an email can list or view its orders, and `/customers/lookup` allows email enumeration); input validated at every boundary; HMAC-verified webhooks with replay window; simulator cannot be enabled in production; no secrets in the repo; parameterised SQL only (Kysely).

## 15. Traceability: every requirement to a mechanism and a test

IDs are those of `docs/spec.md`. Test IDs (U, I, E, W) are those of Section 13. J1, J2 and Q1 are role signals from the job advertisement, not from the brief; INV is the project's own engineering invariants. "Phase P2" to "phase P14" are build phases (`AGENTS.md`); `P1` to `P5` as requirement IDs are the brief's priorities. Every spec ID appears below, and every row below names a spec ID or one of J1, J2, Q1, INV.

| Req | Requirement (short) | Mechanism | Proven by |
|---|---|---|---|
| R1 | Browse products; multi-line orders, different quantities | `GET /products`, `POST /orders`, line normalisation and limits | U11, I1, E1 |
| R2 | Email required | Zod, customer lookup | I2 |
| R3 | Unknown email cannot order | `customer_email_unknown` 422 | I2 |
| R4 | Apply an eligible coupon | coupon rules (Section 7), reasons enum | U2, U3 |
| R5 | UK and Ireland only | DB CHECK on country (one entry and one migration to add a country), VAT map | U1, I22 |
| R6 | Standard VAT of the delivery country | typed VAT map, snapshot | U1 |
| R7 | Review products, quantities, discounts, taxes, total | quote endpoint, order DTO, `expectedTotalMinor` | I1, W1 |
| R8 | Simulate successful and unsuccessful payments | attempts, simulator, signed webhook | I6, I7, E3 |
| R9 | Unpaid for 10 minutes becomes `expired` | `expires_at`, delayed job + sweeper, payment outcome procedure under the order lock; late payments refunded automatically | I8, I9, I10, I24, I25, E2 (the one-minute lag bound is not measured) |
| R10 | Expiry independent of customer or browser | worker process, DB clock | I10, E2 |
| R11 | No real provider | simulator module | (design) |
| R12 | Confirmation email after success | outbox row + `email.order-confirmation`; renderer | I6, U9, E1 |
| R13 | Email must not delay payment | enqueue in the payment transaction, send in the worker | I13, I23 |
| R14 | Email failure must not affect payment or order | isolation, status only in `email_notifications` | I14 |
| R15 | Temporary failures handled without losing notifications | pg-boss retry and backoff, dead-letter, notification status, re-drive script | U8, I14, I16 |
| R16 | Email may be simulated | Mailpit and `FakeEmailSender` | I14, E1 |
| R17 | Full refund of a paid order | refund endpoint and worker | I15 |
| R18 | Refund simulated | `RefundProvider` simulator (success, decline, timeout); `unresolved_at` and `refund:redrive` make a failure recoverable | I15, I24 |
| R19 | Partial refunds out of scope | non-goal | (README) |
| R20 | List orders | `GET /orders` keyset | I17 |
| R21 | View an order | `GET /orders/:id` | I17 |
| R22 | See order and payment statuses | two status fields, event timeline | I17, W2, W4 |
| R23 | Perform available actions | server-computed `availableActions`; `pay` hidden at zero | U5, W2, W4 |
| AR1 | Design with a production environment in mind | production architecture and readiness (Section 17) | README review (phase P13) |
| AR2 | Multiple instances | stateless API; guarded writes under the order lock | I8, I10, I12, I28 |
| AR3 | Different workloads and responsibilities | separate `api` and `worker` processes | I12, I28 |
| AR4 | Operations independent of API requests | pg-boss jobs and cron | I10, E2 |
| AR5 | Multiple customers at once | guarded stock UPDATE, idempotency keys | I3, I4 |
| AR6 | Restarts and temporary failures | heartbeat recovery, retry, graceful shutdown, error listeners, configuration validated at start-up | U10, I14, I16, I18, I26, I27, I29 |
| AR7 | Future increased load | stateless scale-out; prod diagram (queue to SQS, read replicas, pooling) | (README) |
| AR8 | Identify infrastructure components and responsibilities | diagram and component table (Sections 5, 17) | README review (phase P13) |
| AR9 | Simulated components demonstrate intended behaviour | payment: approve or decline, delivered asynchronously through the queue; refund: success, decline and timeout modes; email: Mailpit chaos and `FakeEmailSender` | I7, I14, I15, E3 |
| J1 | Role signal: idempotency, retries, partial failures | `Idempotency-Key`, retry, rollback tests, key retention cleanup | I4, I5, I14, I21 |
| J2 | Role signal: webhooks and signed requests | signed webhook endpoint, dedupe | U7, I11 |
| Q1 | Role signal: regulated-payments data handling (no PII in logs or URLs) | ids in URLs, emails only in bodies, query-less request log, redacted SMTP replies | I19 |
| INV | Engineering invariants (`AGENTS.md` Section 6): errors are `application/problem+json` with stable codes, a request id on every answer | error catalogue (Section 9), request id | I30 |

Remaining spec rows, grouped where one mechanism covers several:

| Spec IDs | What | Mechanism | Proven by |
|---|---|---|---|
| T1, T2, T3, T4 | Fixed and free stack choices | Node + TypeScript API, React SPA, PostgreSQL, choices in Sections 3 and 4 | CI typecheck and start-up smoke (phases P2, P12) |
| G1, G2, G3 | Runs locally; no deployment; no real third parties | Docker Compose, Mailpit, simulator; no deploy artefacts | fresh-clone run (phase P14), E1 |
| G4 | Usable on all screen sizes | mobile-first CSS, 320 px reflow (Section 11) | W3, manual check at 320 px, Lighthouse (phase P12) |
| G5, G6 | Extended data and assumptions documented | Sections 6 and 16 carried into the README | README review (phase P13) |
| G7, P1 to P5 | Simplicity, no DevOps, justified complexity, limitations stated | traceability rule and scope rules in `AGENTS.md`; Sections 2, 16, 17 | every component maps to a row (phase P14); README review (phase P13) |
| M1, M3, X1 | Orders module only; data rules honoured; excluded areas not built | module boundary (Section 5), domain rules (Section 7), non-goals (Section 2) | review (phase P14) |
| M2 | Initial data to seed | seed script and data (Section 12) | I22 |
| DR1, DR2, DR11 | Country, currency and email come from the customer | customer lookup; currency and country not overridable; unique lower-case email | I1, I2, I20, I22 |
| DR3 | Prices in minor units, excluding VAT | integer money, VAT added on top | U1, U6 |
| DR4 | Product without a price in the customer's currency | purchasability rule | U4 |
| DR5 | Stock and backorders | guarded reserve, CHECK constraint | I3, I5 |
| DR6, DR7, DR8, DR9 | Coupon ownership, expiry, category, percentage | coupon rules and rounding (Section 7) | U2, U3 |
| DR10 | Order counters | guarded transitions that bump counters once | I6, I10 |
| DL1 to DL8 | Deliverables of brief §8 | deliverables map (Section 19) | README and fresh-clone check (phases P13, P14) |
| AI1 to AI5 | AI use: understood, described, examples, no personal data | `docs/ai-log.md`, handoff checklist in `AGENTS.md`, personal-data check before sharing | review (phases P13, P14) |
| S1 to S4 | What the brief evaluates | Sections 4 and 16, session log | review (phase P13) |

Anything added to the build that maps to no row needs a one-line reason in the decision log first (`AGENTS.md`).

## 16. Calls made (assumptions the user can override)

**Confirmed by the user on 2026-12-08:** C1, C2, C3, C12, and C7 (a late payment is never applied to the order; after an independent audit the user chose to refund it automatically). The others are still the agent's calls.

| ID | Call | Why |
|---|---|---|
| C1 | Orders list shows **all** orders, optionally filtered by customer (id from the lookup); no authentication | auth is out of scope; limitation documented; production would scope by session |
| C2 | A full refund **restocks** the lines | no fulfilment module exists, so the order is treated as cancelled before dispatch; a business decision to confirm |
| C3 | Coupons are **reusable** until `expired`; a 100% coupon is invalid; a category coupon that matches no line is rejected | source data has no usage state; zero-value orders are not supported; avoids silently applying nothing |
| C4 | Backordered stock is a **negative `in_stock`**, protected by a CHECK that allows it only when backorders are allowed | reversible bookkeeping without a new column |
| C5 | Stock is reserved at order creation and released on expiry | the 10-minute window only makes sense if stock is held; trade-off: scarce stock can be held by unpaid orders |
| C6 | Discount applies before VAT; discount rounded per line, VAT rounded once per order, both half-up | prices are ex-VAT. Checked against official guidance on 2026-12-09 (D-032), and the call stands with no change to any number. **UK:** HMRC VAT Notice 700 paragraph 7.3.2(a) bases the tax value of an unconditional discount on the discounted amount, and a coupon applied at checkout is unconditional (not a prompt-payment or contingent discount). Paragraph 17.6 allows VAT to be calculated at line or invoice level and says "you may round (up and down) each VAT calculation"; it must not be rounded down, and HMRC manual VATREC12030 gives half a penny rounded up as the default. The round-down concession of paragraph 17.5 is not used (it is "not appropriate to retailers"), and paragraph 17.6 assumes the seller does not use a retail scheme. **Ireland:** VAT Consolidation Act 2010 section 37(1) taxes "the total consideration which the person supplying goods or services becomes entitled to receive", so a discount given at checkout reduces the taxable amount; this is support by inference, because the section does not use the word "discount". **Not settled by any source found:** how Ireland expects VAT to be rounded (per-order half-up is an assumption there) and how a coupon is split across lines (an internal choice, not guidance) |
| C7 | A payment is applied only if the order is still pending at the instant `t` read after the order lock (`t < expires_at`, Section 7). A payment that arrives later, or a duplicate, is never applied to the order and is **refunded automatically** through the refund worker, with a recorded event | keeps "unpaid for 10 minutes means expired" true without leaving a customer charged for nothing; expiry also closes open attempts and the simulator refuses decisions on closed ones, so an approval clicked after `expires_at` but before the sweeper is still accepted by the simulator, and an approval given in time can be delivered late after an outage; both are refunded |
| C8 | One open payment attempt per order | avoids double payment races; simple |
| C9 | `completed_orders_count` increments on payment, `abandoned_orders_count` on expiry; a refund does not decrement | counters record history |
| C10 | Currency and country come from the customer and cannot be overridden | prevents price and VAT tampering |
| C11 | No email is sent for refunds | not requested |
| C12 | Payment simulation uses the signed-webhook loop | traces to the role's webhook and signature emphasis; simplification is allowed on request |
| C13 | `Idempotency-Key` is required on create and refund, scoped as in Section 9, retained 24 hours | the role stresses idempotency |
| C14 | An expired order cannot be revived; the customer creates a new one | stock was released |
| C15 | Limits: 1 to 99 per line, 20 distinct lines | basic robustness |
| C16 | Order numbers start at 100001 and are shown as `ORD-100001` | human-friendly reference |
| C17 | The seed is ours, because only the structures were provided | stated in the README |
| C18 | Refund outcomes: a definite decline returns the order to `paid`; transient failures retry with the same provider key; exhausted retries leave `refund_pending`, flagged, and never revert to `paid` | the provider may already have moved money, so reverting could invite a second refund |
| C19 | Email retry budget: exponential backoff from 30 seconds capped at 1 hour, 23 retries, 24 attempts (at least 17 hours, up to about 18 with the library's jitter); a `dead` notification is re-driven with `npm run email:redrive` | the brief asks that temporary failures not lose notifications; a bounded budget plus a re-drive path means nothing is silently lost |
| C20 | The shop asks for the email first, because the price currency depends on the customer; the order request also carries the email | the brief requires the email when creating an order |
| C21 | There is no customer action to cancel an unpaid order; unpaid orders end by expiry | the brief's actions are pay and refund; stock is released by expiry |
| C22 | Money columns are `integer` with caps (unit price at most 500000 minor units, quantity 1 to 99, 20 lines); `order_number` is an integer | keeps every total inside int4 and avoids bigint strings from the driver; to be verified when building the schema |
| C23 | A coupon is applied only if it changes the price and leaves a total above zero; otherwise `coupon_invalid` with reason `no_effect` or `zero_total` | a consequence of C3 (zero-value orders are not supported, and a coupon that applies nothing is rejected): rounding can free a very cheap line (50% on one minor unit) or round a discount to zero |
| C24 | A second success event for a provider reference that already succeeded is ignored (event and warning), not refunded | one provider reference is one payment; a real double capture would be found by provider reconciliation (Section 17) |

## 17. Production architecture and readiness (feeds the README)

Production shape (the local shape with managed parts): static web on a CDN; load balancer; API service with N instances; worker service with N instances scaled independently; managed PostgreSQL (multi-AZ, backups, connection pooling); email through a transactional provider behind `EmailSender`; the real payment provider behind `PaymentProvider` and `RefundProvider` posting signed webhooks to the same endpoint; secrets manager; central logs, metrics (queue depth, oldest job age, dead-letter count, expiry lag) and alerts; CI/CD building images and running migrations as a release step. At larger scale, move job transport from Postgres to a managed queue (for example SQS) and scheduling to a managed scheduler, and add read replicas for listing.

Responsibilities and data flows in the production shape:

| Component | Responsibility | Talks to | Status |
|---|---|---|---|
| Web SPA (CDN) | Show screens; no business maths | API over HTTPS | Implemented (Vite locally) |
| Load balancer | TLS, routing, health checks | API | To introduce |
| API service (N instances) | Validate, price and create orders, serve reads, accept signed webhooks, produce jobs | PostgreSQL | Implemented |
| Worker service (N instances) | Consume jobs: expiry, email, refunds, webhook delivery (simulator), cron; recover after crashes | PostgreSQL, mail provider, payment and refund provider | Implemented |
| PostgreSQL | System of record, job queue (pg-boss) and outbox in one transaction scope | API, workers | Implemented (managed in production) |
| Payment and refund provider | Take and refund money; send signed webhooks | API webhook endpoint, worker calls | Simulated |
| Mail provider | Deliver confirmation email | Worker | Simulated (Mailpit locally) |
| Secrets manager, central logs, metrics and alerts | Hold secrets; show queue depth, oldest job age, dead-letter count, expiry lag | API, workers | To introduce |

| Component | Status |
|---|---|
| API, worker, pricing, state machine, guarded transitions, outbox, retries, expiry, refunds, idempotency, signed webhooks, automatic refund of unapplied payments, UI | **Implemented** |
| Payment provider, refund provider, email delivery | **Simulated** (behind ports; Mailpit locally) |
| Authentication and authorisation, rate limiting, TLS and WAF, managed Postgres and backups, secrets manager, observability stack and alerting, container images and deployment pipeline, provider reconciliation job, GDPR retention and erasure policy, coupon usage tracking | **To introduce before production** |

## 18. Left to the builder, and verify before coding

- **Settled by the pg-boss characterisation test (Section 10):** installation, producer and worker options, `startAfter`, retry and backoff, dead-letter payload, `send()` failure semantics, how a handler ends a job, recovery of a killed worker, schedules, worker options, shutdown and outage behaviour.
- **Verify against current docs before use:** Mailpit chaos trigger spelling and runtime API; `@fastify/type-provider-zod` wiring on Fastify 5 with raw-body capture for the webhook; native type stripping with the symlinked `shared` package and Vite's handling of `.ts` import extensions; React Router 8 install (`react-router`, not `react-router-dom`) and overriding the Vite template's TypeScript 7 with the `~6.0.3` pin and replacing its oxlint setup with the project's ESLint configuration; Testcontainers lock-wait test helpers; the Compose volume path for `postgres:18` (mount `/var/lib/postgresql`, not `/var/lib/postgresql/data`); a Mailpit way to produce a temporary (4xx) versus a permanent (5xx) SMTP failure; Context7 is not yet authorised, so use official docs until it is.
- **Builder's call:** exact SQL and index details beyond Section 6; Kysely typing approach (hand-written `Database` interface is the default); file and function names; CSS and copy; empty and error states; seed names and prices; email template wording; backoff numbers within the stated shape.
- **Not decided here:** the implementation plan and task order (next step after approval: the planning skill).

## 19. Deliverables map (brief §8)

| Brief | Where |
|---|---|
| 8.1 Source code | repository |
| README (user decision, 2026-12-08) | A full README, with the architecture diagram first and a short summary at the top so the "practical and concise" request (brief §8.7) is still met at a glance. `AGENTS.md` (phases and rules) and this design ship with it; the working analysis, stack research and spec stay out of the repository. This design must therefore read on its own when shipped: no references to unshipped documents, and requirement IDs explained in place. |
| 8.2 Setup | README: Node version, `docker compose up -d --wait`, `npm install`, `npm run db:migrate`, `npm run db:seed`, `npm run dev` (api, two workers, web), `npm test` |
| 8.3 Architecture diagram | README Mermaid (production flowchart, payment-to-email sequence, state diagram) with implemented / simulated / to-introduce table (Section 17) |
| 8.4 Decisions, assumptions, limitations | README, from Sections 4, 7, 16 and 20 (known limitations) |
| 8.5 Automated tests | Section 13, with the reasoning for scenario choice |
| 8.6 Production readiness | Section 17 |
| 8.7 AI-assisted development | `docs/ai-log.md` plus README summary |

## 20. Known limitations (feeds the README)

- **No authentication or access control** (out of scope): anyone who knows an order id can view it or request its refund, the orders list shows every order, and the customer lookup allows email enumeration.
- **Stock can be held by unpaid orders** for up to 10 minutes; with no authentication anyone can create orders that hold scarce stock (call C5).
- **Coupons are reusable** until marked expired; there is no usage tracking (call C3).
- **VAT and discount rounding** follow stated assumptions (call C6): discount before VAT, per-line discount rounding, VAT rounded once per order. HMRC guidance permits this; for Ireland no Revenue source states a rounding rule, so per-order half-up is an assumption there. A seller using a retail scheme would calculate VAT differently.
- **Expiry stalls while no worker runs.** Orders stay `pending` past 10 minutes until a worker returns, but a payment is still never applied after `expires_at`, because the guard uses the database clock.
- **A refund whose provider never gives a definite answer** stays flagged on the order until someone runs `npm run refund:redrive`; there is no automatic exit (call C18). A mail outage longer than 17 hours (the minimum budget) ends with the notification `dead`, until `npm run email:redrive`.
- **A provider that stores its answer per idempotency key** would replay a decline if `npm run refund:redrive` reused the key; the simulator reads its mode per call, so the redrive works here, and a real adapter would use a fresh key after a definite decline.
- **An approval given in time but delivered after `expires_at`** (an API outage longer than the webhook retry budget allows for, or a worker outage) is refunded as a late payment and the order expires (call C7). A second success event for a reference that already succeeded is ignored and warned about, not refunded (call C24).
- **Keyset paging** can miss a row with a lower order number that commits after a later one was read; "load more" is exact only until the next refresh. Order numbers have gaps (a rolled-back create consumes one).
- **Two browser tabs create two orders**: idempotency protects one intent from being applied twice, not two intents from existing. Idempotency keys expire after 24 hours. Backorders are unbounded.
- **The webhook replay window** compares the worker's clock with the API's, so it assumes synchronised hosts; business deadlines never use application clocks.
- **Stock is shared with another module.** It must adjust `in_stock` by deltas, never overwrite it. Switching `allow_selling_when_out_of_stock` off while stock is negative is refused by our CHECK, and can make the expiry or restock of an order holding that product fail until stock is brought to zero or more; the sweeper logs and retries.
- **With the simulator, completing a payment needs a running worker** (the webhook is a worker job): with no worker, orders can be created but not paid. The "about one minute" expiry lag is a design bound, not a measured one.
- **Duplicate emails are possible** after a crash between a successful send and the `sent` update; the deterministic Message-ID makes them detectable. Delivery over SMTP cannot be exactly once.
- **A webhook delivery that exhausts its retries** (the API down for longer than the budget) leaves an approved payment unapplied and unrefunded. A real provider retries its own webhooks, and the provider reconciliation job (Section 17) is what closes this; the simulator's budget is sized to avoid it.
- **Provider, refund and email are simulated.** The simulator is isolated in one module and cannot be enabled in production; there is no real reconciliation job against a provider.
- **Refunds are full only.** There is no partial refund and no refund email.
- **No customer cancellation** of an unpaid order (call C21); unpaid orders end by expiry.
- **No rate limiting, WAF or high-availability database** locally; production readiness is described in Section 17, not built.
- **pg-boss has a single maintainer**; the version is pinned and its behaviour is covered by integration tests.
- **Personal data** (email addresses in orders, notifications and events) has no retention or erasure policy.
