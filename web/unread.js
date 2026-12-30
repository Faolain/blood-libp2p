// What the page keeps because the swarm hasn't taken it yet: one limit for all nodes, connections and transports. Most senders can't be held
// back. So if it gets too much, the peer that holds the most pays, counting all its connections, so that opening more of them doesn't
// help. That is the rule of the swarm's `Limits.memory`. Connections whose peer isn't proven yet count together, as if they were one peer's.
const MOST = 64 * 1048576
const holders = new Set()
// How the page's own connections and muxers hear whose they are
export const prove = Symbol('prove')
let held = 0

// The largest connection of the peer that holds the most
function greediest () {
  const sums = new Map()
  for (const { peer, size } of holders) sums.set(peer, (sums.get(peer) ?? 0) + size)
  return [...holders].reduce((a, b) => (sums.get(b.peer) - sums.get(a.peer) || b.size - a.size) > 0 ? b : a)
}

/** The bytes of one connection. `drop` has to free some of them at once. */
export class Unread {
  size = 0
  constructor (drop) { this.drop = drop }
  /** Only for a peer that the handshake has proven, not for one that somebody has named */
  prove (peer) { this.peer = peer.join() }
  add (n) {
    this.size += n
    held += n
    if (this.size) holders.add(this)
    else holders.delete(this)
    // A drop takes off what it frees in parts, and none of them may bring about another drop.
    if (n > 0) while (held > MOST) greediest().drop()
  }
  /** Frees everything. What is still added or taken off later doesn't count. */
  end () {
    this.add(-this.size)
    this.add = () => {}
  }
}
