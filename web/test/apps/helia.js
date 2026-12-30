// Helia with its default libp2p configuration, except that private addresses may be dialled.
import { unixfs } from '@helia/unixfs'
import { multiaddr } from '@multiformats/multiaddr'
import { createHelia } from 'helia'
import { CID } from 'multiformats/cid'

const helia = await createHelia({ libp2p: { connectionGater: { denyDialMultiaddr: () => false } } }).start()
globalThis.app = { helia, files: unixfs(helia), multiaddr, CID }
