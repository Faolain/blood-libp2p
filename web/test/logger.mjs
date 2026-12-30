// What the loggers print and hand to `onLog`: the same page function with js-libp2p's module and ours.
import { withPages } from './pages.mjs'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

async function scenario ([module, peer]) {
  localStorage.debug = 'early:*'
  const out = {}
  const lines = []
  const plain = x => typeof x === 'string' ? x.replaceAll(/\/(plugins|index)\.js/g, '').replaceAll(/\+\d+ms/g, '+0ms') : x
  console.debug = (...args) => lines.push(args.map(plain))
  const a = await import(module)
  const take = () => lines.splice(0)
  out.early = [a.enabled('early:x'), a.enabled('late')]
  a.enable('test:*,-test:quiet:*,other')
  out.stored = localStorage.debug
  out.enabled = ['test:a', 'test:quiet:b', 'test', 'other', 'other:x', 'no:*'].map(n => a.enabled(n))
  const seen = []
  const options = { onLog: (...args) => { seen.push(args.map(plain)) } }
  const log = a.logger('test:one', options)
  const bytes = Uint8Array.of(0, 0, 1, 2, 250)
  const id = a.peerIdFromString(peer)
  log('hello')
  log('all %b %t %m %p %c %k %a %j %s %d %% end', bytes, bytes, bytes, id, id.toCID(), '/key', '/ip4/1.2.3.4', { a: 1 }, 'text', 5)
  log('nothing %b %p %e', null, undefined, null)
  log('odd %j', (() => { const o = {}; o.o = o; return o })())
  log({ not: 'text' })
  log('%c mine', 'color: red')
  const err = Object.assign(Error('broken'), { stack: 'Error: broken\n  at one\n  at two' })
  log('failed %e', err)
  log('failed %e', Object.assign(Error('broken'), { stack: 'at one\nat two' }))
  log('failed %e', Object.assign(Error('broken'), { stack: undefined }))
  const many = new AggregateError([err, Object.assign(new AggregateError([]), { stack: 'none', message: '' })], 'many')
  many.stack = 'AggregateError: many'
  log('failed %e', many)
  log(err)
  out.diff = typeof log.diff
  out.lines = take()
  out.seen = seen.splice(0)
  log.error('oh %s', 'no')
  log.trace('never')
  log.newScope('deep')('scoped')
  a.logger('test:quiet:x', options)('never')
  a.logger('nobody', options)('never')
  out.scopes = [take(), seen.splice(0)]
  a.enable('test:*,test:one:trace')
  a.logger('test:one').trace('traced')
  out.trace = take()
  const members = a.logger('test:members')
  out.members = [members.namespace, members.color, members.enabled, typeof members.extend, typeof members.destroy, members.error.namespace, members.trace.enabled]
  members.enabled = false
  members('never')
  members.enabled = true
  a.disable()
  members('forced')
  const more = members.extend('more')
  more.enabled = true
  more('extended')
  out.forced = take()
  members.log = (...args) => lines.push(['own', ...args.map(plain)])
  members('own way')
  out.own = [take(), localStorage.debug === undefined]
  a.enable('*')
  a.defaultLogger(options).forComponent('d')('x')
  a.prefixLogger('p', options).forComponent('d')('x')
  a.peerLogger(id).forComponent('d')('x')
  a.peerLogger(id, { ...options, prefixLength: 5, suffixLength: 6 }).forComponent('d')('x')
  out.makers = [take(), seen.splice(0)]
  return out
}
let bad = 0
await withPages(async (browser, open) => {
  const results = []
  for (const module of ['/plugins.js', '/index.js']) {
    const page = await open()
    try { results.push(await page.evaluate(scenario, [module, '12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEp'])) } finally { await page.close() }
  }
  for (const name of Object.keys(results[0])) {
    const same = isDeepStrictEqual(results[0][name], results[1][name])
    if (!same) bad++
    console.log(browser, name, same ? 'same' : `DIFFERS\n  js   ${JSON.stringify(results[0][name])}\n  ours ${JSON.stringify(results[1][name])}`)
  }
})
assert.equal(bad, 0)
