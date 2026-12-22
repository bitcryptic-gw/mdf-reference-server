# Reference server 0.3.3 — deploy runbook

**For:** Gary. **Written by:** OC, 2026-12-22.
**Image:** `bitcryptic/mdf-reference-server:0.3.3-rc.1` for the Stage B deploy
(the final `0.3.3` tag is a byte-exact retag after live acceptance; the digest is
recorded in the `mdf-reference-server-0-3-3-rc-1-2026-12-22` record).
**Scope:** the store-down mint-gate label and regression tests/docs only. No spec
change, no behaviour change, no client change, no change to USDC, free content,
the token tier, `mdf.yaml`, content, secrets, the Alby Hub connections, the
tailnet ACL, Kuma or Healthchecks.

The one-sentence version: **recreate the two existing containers on the 0.3.3
image, syd first, then prod.** Everything else stays exactly as the 0.3.2
deployment left it.

---

## 0. Before you start

| thing | value |
|---|---|
| Image | `bitcryptic/mdf-reference-server:0.3.3-rc.1` (Stage B); final `:0.3.3` is the same digest after promotion |
| Rollback image | `bitcryptic/mdf-reference-server@sha256:e494a98e5a25a2650e860af34b91d9f07e117df2cd8496b40b3364c5c7b632dd` (0.3.2) |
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

Config validation on the host — no-start check with the 0.3.3 loader. The loader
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
    bitcryptic/mdf-reference-server:0.3.3-rc.1 \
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

Expect `"version":"0.3.2"`, rails `ok`, `lnbtc.breaker: ok`.

---

## 2. Recreate: syd first, then prod

The reference templates are
`deploy/reference/my-mdf-server-{syd,prod}.0.3.3.xml` (Repository
`bitcryptic/mdf-reference-server:0.3.3`; for the rc Stage B run set the
Repository tag to `:0.3.3-rc.1`). Only the **Repository tag** changes; there is
no new mount, no new port, no new env var and no new config key.

The rc image is pre-pulled on `unraid-syd`; recreate **syd** through the Unraid
Docker UI first (never `docker run`), then check:

```bash
ssh root@unraid-syd "docker exec mdf-server-syd wget -qO- http://127.0.0.1:3000/health"
```

Expect `"version":"0.3.3"`, `version` from the image tag, `rails[]` all `ok`,
`replay_store` and `token_store` `ok`, `lnbtc.breaker: ok`, `mint_timeouts_5m: 0`,
and the `omitted_5m` block carrying `store_unavailable` after `error`.

On `unraid-public`, pull before recreating:

```bash
ssh root@unraid-public 'docker pull bitcryptic/mdf-reference-server:0.3.3-rc.1'
```

Recreate **prod** through the Unraid Docker UI the same way, then check:

```bash
ssh root@unraid-public "docker exec MDF-Server-Prod wget -qO- http://127.0.0.1:3000/health"
curl -sS https://mdf-demo.bitcryptic.com/health
```

**Mixed-version window is expected and safe.** Between the two recreates one
host runs 0.3.2 and the other 0.3.3 against the same Valkey; there is no store
layout or behaviour change, so they share one budget and one cap. Do not make
any `mdf.yaml` edit during this window.

---

## 3. What changed / what to expect

- **Store-down mint gate has its own label.** When the shared Valkey store is
  unreachable or errors, the attempt log records `lnbtc: omitted_store_unavailable`
  (previously `omitted_capacity`) and `/health` counts it in
  `omitted_5m.store_unavailable` (new key appended after the existing keys;
  their order is unchanged). A genuine cap/budget refusal stays
  `omitted_capacity` / `omitted_5m.capacity`; `limited` is unchanged.
- **Behaviour is unchanged.** Fail closed: `lnbtc` omitted, an lnbtc-only route
  answers `503` with `Retry-After: 5`, and the EVM rail is unaffected. One
  awaited Valkey gate `EVAL` per unpaid offer is unchanged.
- Mint-store health still distinguishes `ok` / `auth` / `unreachable`; replay
  and token stores are unchanged. **Kuma needs no change:** its monitors match
  `"status":"degraded"` and the lnbtc-rail fragment, not `omitted_5m` or
  `capacity`.
- Regression tests only for the `exact`/`lnbtc` issuance ordering; no
  production behaviour change. README/CHANGELOG doc-id correction only.
- No `mdf.yaml`, content, ACL, secret, connection or template-mount changes.

Stage B acceptance (label checks with Valkey down/recovered, genuine capacity,
and paid/replay end-to-end, plus Kuma/drift) is a separate brief after Gary
reviews this rc.

---

## 4. Rollback

Recreate both containers on the 0.3.2 digest with the same `mdf.yaml` and the
current connections:

`bitcryptic/mdf-reference-server@sha256:e494a98e5a25a2650e860af34b91d9f07e117df2cd8496b40b3364c5c7b632dd`

No credential, config or ACL change is needed for rollback; 0.3.2 uses the same
Valkey keys and data layout, so a rollback needs no store change.

---

## 5. After acceptance

Once Stage B passes, the final `0.3.3` tag is a byte-exact retag of the
accepted rc digest (no rebuild), and the Unraid templates may be switched from
`:0.3.3-rc.1` to `:0.3.3` whenever convenient (cosmetic; same bytes). That
promotion is Gary's, as with 0.3.1 and 0.3.2.
