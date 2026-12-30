import { error } from './values.js'

export function bounded (fn, signal, timeout) {
  return new Promise((resolve, reject) => {
    const abort = () => finish(reject, signal.reason)
    const timer = setTimeout(() => finish(reject, error('TimeoutError')), timeout)
    function finish (done, value) {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      done(value)
    }
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(fn).then(value => finish(resolve, value), err => finish(reject, err))
  })
}
