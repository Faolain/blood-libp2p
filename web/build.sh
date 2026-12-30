#!/bin/sh
# Writes web/libp2p.wasm, and next to it libp2p-<part>.wasm for each part in link/parts.mjs. Needs LLVM's tools besides Blood.
#
# Blood would link code that no page uses. So link/ir.mjs takes that out of the whole program, and LLVM optimizes the rest
# for size here. build/link/node.wasm is the result before it is split, and names.txt there has
# the function numbers of libp2p.wasm that a browser's stack trace shows.
set -eu
cd "$(dirname "$0")/.."
dir=build/link
mkdir -p $dir
BLOOD_WASM_LD="$PWD/web/wasm-ld" blood build p2p.web --opt z "$@" --target wasm32-unknown-unknown --emit cdylib -o $dir/all.bc

llvm-dis $dir/all.bc -o $dir/all.ll
node web/link/ir.mjs $dir/all.ll $dir/small.ll $dir/lists.json
names () { node -p "const l = JSON.parse(fs.readFileSync('$dir/lists.json')); [$1].flat().join()"; }
public=$(names l.exports,l.runtime)
# What a browser never does, such as TLS, is gone from this one.
opt -passes='internalize,ipsccp,simplifycfg,globaldce' -internalize-public-api-list="$public" $dir/small.ll -S -o $dir/graph.ll
node web/link/guard.mjs $dir/graph.ll $dir/lists.json
opt -passes='internalize,globaldce,default<Oz>' -internalize-public-api-list="$public" $dir/small.ll -o $dir/small.bc
llc -O2 -mattr=+simd128,+bulk-memory,+mutable-globals,+sign-ext,+nontrapping-fptoint -filetype=obj $dir/small.bc -o $dir/small.o
wasm-ld --allow-undefined --export-memory --max-memory=268435456 --gc-sections --stack-first -z stack-size=1048576 --no-entry \
  --export-if-defined=__wasm_call_ctors $(names 'l.exports.map(n => "--export=" + n)' | tr , ' ') -O2 $dir/small.o -o $dir/node.wasm
node web/link/split.mjs $dir/node.wasm $dir/lists.json $dir/libp2p

# Only the main module waits, so only it can be suspended. The passes after that undo what asyncify adds everywhere else.
web/node_modules/.bin/wasm-opt $dir/libp2p.wasm --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int \
  --enable-sign-ext --enable-mutable-globals --asyncify --pass-arg=asyncify-imports@env.web_wait --pass-arg=asyncify-ignore-indirect \
  --simplify-locals-nostructure --reorder-locals --vacuum --duplicate-function-elimination --symbolmap=$dir/names.txt -o web/libp2p.wasm
for part in $dir/libp2p-*.wasm; do cp "$part" web/; done
node --input-type=module <<'JS'
import { readFileSync, readdirSync } from 'node:fs'
const load = file => new WebAssembly.Module(readFileSync('web/' + file))
const imports = file => WebAssembly.Module.imports(load(file)).map(i => i.module + '.' + i.name)
for (const name of imports('libp2p.wasm')) if (!name.startsWith('env.web_')) throw Error('unexpected import ' + name)
const given = new Set(WebAssembly.Module.exports(load('libp2p.wasm')).map(e => 'core.' + e.name))
for (const file of readdirSync('web').filter(f => /^libp2p-.*\.wasm$/.test(f))) {
  for (const name of imports(file)) if (!given.has(name)) throw Error('unexpected import ' + name + ' in ' + file)
}
JS
