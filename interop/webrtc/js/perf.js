// --do perf: one stream up or down, or new connections one after another. A tenth of the job warms up.
const PROTOCOL = '/perf/1.0.0'
const zeros = new Uint8Array(65536)

const sendZeros = async (s, n) => {
  for (; n > 0; n -= zeros.length) {
    if (!s.send(zeros.subarray(0, Math.min(n, zeros.length)))) await new Promise((resolve, reject) => {
      s.addEventListener('drain', resolve, { once: true })
      s.addEventListener('close', () => reject(new Error('the stream ended')), { once: true })
    })
  }
}

export const servePerf = node => node.handle(PROTOCOL, async s => {
  try {
    let head = Buffer.alloc(0)
    for await (const b of s) if (head.length < 8) head = Buffer.concat([head, b.subarray()])
    await sendZeros(s, Number(head.readBigUInt64BE(0)))
    await s.close()
  } catch (e) { s.abort(e) }
})

const transfer = async (conn, up, down) => {
  const s = await conn.newStream(PROTOCOL)
  const head = Buffer.alloc(8)
  head.writeBigUInt64BE(BigInt(down))
  let got = 0
  const reading = (async () => { for await (const b of s) got += b.byteLength })()
  s.send(head)
  await sendZeros(s, up)
  await s.close()
  await reading
  if (got !== down) throw new Error(`short download: ${got} of ${down}`)
}

export const runPerf = async (node, conn, target, { bench, count, size, emit }) => {
  const job = async (count, size) => {
    const took = []
    if (bench === 'upload') await transfer(conn, size, 0)
    else if (bench === 'download') await transfer(conn, 0, size)
    else if (bench === 'connect') {
      for (let i = 0; i < count; i++) {
        await node.hangUp(conn.remotePeer)
        const start = performance.now()
        await node.dial(target)
        took.push((performance.now() - start) * 1000)
      }
    } else throw new Error(`unknown --bench ${bench}`)
    return took.sort((x, y) => x - y)
  }
  await job(Math.max(Math.floor(count / 10), 1), Math.max(Math.floor(size / 10), 1))
  emit('perf-start')
  const start = performance.now()
  const took = await job(count, size)
  const seconds = (performance.now() - start) / 1000
  if (bench !== 'connect') emit('perf', { bench, ops: 1, bytes: size, seconds })
  else emit('perf', { bench, ops: count, bytes: 0, seconds, latency_us: { min: took[0], median: took[count >> 1], p99: took[Math.floor(count * 0.99)] } })
}
