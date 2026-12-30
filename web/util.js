export const equalBytes = (a, b) => a == null || b == null ? a == b : a.length === b.length && a.every((x, i) => x === b[i]) // eslint-disable-line eqeqeq
export function join (...parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

class Tracked extends Map {
  #metric
  constructor (metric) { super(); this.#metric = metric; metric.update(0) }
  set (key, value) { super.set(key, value); this.#metric.update(this.size); return this }
  delete (key) { const had = super.delete(key); this.#metric.update(this.size); return had }
  clear () { super.clear(); this.#metric.update(0) }
}
// A map whose size the page's metrics show
export const tracked = (metrics, name) => metrics ? new Tracked(metrics.registerMetric(name)) : new Map()

class ProgressEvent extends Event {
  constructor (type, detail) { super(type); this.detail = detail }
}
export const progress = (opts, type, detail) => opts?.onProgress?.(new ProgressEvent(type, detail))
export const both = (...signals) => AbortSignal.any(signals.filter(Boolean))
export function race (promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

// Work that several callers may wait for. It ends early once none of them does.
class Job {
  status = 'queued'
  #waiting = new Set()
  #stop = new AbortController()
  constructor (id, fn, options, left) { Object.assign(this, { id, fn, options, left }) }
  join ({ signal, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const place = { resolve, reject, onProgress, end: () => signal?.removeEventListener('abort', leave) }
      const leave = () => {
        this.#waiting.delete(place)
        reject(signal.reason)
        if (!this.#waiting.size) this.abort(signal.reason)
      }
      if (signal?.aborted) return reject(signal.reason)
      signal?.addEventListener('abort', leave, { once: true })
      this.#waiting.add(place)
    })
  }
  abort (reason) {
    this.#stop.abort(reason)
    if (this.status === 'queued') this.#end('reject', reason)
  }
  #end (how, value) {
    for (const place of this.#waiting) { place.end(); place[how](value) }
    this.#waiting.clear()
    this.status = how === 'resolve' ? 'complete' : 'errored'
    this.left(this)
  }
  async run () {
    this.status = 'running'
    const onProgress = evt => { for (const place of this.#waiting) place.onProgress?.(evt) }
    const { signal } = this.#stop
    try { this.#end('resolve', await race(this.fn({ ...this.options, signal, onProgress }), signal)) } catch (err) { this.#end('reject', err) }
  }
}
export class Queue {
  jobs = []
  #limit
  #serial = 0
  constructor (limit, metrics, name) {
    this.#limit = limit
    metrics?.registerMetricGroup(name, { calculate: () => ({ size: this.jobs.length, running: this.#running, queued: this.jobs.length - this.#running }) })
  }
  get #running () { return this.jobs.filter(job => job.status === 'running').length }
  add (fn, options = {}) {
    const job = new Job(String(++this.#serial), fn, options, () => {
      this.jobs = this.jobs.filter(j => j !== job)
      this.#next()
    })
    const result = job.join(options)
    this.jobs.push(job)
    this.jobs.sort((a, b) => (b.options.priority ?? 0) - (a.options.priority ?? 0))
    this.#next()
    return result
  }
  #next () {
    for (const job of this.jobs) {
      if (this.#running >= this.#limit) return
      if (job.status === 'queued') job.run()
    }
  }
  abort (reason) { for (const job of [...this.jobs]) job.abort(reason) }
}
