#!/bin/sh
# Plain TCP with no libp2p, security or muxer: the floor for `bench`. Same command line, perf only.
exec "$(dirname "$0")/../go/bin/raw" "$@"
