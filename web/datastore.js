import { error, bytes, text } from './values.js'

// What stores written for interface-datastore expect of a key
export class Key {
  #path
  constructor (input, clean = true) {
    let path = input instanceof Uint8Array ? text(input) : input
    if (typeof path !== 'string') throw Error('Invalid key, should be String of Uint8Array')
    if (clean) path = '/' + path.replace(/^\//, '').replace(/\/+$/, '')
    if (path[0] !== '/') throw Error('Invalid key')
    this.#path = path
  }
  static withNamespaces (list) { return new Key(list.join('/')) }
  static random () { return new Key(Math.random().toString().slice(2)) }
  static asKey (other) {
    if (typeof other === 'string' || other instanceof Uint8Array) return new Key(other)
    return typeof other?.uint8Array === 'function' ? new Key(other.uint8Array()) : null
  }
  toString () { return this.#path }
  uint8Array () { return bytes(this.#path) }
  get [Symbol.toStringTag] () { return `Key(${this})` }
  list () { return this.#path.split('/').slice(1) }
  namespaces () { return this.list() }
  baseNamespace () { return this.list().at(-1) }
  type () { return this.baseNamespace().split(':').slice(0, -1).join(':') }
  name () { return this.baseNamespace().split(':').at(-1) }
  instance (name) { return new Key(this + ':' + name) }
  parent () { return Key.withNamespaces(this.list().slice(0, -1)) }
  path () { return this.parent().child(new Key(this.type())) }
  child (key) {
    if (this.#path === '/') return key
    return String(key) === '/' ? this : new Key(this.#path + key, false)
  }
  concat (...keys) { return Key.withNamespaces([this, ...keys].flatMap(k => k.namespaces())) }
  reverse () { return Key.withNamespaces(this.list().reverse()) }
  less (key) {
    const [a, b] = [this.list(), key.list()]
    const i = a.findIndex((x, i) => x !== b[i])
    return i < 0 ? a.length < b.length : i < b.length && a[i] < b[i]
  }
  isTopLevel () { return this.list().length === 1 }
  isAncestorOf (key) { return String(key) !== this.#path && String(key).startsWith(this.#path) }
  isDecendantOf (key) { return String(key) !== this.#path && this.#path.startsWith(key) }
}

export class MemoryDatastore {
  #data = new Map()
  async put (key, value, opts) { opts?.signal?.throwIfAborted(); this.#data.set(String(key), value); return key }
  async get (key, opts) {
    opts?.signal?.throwIfAborted()
    const value = this.#data.get(String(key))
    if (value == null) throw error('NotFoundError', 'Not Found')
    return value
  }
  async has (key, opts) { opts?.signal?.throwIfAborted(); return this.#data.has(String(key)) }
  async delete (key, opts) { opts?.signal?.throwIfAborted(); this.#data.delete(String(key)) }
  async * putMany (source, opts) { for await (const { key, value } of source) yield await this.put(key, value, opts) }
  async * getMany (source, opts) { for await (const key of source) yield { key, value: await this.get(key, opts) } }
  async * deleteMany (source, opts) { for await (const key of source) { await this.delete(key, opts); yield key } }
  batch () {
    const steps = []
    return {
      put: (key, value) => { steps.push(opts => this.put(key, value, opts)) },
      delete: key => { steps.push(opts => this.delete(key, opts)) },
      commit: async opts => { for (const step of steps.splice(0)) await step(opts) }
    }
  }
  async * #select (rows, name, q, opts) {
    opts?.signal?.throwIfAborted()
    for (const keep of [...q.prefix == null ? [] : [row => name(row).startsWith(q.prefix)], ...q.filters ?? []]) rows = rows.filter(row => keep(row))
    for (const order of q.orders ?? []) rows.sort(order)
    for (const row of rows.slice(q.offset ?? 0, q.limit == null ? undefined : (q.offset ?? 0) + q.limit)) {
      yield row
      opts?.signal?.throwIfAborted()
    }
  }
  query (q, opts) {
    return this.#select([...this.#data].map(([key, value]) => ({ key: new Key(key), value })), row => String(row.key), q, opts)
  }
  queryKeys (q, opts) { return this.#select([...this.#data.keys()].map(key => new Key(key)), String, q, opts) }
}
