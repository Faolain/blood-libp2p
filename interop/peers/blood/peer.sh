#!/bin/sh
# Slot for the Blood peer: same command line and events as the others (interop/README.md).
# Build a binary here at bin/peer, or point BLOOD_PEER at one.
exec "${BLOOD_PEER:-$(dirname "$0")/bin/peer}" "$@"
