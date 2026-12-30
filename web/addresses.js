import { peerIdFromString } from './values.js'
import { multiaddr } from './multiaddr.js'
import { isNetworkAddress, tryNetConfig, isPrivate, isLinkLocal, isLoopback, isIPv4, ipAddress, matches } from './net.js'
import { tracked } from './util.js'

const forever = 8640000000000000
const fresh = () => ({ verified: false, expires: 0 })
// Both answer whether the address was confirmed before.
function confirm (entry, ttl) {
  const was = entry.verified
  Object.assign(entry, { verified: true, expires: Date.now() + ttl, lastVerified: Date.now() })
  return was
}
function unconfirm (entry, ttl) {
  const was = entry.verified
  Object.assign(entry, { verified: false, expires: Date.now() + ttl })
  return was
}
const row = (multiaddr, type, { verified, expires, lastVerified }) => ({ multiaddr, verified, type, expires, lastVerified })
const anyOf = (list, fn) => list.map(fn).some(Boolean)
const onIP = config => config?.type === 'ip4' || config?.type === 'ip6'

class Transports {
  constructor (metrics) { this.map = tracked(metrics, 'libp2p_address_manager_transport_addresses') }
  #key (ma) {
    const config = tryNetConfig(ma)
    return config ? `${config.host}-${config.port}-${config.protocol}` : String(ma)
  }
  #entry (ma, verified = false) {
    const key = this.#key(ma)
    if (!this.map.has(key)) this.map.set(key, { ...fresh(), verified })
    return this.map.get(key)
  }
  has (ma) { return this.map.has(this.#key(ma)) }
  get (ma, ttl) {
    if (isPrivate(ma)) return row(ma, 'transport', { verified: true, expires: Date.now() + ttl, lastVerified: Date.now() })
    return row(ma, 'transport', this.#entry(ma, !isNetworkAddress(ma)))
  }
  confirm (ma, ttl) { return confirm(this.#entry(ma), ttl) }
  unconfirm (ma, ttl) { return unconfirm(this.#entry(ma), ttl) }
}

class Observed {
  constructor (metrics, max) {
    this.map = tracked(metrics, 'libp2p_address_manager_observed_addresses')
    this.max = max
  }
  has (ma) { return this.map.has(String(ma)) }
  add (ma) { if (this.map.size < this.max && !isPrivate(ma) && !isLinkLocal(ma)) this.map.set(String(ma), fresh()) }
  all () { return [...this.map].map(([ma, entry]) => row(multiaddr(ma), 'observed', entry)) }
  remove (ma) {
    const was = this.map.get(String(ma))?.verified ?? false
    this.map.delete(String(ma))
    return was
  }
  confirm (ma, ttl) {
    if (!this.has(ma)) this.map.set(String(ma), fresh())
    return confirm(this.map.get(String(ma)), ttl)
  }
}

// Names under which others reach an address of ours over TLS
class Names {
  constructor (metrics) { this.map = tracked(metrics, 'libp2p_address_manager_dns_mappings') }
  #of (ma) {
    const config = tryNetConfig(ma)
    const host = (onIP(config) && config.sni) || config?.host
    return [...this.map.values()].filter(m => m.domain === host)
  }
  has (ma) { return this.#of(ma).length > 0 }
  add (domain, ips) {
    for (const ip of ips) {
      const verified = isPrivate(ipAddress(ip))
      this.map.set(ip, { domain, verified, expires: verified ? forever - Date.now() : 0, lastVerified: verified ? forever - Date.now() : undefined })
    }
  }
  remove (domain) {
    const gone = [...this.map].filter(([, m]) => m.domain === domain)
    for (const [ip] of gone) this.map.delete(ip)
    return gone.some(([, m]) => m.verified)
  }
  confirm (ma, ttl) { return anyOf(this.#of(ma), m => confirm(m, ttl)) }
  unconfirm (ma, ttl) { return anyOf(this.#of(ma), m => unconfirm(m, ttl)) }
  // The named address takes the place of the numeric one.
  apply (rows) {
    return rows.map(r => {
      const mapping = this.map.get(tryNetConfig(r.multiaddr)?.host)
      const parts = r.multiaddr.getComponents()
      const tls = parts.findIndex((c, i) => c.name === 'tls' && parts[i + 1]?.name !== 'sni')
      if (!mapping || tls < 0) return r
      parts.splice(tls + 1, 0, { name: 'sni', code: 449, value: mapping.domain })
      return row(multiaddr(parts), 'dns-mapping', mapping)
    })
  }
}

// Ports of a router that lead to an address of ours
class Ports {
  constructor (metrics) { this.map = tracked(metrics, 'libp2p_address_manager_ip_mappings') }
  #of (ma, exact) {
    const { type, host, port, protocol } = tryNetConfig(ma) ?? {}
    if (!onIP({ type })) return []
    return [...this.map.values()].flat().filter(m => m.externalIp === host && (!exact || (m.externalPort === port && m.protocol === protocol)))
  }
  has (ma) { return this.#of(ma).length > 0 }
  add (ip, port, externalIp, externalPort, protocol) {
    const key = `${ip}-${port}-${protocol}`
    this.map.set(key, [...this.map.get(key) ?? [], { externalIp, externalPort, protocol, ...fresh() }])
  }
  remove (ma) {
    const gone = this.#of(ma, true)
    for (const [key, list] of this.map) {
      const left = list.filter(m => !gone.includes(m))
      if (left.length) this.map.set(key, left)
      else this.map.delete(key)
    }
    return gone.some(m => m.verified)
  }
  confirm (ma, ttl) { return anyOf(this.#of(ma), m => confirm(m, ttl)) }
  unconfirm (ma, ttl) { return anyOf(this.#of(ma, true), m => unconfirm(m, ttl)) }
  all (rows) {
    return rows.flatMap(({ multiaddr: ma }) => {
      const config = tryNetConfig(ma)
      if (!onIP(config)) return []
      return (this.map.get(`${config.host}-${config.port}-${config.protocol}`) ?? []).map(m => {
        const parts = ma.getComponents().map(({ name, code, value }) =>
          /^ip[46]$/.test(name) ? ipAddress(m.externalIp).getComponents()[0]
            : name === m.protocol ? { name, code, value: String(m.externalPort) } : { name, code, value })
        return row(multiaddr(parts), 'ip-mapping', m)
      })
    })
  }
}

export class AddressManager {
  #components
  #listen
  #announce
  #append
  #hidden
  #filter
  #ttl
  #retry
  #seen = new Set()
  #transports
  #observed
  #names
  #ports
  #timer
  constructor (components, init = {}) {
    const set = name => new Set((init[name] ?? []).map(String))
    this.#components = components
    this.#listen = (init.listen ?? []).map(String)
    this.#announce = set('announce')
    this.#append = set('appendAnnounce')
    this.#hidden = set('noAnnounce')
    this.#filter = init.announceFilter ?? (addrs => addrs)
    this.#ttl = init.addressVerificationTTL ?? 600000
    this.#retry = init.addressVerificationRetry ?? 300000
    this.#transports = new Transports(components.metrics)
    this.#observed = new Observed(components.metrics, init.maxObservedAddresses ?? 10)
    this.#names = new Names(components.metrics)
    this.#ports = new Ports(components.metrics)
    for (const type of ['transport:listening', 'transport:close']) components.events.addEventListener(type, () => this.#changed())
  }
  get [Symbol.toStringTag] () { return '@libp2p/address-manager' }
  start () {}
  stop () { clearTimeout(this.#timer) }
  #changed () {
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      const { peerStore, peerId, logger } = this.#components
      peerStore.patch(peerId, { multiaddrs: this.getAddresses().map(ma => this.#bare(ma)) })
        .catch(err => { logger.forComponent('libp2p:address-manager').error('error updating addresses - %e', err) })
    }, 1000)
  }
  #bare (ma) {
    const { peerId } = this.#components
    const id = ma.getComponents().findLast(c => c.name === 'p2p')?.value
    return id != null && peerId.equals(peerIdFromString(id)) ? ma.decapsulate('/p2p/' + peerId) : ma
  }
  getListenAddrs () { return this.#listen.map(a => multiaddr(a)) }
  getAnnounceAddrs () { return [...this.#announce].map(a => multiaddr(a)) }
  getAppendAnnounceAddrs () { return [...this.#append].map(a => multiaddr(a)) }
  getObservedAddrs () { return this.#observed.all().map(a => a.multiaddr) }
  addObservedAddr (addr) {
    const config = tryNetConfig(addr)
    const place = `${config?.host} ${config?.port}`
    if (!onIP(config) || this.#seen.has(place)) return
    if (this.#seen.size >= 1024) this.#seen.delete(this.#seen.values().next().value)
    this.#seen.add(place)
    const ma = this.#bare(addr)
    if (!this.#ports.has(ma) && !this.#names.has(ma)) this.#observed.add(ma)
  }
  confirmObservedAddr (addr, { type, ttl = this.#ttl } = {}) {
    const ma = this.#bare(addr)
    const known = []
    if (type === 'transport' || this.#transports.has(ma)) known.push(this.#transports.confirm(ma, ttl))
    if (type === 'dns-mapping' || this.#names.has(ma)) known.push(this.#names.confirm(ma, ttl))
    if (type === 'ip-mapping' || this.#ports.has(ma)) known.push(this.#ports.confirm(ma, ttl))
    if (type === 'observed' || this.#observed.has(ma)) {
      known.push(this.#mapped(ma) ? this.#ports.confirm(ma, ttl) : this.#observed.confirm(ma, ttl))
    }
    if (known.includes(false)) this.#changed()
  }
  removeObservedAddr (addr, { ttl = this.#retry } = {}) {
    const ma = this.#bare(addr)
    const known = [this.#observed.remove(ma), ...[this.#transports, this.#names, this.#ports].map(list => list.has(ma) && list.unconfirm(ma, ttl))]
    if (known.includes(true)) this.#changed()
  }
  // A public address where others see the only listener of that kind comes from a port mapping.
  #mapped (ma) {
    const config = tryNetConfig(ma)
    if (config?.type !== 'ip4' || isPrivate(ma) || this.#ports.has(ma)) return false
    const kinds = [a => matches.ws(a) || matches.wss(a), matches.tcp, matches.quic]
    for (const kind of kinds.filter(kind => kind(ma))) {
      const listeners = this.#components.transportManager.getListeners()
        .filter(l => l.getAddrs().some(a => kind(a) && tryNetConfig(a)?.type === 'ip4'))
      const own = listeners.length === 1 && listeners[0].getAddrs().filter(a => !isLoopback(a)).at(-1)
      if (!own) continue
      const { host, port } = tryNetConfig(own) ?? {}
      if (port == null) return false
      this.#observed.remove(ma)
      this.#ports.add(host, port, config.host, config.port, config.protocol)
      return true
    }
    return false
  }
  getAddresses () {
    const found = new Map()
    for (const { multiaddr: ma, verified } of this.getAddressesWithMetadata()) {
      if (verified && !this.#hidden.has(String(ma)) && !this.#hidden.has(String(this.#bare(ma)))) found.set(String(ma), ma)
    }
    const self = String(this.#components.peerId)
    return this.#filter([...found.values()].map(ma => ma.getComponents().at(-1)?.value === self ? ma : ma.encapsulate('/p2p/' + self)))
  }
  #given (addrs) {
    if (addrs.length) for (const listener of this.#components.transportManager.getListeners()) listener.updateAnnounceAddrs?.(addrs)
    return addrs.map(ma => row(ma, 'announce', { verified: true, expires: Date.now() + this.#ttl, lastVerified: Date.now() }))
  }
  getAddressesWithMetadata () {
    const announced = this.#given(this.getAnnounceAddrs())
    if (announced.length) return announced
    const rows = [
      ...this.#components.transportManager.getAddrs().map(ma => this.#transports.get(ma, this.#ttl)),
      ...this.#given(this.getAppendAnnounceAddrs()),
      ...this.#observed.all()
    ]
    return this.#names.apply([...rows, ...this.#ports.all(rows)])
  }
  addDNSMapping (domain, addresses) { this.#names.add(domain, addresses) }
  removeDNSMapping (domain) { if (this.#names.remove(domain)) this.#changed() }
  addPublicAddressMapping (internalIp, internalPort, externalIp, externalPort = internalPort, protocol = 'tcp') {
    this.#ports.add(internalIp, internalPort, externalIp, externalPort, protocol)
    const prefix = `${ipAddress(externalIp)}/${protocol}/${externalPort}`
    for (const ma of this.getObservedAddrs()) if (String(ma).startsWith(prefix)) this.#observed.remove(ma)
  }
  removePublicAddressMapping (internalIp, internalPort, externalIp, externalPort = internalPort, protocol = 'tcp') {
    if (this.#ports.remove(multiaddr(`${ipAddress(externalIp)}/${protocol}/${externalPort}`))) this.#changed()
  }
}
