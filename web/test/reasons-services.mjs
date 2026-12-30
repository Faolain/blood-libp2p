// Why a member differs from js-libp2p, for the ones that do. members-services.mjs fails on a difference that isn't here.
const all = (members, why) => members.split(' ').map(member => [member, why])
export const reasons = Object.fromEntries([
  ...all('@libp2p/circuit-relay-v2.circuitRelayServer', 'A page has no listener that others can reach, which a relay needs (d)'),
  ...all('ECDSAPublicKey.raw ECDSAPublicKey.toMultihash', 'PKIX like go and rust and the spec, while js-libp2p has a form of its own (b)'),
  ...all('GossipSub.publish', 'The same, except that a message too large to send is an InvalidParametersError, where js-libp2p says that nobody got it (b)'),
  ...all('FinalPeerEvent.peer', 'With the addresses that we know. js-libp2p gives a peer of its table without any (b)'),
  ...all('DisjointPath.index', 'A query has one path, with as many requests at once as `alpha` allows. Several would each need a query of their own in the swarm (d)')
])
