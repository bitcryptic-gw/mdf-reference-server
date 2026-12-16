#!/usr/bin/env bash
# mdf-nwc-relay-filter.sh — replace an NWC URI's relays with exactly one URL.
#
# Why: Alby Hub builds a connection's pairing URI from its RELAY list at creation
# (api/api.go), and the hub's RELAY list is widened to include a relay next to
# it. The hub reaches that relay on a Docker network; the app hosts reach it on
# the tailnet. This makes the app-side URI without anyone hand-editing a secret,
# and without the URI ever being printed, pasted or logged.
#
# Ported from bitcryptic-gw/x402tip deploy/x402tip-nwc-relay-filter.sh (the same
# script that made that relay cutover mechanical).
#
#   mdf-nwc-relay-filter.sh <uri-file> <replacement-relay-url>
#
# Every relay= parameter is replaced by exactly one relay=<replacement>, and any
# other parameter (secret, lud16) is kept in order. The file is rewritten in
# place with its mode and owner preserved, atomically.
#
# Output: a single line, the resulting relay count. Never the URI, never a
# parameter value.
#
# Refuses (exit 1, file untouched) when:
#   - the file is not a nostr+walletconnect:// URI with a 64-hex pubkey,
#   - it has no relay= parameter (nothing to replace),
#   - it does not have exactly one valid 64-hex secret= parameter,
#   - the replacement is not a ws:// or wss:// URL that is safe to put in a
#     query (no ?, #, &, %, space),
#   - the rebuilt URI does not end up with exactly one relay.
#
# Exit 2 on usage.

set -uo pipefail

usage() {
  echo "usage: $(basename "$0") <uri-file> <relay-url>" >&2
  exit 2
}

[ "$#" -eq 2 ] || usage
file=$1
relay=$2

if [ ! -f "$file" ]; then
  echo "filter: no such file" >&2
  exit 1
fi

# The replacement URL: ws(s), a host, an optional port, an optional path. The
# character class is deliberately narrow so the value cannot introduce a second
# query parameter or fragment. Percent sequences are refused: an already-encoded
# URL would be double-decoded by the client.
if ! [[ "$relay" =~ ^wss?://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$ ]]; then
  echo "filter: replacement must be a plain ws:// or wss:// URL (host[:port][/path])" >&2
  exit 1
fi

# Trim CR/LF only: a URI is one line, but trailing whitespace is common.
uri=$(tr -d '\r\n' < "$file")

case "$uri" in
  nostr+walletconnect://*) ;;
  *)
    echo "filter: not an NWC URI" >&2
    exit 1
    ;;
esac

base=${uri%%\?*}
query=${uri#*\?}
if [ "$query" = "$uri" ]; then
  echo "filter: NWC URI has no query string" >&2
  exit 1
fi

if ! [[ "$base" =~ ^nostr\+walletconnect://[0-9a-f]{64}$ ]]; then
  echo "filter: NWC URI has no valid 64-hex wallet pubkey" >&2
  exit 1
fi

relays=0
secrets=0
secret_shape=0
kept=()

IFS='&' read -r -a parts <<< "$query"
for part in "${parts[@]}"; do
  [ -n "$part" ] || continue
  key=${part%%=*}
  case "$key" in
    relay)
      relays=$((relays + 1))
      ;;
    secret)
      secrets=$((secrets + 1))
      [[ "${part#*=}" =~ ^[0-9a-f]{64}$ ]] && secret_shape=$((secret_shape + 1))
      kept+=("$part")
      ;;
    *)
      kept+=("$part")
      ;;
  esac
done

if [ "$relays" -lt 1 ]; then
  echo "filter: no relay parameter to replace" >&2
  exit 1
fi
if [ "$secrets" -ne 1 ] || [ "$secret_shape" -ne 1 ]; then
  echo "filter: expected exactly one 64-hex secret parameter" >&2
  exit 1
fi

rebuilt="$base?relay=$relay"
for part in "${kept[@]}"; do
  rebuilt="$rebuilt&$part"
done

# Belt and braces: the rebuilt URI must carry exactly one relay.
count=$(printf '%s' "$rebuilt" | grep -o 'relay=' | wc -l | tr -d ' ')
if [ "$count" -ne 1 ]; then
  echo "filter: result does not have exactly one relay" >&2
  exit 1
fi

# Write atomically, preserving the source's mode and owner. `cp -p` copies both
# onto the temp file (owner only where the caller is allowed to set it, which is
# the same rule that governs the source). mv replaces the inode.
dir=$(dirname -- "$file")
tmp=$(mktemp "$dir/.nwc-filter.XXXXXX") || {
  echo "filter: cannot create a temp file next to the URI" >&2
  exit 1
}
trap 'rm -f "$tmp"' EXIT
if ! cp -p -- "$file" "$tmp"; then
  echo "filter: cannot preserve the file's mode and owner" >&2
  exit 1
fi
if ! printf '%s\n' "$rebuilt" > "$tmp"; then
  echo "filter: write failed" >&2
  exit 1
fi
if ! mv -f -- "$tmp" "$file"; then
  echo "filter: replace failed" >&2
  exit 1
fi
trap - EXIT

printf '%s\n' "$count"
