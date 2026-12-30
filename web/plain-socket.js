// A WebSocket of the page, for nodes with an encryption or a muxer of the page's making and for transports that were given other parts than
// their node's. It only loads once there is such a one.
import { socketURL } from './host.js'
import { Stream } from './stream.js'
import { error } from './values.js'
import { bare } from './net.js'
import { race } from './util.js'

class SocketConnection extends Stream {
  constructor (socket, remoteAddr, log, { maxBufferedAmount: most = 4194304, bufferedAmountPollInterval: pause = 10 }) {
    let poll
    super('', '', 'outbound', {
      write: data => {
        socket.send(data)
        if (socket.bufferedAmount >= most) {
          this.writableNeedsDrain = true
          poll ??= setInterval(() => {
            if (socket.bufferedAmount) return
            poll = clearInterval(poll)
            this.flushWrite()
          }, pause)
        }
        return data.length
      },
      async fin () { socket.close() },
      done () {
        clearInterval(poll)
        socket.close()
      }
    })
    Object.assign(this, { remoteAddr, log })
    socket.addEventListener('message', ({ data }) => this.onData(new Uint8Array(data)))
    socket.addEventListener('close', ({ code, reason, wasClean }) => {
      log('closed - code %d, reason "%s", wasClean %s', code, reason, wasClean)
      if (!wasClean) return this.finish(error('StreamResetError'))
      this.remoteEnd()
      this.finish()
    })
  }
}

export async function dial (log, addr, options, init, count) {
  options.signal?.throwIfAborted()
  const url = socketURL(bare(addr))
  log('create websocket connection to %s', url)
  const socket = new WebSocket(url)
  socket.binaryType = 'arraybuffer'
  try {
    await race(new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve)
      socket.addEventListener('error', reject)
    }), options.signal)
  } catch (err) {
    socket.close()
    count(options.signal?.aborted ? 'abort' : 'error')
    throw Object.assign(error('ConnectionFailedError', `Could not connect to ${url}`), { cause: err })
  }
  log('connected %s', addr)
  count('connect')
  const maConn = new SocketConnection(socket, addr, options.log(), init)
  maConn.addEventListener('close', ({ error: err, local }) => {
    count('end')
    count(err ? local ? 'abort' : 'reset' : '_remote_close')
  })
  log('new outbound connection %s', addr)
  const { log: _, ...rest } = options
  const connection = await options.upgrader.upgradeOutbound(maConn, rest)
  log('outbound connection %s upgraded', addr)
  return connection
}
