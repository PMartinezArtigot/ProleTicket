#!/usr/bin/env bash
# Run after Express starts and before launching the workers. No transactions or imports.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
fail() { printf 'STOP  %s\n' "$*" >&2; exit 1; }
for command in curl jq pg_isready npm; do
  command -v "$command" >/dev/null || fail "Missing command: $command"
done
test -f "$root/apps/api/package.json" || fail "Install this file under ProleTicket/scripts."
pg_isready -q -h 127.0.0.1 -p 5432 -d proleticket -U proleticket_app -t 3 ||
  fail "PostgreSQL is unavailable. Try sudo service postgresql start."
echo "OK    PostgreSQL is accepting connections on port 5432."

rpc() {
  local data
  data=$(jq -cn --arg method "$1" --argjson params "$2" '{jsonrpc:"2.0",id:1,method:$method,params:$params}')
  curl -fsS --max-time 6 http://127.0.0.1:8545 -H 'Content-Type: application/json' -d "$data" |
    jq -er 'if .error then error("RPC failure") else .result end'
}
chain=$(rpc eth_chainId '[]') || fail "Hardhat RPC unavailable on port 8545."
[[ "$chain" == "0x7a69" ]] || fail "Expected chain 31337. Check the process on port 8545."
[[ "$(rpc hardhat_getAutomine '[]')" == true ]] || fail "The issuance worker requires Hardhat automining."
genesis=$(rpc eth_getBlockByNumber '["0x0",false]' | jq -er '.hash | ascii_downcase') ||
  fail "Cannot read block zero."
[[ "$genesis" =~ ^0x[0-9a-f]{64}$ ]] || fail "Invalid genesis hash."
timestamp=$(rpc eth_getBlockByNumber '["latest",false]' | jq -er '.timestamp') ||
  fail "Cannot read the latest block time."
[[ "$timestamp" =~ ^0x[0-9a-fA-F]{1,12}$ ]] || fail "Invalid block timestamp."
lag=$(( $(date +%s) - timestamp ))
echo "OK    Hardhat 31337, automining enabled. Wall time minus block time: ${lag}s."
if (( lag > 60 || lag < -60 )); then
  echo "NOTE  Clocks differ by over a minute. Check the latest block time if a sale window looks wrong."
fi

api=http://127.0.0.1:3001/api
curl -fsS --max-time 8 "$api/health" | jq -e 'type == "object" and (has("error") | not)' >/dev/null ||
  fail "API health failed. Check npm run dev in apps/api and its database connection."
echo "OK    Express health responded on port 3001."

# These files are hints on failure. The app's own validators honor configured path overrides.
diagnose_manifests() {
  for file in "$root"/deployments/local/{event-managers,event-managers-v2,ticket-passes}.json; do
    if [[ ! -r "$file" ]]; then
      echo "NOTE  Default manifest missing: ${file##*/}. Check any configured path override." >&2
    elif ! jq -e '.status == "READY" and .inFlight == null' "$file" >/dev/null; then
      echo "NOTE  Check incomplete ${file##*/} and reconcile pending transactions before redeploying." >&2
    elif ! jq -e --arg genesis "$genesis" '(.genesisBlockHash | ascii_downcase) == $genesis' "$file" >/dev/null; then
      echo "NOTE  Genesis mismatch in default ${file##*/}. Check for a reset or the wrong node." >&2
    fi
  done
}
if ! curl -fsS --max-time 25 "$api/blockchain/versioned/health" |
  jq -e '.status == "READY" and .chainId == 31337 and (.deployments | length == 4)
      and all(.deployments[]; .deploymentVerified == true and .administratorAuthorized == true)
      and ([.deployments[] | [.contractVersion,.variant]] | sort) ==
          [[1,"ERC1155"],[1,"ERC721"],[2,"ERC1155"],[2,"ERC721"]]' >/dev/null; then
  diagnose_manifests
  fail "Manager health failed. Check the API log before starting workers."
fi
echo "OK    Four versioned manager deployments verified."
if ! (cd "$root/apps/api" && npm run ticket-deployments:check); then
  diagnose_manifests
  fail "Ticket verification failed. Check the registry and deployment generation."
fi
echo "OK    Both ticket deployments verified. Start each worker once and check its startup log."
echo "      Signer keys, minter grants, worker locks and browser login are separate checks."
