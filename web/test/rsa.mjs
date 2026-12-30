// js-libp2p's keys, for tests that ask for an RSA key of 512 bits, which we refuse. They get one of 2048 here.
export * from '@libp2p/crypto/keys'
import { generateKeyPair as original } from '@libp2p/crypto/keys'
export const generateKeyPair = (type, bits) => original(type, type === 'RSA' ? Math.max(bits ?? 0, 2048) : bits)
