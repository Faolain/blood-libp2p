import { multiaddr, error } from './values.js'

async function query (name, { signal }) {
  let failure
  for (const endpoint of ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve']) {
    signal?.throwIfAborted()
    try {
      const url = new URL(endpoint)
      url.searchParams.set('name', name)
      url.searchParams.set('type', 'TXT')
      const deadline = AbortSignal.timeout(5000)
      const response = await globalThis.fetch(url, {
        headers: { accept: 'application/dns-json' }, credentials: 'omit', redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline
      })
      if (!response.ok) throw error('DNSQueryFailedError')
      const reader = response.body.getReader()
      const data = new Uint8Array(65536)
      let offset = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (offset + value.length > data.length) {
          await reader.cancel()
          throw error('DNSQueryFailedError', 'DNS response too large')
        }
        data.set(value, offset)
        offset += value.length
      }
      const answer = JSON.parse(new TextDecoder().decode(data.subarray(0, offset)))
      if (answer.Status === 3) return { Answer: [] }
      if (answer.Status !== 0) throw error('DNSQueryFailedError')
      return answer
    } catch (err) { signal?.throwIfAborted(); failure = err }
  }
  throw failure
}

export const dnsaddrResolver = {
  canResolve: addr => addr.getComponents().some(c => c.name === 'dnsaddr'),
  async resolve (addr, { dns, signal } = {}) {
    signal?.throwIfAborted()
    const parts = addr.getComponents()
    const host = parts.find(c => c.name === 'dnsaddr')?.value
    if (!host) return [addr]
    const peer = parts.findLast(c => c.name === 'p2p')?.value
    const name = '_dnsaddr.' + host
    const opts = { types: [16], signal }
    let response
    try { response = await (dns ? dns.query(name, opts) : query(name, opts)) } catch (e) {
      if (e.name === 'DNSQueryFailedError' && e.errors?.length && e.errors.every(x => x.name === 'EmptyDNSAnswerError')) return []
      throw e
    }
    signal?.throwIfAborted()
    const out = []
    for (const answer of (response.Answer ?? []).slice(0, 128)) {
      if (answer.type != null && answer.type !== 16) continue
      const value = answer.data.replace(/"\s*"/g, '').replace(/^["'\s]+|["'\s]+$/g, '')
      if (!value.startsWith('dnsaddr=') || value.length > 1032) continue
      const candidate = multiaddr(value.slice(8))
      if (peer && candidate.getComponents().findLast(c => c.name === 'p2p')?.value !== peer) continue
      out.push(candidate)
    }
    return out
  }
}
