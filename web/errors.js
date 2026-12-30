function named (name, text) {
  const type = class extends Error {
    constructor (message = text) {
      super(message)
      this.name = name
    }
  }
  // Next.js 14 makes an assignment of a static field, and a class refuses that for its name.
  return Object.defineProperty(type, 'name', { value: name, writable: true, enumerable: true, configurable: true })
}

export const AbortError = named('AbortError', 'The operation was aborted')
export const AlreadyStartedError = named('AlreadyStartedError', 'Already started')
export const ConnectionClosedError = named('ConnectionClosedError', 'The connection is closed')
export const ConnectionClosingError = named('ConnectionClosingError', 'The connection is closing')
export const ConnectionFailedError = named('ConnectionFailedError', 'Connection failed')
export const DialError = named('DialError', 'Dial error')
export const InvalidCIDError = named('InvalidCIDError', 'Invalid CID')
export const InvalidCryptoExchangeError = named('InvalidCryptoExchangeError', 'Invalid crypto exchange')
export const InvalidMessageError = named('InvalidMessageError', 'Invalid message')
export const InvalidMultiaddrError = named('InvalidMultiaddrError', 'Invalid multiaddr')
export const InvalidMultihashError = named('InvalidMultihashError', 'Invalid Multihash')
export const InvalidParametersError = named('InvalidParametersError', 'Invalid parameters')
export const InvalidPeerIdError = named('InvalidPeerIdError', 'Invalid PeerID')
export const InvalidPrivateKeyError = named('InvalidPrivateKeyError', 'Invalid private key')
export const InvalidPublicKeyError = named('InvalidPublicKeyError', 'Invalid public key')
export const LimitedConnectionError = named('LimitedConnectionError', 'Limited connection')
export const ListenError = named('ListenError', 'Listen error')
export const MuxerClosedError = named('MuxerClosedError', 'The muxer is closed')
export const NotFoundError = named('NotFoundError', 'Not found')
export const NotImplementedError = named('NotImplementedError', 'Not implemented')
export const NotStartedError = named('NotStartedError', 'Not started')
export const ProtocolError = named('ProtocolError', 'Protocol error')
export const StreamAbortedError = named('StreamAbortedError', 'The stream has been aborted')
export const StreamBufferError = named('StreamBufferError', 'The stream buffer was full')
export const StreamResetError = named('StreamResetError', 'The stream has been reset')
export const StreamStateError = named('StreamStateError', 'The stream is in an invalid state')
export const TimeoutError = named('TimeoutError', 'Timed out')
export const TooManyInboundProtocolStreamsError = named('TooManyInboundProtocolStreamsError', 'Too many inbound protocol streams')
export const TooManyOutboundProtocolStreamsError = named('TooManyOutboundProtocolStreamsError', 'Too many outbound protocol streams')
export const UnexpectedPeerError = named('UnexpectedPeerError', 'Unexpected Peer')
export const UnsupportedKeyTypeError = named('UnsupportedKeyTypeError', 'Unsupported key type')
export const UnsupportedOperationError = named('UnsupportedOperationError', 'Unsupported operation')
export const UnsupportedProtocolError = named('UnsupportedProtocolError', 'Unsupported protocol error')
