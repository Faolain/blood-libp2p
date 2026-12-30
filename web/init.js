// The options of the transports, of yamux and of Noise.
import { check, positive, unsupported } from './options.js'
import { error } from './values.js'

const callback = (path, fn) => { if (fn !== undefined && typeof fn !== 'function') unsupported(path) }
const whole = (path, n, max) => { if (n !== 0) positive(path, n, max) }

const peerConnection = ['iceServers', 'iceTransportPolicy', 'bundlePolicy', 'rtcpMuxPolicy', 'iceCandidatePoolSize', 'certificates']
function rtc (name, options) {
  const { dialerVersion, rtcConfiguration, dataChannel } = options
  if (dialerVersion !== undefined && ![1, 2].includes(dialerVersion)) unsupported(name + '.dialerVersion')
  if (typeof rtcConfiguration !== 'function') {
    check(name + '.rtcConfiguration', rtcConfiguration, peerConnection)
    for (const server of rtcConfiguration?.iceServers ?? []) check(name + '.iceServers', server, ['urls', 'username', 'credential'])
  }
  const channel = check(name + '.dataChannel', dataChannel, ['maxMessageSize', 'maxBufferedAmount', 'finAckTimeout'])
  const { maxMessageSize } = channel
  if (maxMessageSize !== undefined && !(maxMessageSize >= 64 && maxMessageSize <= 65535)) unsupported(name + '.dataChannel.maxMessageSize (expected 64 to 65535)')
  positive(name + '.dataChannel.maxBufferedAmount', channel.maxBufferedAmount)
  positive(name + '.dataChannel.finAckTimeout', channel.finAckTimeout, 2147483647)
  whole(name + '.maxEarlyStreams', options.maxEarlyStreams)
}
// js-libp2p's own. Only webRTC() asks them, as a page behind a NAT has no other way to learn its address.
const stun = ['stun:stun.l.google.com:19302', 'stun:global.stun.twilio.com:3478', 'stun:stun.cloudflare.com:3478', 'stun:stun.services.mozilla.com:3478']
const reachable = (config = {}) => ({ ...config, iceServers: config.iceServers ?? stun.map(url => ({ urls: [url] })) })
const channels = ['rtcConfiguration', 'dataChannel', 'maxEarlyStreams']
// A browser doesn't listen, so what is only for servers has no effect here, just as in js-libp2p.
const known = {
  webSockets: [['maxBufferedAmount', 'bufferedAmountPollInterval', 'http', 'https', 'inboundHandshakeTimeout', 'signal'], (name, o) => {
    positive(name + '.maxBufferedAmount', o.maxBufferedAmount)
    positive(name + '.bufferedAmountPollInterval', o.bufferedAmountPollInterval, 2147483647)
  }],
  webTransport: [['certificates'], () => {}],
  webRTC: [channels, rtc],
  webRTCDirect: [['dialerVersion', ...channels, 'certificate', 'certificateDatastoreKey', 'certificateKeychainName', 'certificateLifespan', 'certificateRenewalThreshold'], rtc],
  circuitRelayTransport: [['discoveryFilter', 'maxInboundStopStreams', 'maxOutboundStopStreams', 'reservationConcurrency', 'maxReservationQueueLength', 'reservationCompletionTimeout'], (name, o) => {
    if (o.discoveryFilter !== undefined) for (const k of ['has', 'add', 'remove']) callback(name + '.discoveryFilter.' + k, o.discoveryFilter?.[k] ?? null)
    positive(name + '.reservationConcurrency', o.reservationConcurrency)
    positive(name + '.reservationCompletionTimeout', o.reservationCompletionTimeout, 2147483647)
    for (const k of ['maxInboundStopStreams', 'maxOutboundStopStreams', 'maxReservationQueueLength']) whole(name + '.' + k, o[k])
  }]
}
export function transportOptions (name, input = {}) {
  const [keys, verify] = known[name]
  check(name, input, keys)
  const options = Object.fromEntries(keys.map(k => [k, input[k]]))
  verify(name, options)
  if (name !== 'webRTC') return options
  const { rtcConfiguration: given } = options
  return { ...options, rtcConfiguration: typeof given === 'function' ? async () => reachable(await given()) : reachable(given) }
}

