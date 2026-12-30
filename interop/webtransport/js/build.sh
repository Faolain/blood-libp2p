#!/bin/sh
# Fetches js-libp2p and bundles page.js and datagrams/page.js for the browser. In the VM only.
set -eu
cd "$(dirname "$0")"
npm install --no-audit --no-fund --ignore-scripts
npm install --no-audit --no-fund --ignore-scripts --no-save esbuild
npx esbuild page.js --bundle --format=esm --target=es2022 --define:global=globalThis --outfile=page.bundle.js
cp ../datagrams/page.js datagrams.js
npx esbuild datagrams.js --bundle --format=esm --target=es2022 --define:global=globalThis --outfile=datagrams.bundle.js
