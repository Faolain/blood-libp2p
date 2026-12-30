import './env.mjs'
import { registerHooks } from 'node:module'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// Specs of the js-libp2p release that package.json names, unchanged, with our modules in place of the source files that they test. Its
// source is expected in ~/work/js-VERSION.
const { devDependencies: { libp2p: release } } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const root = pathToFileURL(`${homedir()}/work/js-${release}/packages/`)
const ours = {
  libp2p: {
    'src/index.ts': '../index.js',
    ...Object.fromEntries(['address-manager/index', 'components', 'connection', 'connection-manager/address-sorter', 'connection-manager/connection-pruner',
      'connection-manager/dial-queue', 'connection-manager/index', 'connection-manager/reconnect-queue', 'connection-manager/resolvers/index', 'connection-manager/utils',
      'connection-monitor', 'random-walk', 'registrar', 'transport-manager', 'upgrader'].map(name => [`src/${name}.ts`, 'internal.js']))
  },
  'peer-store': { 'src/index.ts': 'internal.js', 'src/utils/dedupe-addresses.ts': 'internal.js' }
}
const packages = Object.entries(ours).map(([name, files]) => {
  const base = new URL(name + '/', root)
  return { base: base.href, files: new Map(Object.entries(files).map(([from, to]) => [new URL(from, base).href, new URL(to, import.meta.url).href])) }
})
registerHooks({
  resolve (name, context, next) {
    const from = packages.find(p => context.parentURL?.startsWith(p.base))
    if (from) {
      if (!name.startsWith('.')) return next(name, { ...context, parentURL: import.meta.url })
      const url = from.files.get(new URL(name, context.parentURL).href)
      if (url && context.parentURL.startsWith(from.base + 'test/')) return { shortCircuit: true, url }
    }
    return next(name, context)
  },
  // Node only strips types, and some of these files have enums and namespaces.
  load (url, context, next) {
    if (!url.startsWith(root.href) || !url.endsWith('.ts')) return next(url, context)
    const source = ts.transpile(readFileSync(fileURLToPath(url), 'utf8'), { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext })
    return { shortCircuit: true, format: 'module', source }
  }
})
const specs = {
  libp2p: ['registrar/protocols', 'registrar/registrar', 'registrar/errors', 'transports/transport-manager', 'upgrading/upgrader', 'connection/index', 'connection-monitor/index',
    'connection-manager/index', 'connection-manager/dial-queue', 'connection-manager/connection-pruner', 'connection-manager/connection-gater', 'connection-manager/reconnect-queue',
    'connection-manager/resolvers', 'connection-manager/utils', 'core/random-walk', 'core/core', 'core/events', 'core/get-public-key', 'core/listen', 'core/peer-id', 'core/service-dependencies', 'core/status',
    'addresses/address-manager', 'connection-manager/address-sorter', 'connection-manager/multiaddr-to-ipnet',
    'peer-discovery/peer-discovery', 'peer-routing/peer-routing', 'content-routing/content-routing'],
  'peer-store': ['index', 'save', 'merge', 'patch', 'unchanged-writes', 'utils/dedupe-addresses']
}
const only = process.env.SPECS?.split(',')
for (const [name, files] of Object.entries(specs)) {
  for (const file of files) {
    if (!only || only.includes(name) || only.includes(file)) await import(new URL(name + '/test/' + file + '.spec.ts', root))
  }
}
