import type { ConnectionEncrypter, PeerDiscovery, PrivateKey, StreamMuxerFactory, StreamMuxerOptions, StreamOptions } from '@libp2p/interface'
import type { AutoNATServiceInit } from '@libp2p/autonat'
import type { BootstrapInit } from '@libp2p/bootstrap'
import type { DCUtRServiceInit } from '@libp2p/dcutr'
import type { Fetch, FetchInit } from '@libp2p/fetch'
import type { GossipSub, GossipsubOpts } from '@libp2p/gossipsub'
import type { Identify, IdentifyInit, IdentifyPush, IdentifyPushInit } from '@libp2p/identify'
import type { KadDHTInit, SingleKadDHT } from '@libp2p/kad-dht'
import type { NoiseInit } from '@libp2p/noise'
import type { Ping, PingInit } from '@libp2p/ping'

/** What a service gets from `createLibp2p`. */
type Components = object
// `YamuxMuxerInit`, whose package needs a newer library of TypeScript than we do
interface YamuxOptions extends StreamMuxerOptions {
  enableKeepAlive?: boolean
  keepAliveInterval?: number
  streamOptions?: StreamOptions & { initialStreamWindowSize?: number, maxStreamWindowSize?: number }
}
interface Started { isStarted(): boolean }

export function identify(options?: IdentifyInit): (components: Components) => Identify & Started
export function identifyPush(options?: IdentifyPushInit): (components: Components) => IdentifyPush & Started
export function ping(options?: PingInit): (components: Components) => Ping & Started
export function fetch(options?: FetchInit): (components: Components) => Fetch & Started
export function autoNAT(options?: AutoNATServiceInit): (components: Components) => Started
export function dcutr(options?: DCUtRServiceInit): (components: Components) => Started
export function bootstrap(options: BootstrapInit): (components: Components) => PeerDiscovery
export function kadDHT(options?: KadDHTInit & { allowPrivateAddresses?: boolean }): (components: Components) => SingleKadDHT & Started
export function gossipsub(options?: Partial<GossipsubOpts>): (components: Components) => GossipSub & Started & {
  getMeshPeers(topic: string): string[]
  getScore(peer: string): number
  dumpPeerScoreStats(): Record<string, unknown>
  reportMessageValidationResult(id: string, propagationSource: string, acceptance: 'accept' | 'ignore' | 'reject'): void
}
export function noise(options?: NoiseInit): (components: { privateKey: PrivateKey }) => ConnectionEncrypter
/**
 * The draft of Noise with ML-KEM-768, https://github.com/libp2p/specs/pull/727. `connectionEncrypters: [noiseHFS(), noise()]` prefers it, and
 * `[noiseHFS()]` refuses every peer without it. `connection.encryption` is NOISE_HFS_PROTOCOL_ID where it was used.
 */
export function noiseHFS(options?: NoiseInit): (components: { privateKey: PrivateKey }) => ConnectionEncrypter
export const NOISE_HFS_PROTOCOL_ID: string
export function yamux(options?: YamuxOptions): (components?: Components) => StreamMuxerFactory
