// The perf responder and the measurements behind --do perf.
// @libp2p/perf exists but opens a new connection each time, so the streams are driven here.
import { pEvent } from 'p-event'

const PROTOCOL = '/perf/1.0.0'
const zeros = new Uint8Array(65536)
// The default limits (32 in, 64 out per protocol) would cap the many-stream runs.
const limits = { maxInboundStreams: 1000, maxOutboundStreams: 1000 }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function sendZeros (stream, n) {
  while (n > 0) {
    const k = Math.min(n, zeros.length)
    if (!stream.send(zeros.subarray(0, k))) await pEvent(stream, 'drain', { rejectionEvents: ['close'] })
    n -= k
  }
}

export async function servePerf (node) {
  await node.handle(PROTOCOL, async stream => {
    try {
      let head = Buffer.alloc(0)
      for await (const b of stream) if (head.length < 8) head = Buffer.concat([head, b.subarray()])
      await sendZeros(stream, Number(head.readBigUInt64BE(0)))
      await stream.close()
    } catch (e) { stream.abort(e) }
  }, limits)
}

async function transfer (conn, up, down) {
  const stream = await conn.newStream(PROTOCOL, limits)
  const head = new Uint8Array(8)
  new DataView(head.buffer).setBigUint64(0, BigInt(down))
  stream.send(head)
  await sendZeros(stream, up)
  let got = 0
  const reading = (async () => { for await (const b of stream) got += b.byteLength })()
  await stream.close()
  await reading
  if (got !== down) throw new Error(`short download: ${got} of ${down}`)
}

async function parallel (count, width, op) {
  const took = []
  let left = count
  await Promise.all(Array.from({ length: Math.min(width, count) }, async () => {
    while (left-- > 0) {
      const start = performance.now()
      await op()
      took.push((performance.now() - start) * 1000)
    }
  }))
  return took
}

export async function runPerf (node, conn, target, { bench, topic, count, streams, size, emit }) {
  let once
  if (bench === 'upload') once = async (_, n) => [await parallel(streams, streams, () => transfer(conn, n, 0)), streams * n]
  else if (bench === 'download') once = async (_, n) => [await parallel(streams, streams, () => transfer(conn, 0, n)), streams * n]
  else if (bench === 'streams') once = async c => [await parallel(c, streams, () => transfer(conn, 0, 0)), 0]
  else if (bench === 'reqres') once = async c => [await parallel(c, streams, () => transfer(conn, size, size)), 2 * size * c]
  else if (bench === 'ping') {
    const stream = await conn.newStream('/ipfs/ping/1.0.0')
    let got = 0
    let wake
    stream.addEventListener('message', e => { got += e.data.byteLength; if (got >= 32) { got -= 32; wake() } })
    once = async c => [await parallel(c, 1, () => new Promise(resolve => { wake = resolve; stream.send(zeros.subarray(0, 32)) })), 64 * c]
  } else if (bench === 'connect') {
    once = async c => {
      const took = []
      for (let i = 0; i < c; i++) {
        await node.hangUp(conn.remotePeer)
        const start = performance.now()
        await node.dial(target)
        took.push((performance.now() - start) * 1000)
      }
      return [took, 0]
    }
  } else if (bench === 'gossip') {
    const send = await gossipWindow(node, topic)
    once = async (c, n) => { await send(c, n); return [Array(c), c * n] }
  } else throw new Error(`unknown --bench ${bench}`)

  const sized = bench === 'upload' || bench === 'download'
  await once(Math.max(Math.floor(count / 10), 1), sized ? Math.max(Math.floor(size / 10), 1) : size)
  emit('perf-start')
  const start = performance.now()
  const [took, bytes] = await once(count, size)
  const result = { bench, ops: took.length, bytes, seconds: (performance.now() - start) / 1000 }
  if (!sized && bench !== 'gossip') {
    took.sort((x, y) => x - y)
    result.latency_us = { min: took[0], median: took[took.length >> 1], p99: took[Math.floor(took.length * 0.99)] }
  }
  emit('perf', result)
}

export function serveGossip (node, topic) {
  const pubsub = node.services.pubsub
  let n = 0
  pubsub.addEventListener('message', ({ detail: m }) => {
    if (m.topic === topic && ++n % 8 === 0) pubsub.publish(`${topic}-ack`, Buffer.from('ack')).catch(() => {})
  })
  pubsub.subscribe(topic)
  pubsub.subscribe(`${topic}-ack`)
}

async function gossipWindow (node, topic) {
  const pubsub = node.services.pubsub
  let open = 0
  let wake = () => {}
  pubsub.addEventListener('message', ({ detail: m }) => { if (m.topic === `${topic}-ack`) { open -= 8; wake() } })
  pubsub.subscribe(topic)
  pubsub.subscribe(`${topic}-ack`)
  while (pubsub.getSubscribers(topic).length === 0 || pubsub.getSubscribers(`${topic}-ack`).length === 0) await sleep(20)
  await sleep(1500)
  let next = 0n
  const until = async limit => { while (open > limit) await new Promise(resolve => { wake = resolve }) }
  return async (count, size) => {
    for (let i = 0; i < count; i++) {
      await until(15)
      const b = Buffer.alloc(Math.max(size, 8))
      b.writeBigUInt64BE(next++)
      open++
      await pubsub.publish(topic, b)
    }
    await until(0)
  }
}
