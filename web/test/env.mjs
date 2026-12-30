import { readFile } from 'node:fs/promises'
// Node's fetch cannot read a file URL. Preserve the browser loader unchanged.
const fetch = globalThis.fetch
const modules = new URL('../libp2p', import.meta.url).href
globalThis.fetch = (url, ...rest) => url?.href?.startsWith(modules) && url.href.endsWith('.wasm')
  ? readFile(url).then(data => new Response(data))
  : fetch(url, ...rest)
