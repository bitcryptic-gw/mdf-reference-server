# Reference server 0.3.1 — deploy runbook

**For:** Gary. **Written by:** OC, 2026-12-14; corrected 2026-12-16 after the live deploy.
**Image:** `bitcryptic/mdf-reference-server:0.3.1` (byte-identical retag of the live-accepted `0.3.1-rc.1`; digest below).
**Scope:** the `lnbtc` mint path only. No spec change, no client change, no
change to USDC, free content or the token tier.

The one-sentence version: **give the demo one relay next to Alby Hub, point each
instance's NWC connection at it, and add the two new config keys.** That is what
turns a 1.7 s unpaid Lightning 402 into a few hundred milliseconds.

Everything here is Gary's to run. The rc.1 image was pre-pulled on `unraid-syd` only
and nothing else was changed.

## Corrections after the live deploy (2026-12-16)

These are the places where the deploy differed from this runbook, or where a
step was incomplete. Each is folded into the relevant section below too.

- **ACL:** no `hosts` alias. Grant by existing tailnet node names:
  `{ "src": ["mdf-server-syd","mdf-server-prod"], "dst": ["x402tip-relay-syd"], "ip": ["tcp:7777"] }`.
- **SSH targets:** the containers have no `sshd`. SSH to the Unraid hosts
  (`root@unraid-syd`, `root@unraid-public`) and use `docker exec`. The relay
  reachability check runs **inside** the container, because the ACL source is
  the container's tailnet identity. Container names are `mdf-server-syd`
  (lowercase) and `MDF-Server-Prod` (mixed case).
- **Validate command:** the loader requires `content.dir` to exist, so mount
  `content/` as well as `mdf.yaml` and `data/`, plus the **four individual
  secret files** (`nwc_uri`, `oracle_pubkey`, `valkey_password`,
  `wallet_address`) — not the whole `secrets/` directory, which would also
  expose the rollback copy.
- **Merge order and drift:** the drift checker compares repo `main` against
  both hosts and hashes `mdf.yaml` **including comments**. Any `mdf.yaml` change
  must land on `main` and on both hosts, byte-identical apart from the `legs`
  order, on the same day, or the checker goes red. Merge the PR before or with
  the config change, not after.
- **Kuma:** the new `/health` block contains the literal key
  `omitted_5m.degraded`, so any inverted-keyword `degraded` monitor goes red.
  Use `"status":"degraded"`, or for lnbtc only
  `"rail":"lnbtc:000000000019d6689c085ae165831e93","status":"degraded"`.
- **Install hygiene:** use one temp-file name per host, or finish each host's
  install before filtering the next URI. A mistyped `scp` target can otherwise
  land one host's credential on the other.
- **Rollback:** the 0.2.9 rollback is retired (its token was deleted
  2026-11-14 and the 0.3.0 connections were revoked 2026-12-16). The rollback
  for 0.3.1 is the 0.3.0 digest, with the same `mdf.yaml` and the current
  connections.

---

## 0. Before you start

| thing | value |
|---|---|
| Image | `bitcryptic/mdf-reference-server:0.3.1` (same digest as `0.3.1-rc.1`) |
| Image digest | `sha256:b03776aad6976e0812077d75d28abf57c87ddc50e5482ee7deab971a6498ba65` (multi-arch index; amd64 `sha256:6f58a49f…`, arm64 `sha256:7e5e6ae2…`) |
| Rollback image | `bitcryptic/mdf-reference-server@sha256:60afaa2732304116369ae761009a0ca00f69c65c6c4054da723ad9f3a6815e44` (0.3.0) |
| Hosts | `mdf-server-syd` (unraid-syd, tailnet 100.83.122.107), `MDF-Server-Prod` (unraid-public, tailnet `mdf-server-prod`, 100.126.109.83) |
| Relay | `x402tip-relay-syd` on unraid-syd (already exists for x402tip), tailnet node, tcp:7777 |
| Relay created by | x402tip's 2026-12-08 cutover; the hub already lists it in `RELAY` |

**SSH targets:** the containers have no `sshd`. SSH to the Unraid hosts
(`root@unraid-syd`, `root@unraid-public`) and run in-container commands with
`docker exec` using the exact container names `mdf-server-syd` (lowercase) and
`MDF-Server-Prod` (mixed case).

**Do these in order.** Steps 1–5 are non-destructive: the old connections and URI
files stay in place until step 9's acceptance passes.

---

## 1. The relay choice

**Recommended: reuse `x402tip-relay-syd`.** It already runs on unraid-syd, the
hub's host; it is already in the hub's `RELAY` list; the x402tip work already
measured it (57 ms connect, 318 ms `make_invoice`). The demo's NWC clients publish
to it over the tailnet and the hub subscribes over the Docker network, which is
exactly the topology x402tip runs.

