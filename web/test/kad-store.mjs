// What strangers can have the DHT keep, and what it costs to refuse them
import './env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Records, Providers } from '../kad-store.js'

const HOUR = 3600000
const enc = s => new TextEncoder().encode(s)
const value = enc('value')
const logger = { forComponent: () => Object.assign(() => {}, { trace () {} }) }
function memory () {
  const kept = new Map()
  const store = {
    kept, scans: 0, broken: false,
    async get (key) { if (!kept.has(String(key))) throw Object.assign(Error('Not Found'), { name: 'NotFoundError' }); return kept.get(String(key)) },
    async has (key) { return kept.has(String(key)) },
    async put (key, value) { await null; if (store.broken) throw Error('broken'); kept.set(String(key), value) },
    async delete (key) { kept.delete(String(key)) },
    async * query ({ prefix }) { store.scans++; for (const [key, value] of [...kept]) if (key.startsWith(prefix)) { await null; yield { key, value } } },
    async * queryKeys ({ prefix }) { for (const key of [...kept.keys()]) if (key.startsWith(prefix)) yield key }
  }
  return store
}
// Time that only moves when it is told to
function clock (t) {
  let now = 1.8e12
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['Date'], now })
  return ms => { now += ms; t.mock.timers.setTime(now) }
}
const records = async store => { const all = new Records({ datastore: store }, { datastorePrefix: '/dht' }); await all.load(); return all }
const providers = async store => { const all = new Providers({ datastore: store, logger }, { datastorePrefix: '/dht', logPrefix: 'x' }); await all.load(); return all }
const full = { name: 'QueueFullError' }
// Fills what is left, with as many strangers as it takes, and says how many entries that were.
async function fill (add, each) {
  for (let n = 0; ; n++) try { await add(n, 'stranger ' + Math.floor(n / each)) } catch (err) { assert.equal(err.name, 'QueueFullError'); return n }
}
const fillRecords = (all, label) => fill((n, peer) => all.accept(enc(`/x/${label} ${n}`), value, label + peer), 128)

test('a peer over its own quota costs no look at the store', async t => {
  const pass = clock(t)
  const store = memory()
  const all = await records(store)
  for (let i = 0; i < 128; i++) await all.accept(enc('/x/' + i), value, 'greedy')
  for (let i = 0; i < 5; i++) { await assert.rejects(all.accept(enc('/x/more' + i), value, 'greedy'), full); pass(HOUR) }
  assert.equal(store.scans, 0)
  await all.accept(enc('/x/1'), value, 'greedy')
  await all.accept(enc('/x/other'), value, 'another')
  await fillRecords(all, 'rest')
  store.scans = 0
  pass(HOUR)
  await assert.rejects(all.accept(enc('/x/more'), value, 'greedy'), full)
  assert.equal(store.scans, 0)
})

test('a full store is looked through once a minute, for all who wait', async t => {
  const pass = clock(t)
  const store = memory()
  const all = await records(store)
  const many = label => Promise.allSettled(Array.from({ length: 20 }, (_, i) => all.accept(enc(`/x/${label} ${i}`), value, label + i))).then(r => r.filter(x => x.status === 'fulfilled').length)
  assert.equal(await fillRecords(all, 'first'), 1024)
  assert.equal(store.scans, 1)
  pass(59000)
  assert.equal(await many('a'), 0)
  assert.equal(store.scans, 1)
  pass(2000)
  assert.equal(await many('b'), 0)
  assert.equal(store.scans, 2)
  // Once all are two days old, there is room for whoever comes.
  pass(49 * HOUR)
  assert.equal(await many('c'), 20)
  assert.equal(store.scans, 3)
  assert.equal(store.kept.size, 20)
  assert.equal(await fillRecords(all, 'second'), 1004)
})

test('every record counts once', async t => {
  const pass = clock(t)
  const store = memory()
  const all = await records(store)
  // Our own, twice each, some of which go again
  for (let i = 0; i < 60; i++) await all.put(enc('/x/own ' + (i % 30)), value)
  pass(49 * HOUR)
  for (let i = 0; i < 10; i++) assert.equal(await all.fresh(enc('/x/own ' + i)), undefined)
  for (let i = 10; i < 30; i++) await all.put(enc('/x/own ' + i), value)
  // The same new one from many at once
  await Promise.all(Array.from({ length: 10 }, (_, i) => all.accept(enc('/x/same'), value, 'peer ' + i)))
  store.broken = true
  for (let i = 0; i < 5; i++) await assert.rejects(all.accept(enc('/x/lost ' + i), value, 'unlucky'), { message: 'broken' })
  store.broken = false
  assert.equal(await fillRecords(all, 'rest'), 1024 - 21)
  assert.equal(store.kept.size, 1024)
  // We are not held to that, and a restart counts anew.
  await all.put(enc('/x/one more'), value)
  await all.load()
  await all.load()
  pass(49 * HOUR)
  assert.equal(await fillRecords(all, 'again'), 1024)
})

test('every provider counts once', async t => {
  const pass = clock(t)
  const store = memory()
  const all = await providers(store)
  const key = n => Uint8Array.of(18, 4, n >> 24, n >> 16, n >> 8, n)
  // Our own, some of which we take back
  for (let i = 0; i < 60; i++) await all.add(key(i % 30), 'me')
  for (let i = 0; i < 10; i++) await all.remove(key(i), 'me')
  await all.remove(key(0), 'me')
  await Promise.all(Array.from({ length: 10 }, () => all.add(key(100), 'eager', { by: 'eager' })))
  store.broken = true
  for (let i = 0; i < 5; i++) await assert.rejects(all.add(key(200 + i), 'unlucky', { by: 'unlucky' }), { message: 'broken' })
  await assert.rejects(all.add(key(100), 'eager', { by: 'eager' }), { message: 'broken' })
  store.broken = false
  assert.deepEqual([all.of(key(200)), all.of(key(100))], [[], ['eager']])
  await all.load()
  await all.load()
  const rest = await fill((n, peer) => all.add(key(1000 + n), peer, { by: peer }), 2048)
  assert.equal(rest, 65536 - 21)
  assert.equal(store.kept.size, 65536)
  pass(HOUR)
  for await (const _ of all.sweep('me', 1000)) { /* ours stay */ }
  assert.equal(store.kept.size, 20)
  // One key has at most twenty, also when all come at once.
  const crowd = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => all.add(key(300), 'late ' + i, { by: 'late ' + i })))
  assert.equal(crowd.filter(r => r.status === 'fulfilled').length, 20)
})
