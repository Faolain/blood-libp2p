import { error, invoke, isPeerId, peerIdFromString } from './values.js'
import { multiaddr, isMultiaddr } from './multiaddr.js'

// What an address says about the network. Null for one such as /webrtc.
/** An address without the peer at its end */
export const bare = ma => String(ma).replace(/\/p2p\/[^/]+$/, '')
export function tryNetConfig (ma) {
  const parts = ma.getComponents()
  const config = {}
  if (parts[0]?.name === 'ip6zone') config.zone = parts.shift().value
  if (['ip4', 'ip6', 'dns', 'dns4', 'dns6', 'dnsaddr'].includes(parts[0]?.name)) {
    const { name, value } = parts.shift()
    config.type = name
    config.host = name === 'dnsaddr' ? '_dnsaddr.' + value : value
  }
  if (!config.host) return null
  if (['tcp', 'udp'].includes(parts[0]?.name)) {
    const { name, value } = parts.shift()
    config.protocol = name
    config.port = Number(value)
  }
  if (parts[0]?.name === 'ipcidr') config.cidr = parts.shift().value
  if (parts[0]?.name === 'tls' && parts[1]?.name === 'sni') config.sni = parts[1].value
  return config
}
export function netConfig (ma) {
  const config = tryNetConfig(ma)
  if (!config) throw error('InvalidParametersError', `Multiaddr ${ma} was not an IPv4, IPv6, DNS, DNS4, DNS6 or DNSADDR address`)
  return config
}
export const isNetworkAddress = ma => tryNetConfig(ma) != null
export const isIPv4 = ip => /^[0-9.]+$/.test(ip)
export const ipAddress = ip => multiaddr(`/ip${isIPv4(ip) ? 4 : 6}/${ip}`)

const onIP = test => ma => {
  const config = tryNetConfig(ma)
  return /^ip[46]$/.test(config?.type) && test(config.host)
}
const privateIP = onIP(ip => invoke((e, ...args) => e.web_codec(17, ...args), ipAddress(ip).bytes)[0] === 1)
export const isPrivate = ma => privateIP(ma) || tryNetConfig(ma)?.host === 'localhost'
export const isLinkLocal = onIP(ip => /^(169\.254\.|fe80)/i.test(ip))
export const isLoopback = onIP(ip => /^(127\.|::1$|::ffff:127\.|::ffff:7f)/i.test(ip))

const matcher = pattern => {
  const expr = new RegExp('^(' + pattern + ')(/p2p)?$')
  return ma => expr.test(ma.getComponents().map(c => '/' + c.name).join(''))
}
const host = '(/ip6zone)?/ip[46]|/dns[46]?|/dnsaddr'
const plain = `(${host})(/tcp|/udp(/quic(-v1)?)?)?`
const secure = '/wss|/tls(/sni)?/ws'
const direct = '/webrtc-direct(/certhash){0,2}'
const session = '/quic-v1/webtransport(/certhash){0,2}'
const dialable = `${plain}(/ws|${secure}|${direct}|${session})?(/p2p)?`
export const matches = {
  tcp: matcher(`(${host})/tcp`),
  quic: matcher(`(${host})/udp/quic-v1`),
  ws: matcher(`${plain}/ws`),
  wss: matcher(`${plain}(${secure})`),
  webRTCDirect: matcher(`(${host})/udp${direct}`),
  webTransport: matcher(`(${host})/udp${session}`),
  circuit: matcher(`(${dialable})?/p2p-circuit`),
  webRTC: matcher(`(${dialable})?(/p2p-circuit)?(/p2p)?/webrtc`)
}

const reliability = ['tcp', 'wss', 'ws', 'webRTC', 'webRTCDirect', 'webTransport']
function rank (ma) {
  const at = reliability.findIndex(name => matches[name](ma))
  return at < 0 ? reliability.length : at
}
export function defaultAddressSorter (addresses) {
  const rows = addresses.map(address => ({
    address,
    order: [isLoopback(address.multiaddr), isPrivate(address.multiaddr), matches.circuit(address.multiaddr), !address.isCertified, rank(address.multiaddr)]
  }))
  rows.sort((a, b) => a.order.reduce((found, x, i) => found || x - b.order[i], 0))
  return rows.map(row => row.address)
}

class IpNet {
  constructor (ip, bits) {
    const raw = ipAddress(ip).bytes.slice(1)
    if (!(bits >= 0 && bits <= raw.length * 8)) throw Error('Failed to parse mask')
    this.mask = raw.map((_, i) => 256 - 2 ** (8 - Math.min(8, Math.max(0, bits - i * 8))))
    this.network = raw.map((b, i) => b & this.mask[i])
  }
  contains (ip) {
    const raw = ipAddress(ip).bytes.slice(1)
    return raw.length === this.network.length && raw.every((b, i) => (b & this.mask[i]) === this.network[i])
  }
  toString () {
    const hex = [...this.network].map(b => b.toString(16).padStart(2, '0')).join('')
    const bits = [...this.mask].reduce((n, b) => n + b.toString(2).split('1').length - 1, 0)
    return (this.network.length === 4 ? this.network.join('.') : hex.match(/.{4}/g).join(':')) + '/' + bits
  }
}
export function ipNet (value) {
  const ma = isMultiaddr(value) ? value : multiaddr(value)
  const { type, host, cidr } = netConfig(ma)
  if (!/^ip[46]$/.test(type)) throw error('InvalidParametersError', `Multiaddr ${ma} was not an IPv4 or IPv6 address`)
  return new IpNet(host, Number(cidr ?? (type === 'ip4' ? 32 : 128)))
}
export const contains = (nets, ma, other) => nets.some(net => {
  const config = tryNetConfig(ma)
  return config ? /^ip[46]$/.test(config.type) && net.contains(config.host) : other
})

const lastPeer = ma => ma.getComponents().findLast(c => c.name === 'p2p')?.value
export function peerOf (ma) {
  const id = lastPeer(ma)
  return id == null ? undefined : peerIdFromString(id)
}
// The peer and the addresses that a dial names
export function dialTarget (target) {
  if (isPeerId(target)) return { peerId: target, multiaddrs: [] }
  const addrs = Array.isArray(target) ? target : [target]
  for (const ma of addrs) if (!isMultiaddr(ma)) throw error('InvalidMultiaddrError', 'Invalid multiaddr')
  const ids = new Set(addrs.map(ma => lastPeer(ma)))
  if (ids.size > 1) throw error('InvalidParametersError', 'Multiaddrs must all have the same peer id or have no peer id')
  const peerId = addrs.length ? peerOf(addrs[0]) : undefined
  return { peerId, multiaddrs: addrs.filter(ma => ma.getComponents().some(c => c.name !== 'p2p')) }
}
