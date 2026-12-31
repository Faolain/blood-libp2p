// npm install ws && node server.mjs     then open http://localhost:9000/ in Firefox. With the server on another machine: http://THAT-MACHINE:9000/
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { WebSocketServer } from 'ws'

// The page also tells its results to this server.
createServer((req, res) => {
  if (req.method !== 'POST') return res.setHeader('content-type', 'text/html').end(readFileSync(new URL('page.html', import.meta.url)))
  req.on('data', text => console.log(`page: ${text}`)).on('end', () => res.end())
}).listen(9000)

// Sends 64 KiB messages as fast as they go. At most 4 MiB wait in this process.
new WebSocketServer({ port: 9001 }).on('connection', socket => {
  let sent = 0
  const timer = setInterval(() => {
    for (let i = 0; i < 16 && socket.readyState === 1 && socket.bufferedAmount < 4194304; i++) { socket.send(new Uint8Array(65536)); sent += 65536 }
  }, 5)
  socket.on('error', () => {})
  socket.on('close', () => { clearInterval(timer); console.log(`flood: sent ${Math.round(sent / 1048576)} MiB until the connection was closed`) })
})

// Another server, which only echoes
new WebSocketServer({ port: 9002 }).on('connection', socket => { socket.on('error', () => {}); socket.on('message', data => socket.send(data)) })
