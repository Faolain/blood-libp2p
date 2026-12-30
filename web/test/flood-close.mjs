// No libp2p at all: a page closes a WebSocket that a server floods, then opens another one to a second server.
//   BROWSERS=firefox,chrome node web/test/flood-close.mjs            ROUNDS (6), WAIT (6000 ms of flood before the page closes)
// With the servers on another machine, there:
//   node web/test/flood-close.mjs flood 0.0.0.0 9001 & node web/test/flood-close.mjs quiet 0.0.0.0 9002 & node web/test/flood-close.mjs echo 0.0.0.0 9003
// and here HOST=address PORTS=9001,9002,9003. `quiet` is the control: it sends nothing.
import { WebSocketServer } from 'ws'
import { fork } from 'node:child_process'
import { withPages } from './pages.mjs'

const [kind, host = '127.0.0.1', port = 0] = process.argv.slice(2)
if (kind) {
  const server = new WebSocketServer({ host, port: +port })
  let count = 0
  server.on('listening', () => process.send?.({ port: server.address().port }))
  server.on('connection', socket => {
    const id = ++count
    let sent = 0
    socket.on('error', () => {})
    socket.on('message', data => { if (kind === 'echo') socket.send(data) })
    // At most 4 MiB wait in the server, so nearly all that it has sent has left it.
    const timer = kind === 'flood' && setInterval(() => {
      for (let i = 0; i < 16 && socket.readyState === 1 && socket.bufferedAmount < 4194304; i++) { socket.send(new Uint8Array(65536)); sent += 65536 }
    }, 5)
    socket.on('close', () => {
      clearInterval(timer)
      console.log(`  ${kind} server, connection ${id}: sent ${Math.round(sent / 1048576)} MiB until it was closed`)
    })
  })
} else {
  const kids = process.env.PORTS ? [] : ['flood', 'quiet', 'echo'].map(k => fork(process.argv[1], [k]))
  const ports = process.env.PORTS?.split(',') ?? await Promise.all(kids.map(k => new Promise(resolve => k.once('message', m => resolve(m.port)))))
  const [flood, quiet, echo] = ports.map(p => `ws://${process.env.HOST ?? '127.0.0.1'}:${p}`)
  try {
    await withPages(async (browser, open, version) => {
      for (let i = 0; i < +(process.env.ROUNDS ?? 6); i++) for (const [name, first] of [['quiet', quiet], ['flood', flood]]) {
        const page = await open()
        const seen = await page.evaluate(async ([first, second, wait]) => {
          let got = 0
          const socket = new WebSocket(first)
          socket.binaryType = 'arraybuffer'
          socket.onmessage = e => { got += e.data.byteLength }
          await new Promise(resolve => setTimeout(resolve, wait))
          const before = got
          const start = performance.now()
          const closed = new Promise(resolve => { socket.onclose = () => resolve(performance.now() - start) })
          socket.close()
          const next = new WebSocket(second)
          await new Promise((resolve, reject) => { next.onopen = () => next.send('x'); next.onmessage = resolve; next.onerror = () => reject(Error('No second WebSocket')) })
          const answered = performance.now() - start
          next.close()
          return { 'MiB until close()': Math.round(before / 1048576), 'ms to the close event': Math.round(await closed), 'ms to an answer on the next WebSocket': Math.round(answered) }
        }, [first, echo, +(process.env.WAIT ?? 6000)])
        console.log(browser, version, name, JSON.stringify(seen))
        // Before the next round, let the server see the end of this one.
        await new Promise(resolve => setTimeout(resolve, 3000))
        await page.close()
      }
    })
  } finally { for (const k of kids) k.kill() }
}
