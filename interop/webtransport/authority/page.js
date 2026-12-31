// js-libp2p dials a WebTransport address without a certhash, so the browser checks the certificate as for any web site.
// js-libp2p would drop such an address before it dials, so its filter is replaced. The rest is as it comes.
const tell = (text) => fetch('/say', { method: 'POST', body: text })

const Real = globalThis.WebTransport
globalThis.WebTransport = class extends Real {
  constructor (url, options) {
    super(url, options)
    tell(`asked for ${new URL(url).origin} with ${options?.serverCertificateHashes?.length ?? 0} hashes`)
    this.ready.catch((e) => tell(`browser: ${e.name}: ${e.message}`))
  }
}

try {
  // js-libp2p takes the browser's WebTransport when it is loaded.
  const { createLibp2p } = await import('libp2p')
  const { webTransport } = await import('@libp2p/webtransport')
  const { noise } = await import('@libp2p/noise')
  const { ping } = await import('@libp2p/ping')
  const { multiaddr } = await import('@multiformats/multiaddr')
  const { addr, pings } = await (await fetch('/task')).json()
  const node = await createLibp2p({
    transports: [(components) => {
      const transport = webTransport()(components)
      transport.dialFilter = (addrs) => addrs
      return transport
    }],
    connectionEncrypters: [noise()], services: { ping: ping() }, connectionGater: { denyDialMultiaddr: () => false }
  })
  const to = multiaddr(addr)
  const conn = await node.dial(to)
  await tell(`connected ${conn.remotePeer} ${conn.remoteAddr}`)
  for (let i = 0; i < pings; i++) await node.services.ping.ping(to)
  await tell(`ping count ${pings}`)
  await node.stop()
  await tell('done')
} catch (e) {
  await tell(`error ${e.name}: ${e.message}`)
  await tell('failed')
}