Trade-off, in four lines:

| | reuse x402tip's relay | dedicated MDF relay |
|---|---|---|
| containers to run | none new | one more (strfry, ~40 MB) |
| failure domain | **shared with x402tip**: a relay restart affects both products' minting | independent |
| ACL work | one grant (step 2) | one grant **and** a new tailnet node with its own key |
| upgrade path | one image to keep patched | two |

Reuse it. If the shared failure domain becomes a problem, the fix is a second
strfry on the same host and a hub `RELAY` that lists both — the client URI still
names one relay (`deploy/nwc-relay-filter.sh` enforces that), and the hub does the
fallback.

**Do not add a second relay to the client URI.** The client publishes on every
relay it is given and the first valid response wins, but two sockets means two
handshakes and a tail-latency lottery; the hub's `RELAY` list is where redundancy
belongs.

---

## 2. Tailnet ACL grant

The two demo nodes need tcp:7777 to the relay, and nothing broader. Use the
existing tailnet node names directly — **no `hosts` alias** and no tag:

```jsonc
"grants": [
  // …existing grants unchanged…

  // NEW: the demo's NWC clients reach the relay that sits next to Alby Hub.
  // Nothing else. No tag, so adding a future demo node is an explicit act.
  { "src": ["mdf-server-syd", "mdf-server-prod"], "dst": ["x402tip-relay-syd"], "ip": ["tcp:7777"] }
]
```

Notes:

- The relay's own side already permits `tag:x402tip-app` and `tag:monitoring` to
  tcp:7777; this grant is additive and does not widen those.
- The relay has no public port and no TLS certificate. `ws://` on the tailnet is
  the intended transport, and `nwc-uri.ts` accepts it.