const windowed = ['initialStreamWindowSize', 'maxStreamWindowSize']
export const streamed = ['inactivityTimeout', 'maxReadBufferLength', 'maxWriteBufferLength']
/** What the swarm takes for `yamux(options)`, or nothing if that says nothing. */
export function yamuxSettings (options) {
  check('yamux', options, ['enableKeepAlive', 'keepAliveInterval', 'maxInboundStreams', 'maxOutboundStreams', 'maxEarlyStreams', 'maxMessageSize', 'streamOptions'])
  const streams = check('yamux.streamOptions', options.streamOptions, [...windowed, ...streamed])
  const bad = message => { throw error('InvalidParametersError', message) }
  const { keepAliveInterval = 30000, maxInboundStreams = 1000, maxOutboundStreams = 1000, maxMessageSize = 65536 } = options
  const { initialStreamWindowSize: initial = 262144, maxStreamWindowSize: most = 16777216 } = streams
  if (!(keepAliveInterval > 0)) bad('keep-alive interval must be positive')
  if (!(maxInboundStreams >= 0)) bad('max inbound streams must be larger or equal 0')
  if (!(maxOutboundStreams >= 0)) bad('max outbound streams must be larger or equal 0')
  if (!(maxMessageSize >= 1024)) bad('MaxMessageSize must be greater than a kilobyte')
  if (!(initial >= 262144)) bad('InitialStreamWindowSize must be larger or equal 256 kB')
  if (!(most >= initial)) bad('MaxStreamWindowSize must be larger than the InitialStreamWindowSize')
  if (most > 4294967295) bad('MaxStreamWindowSize must be less than equal MAX_UINT32')
  whole('yamux.maxEarlyStreams', options.maxEarlyStreams)
  const row = [maxInboundStreams, maxOutboundStreams, options.enableKeepAlive === false ? 0 : keepAliveInterval, Math.min(maxMessageSize, 1048576), Math.min(initial, 268435456), Math.min(most, 268435456)]
  return JSON.stringify(row.map(n => String(Math.floor(Math.min(n, 4294967295)))))
}

const ours = {}
/** Notes which cryptography is what Blood does by itself. */
export const blooded = crypto => { ours.crypto = crypto; return crypto }
export function noiseOptions (options = {}) {
  const { staticNoiseKey: key, prologueBytes: prologue, extensions, crypto } = check('noise', options, ['staticNoiseKey', 'prologueBytes', 'extensions', 'crypto'])
  if (key !== undefined && !(key instanceof Uint8Array && key.length === 32)) unsupported('noise.staticNoiseKey (expected 32 bytes)')
  if (prologue !== undefined && !(prologue instanceof Uint8Array)) unsupported('noise.prologueBytes')
  const { webtransportCerthashes: certhashes = [] } = check('noise.extensions', extensions, ['webtransportCerthashes'])
  if (crypto !== undefined && typeof crypto?.generateX25519KeyPair !== 'function') unsupported('noise.crypto')
  return { key: key ?? new Uint8Array(), prologue: prologue ?? new Uint8Array(), certhashes, crypto, brought: certhashes.length > 0 || (crypto && crypto !== ours.crypto) }
}

/** Hands the swarm the options that are its own business, before it dials. `parts` are transports, muxers and encrypters. */
export function configure (node, parts) {
  for (const { name, options, settings, noise } of parts) {
    // Another transport may be anything, such as a stub with every property.
    if (typeof settings === 'string' && node.send(87, 0, settings) < 0) throw error('InvalidParametersError', 'yamux')
    if (noise?.key instanceof Uint8Array) node.send(88, noise.key.length, Uint8Array.of(...noise.key, ...noise.prologue))
    if (name === 'circuitRelayTransport') node.send(86, options.maxInboundStopStreams ?? 300)
  }
}
