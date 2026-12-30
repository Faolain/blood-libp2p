import type {
  TypedEventTarget, DialTarget, Libp2p, ServiceMap, PeerId, PrivateKey, PublicKey, Connection, Stream, ConnectionEncrypter,
  StreamMuxerFactory, Transport, PeerDiscovery, AbortOptions, ConnectionGater
} from '@libp2p/interface'
import type { Multiaddr, MultiaddrInput } from '@multiformats/multiaddr'
import type { MultihashDigest } from 'multiformats/hashes/interface'
import type { CID } from 'multiformats/cid'
import type { Libp2pOptions } from 'libp2p'

type Components = Parameters<NonNullable<Libp2pOptions['transports']>[number]>[0]

export { dnsaddrResolver } from 'libp2p'
export { Record } from '@libp2p/kad-dht'
export { generateEphemeralKeyPair, keyStretcher, privateKeyFromCryptoKeyPair, privateKeyToCryptoKeyPair } from '@libp2p/crypto/keys'
export { pureJsCrypto } from '@libp2p/noise'
export { defaultLogger, prefixLogger, peerLogger, logger, enable, enabled, disable } from '@libp2p/logger'
export type { Libp2p, PeerId, PrivateKey, PublicKey, Connection, Stream, Multiaddr }
export function multiaddr(input?: MultiaddrInput): Multiaddr
export function isMultiaddr(value: unknown): value is Multiaddr
export function isPeerId(value: unknown): value is PeerId
export function peerIdFromString(text: string): PeerId
export function peerIdFromPrivateKey(key: PrivateKey): PeerId
export function peerIdFromPublicKey(key: PublicKey): PeerId
export function peerIdFromMultihash(hash: MultihashDigest): PeerId
export function peerIdFromCID(cid: CID): PeerId
export function privateKeyFromProtobuf(data: Uint8Array): PrivateKey
export function privateKeyToProtobuf(key: PrivateKey): Uint8Array
export function privateKeyFromRaw(data: Uint8Array): PrivateKey
export function publicKeyFromProtobuf(data: Uint8Array): PublicKey
export function publicKeyToProtobuf(key: PublicKey): Uint8Array
export function publicKeyFromRaw(data: Uint8Array): PublicKey
export function generateKeyPair(type: 'Ed25519' | 'secp256k1'): Promise<PrivateKey>
export function generateKeyPairFromSeed(type: 'Ed25519' | 'secp256k1', seed: Uint8Array): Promise<PrivateKey>
export function webTransport(options?: object): (components: Components) => Transport
export function webRTC(options?: object): (components: Components) => Transport
export function webRTCDirect(options?: object): (components: Components) => Transport
export function circuitRelayTransport(options?: object): (components: Components) => Transport
export function webSockets(options?: object): (components: Components) => Transport
export { identify, identifyPush, ping, fetch, autoNAT, dcutr, bootstrap, kadDHT, gossipsub, noise, noiseHFS, NOISE_HFS_PROTOCOL_ID, yamux } from './services.js'
export function connectionGater(options?: ConnectionGater): Partial<ConnectionGater>

export type BrowserNode<T extends ServiceMap = ServiceMap> = Libp2p<T>
export type { QueryEvent } from '@libp2p/kad-dht'
export type BrowserOptions<T extends ServiceMap = ServiceMap> = Libp2pOptions<T>
export function createLibp2p<T extends ServiceMap = ServiceMap>(options?: Libp2pOptions<T>): Promise<Libp2p<T>>
export function isLibp2p(value: unknown): value is Libp2p

// Type re-exports only. The browser module implements these values locally.
export {
  AbortError, AlreadyStartedError, ConnectionClosedError, ConnectionClosingError,
  ConnectionFailedError, DialError, InvalidCIDError, InvalidCryptoExchangeError,
  InvalidMessageError, InvalidMultiaddrError, InvalidMultihashError, InvalidParametersError,
  InvalidPeerIdError, InvalidPrivateKeyError, InvalidPublicKeyError, LimitedConnectionError,
  ListenError, MuxerClosedError, NotFoundError, NotImplementedError,
  NotStartedError, ProtocolError, StreamAbortedError, StreamBufferError,
  StreamResetError, StreamStateError, TimeoutError, TooManyInboundProtocolStreamsError,
  TooManyOutboundProtocolStreamsError, UnexpectedPeerError, UnsupportedKeyTypeError, UnsupportedOperationError,
  UnsupportedProtocolError, connectionSymbol, transportSymbol, peerIdSymbol,
  peerDiscoverySymbol, peerRoutingSymbol, contentRoutingSymbol, serviceCapabilities,
  serviceDependencies, TypedEventEmitter, StreamMessageEvent, StreamCloseEvent,
  StreamResetEvent, StreamAbortEvent, isConnection, isTransport,
  isStartable, isPublicKey, isPrivateKey, start,
  stop, KEEP_ALIVE, FaultTolerance, setMaxListeners
} from '@libp2p/interface'
export {
  V, registry,
  CODE_CERTHASH, CODE_DCCP, CODE_DNS, CODE_DNS4,
  CODE_DNS6, CODE_DNSADDR, CODE_GARLIC32, CODE_GARLIC64,
  CODE_HTTP, CODE_HTTPS, CODE_HTTP_PATH, CODE_IP4,
  CODE_IP6, CODE_IP6ZONE, CODE_IPCIDR, CODE_MEMORY,
  CODE_NOISE, CODE_ONION, CODE_ONION3, CODE_P2P,
  CODE_P2P_CIRCUIT, CODE_P2P_STARDUST, CODE_P2P_WEBRTC_DIRECT, CODE_P2P_WEBRTC_STAR,
  CODE_P2P_WEBSOCKET_STAR, CODE_QUIC, CODE_QUIC_V1, CODE_SCTP,
  CODE_SNI, CODE_TCP, CODE_TLS, CODE_UDP,
  CODE_UDT, CODE_UNIX, CODE_UTP, CODE_WEBRTC,
  CODE_WEBRTC_DIRECT, CODE_WEBTRANSPORT, CODE_WS, CODE_WSS
} from '@multiformats/multiaddr'
export { publicKeyForPeer, publicKeyFromMultihash } from '@libp2p/crypto/keys'
export { StrictSign, StrictNoSign, TopicValidatorResult, multicodec } from '@libp2p/gossipsub'
export { EventTypes, passthroughMapper, removePrivateAddressesMapper, removePublicAddressesMapper } from '@libp2p/kad-dht'
export { MessageType } from '@libp2p/kad-dht'
export { PING_PROTOCOL } from '@libp2p/ping'
export { RELAY_V2_HOP_CODEC, RELAY_V2_STOP_CODEC } from '@libp2p/circuit-relay-v2'
export enum GoAwayCode { NormalTermination, ProtocolError, InternalError }
