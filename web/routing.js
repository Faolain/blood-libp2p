export { bootstrap } from './bootstrap.js'
import { error } from './values.js'
import { deferred } from './stream.js'
import { random } from './host.js'
import { both } from './util.js'

// Each delegate owns its iterator. Keep only one pending read per delegate,
// so a slow provider does not block the first answer from a faster one.
async function * results (routers, method, key, opts, store, complete = async peer => peer) {
  const pending = new Map()
  const seen = new Set()
  const next = it => pending.set(it, Promise.resolve().then(() => it.next()).then(r => ({ it, ...r }), err => ({ it, err })))
  let failure
  try {
    for (const r of routers) {
      try { next(r[method](key, opts)[Symbol.asyncIterator]()) } catch (err) { failure = err }
    }
    while (pending.size) {
      opts?.signal?.throwIfAborted()
      const { it, err, value: found, done } = await Promise.race(pending.values())
      pending.delete(it)
      if (err) { failure = err; continue }
      if (done) continue
      next(it)
      const value = found && await complete(found)
      if (!value) continue
      if (value.multiaddrs.length) await store.merge(value.id, { multiaddrs: value.multiaddrs }, opts)
      if (seen.has(String(value.id))) continue
      seen.add(String(value.id))
      yield value
    }
    if (failure && !seen.size) throw failure
  } finally {
    for (const it of pending.keys()) it.return?.()?.catch?.(() => {})
  }
}

const base36 = data => {
  let n = data.reduce((all, b) => all * 256n + BigInt(b), 0n)
  let out = ''
  for (; n; n /= 36n) out = Number(n % 36n).toString(36) + out
  return '0'.repeat(data.findIndex(b => b) < 0 ? data.length : data.findIndex(b => b)) + out
}
const named = (name, value = String) => ([x], attrs) => ({ ...attrs, [name]: value(x) })
const listed = name => ({ id }, attrs) => ({ ...attrs, [name]: [...attrs[name] ?? [], String(id)] })
// Shows the methods to the page's tracer, if it has one.
function traced (object, metrics, name, methods) {
  for (const [method, [optionsIndex, getAttributesFromArgs, getAttributesFromYieldedValue]] of Object.entries(methods)) {
    const fn = object[method].bind(object)
    object[method] = metrics?.traceFunction(`libp2p.${name}.${method}`, fn, { optionsIndex, getAttributesFromArgs, ...getAttributesFromYieldedValue && { getAttributesFromYieldedValue } }) ?? fn
  }
}

