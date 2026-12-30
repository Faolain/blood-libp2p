#!/bin/bash
# From the workspace root after the build in web/README.md, with a Blood peer at interop/peers/blood/bin/peer.
# Runs every group. Known differences from js-libp2p are listed in known.mjs, and only those may be there.
set -u
out=${1:-$(mktemp -d)}
mkdir -p "$out"
echo "Logs in $out"
failed=0
run_group() {
  local name=$1
  shift
  if "$@" > "$out/$name.log" 2>&1; then
    echo "PASS $name"
  else
    echo "FAIL $name"
    failed=1
  fi
}
run_group types web/node_modules/.bin/tsc -p web
run_group public node web/test/public.mjs
run_group boundary node --test web/test/boundary.mjs
run_group parts node --test web/test/parts.mjs
run_group guard node --test web/test/guard.mjs
run_group kad-store node --test web/test/kad-store.mjs
run_group compliance node web/test/suite.mjs compliance
run_group upstream node web/test/suite.mjs upstream
export BROWSERS=chrome,firefox,webkit
run_group sockets env PEERS=js,go,rust,blood node web/test/browser.mjs
run_group sessions env TRANSPORT=webtransport PEERS=blood,go node web/test/browser.mjs
run_group direct env BROWSERS=chrome,webkit TRANSPORT=webrtc-direct PEERS=go,blood,rust,js node web/test/browser.mjs
run_group direct-firefox env RTC_IP="$(hostname -I | cut -d' ' -f1)" BROWSERS=firefox TRANSPORT=webrtc-direct PEERS=go,blood,rust,js node web/test/browser.mjs
run_group relay-init node --test web/test/relay-init.mjs
run_group relay env DESTINATIONS=$BROWSERS node web/test/relay.mjs
run_group calls node web/test/calls.mjs
run_group abandoned node web/test/abandoned.mjs
# It needs sudo for its network namespaces.
run_group restart node web/test/restart.mjs
run_group circuit node web/test/circuit.mjs
run_group oneway node web/test/oneway.mjs
run_group bundlers node web/test/bundlers.mjs
run_group apps node web/test/apps.mjs
run_group helpers node web/test/helpers.mjs
run_group components node web/test/components.mjs
run_group members node web/test/members.mjs
run_group features node web/test/features.mjs
run_group validation node web/test/validation.mjs
run_group pubsub node web/test/pubsub.mjs
run_group wire node web/test/wire.mjs
run_group builtins node web/test/builtins.mjs
run_group dht node web/test/dht.mjs
run_group keys node web/test/keys.mjs
run_group ed25519 node web/test/ed25519.mjs
run_group hostile node web/test/hostile.mjs
run_group secrets node web/test/secrets.mjs
run_group hybrid node web/test/hybrid.mjs
run_group gates node web/test/gates.mjs
run_group misuse node web/test/misuse.mjs
run_group ondemand node web/test/ondemand.mjs
run_group transports node web/test/transports.mjs
run_group logger node web/test/logger.mjs
run_group reach node web/test/reach.mjs
run_group members-services node web/test/members-services.mjs
run_group kad-options node web/test/kad-options.mjs
run_group given node web/test/given.mjs
run_group inventory bash -c "cd web && EVIDENCE='$(realpath "$out")' node test/api.mjs"
run_group table diff -u docs/BROWSER-API.md "$out/inventory.log"
run_group slow node web/test/slow.mjs
run_group unread node web/test/unread.mjs
run_group many node web/test/many.mjs
run_group behind node web/test/behind.mjs
run_group slow-relay env DESTINATIONS=$BROWSERS node web/test/slow-relay.mjs
run_group services node web/test/services.mjs
run_group storage node web/test/storage.mjs
run_group lifetime timeout 300 node web/test/lifetime.mjs
run_group stop node web/test/stop.mjs
run_group queries node web/test/queries.mjs
run_group differential node web/test/compare.mjs
run_group benchmark env TRIALS=3 node web/test/compare.mjs
exit "$failed"
