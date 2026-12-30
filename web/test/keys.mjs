// Keys and peer IDs: the same page function with js-libp2p's module and ours, on keys that both sides made.
import { withPages } from './pages.mjs'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

async function make (module) {
  const a = await import(module)
  const all = [await a.generateKeyPair('Ed25519'), await a.generateKeyPair('secp256k1'), await a.generateKeyPair('RSA'), await a.generateKeyPair('RSA', 3072), await a.generateKeyPair('ECDSA'), await a.generateKeyPair('ECDSA', 'P-256')]
  const data = Uint8Array.of(1, 2, 3)
  return Promise.all(all.map(async k => ({ type: k.type, proto: [...a.privateKeyToProtobuf(k)], pub: [...a.publicKeyToProtobuf(k.publicKey)], sig: [...await k.sign(data)] })))
}
async function scenario ([module, made, ours]) {
  const a = await import(module)
  const out = {}
  const error = f => Promise.resolve().then(f).then(v => ['fine', typeof v], e => e.name)
  const jwk = k => k && Object.fromEntries(Object.entries(k).sort())
  const data = Uint8Array.of(1, 2, 3)
  let n = 0
  for (let { type, proto, pub, sig } of made) {
    const key = a.privateKeyFromProtobuf(Uint8Array.from(proto))
    const name = type + ' ' + n++
    const other = await a.generateKeyPair(type)
    const ec = type === 'ECDSA'
    const signature = await key.sign(data)
    // js-libp2p can read neither the public keys nor the signatures of other implementations.
    if (ec && ours) [pub, sig] = [a.publicKeyToProtobuf(key.publicKey), signature]
    const both = await a.privateKeyToCryptoKeyPair(key).catch(e => e.name)
    const back = typeof both === 'string' ? both : a.privateKeyToProtobuf(await a.privateKeyFromCryptoKeyPair(both)).join() === proto.join()
    out[name] = [
      key.type, key.raw.join(), a.privateKeyToProtobuf(key).join() === proto.join(), jwk(key.jwk), key.publicKey.type, jwk(key.publicKey.jwk),
      key.equals(a.privateKeyFromRaw(key.raw)), key.equals(other), key.equals(), key.publicKey.equals(a.publicKeyFromRaw(key.publicKey.raw)), key.publicKey.equals(other.publicKey), key.publicKey.equals(undefined),
      await key.publicKey.verify(data, signature), await key.publicKey.verify(Uint8Array.of(1), signature), await other.publicKey.verify(data, signature),
      await key.publicKey.verify(data, Uint8Array.from(sig)), back, key.publicKey.toCID().code, key.publicKey.toCID().version,
      key.publicKey.toString() === new TextDecoder().decode(new TextEncoder().encode(String(key.publicKey))), (await error(() => key.sign(data, { signal: AbortSignal.abort() })))
    ]
    const read = a.publicKeyFromProtobuf(Uint8Array.from(pub))
    out[name].push(read.equals(key.publicKey), await read.verify(data, Uint8Array.from(sig)))
    // Its own public form also gives another multihash.
    if (!ec) out[name].push(key.publicKey.raw.join(), a.publicKeyToProtobuf(key.publicKey).join(), String(key.publicKey), String(key.publicKey.toCID()), key.publicKey.toMultihash().bytes.join(), String(a.peerIdFromPrivateKey(key)), a.peerIdFromPublicKey(key.publicKey).publicKey?.equals(key.publicKey))
    else out[name].push(await error(() => a.peerIdFromPublicKey(key.publicKey)), await error(() => a.peerIdFromPrivateKey(key)))
  }
  out.refusals = [await error(() => a.generateKeyPair('RSA', 9000)), await error(() => a.generateKeyPair('ECDSA', 'P-224')), await error(() => a.generateKeyPair('DSA')), await error(() => a.generateKeyPairFromSeed('RSA', new Uint8Array(32)))]
  const url = a.peerIdFromCID({ version: 1, code: 0x920, multihash: { code: 0, digest: new TextEncoder().encode('https://example.org/a path') } })
  const again = a.peerIdFromCID(url.toCID())
  out.url = [url.type, url.url, String(url), JSON.stringify(url), url.publicKey === undefined, url.toCID().code, url.toCID().bytes.join(), url.toMultihash().bytes.join(), url.multihash.digest.join(),
    url.equals(again), url.equals(String(url)), url.equals(undefined), url.equals(new TextEncoder().encode(String(url))), a.isPeerId(url),
    String(a.peerIdFromMultihash(url.toMultihash())), await error(() => a.peerIdFromMultihash({ code: 0, digest: Uint8Array.of(1), bytes: Uint8Array.of(0, 1, 1) })) !== 'fine']
  const long = a.peerIdFromCID({ version: 1, code: 0x920, multihash: { code: 0, digest: new TextEncoder().encode('https://example.org/' + 'x'.repeat(300)) } })
  out.long = [String(long), long.toMultihash().bytes.join()]
  const id = a.peerIdFromPrivateKey(a.privateKeyFromProtobuf(Uint8Array.from(made[0].proto)))
  out.ids = [await error(() => a.peerIdFromCID({ version: 1, code: 0x55, multihash: id.toMultihash() })), await error(() => a.peerIdFromCID()), String(a.peerIdFromString('x', { decode: () => id.toMultihash().bytes })),
    String(a.peerIdFromCID(id.toCID())), id.type, String(a.peerIdFromString(String(id.toCID())))]
  return out
}
let bad = 0
await withPages(async (browser, open) => {
  const page = await open()
  for (const maker of ['/plugins.js', '/index.js']) {
    const made = await page.evaluate(make, maker)
    const [a, b] = [await page.evaluate(scenario, ['/plugins.js', made, maker === '/index.js']), await page.evaluate(scenario, ['/index.js', made, maker === '/index.js'])]
    for (const name of Object.keys(a)) {
      const same = isDeepStrictEqual(a[name], b[name])
      if (!same) bad++
      console.log(browser, 'keys of', maker, name, same ? 'same' : 'DIFFERENT', same && !process.env.SHOW ? '' : a[name].map((x, i) => isDeepStrictEqual(x, b[name][i]) ? '' : '\n  ' + i + ' js   ' + JSON.stringify(x) + '\n  ' + i + ' ours ' + JSON.stringify(b[name][i])).join(''))
    }
  }
})
assert.equal(bad, 0)
