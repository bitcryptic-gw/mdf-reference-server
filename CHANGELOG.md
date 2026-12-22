# Changelog

## 0.3.3 — distinct label for a store-down mint gate

_Release candidate `0.3.3-rc.1` (2026-12-22). Tests: 432 passing, 0 failing (`bun run test`)._

Server-only release: no spec change, no new `mdf.yaml` keys, no new dependency, no
behaviour change. A mint-store outage no longer looks like a cap refusal in the
attempt log or `/health`.

### Changed

- **Operator-visible label change (#115).** When the shared Valkey mint store is
  unreachable or errors, `budget.gate()` returns `unavailable` and the attempt-log
  outcome is now **`omitted_store_unavailable`** (was `omitted_capacity`). `/health`
  counts it under **`omitted_5m.store_unavailable`**, a new key **appended** after
  the existing `omitted_5m` keys; their order is unchanged. A genuine budget or
  outstanding-cap refusal remains `omitted_capacity` / `omitted_5m.capacity`, and
  `limited` is unchanged. Fail-closed behaviour is unchanged: `lnbtc` is omitted,
  an lnbtc-only route answers `503` with `Retry-After: 5`, and EVM is unaffected.
  Kuma monitors key on `"status":"degraded"` and the lnbtc-rail fragment, not on
  `omitted_5m`/`capacity`, so no Kuma change is needed.

### Tests

- **lnbtc issuance ordering regression tests (#119), no behaviour change.** The
  `exact`/`lnbtc` scheme's issuance rules are pinned by tests counting mints at
  the stub wallet and gate calls at the stub store: (a) a valid paid retry
  settles with 0 mints and 0 gate calls; (b) a replayed payload gets 402
  `replay_rejected` with exactly 1 replacement mint, through the gate; (c) a
  malformed payload (bad base64, wrong scheme, wrong binding) gets its 402 with
  at most 1 mint through the gate, and a store-down gate means 0 mints and the
  503 path; (d) validation runs before minting, asserted by call order. The
  server already validated `PAYMENT-SIGNATURE` before building any offer, so no
  production behaviour changed.

### Docs

- Corrected the broken libby doc-id citation in `README.md`, this changelog
  and a source comment to `mdf-mint-on-intent-phase1-2026-12-14`, and refreshed
  the README test count.
- Added `deploy/RUNBOOK-0.3.3.md` and reference templates
  `deploy/reference/my-mdf-server-{syd,prod}.0.3.3.xml`.

## 0.3.2 — pooled Valkey mint gate

_Released 2026-12-17. Tests: 427 passing, 0 failing (`bun run test`)._

Server-only release: no spec change, no new `mdf.yaml` keys, no new dependency.
One unpaid `lnbtc` 402 now makes **one awaited Valkey round trip** (down from
two fresh-connection calls, six serial round trips).

### Changed

- **One atomic mint-gate `EVAL`.** The global token bucket and the outstanding-invoice cap
  are checked and updated in one Lua script over `mdf:lnbtc:mint_budget` and
  `mdf:lnbtc:outstanding`. It returns `ok`, `limited` or `capacity` (or
  `unavailable` on any store error), and the attempt-log outcomes and
  `Retry-After` hints are unchanged from 0.3.1. **Behaviour change:** 0.3.1 spent
  a budget token before the cap check even when the cap then refused; 0.3.2
  checks the cap first and does not consume a token on a capacity refusal.
- **The mint budget uses a pooled, pipelined Valkey client.** One long-lived
  socket per process, AUTH once per connection, FIFO replies, 2 s connect and
  command deadlines, pending-queue cap 64, receive-buffer cap 64 KiB, TCP
  keepalive, and reconnect backoff 250 ms doubling to 8 s. On any timeout,
  socket error/close, protocol error or buffer overflow the socket is destroyed
  and **every** pending command fails as `unavailable`; nothing is retried. The
  background `adopt`/`release` calls now ride the same socket.
- **Mixed-version rolling deploy is safe.** Key names, HASH fields (`tokens`/`ts`),
  ZSET members/scores and TTL arithmetic are unchanged from 0.3.1, so a 0.3.1
  and a 0.3.2 host share one budget and one cap during the overlap (covered by
  interleaved-script tests against a real `valkey-server`).

### Unchanged

- **Replay and token stores stay on the fresh-connection `ValkeyClient`.** They
  are on the paid path, not the unpaid hot path, and the replay `SET NX` is
  exactly where "unavailable must be unambiguous" matters most. Pooling them is
  a possible later change and needs its own ambiguity analysis.
- `/health` still distinguishes `ok` / `auth` / `unreachable` for the mint store;
  replay and token store health checks are unchanged. The memory fallback
  (`MemoryMintBudget`) implements the same gate semantics, including no token
  consumed at capacity.

### Local acceptance (Stage A, delay proxy)

Under a Bun TCP proxy in front of local Valkey (44 ms or 62 ms each way), 21
unpaid requests per run, 0.3.1 (`af8306e`) vs 0.3.2: handler median/p95
**384 / 388 ms** → **106 / 107 ms** (44 ms profile) and **527 / 535 ms** →
**141 / 147 ms** (62 ms profile). Before warm-up, 0.3.1 made **3 connections,
3 AUTHs and 3 EVALs per request** (two awaited calls plus background adopt);
0.3.2 makes **0 connections and 0 AUTHs after the first** and **one awaited
gate EVAL plus one background adopt EVAL per request** on the same socket.

### Live acceptance (Stage B, 2026-12-17)

On the live demo, `0.3.2-rc.1` (released byte-identically as `0.3.2` on
2026-12-17) passed Stage B from the same egress as 0.3.1 Stage B (like-for-like):
external `/micropayment/intro` median **447 ms (p95 594)** vs 0.3.1's 648 ms
(p95 696); prod server handler median **345 ms** vs 560 ms; syd handler median
**332 ms** vs 656 ms. Valkey established connections stayed steady at **1 per
host** (no per-request growth). A live 1-sat payment settled (HTTP 200,
`PAYMENT-RESPONSE` with the payment hash and no `payer`), and the identical
replay was refused (`402 replay_rejected`) on both demo hosts. Ten unpaid
challenges produced ten distinct 533-character invoices with one constant
`requestHash`; no 5xx and no mint timeouts. See
`mdf-reference-server-0-3-2-live-acceptance-2026-12-17`.

## 0.3.1 — a cheap and bounded lnbtc mint path

_Released 2026-12-17. Tests: 413 passing, 0 failing (`bun run test`)._

Server-only release: no spec change. Every unpaid challenge still gets a fresh
BOLT11 invoice bound to the request, exactly as `exact`/`lnbtc` requires. What
changed is what one unpaid request costs, and what happens when the wallet
misbehaves.

Measured on the demo (`mdf-mint-on-intent-phase1-2026-12-14`,
`mdf-reference-server-0-3-1-live-acceptance-2026-12-16`): the `lnbtc` 402 went
from a **1,774 ms median (p95 1,887 ms)** to **648 ms median (p95 696 ms)**.
The Stage B measurement used a different egress IP from Phase 1, so it is not
strictly like-for-like; the server-side handler time was **525–586 ms** across
the ten mints. In Phase 1, ~1.6 s of each unpaid Lightning 402 was the mint
itself: a fresh WebSocket handshake to the configured relays on every request
(Phase 1 inferred Alby's two public relays without reading the URI). The old
10 s response timeout only bounded the worst case; now the pooled socket to a
relay beside the hub removes the handshake and the distance, and
`mint_timeout_ms` caps the worst case at 2 s.

Live acceptance on the `0.3.1-rc.1` image, released byte-identically as `0.3.1`
on 2026-12-17: a live 1-sat Lightning payment settled (HTTP 200,
`PAYMENT-RESPONSE` with the payment hash and no `payer`), and an identical
replay was refused (`402 replay_rejected`) on both demo hosts, proving the
shared Valkey replay store. Ten unpaid challenges produced ten distinct
533-character invoices with one constant `requestHash`, no 5xx and no mint
timeouts. See `mdf-reference-server-0-3-1-live-acceptance-2026-12-16`.

### Added

- **Pooled relay connections.** One long-lived WebSocket per relay per process,
  ported from `bitcryptic-gw/x402tip` at `db26969`. Each request is its own REQ
  subscription filtered to its own event id and closed when answered or expired;
  responses are routed by request id before the signature check, the `p`-tag
  predicate and decryption. Every relay is still dialled in parallel, the first
  open connection publishes and the first valid response wins, reconnect backoff
  is 250 ms doubling to 8 s, and in-flight requests are capped at 16.
  (`src/payment/lnbtc/relay.ts`)
- **`lightning.nwc.mint_timeout_ms`** (default `2000`, range 250–60000): a bound
  on the whole `make_invoice` exchange, enforced inside the pool *and* around the
  call in the offer builder, so it survives a future invoice backend. On expiry
  the rail is omitted, the event is counted, and any late invoice is discarded —
  never stored, never offered.
- **`lightning.mint.max_outstanding`** (default `240`, shared across instances):
  the ceiling on minted-but-live invoices. Reservations are pruned at the
  invoice's expiry, adopted to their payment hash after a successful mint, and
  released at settlement. 240 is ~80 s of the global budget at full rate and
  twice what one client can reach inside the 300 s expiry.
- **The global mint budget is shared through Valkey**, so two instances enforce
  one ceiling instead of two. The per-client bucket stays in process memory: it
  is a per-caller DoS guard, and sharing it would let one caller suppress
  everyone. Fail closed — an unreachable store or a script error omits the rail.
  Keys `mdf:lnbtc:mint_budget` and `mdf:lnbtc:outstanding`, one `EVAL` each.
- **`lnbtc` in the attempt log** on every priced request: `offered`,
  `omitted_timeout`, `omitted_capacity`, `omitted_rate_limited`,
  `omitted_degraded`, `omitted_error`, `not_offered_route`.
- **Mint counters in `/health`**: `mints_5m`, `mint_timeouts_5m`, `omitted_5m` by
  reason, `outstanding`, `max_outstanding`, `breaker`. Counts only — no secrets,
  no invoices, no client addresses.
- **`src/config/validate.ts`**: validate a candidate `mdf.yaml` with the server's
  own loader, without starting it. `bun run src/config/validate.ts <path>`.
- **`deploy/nwc-relay-filter.sh`**: rewrite an NWC URI to name exactly one relay,
  in place, preserving mode and owner, never printing the URI. Ported from
  x402tip; refuses anything it cannot rebuild safely.
- **`deploy/RUNBOOK-0.3.1.md`**: the relay choice, the ACL grant, the new
  connections, the URI swap, the recreate order and the rollback.

### Changed

- **Mint failures feed the invoice breaker.** A timeout or error from
  `make_invoice` calls `recordFailure`, so the next 402 does not pay the same
  timeout; a successful mint closes it. The breaker's probe now proves recovery
  with **one probe mint**, not `get_info` alone: `get_info` is a trivial reply
  that a stalled wallet still answers, so closing on it would flap the rail.
  The probe invoice is only created while the breaker is open.
- **`/health` agrees with the 402.** An open breaker now reports the rail as
  `degraded` in `rails[]` and in the new `lnbtc` block, instead of `ok` while
  every offer omitted it.
- `requireSecret()` reads through the injectable secret reader, so a test can
  load a live lnbtc runtime without root. No production behaviour change.

### Fixed

- The `<Registry>` link in `deploy/reference/*.xml` named the Docker Hub repo
  deleted in #106; it now points at `bitcryptic/mdf-reference-server`.

## 0.3.0 — x402 v2, spec 0.3.1

The payment layer is rewritten for x402 v2. This is a **hard cut**: there is no
v1 mode, `X-PAYMENT` is not read, and the L402 JSON/HMAC token is gone.

### Added

- **Multi-rail pricing.** A price entry is a list of rails, each with its own
  atomic amount in its own units (micro-USDC on `eip155`, millisatoshis on
  `lnbtc`). Every configured rail for a path appears in the 402's `accepts[]`;
  a degraded rail is omitted and the others are unaffected. If no rail can be
  offered the response is `503` + `Retry-After`, never a 402 with an empty
  `accepts[]`. (`src/payment/{rails,offers}.ts`)
- **`/mdf.json` generated from `mdf.yaml`**, so the document and the 402 agree by
  construction. It is rendered from *configured* rails only: a degraded or
  rate-limited rail stays declared and is omitted only from the offer.
  (`src/config/mdf-json.ts`)
- **lnbtc rail** (`exact` on `lnbtc:000000000019d6689c085ae165831e93`):
  NWC `make_invoice` with a description hash and an exact expiry, NIP-44 v2,
  request binding (`http:1`), local preimage verification, and a **shared,
  durable replay store** (`SET network:payment_hash NX EX …` in Valkey) — the
  scheme's requirement for one receiver served by more than one instance.
- **Valkey-backed token store** (hash-only: `SHA-256("mdf-token-v1:"‖id‖secret)`,
  256-bit secret, constant-time compare). `token_store: valkey | memory` is
  required with no default; `memory` logs a startup warning. The store is
  probed (`AUTH` + `PING`) **before** a token payment is settled: mints settle
  first and issue second, so a store that is down at issue time would take the
  payer's money and return nothing (observed in Stage B acceptance — one 0.1
  test-USDC payment settled against an unauthenticated store before this fix).
- **Token issuance is idempotent on the payment.** A settled payment whose token
  write failed leaves a pending record keyed by `(network, from, nonce)` on
  eip155 or `(network, payment_hash)` on lnbtc, bound to a hash of the exact
  `PAYMENT-SIGNATURE` and to the section it was paid for. Retrying the **same**
  signature on the token endpoint issues the token without verifying or settling
  again (a 503 carries `Retry-After: 5`); once a token exists the payment is
  refused, so one payment never buys two credentials, and the same signature
  cannot be re-targeted at another section.
- **Trusted-proxy client keying** for the invoice-mint budget: `X-Real-IP` is
  trusted only from `server.trusted_proxies`, must be a single IP literal, and
  `X-Forwarded-For` is never read.
- **Per-rail `/health`**: `rails[]`, `token_store`, `replay_store`, and the 0.2.7
  `lightning` block while that rail is degraded. HTTP stays 200 while a rail is
  degraded. Both stores are probed as a request would use them (AUTH plus a
  cheap command on the authenticated connection) and report
  `{"status":"unavailable","category":"auth"|"unreachable"}` — a health check
  that skipped AUTH is how a password failure once looked like a healthy store.
- **Payment-attempt log** (`payment_attempt`): one JSON line per priced request,
  fixed field set, header names only, coarse outcome classes.
- **Vendored 402 schema** (`src/payment/schemas/mdf-402.schema.json`, from
  `bitcryptic-gw/mdf@v0.3.1`, hash recorded in the test) replacing the test-time
  fetch from spec `main`.

### Changed

- **402 is an x402 v2 `PaymentRequired`**: MDF fields live under
  `extensions.mdf.info` (`version`, `source_bytes`, `expires_at`,
  `price_summary`, `auth_endpoint` for a token tier). The body **is** the
  object and `PAYMENT-REQUIRED` is the base64 of its exact bytes.
- **Facilitator topology**: an ordered list of v2 legs called directly over the
  tailnet (`facilitator.legs`), never the v1 pool at `x402.bitcryptic.com`.
  Failover only on a transport error before `/verify` answers; the answering leg
  is pinned for `/settle`, which never fails over and is never retried.
- **`settlement_pending`** is reconciled against the transaction the facilitator
  returned, and accepted only with a matching USDC `Transfer` (asset, `from`,
  `payTo`, exact `value`) or `authorizationState(from, nonce) == true`; anything
  else fails closed with 503.
- **Config model**: `{amount, currency, chain}` and the fixed sats/USD rate are
  gone; secrets are file-mounted only (`/run/secrets/{wallet_address,nwc_uri,valkey_password}`,
  directory overridable with `MDF_SECRETS_DIR` for local runs); an eip155 asset
  must be in the vendored per-network table, which also supplies the EIP-712
  domain (`"USD Coin"` on 8453, `"USDC"` on 84532).
- **Order of operations** in `verifyPayment`: offer → `PAYMENT-SIGNATURE` →
  rail match → verify → settle → serve. A mismatch is classified
  (`unsupported_rail`, `wrong_amount`, `wrong_recipient`) without calling the
  facilitator.
- `X-MDF-Price` / `X-MDF-Currency` now report the **first configured rail** in
  its atomic unit; the authoritative price set is `accepts[]` / `/mdf.json`.

### Removed

- The L402 path: `WWW-Authenticate: L402`, macaroon parsing, the HMAC token
  secret, and `payment.endpoint` (use `auth.endpoint`).
- `src/auth/auth.ts` (replaced by `src/auth/token-store.ts`).
- The fixed `1000 sats/USD` conversion and `auth.price_threshold`.
- The v1 facilitator `chains` registry and the settled-payment fallback that
  ignored expiry, resource or amount (#52).

### Routes

- New `/showcase/**` → `content/showcase/dual-rail.md`: Base mainnet USDC
  `20000` (0.02) **and** lnbtc `20000` msat (20 sat). Config-only to change.

### Tests

**339 passing, 0 failing** (baseline `d2784de`: 363 cases, 361 passing, 2 red).
Every removed case is mapped to its replacement in
`docs/STAGE-B-TEST-ACCOUNTING.md`, including all 58 L402 cases and the 14 v1
x402 cases. The 2 known `402-schema` failures are fixed, not carried forward.