- The containers have no `sshd`, so SSH to the Unraid host and run the check
  **inside** the container (the ACL source is the container's tailnet identity):

  ```bash
  ssh root@unraid-syd "docker exec mdf-server-syd wget -qO- -T 5 --header='Accept: application/nostr+json' http://x402tip-relay-syd:7777"
  ssh root@unraid-public "docker exec MDF-Server-Prod wget -qO- -T 5 --header='Accept: application/nostr+json' http://x402tip-relay-syd:7777"
  ```

  Each should print a NIP-11 JSON document (`"name":"x402tip relay"`, description
  "Tailnet-only NIP-47 relay for x402tip's Alby Hub"). A timeout means the grant
  or the name is wrong; stop here.

---

## 3. Two new Alby Hub connections

One per instance, so either can be revoked alone. In Alby Hub → Connections →
New, then edit permissions:

| setting | value |
|---|---|
| name | `mdf-server-syd-0.3.1`, `MDF-Server-Prod-0.3.1` |
| scopes | **`make_invoice`** and **`get_info`** |
| budget | none |
| pay / send | **none** |
| other methods | none |

`get_info` is not optional. Without it the hub returns no node pubkey, the rail
has no `payTo` until an invoice happens to be minted, and the 402 omits `lnbtc`
while `/health` looks fine. That is `x402tip-payee-latch-2026-12-08`, reproduced
on a real connection. The server refuses to start if the connection grants
*more* than the invoice-minting allowlist, so an over-permissioned connection
fails loudly — but an under-permissioned one is quiet, which is why it is in the
table.

Do not create these connections until step 2 passes: Alby Hub stamps its `RELAY`
list into the pairing URI **at creation time**, and the URI is what step 4
filters.

---

## 4. Filter the URI to one relay

The pairing URI the hub gives you names every relay in `RELAY`. Reduce it to the
one the demo should use, **without ever printing it**:

```bash
# On the Mac. pbpaste keeps the URI out of shell history.
# Use a per-host temp name (e.g. /tmp/nwc_uri.syd.new) and finish that host's
# install before filtering the next URI.
pbpaste > /tmp/nwc_uri.syd.new
chmod 600 /tmp/nwc_uri.syd.new

deploy/nwc-relay-filter.sh /tmp/nwc_uri.syd.new ws://x402tip-relay-syd:7777
# prints: 1      (the resulting relay count; never the URI)
```

The filter refuses (exit 1, file untouched) on anything it cannot rebuild safely:
not an NWC URI, no `relay=` to replace, not exactly one 64-hex `secret=`, or a
replacement URL that could smuggle a second parameter. Its tests are in
`src/deploy-nwc-relay-filter.test.ts`.

---

## 5. Install the URI on each host, host to host

Copy the filtered file to the host **without pasting it into a chat, an issue, a
libby record or shell history**. SSH goes to the Unraid hosts (`unraid-syd`,
`unraid-public`), not the containers. Use one temp-file name per host, and finish
one host's install before filtering the next URI — a mistyped `scp` target can
otherwise land one host's credential on the other.

```bash
# syd
scp /tmp/nwc_uri.syd.new root@unraid-syd:/tmp/nwc_uri.syd.new
ssh root@unraid-syd '
  set -e
  d=/mnt/cache/appdata/mdf-reference-server/secrets
  cp -p "$d/nwc_uri" "$d/nwc_uri.0.3.0"          # rollback copy, same owner+mode
  install -o root -g 1000 -m 640 /tmp/nwc_uri.syd.new "$d/nwc_uri"
  rm -f /tmp/nwc_uri.syd.new
  stat -c "%U:%G %a %s" "$d/nwc_uri"             # expect root:1000 640 <len>
'
rm -f /tmp/nwc_uri.syd.new

# prod (only after syd is complete; filter its own URI into a distinct temp name)
# deploy/nwc-relay-filter.sh /tmp/nwc_uri.prod.new ws://x402tip-relay-syd:7777
scp /tmp/nwc_uri.prod.new root@unraid-public:/tmp/nwc_uri.prod.new
ssh root@unraid-public '
  set -e
  d=/mnt/cache/appdata/MDF-Server-Prod/secrets
  cp -p "$d/nwc_uri" "$d/nwc_uri.0.3.0"
  install -o root -g 1000 -m 640 /tmp/nwc_uri.prod.new "$d/nwc_uri"
  rm -f /tmp/nwc_uri.prod.new
  stat -c "%U:%G %a %s" "$d/nwc_uri"
'
rm -f /tmp/nwc_uri.prod.new
```

`root:1000` mode 640 is not cosmetic: the server runs as uid 1000 and a 600 root
file makes the container refuse to start.

**Do not delete `nwc_uri.0.3.0` until acceptance passes** (step 9). It is the
one-file rollback for the credential.

---

## 6. `mdf.yaml`: the two new keys

`mdf.yaml` in this repo already carries them for syd. Add the same block to prod
(which differs only in the order of `facilitator.legs`):

```yaml
lightning:
  # …
  mint:
    global_per_minute: 180
    global_burst: 60
    per_client_per_minute: 24
    per_client_burst: 8
    max_outstanding: 240      # NEW: shared ceiling on live invoices
  nwc:
    mint_timeout_ms: 2000     # NEW: the whole make_invoice, connect included
```

**Validate against the 0.3.1 loader before syncing, on either host.** The loader
requires `content.dir` to exist, so mirror the live mounts: `mdf.yaml`,
`content/` and `data/` read-only, plus the **four individual secret files**
(`nwc_uri`, `oracle_pubkey`, `valkey_password`, `wallet_address`) — not the
whole `secrets/` directory, which would also expose `nwc_uri.0.3.0`.

```bash
ssh root@unraid-syd '
  docker run --rm --network none \
    -v /mnt/cache/appdata/mdf-reference-server/mdf.yaml:/app/mdf.yaml:ro \
    -v /mnt/cache/appdata/mdf-reference-server/content:/app/content:ro \
    -v /mnt/cache/appdata/mdf-reference-server/data:/app/data:ro \
    -v /mnt/cache/appdata/mdf-reference-server/secrets/nwc_uri:/run/secrets/nwc_uri:ro \
    -v /mnt/cache/appdata/mdf-reference-server/secrets/oracle_pubkey:/run/secrets/oracle_pubkey:ro \
    -v /mnt/cache/appdata/mdf-reference-server/secrets/valkey_password:/run/secrets/valkey_password:ro \
    -v /mnt/cache/appdata/mdf-reference-server/secrets/wallet_address:/run/secrets/wallet_address:ro \
    --entrypoint bun \
    bitcryptic/mdf-reference-server:0.3.1 \
    run /app/src/config/validate.ts /app/mdf.yaml
'
# expect: config ok: … rails: … lnbtc: enabled (lnbtc:…) · token store: valkey
```

`--network none` means the check cannot touch Valkey or the wallet. Repeat with
prod's path (`MDF-Server-Prod`) and prod's `mdf.yaml` (validate the file
**before** copying it into place, e.g. mount `/tmp/mdf.yaml`).

**Merge order and drift.** The drift checker compares repo `main` against both
hosts and hashes `mdf.yaml` **including comments**. Any `mdf.yaml` change must
land on `main` and on both hosts, byte-identical apart from the `legs` order, on
the same day, or the checker goes red. Merge the PR before or with the config
change, not after — "merge last" does not work for drift-tracked files.

**Sync both hosts the same day, syd first.** A host running 0.3.1 with 0.3.0's
config is fine (the new keys default to exactly these values); a host running
0.3.0 with 0.3.1's config is *also* fine (unknown keys are ignored by a config
without them), so the order only affects which host gets the latency win first.