export class PeerRouting {
  #components
  #routers
  #log
  constructor (components, { routers = [] } = {}) {
    this.#components = components
    this.#routers = routers
    this.#log = components.logger.forComponent('libp2p:peer-routing')
    traced(this, components.metrics, 'peerRouting', {
      findPeer: [1, named('peer')], getClosestPeers: [1, named('key', base36), listed('peers')]
    })
  }
  get [Symbol.toStringTag] () { return '@libp2p/peer-routing' }
  #usable (method) {
    if (!this.#routers.length) throw error('NoPeerRoutersError', 'No peer routers available')
    return this.#routers.filter(r => typeof r[method] === 'function')
  }
  async findPeer (id, options) {
    options?.signal?.throwIfAborted()
    const routers = this.#usable('findPeer')
    const { peerId, peerStore } = this.#components
    if (peerId.equals(id)) throw error('QueriedForSelfError', 'Should not try to find self')
    const found = await Promise.any(routers.map(async r => {
      try {
        const peer = await r.findPeer(id, options)
        if (peer) return peer
      } catch (err) { this.#log.error('router failed to find peer - %e', err) }
      throw error('NotFoundError')
    })).catch(() => { throw error('NotFoundError') })
    if (found.multiaddrs.length) await peerStore.merge(found.id, { multiaddrs: found.multiaddrs }, options)
    return found
  }
  async * getClosestPeers (key, options = {}) {
    yield * results(this.#usable('getClosestPeers'), 'getClosestPeers', key, options, this.#components.peerStore, async peer => {
      if (peer.multiaddrs.length) return peer
      try { return await this.findPeer(peer.id, { ...options, useCache: false }) } catch (err) { this.#log.error('could not find peer multiaddrs - %e', err) }
    })
  }
}

export class ContentRouting {
  #components
  #routers
  #started = false
  constructor (components, { routers = [] } = {}) {
    this.#components = components
    this.#routers = routers
    traced(this, components.metrics, 'contentRouting', {
      findProviders: [1, named('cid'), listed('providers')], provide: [1, named('cid')], cancelReprovide: [1, named('cid')],
      put: [2, ([key]) => ({ key: base36(key) })], get: [1, ([key]) => ({ key: base36(key) })]
    })
  }
  get [Symbol.toStringTag] () { return '@libp2p/content-routing' }
  isStarted () { return this.#started }
  start () { this.#started = true }
  stop () { this.#started = false }
  #usable (method) {
    if (!this.#routers.length) throw error('NoContentRoutersError', 'No content routers available')
    return this.#routers.filter(r => typeof r[method] === 'function')
  }
  #running () { if (!this.#started) throw error('NotStartedError') }
  async * findProviders (key, options = {}) { yield * results(this.#usable('findProviders'), 'findProviders', key, options, this.#components.peerStore) }
  async provide (key, options = {}) { await Promise.all(this.#usable('provide').map(r => r.provide(key, options))) }
  async cancelReprovide (key, options = {}) { await Promise.all(this.#usable('cancelReprovide').map(r => r.cancelReprovide(key, options))) }
  async put (key, value, options) {
    this.#running()
    await Promise.all(this.#routers.filter(r => typeof r.put === 'function').map(r => r.put(key, value, options)))
  }
  async get (key, options) {
    this.#running()
    return Promise.any(this.#routers.filter(r => typeof r.get === 'function').map(async r => r.get(key, options)))
  }
}

// Peers met while looking for random places, shared by all who walk at the same time
export class RandomWalk {
  #components
  #log
  #stop = new AbortController()
  #walkers = new Set()
  #walk
  constructor (components) {
    this.#components = components
    this.#log = components.logger.forComponent('libp2p:random-walk')
  }
  get [Symbol.toStringTag] () { return '@libp2p/random-walk' }
  start () { this.#stop = new AbortController() }
  stop () { this.#stop.abort(error('AbortError')) }
  async * walk (options) {
    const signal = both(this.#stop.signal, options?.signal)
    signal.throwIfAborted()
    const walker = {}
    const abort = () => walker.reject(signal.reason)
    signal.addEventListener('abort', abort)
    this.#walkers.add(walker)
    try {
      while (true) {
        // Peers that come before the next request are missed, so little may stand between two. With `then` it is as much as in js-libp2p.
        const next = new Promise((resolve, reject) => Object.assign(walker, { resolve, reject }))
        next.catch(() => {})
        signal.throwIfAborted()
        this.#need?.resolve()
        this.#start()
        yield await next.then(peer => peer)
      }
    } finally {
      signal.removeEventListener('abort', abort)
      this.#walkers.delete(walker)
      if (!this.#walkers.size) this.#walk?.abort(error('AbortError'))
    }
  }
  #need
  #tell (how, value) { for (const w of this.#walkers) w[how](value) }
  #start () {
    if (this.#walk) return
    const walk = this.#walk = new AbortController()
    const signal = both(walk.signal, this.#stop.signal)
    const run = async () => {
      while (this.#walkers.size && !signal.aborted) {
        try {
          for await (const peer of this.#components.peerRouting.getClosestPeers(random(32), { signal })) {
            signal.throwIfAborted()
            this.#need = deferred(signal)
            const { promise } = this.#need
            this.#tell('resolve', peer)
            // A single walker takes its time.
            if (this.#walkers.size === 1) await promise
            else promise.catch(() => {})
          }
        } catch (err) {
          if (!signal.aborted) this.#log.error('random walk errored - %e', err)
          this.#tell('reject', err)
        }
      }
    }
    run().finally(() => { if (this.#walk === walk) this.#walk = undefined })
  }
}
