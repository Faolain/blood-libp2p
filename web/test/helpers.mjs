import { withPages } from './pages.mjs'
import assert from 'node:assert/strict'

async function scenario (module) {
  const a = await import(module)
  const { multiaddr } = await import(module === '/plugins.js' ? '/reference.js' : module)
  const key = Uint8Array.of(1, 2, 3)
  const data = Uint8Array.of(7, 8, 9)
  const result = {}
  const record = new a.Record(key, data, new Date(1234567890123))
  result.record = [String(record.serialize()), +a.Record.deserialize(record.serialize()).timeReceived, +a.Record.fromDeserialized(record.prepareSerialize()).timeReceived]
  const ma = multiaddr('/dnsaddr/example.test')
  const old = globalThis.fetch
  const requests = []
  globalThis.fetch = async input => {
    const url = new URL(input.url ?? input)
    requests.push([url.searchParams.get('name')?.replace(/\.$/, ''), url.searchParams.get('type')])
    return Response.json({ Status: 0, Answer: [{ name: '_dnsaddr.example.test.', type: 16, TTL: 60, data: '"dnsaddr=/dns4/example.test/tcp/443/wss"' }] })
  }
  try {
    result.dns = [a.dnsaddrResolver.canResolve(ma), (await a.dnsaddrResolver.resolve(ma, {})).map(String), requests]
  } finally { globalThis.fetch = old }
  const cryptoApi = a.pureJsCrypto
  const k = new Uint8Array(32).fill(5)
  const peer = cryptoApi.generateX25519KeyPairFromSeed(k)
  const nonce = new Uint8Array(12)
  const sealed = cryptoApi.chaCha20Poly1305Encrypt(data, nonce, key, k)
  result.noise = [cryptoApi.hashSHA256(key), ...cryptoApi.getHKDF(k, data), peer.publicKey,
    cryptoApi.generateX25519SharedKey(k, peer.publicKey), sealed, cryptoApi.chaCha20Poly1305Decrypt(sealed, nonce, key, k)].map(String)
  const stretched = await a.keyStretcher('AES-256', 'SHA256', key)
  result.stretched = [stretched.k1, stretched.k2].flatMap(k => [k.iv, k.cipherKey, k.macKey].map(String))
  result.shared = []
  for (const curve of ['P-256', 'P-384', 'P-521']) {
    const x = await a.generateEphemeralKeyPair(curve)
    const y = await a.generateEphemeralKeyPair(curve)
    const secret = await x.genSharedKey(y.key)
    result.shared.push([secret.length, String(secret) === String(await y.genSharedKey(x.key))])
  }
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', publicExponent: Uint8Array.of(1, 0, 1), modulusLength: 2048, hash: 'SHA-256' }, true, ['sign', 'verify'])
  const priv = await a.privateKeyFromCryptoKeyPair(pair)
  const out = await a.privateKeyToCryptoKeyPair(priv)
  result.rsa = [priv.type, await crypto.subtle.verify('RSASSA-PKCS1-v1_5', out.publicKey, await priv.sign(data), data)]
  a.enable('test:*')
  const log = a.prefixLogger('test').forComponent('service')
  result.logging = [a.enabled('test:service'), typeof log.newScope('child').error]
  a.disable()
  return result
}
await withPages(async (name, open) => {
  const samples = []
  for (const module of ['/plugins.js', '/index.js']) {
    const page = await open()
    try {
      const result = await page.evaluate(scenario, module)
      console.log(name, module, JSON.stringify({ ...result, noise: result.noise.length, stretched: result.stretched.length }))
      samples.push(result)
    } finally { await page.close() }
  }
  assert.deepEqual(samples[1], samples[0])
})
