# Reference server 0.3.2 — deploy runbook

**For:** Gary. **Written by:** OC, 2026-12-17.
**Image:** `bitcryptic/mdf-reference-server:0.3.2-rc.1` for the Stage B deploy
(the final `0.3.2` tag is a byte-exact retag after live acceptance; the digest is
recorded in the `mdf-reference-server-0-3-2-rc-1-valkey-gate-2026-12-17` record).
**Scope:** the shared Valkey mint gate only. No spec change, no client change, no
change to USDC, free content, the token tier, `mdf.yaml`, content, secrets, the
Alby Hub connections or the tailnet ACL.

The one-sentence version: **recreate the two existing containers on the 0.3.2
image, syd first, then prod.** Everything else stays exactly as the corrected
0.3.1 deployment left it.

---

## 0. Before you start

| thing | value |
|---|---|
| Image | `bitcryptic/mdf-reference-server:0.3.2-rc.1` (Stage B); final `:0.3.2` is the same digest after promotion |
| Rollback image | `bitcryptic/mdf-reference-server@sha256:b03776aad6976e0812077d75d28abf57c87ddc50e5482ee7deab971a6498ba65` (0.3.1) |
| Hosts | `mdf-server-syd` (unraid-syd, tailnet 100.83.122.107), `MDF-Server-Prod` (unraid-public, tailnet `mdf-server-prod`, 100.126.109.83) |
| Config | **unchanged** — the live `mdf.yaml` on both hosts, same mounts (`mdf.yaml`, `content/`, `data/` read-only for validation, plus the four individual secret files) |
| Connections / ACL | **unchanged** — keep `mdf-server-syd-0.3.1` and `MDF-Server-Prod-0.3.1`, their filtered URIs, and the relay grant |
| Relay | `x402tip-relay-syd` on unraid-syd, tcp:7777 |

**SSH targets:** the containers have no `sshd`. SSH to the Unraid hosts
(`root@unraid-syd`, `root@unraid-public`) and run in-container commands with
`docker exec` using the exact container names `mdf-server-syd` (lowercase) and
`MDF-Server-Prod` (mixed case).

**Do not change:** `mdf.yaml` (drift-tracked against both hosts, comments
included), `content/`, any file under the secrets mount, any Alby Hub connection,
the tailnet ACL, Kuma monitors or Healthchecks. **No `latest` tag.**

---

## 1. Preflight (read-only)

Config validation on the host — no-start check with the 0.3.2 loader. The loader
requires `content.dir` to exist, so mirror the live mounts: `mdf.yaml`, `content/`
and `data/` read-only, plus the **four individual secret files** (`nwc_uri`,
`oracle_pubkey`, `valkey_password`, `wallet_address`) — not the whole secrets
directory; never print a secret.

```bash
# syd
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
    bitcryptic/mdf-reference-server:0.3.2-rc.1 \
    run /app/src/config/validate.ts /app/mdf.yaml
'
# expect: config ok: … · rails: … · lnbtc: enabled (lnbtc:…) · token store: valkey
```

Repeat with prod's path (`/mnt/cache/appdata/MDF-Server-Prod/…`) and the same
image tag. The command is read-only (`--network none`, mounts `:ro`).

Record the current `/health` on both hosts so the recreate has a before/after:

```bash
ssh root@unraid-syd "docker exec mdf-server-syd wget -qO- http://127.0.0.1:3000/health"
ssh root@unraid-public "docker exec MDF-Server-Prod wget -qO- http://127.0.0.1:3000/health"
```

Expect `"version":"0.3.1"`, rails `ok`, `lnbtc.breaker: ok`.

---

## 2. Recreate: syd first, then prod

The reference templates are
`deploy/reference/my-mdf-server-{syd,prod}.0.3.2.xml` (Repository
`bitcryptic/mdf-reference-server:0.3.2`; for the rc Stage B run set the
Repository tag to `:0.3.2-rc.1`). Only the **Repository tag** changes; there is
no new mount, no new port, no new env var and no new config key.

The rc image is pre-pulled on `unraid-syd`; recreate **syd** through the Unraid
Docker UI first (never `docker run`), then check:

```bash
ssh root@unraid-syd "docker exec mdf-server-syd wget -qO- http://127.0.0.1:3000/health"
```

Expect `"version":"0.3.2"`, `version` from the image tag, `rails[]` all `ok`,
`replay_store` and `token_store` `ok`, `lnbtc.breaker: ok`, `mint_timeouts_5m: 0`.

On `unraid-public`, pull before recreating:

```bash
ssh root@unraid-public 'docker pull bitcryptic/mdf-reference-server:0.3.2-rc.1'
```

Recreate **prod** through the Unraid Docker UI the same way, then check:

```bash
ssh root@unraid-public "docker exec MDF-Server-Prod wget -qO- http://127.0.0.1:3000/health"
curl -sS https://mdf-demo.bitcryptic.com/health
```

**Mixed-version window is expected and safe.** Between the two recreates one
host runs 0.3.1 and the other 0.3.2 against the same Valkey; the key names, HASH
fields (`tokens`/`ts`), ZSET members/scores and TTL arithmetic are unchanged, so
they share one budget and one cap. Do not make any `mdf.yaml` edit during this
window.

---

## 3. What changed / what to expect

- One unpaid `lnbtc` 402 makes **one awaited Valkey `EVAL`** (budget + cap in
  one script) on a long-lived pipelined connection: no connect or `AUTH` per
  request. Expected handler ~340 ms on the live hosts (0.3.1: 560 ms prod,
  656 ms syd) and external ~420–430 ms (0.3.1 Stage B: 648 ms).
- `adopt` stays fire-and-forget on the same pooled socket; replay and token
  stores stay on the fresh-connection client (unchanged).
- Capacity refusals no longer consume a budget token.
- Fail-closed is unchanged: store down/auth failure → `lnbtc` omitted
  (`omitted_capacity` for `mint_budget_unavailable`, as in 0.3.1); an
  lnbtc-only route answers 503 + `Retry-After`; the EVM rail is unaffected.
- `/health` shape is unchanged; the mint store health still distinguishes
  `ok` / `auth` / `unreachable`. Kuma monitors need no edit.
- No `mdf.yaml`, content, ACL, secret, connection or template-mount changes.

**As run (2026-12-17, Gary):** the no-start config validation passed on both
hosts with a digest check (`mdf.yaml` and content unchanged), **syd then prod**
were recreated via the Unraid UI (Repository tag only), and `/health` reports
**version 0.3.2** on both hosts. No ACL, secret, connection, `mdf.yaml`,
content or Kuma change was needed.

Stage B acceptance (live requests, paid payment/replay, Kuma/drift/x402tip) is
a separate brief after Gary reviews this rc.

---

## 4. Rollback

Recreate both containers on the 0.3.1 digest with the same `mdf.yaml` and the
current connections:

`bitcryptic/mdf-reference-server@sha256:b03776aad6976e0812077d75d28abf57c87ddc50e5482ee7deab971a6498ba65`

No credential, config or ACL change is needed for rollback; 0.3.1 uses the same
Valkey keys and data layout, so a rollback needs no store change.

---

## 5. After acceptance

Once Stage B passes, the final `0.3.2` tag is a byte-exact retag of the
accepted rc digest (no rebuild), and the Unraid templates may be switched from
`:0.3.2-rc.1` to `:0.3.2` whenever convenient (cosmetic; same bytes). That
promotion is Gary's, as with 0.3.1.
