import { invoke } from './values.js'
export * from './errors.js'
export { Events as TypedEventEmitter, StreamMessageEvent, StreamCloseEvent, StreamAbortEvent, StreamResetEvent } from './stream.js'

export const connectionSymbol = Symbol.for('@libp2p/connection')
export const transportSymbol = Symbol.for('@libp2p/transport')
export const peerIdSymbol = Symbol.for('@libp2p/peer-id')
export const peerDiscoverySymbol = Symbol.for('@libp2p/peer-discovery')
export const peerRoutingSymbol = Symbol.for('@libp2p/peer-routing')
export const contentRoutingSymbol = Symbol.for('@libp2p/content-routing')
export const serviceCapabilities = Symbol.for('@libp2p/service-capabilities')
export const serviceDependencies = Symbol.for('@libp2p/service-dependencies')

export const isTransport = obj => Boolean(obj?.[transportSymbol])
export const isConnection = obj => Boolean(obj?.[connectionSymbol])
export const isStartable = obj => typeof obj?.start === 'function' && typeof obj.stop === 'function'
const key = (obj, methods) => ['Ed25519', 'RSA', 'secp256k1', 'ECDSA'].includes(obj?.type) &&
  obj.raw instanceof Uint8Array && methods.every(k => typeof obj[k] === 'function')
export const isPublicKey = obj => key(obj, ['equals', 'toMultihash', 'toCID', 'verify'])
export const isPrivateKey = obj => key(obj, ['equals', 'sign']) && isPublicKey(obj.publicKey)

async function lifecycle (steps, objects) {
  const components = objects.filter(isStartable)
  for (const step of steps) await Promise.all(components.map(async obj => obj[step]?.()))
}
export const start = (...objects) => lifecycle(['beforeStart', 'start', 'afterStart'], objects)
export const stop = (...objects) => lifecycle(['beforeStop', 'stop', 'afterStop'], objects)

// A limit on listeners exists in Node only. The reference does nothing in browsers either.
export function setMaxListeners () {}

const enumeration = names => Object.freeze(Object.fromEntries(names.flatMap((name, i) => [[name, i], [i, name]])))
export const FaultTolerance = enumeration(['FATAL_ALL', 'NO_FATAL'])
export const GoAwayCode = enumeration(['NormalTermination', 'ProtocolError', 'InternalError'])
export const EventTypes = enumeration(['SEND_QUERY', 'PEER_RESPONSE', 'FINAL_PEER', 'QUERY_ERROR',
  'PROVIDER', 'VALUE', 'ADD_PEER', 'DIAL_PEER', 'PATH_ENDED'])
export const KEEP_ALIVE = 'keep-alive'
export const PING_PROTOCOL = '/ipfs/ping/1.0.0'
export const RELAY_V2_HOP_CODEC = '/libp2p/circuit/relay/0.2.0/hop'
export const RELAY_V2_STOP_CODEC = '/libp2p/circuit/relay/0.2.0/stop'
export const StrictSign = 'StrictSign'
export const StrictNoSign = 'StrictNoSign'
export const TopicValidatorResult = Object.freeze({ Accept: 'accept', Reject: 'reject', Ignore: 'ignore' })
export const multicodec = '/meshsub/1.2.0'
export const passthroughMapper = peer => peer
const mapper = privateOnly => peer => ({
  ...peer,
  multiaddrs: peer.multiaddrs.filter(addr => {
    const [status] = invoke((e, ...args) => e.web_codec(17, ...args), addr.bytes)
    return status === Number(privateOnly)
  })
})
export const removePrivateAddressesMapper = mapper(false)
export const removePublicAddressesMapper = mapper(true)

// Protocol identifiers are useful even for inspecting non-browser addresses.
export const CODE_CERTHASH = 466
export const CODE_DCCP = 33
export const CODE_DNS = 53
export const CODE_DNS4 = 54
export const CODE_DNS6 = 55
export const CODE_DNSADDR = 56
export const CODE_GARLIC32 = 447
export const CODE_GARLIC64 = 446
export const CODE_HTTP = 480
export const CODE_HTTPS = 443
export const CODE_HTTP_PATH = 481
export const CODE_IP4 = 4
export const CODE_IP6 = 41
export const CODE_IP6ZONE = 42
export const CODE_IPCIDR = 43
export const CODE_MEMORY = 777
export const CODE_NOISE = 454
export const CODE_ONION = 444
export const CODE_ONION3 = 445
export const CODE_P2P = 421
export const CODE_P2P_CIRCUIT = 290
export const CODE_P2P_STARDUST = 277
export const CODE_P2P_WEBRTC_DIRECT = 276
export const CODE_P2P_WEBRTC_STAR = 275
export const CODE_P2P_WEBSOCKET_STAR = 479
export const CODE_QUIC = 460
export const CODE_QUIC_V1 = 461
export const CODE_SCTP = 132
export const CODE_SNI = 449
export const CODE_TCP = 6
export const CODE_TLS = 448
export const CODE_UDP = 273
export const CODE_UDT = 301
export const CODE_UNIX = 400
export const CODE_UTP = 302
export const CODE_WEBRTC = 281
export const CODE_WEBRTC_DIRECT = 280
export const CODE_WEBTRANSPORT = 465
export const CODE_WS = 477
export const CODE_WSS = 478