**Drift checker: no fleet-ops change needed.** `manifest.sh` canonicalises only
the `oracle.pubkey` placeholder and the order of `legs:`, then hashes the whole
file. The new keys hash identically on both hosts, so the digests match. The
checker stays green **provided both hosts get the same values and comments** —
if you tune `max_outstanding` or `mint_timeout_ms` on one host, change both or
expect drift.

---

## 7. Recreate: syd first, then prod

The templates need only the image tag changed (`0.3.1`); there is no new
mount, no new port and no new env var. The repository copies are
`deploy/reference/my-mdf-server-{syd,prod}.0.3.1.xml`, with `Repository`
`bitcryptic/mdf-reference-server:0.3.1` — keep every other field.

The image is already pulled on syd. On prod, pull before recreating:

```bash
ssh root@unraid-public 'docker pull bitcryptic/mdf-reference-server:0.3.1'
```

Recreate **syd** through the Unraid Docker UI (never `docker run`), then check:

```bash
ssh root@unraid-syd 'docker exec mdf-server-syd wget -qO- http://127.0.0.1:3000/health'
curl -sS https://mdf-demo.bitcryptic.com/health
```

Expect `"version":"0.3.1"`, `rails[]` all `ok`, and a new `lnbtc` block with
`"breaker":"ok"`.

Then recreate **prod** the same way and re-check with
`ssh root@unraid-public 'docker exec MDF-Server-Prod wget -qO- http://127.0.0.1:3000/health'`
and the public URL.

---

## 8. What to expect after

- `/health` on each host gains the `lnbtc` block:
  `mints_5m`, `mint_timeouts_5m`, `omitted_5m`, `outstanding`, `max_outstanding`,
  `breaker`. Watch `mint_timeouts_5m` stay at 0 and `outstanding` track traffic
  (it should sit near zero on a quiet site, and never approach 240).
- An unpaid `GET /micropayment/intro` should drop from ~1.7 s to a few hundred
  milliseconds from the same vantage. If it does not, check, in order: the ACL
  (step 2), whether the URI really names one relay (`deploy/nwc-relay-filter.sh`
  refuses otherwise), and whether the hub's `RELAY` still contains the relay.
- Kuma: `lnbtc offered`, `lnbtc ok` and `lightning health` should stay green. The
  x402tip relay monitor is unaffected — the relay does not care who subscribes.
  **Keyword monitors:** the new `/health` block contains the literal key
  `omitted_5m.degraded`, so any inverted-keyword `degraded` monitor goes red
  (the heartbeat reads "200 - OK, but keyword is present"). Use
  `"status":"degraded"` for the any-degraded monitor, or for lnbtc only
  `"rail":"lnbtc:000000000019d6689c085ae165831e93","status":"degraded"`.
  `/health` is compact JSON, so the keywords contain no spaces.

---

## 9. Acceptance, and then the old connections

1. Ten unpaid requests to each of `/docs/getting-started`, `/premium/deep-dive`
   and `/micropayment/intro` (4 s apart on the Lightning route), from the same
   egress as the Phase 1 measurement: report median/p95, invoice uniqueness
   (length + last 16 characters) and `requestHash` constancy, with the `/health`
   counters before and after.
2. One live 1-sat payment from Gary's wallet: confirm the 200, `PAYMENT-RESPONSE`,
   a replay refused on **both** hosts, and the attempt log showing
   `lnbtc: offered` then `settled`.
3. Only after both pass: revoke `mdf-server-syd` and `MDF-Server-Prod` (the 0.3.0
   connections) in Alby Hub, and delete `nwc_uri.0.3.0` on both hosts.

---

## 10. Rollback

The 0.2.9 rollback is retired: its token was deleted 2026-11-14 and the 0.3.0
connections were revoked 2026-12-16. **The rollback for 0.3.1 is the 0.3.0
digest** `bitcryptic/mdf-reference-server@sha256:60afaa2732304116369ae761009a0ca00f69c65c6c4054da723ad9f3a6815e44`,
with the same `mdf.yaml` and the current connections: recreate the container on
that digest. 0.3.0 ignores the two new config keys, so the same `mdf.yaml` works
on both versions — that is deliberate, and it makes the rollback one step.

The credential rollback copies (`nwc_uri.0.3.0`) and the old relay URIs are
removed in step 9; there is no credential-only rollback after acceptance.

**ACL:** remove the one grant.
