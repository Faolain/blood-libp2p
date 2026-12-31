// Runs page.js (built to page.bundle.js) in headless Chrome, or in the Firefox that
// FIREFOX names, and prints what it says.
//   node serve.js MULTIADDR PINGS ECHO_BYTES
// PAGE names another bundle in this directory.
import http from 'node:http'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const [addr, pings, size] = process.argv.slice(2)
let browser
// However this ends, the browser goes too.
process.on('exit', () => browser?.kill())
const end = (code) => { browser?.kill('SIGKILL'); process.exit(code) }
const server = http.createServer((req, res) => {
  if (req.url === '/say') {
    let text = ''
    req.on('data', (d) => { text += d })
    req.on('end', () => {
      console.log(text)
      res.end()
      if (text === 'done') end(0)
      if (text === 'failed') end(1)
    })
  } else if (req.url === '/task') {
    res.end(JSON.stringify({ addr, pings: Number(pings), size: Number(size) }))
  } else if (req.url === '/page.js') {
    res.setHeader('content-type', 'text/javascript')
    res.end(readFileSync(new URL(process.env.PAGE ?? 'page.bundle.js', import.meta.url)))
  } else {
    res.setHeader('content-type', 'text/html')
    res.end('<!doctype html><script type="module" src="/page.js"></script>')
  }
})
server.listen(0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/`
  const profile = mkdtempSync(join(tmpdir(), 'wt-browser-'))
  // Separated by spaces, or by lines if one of them has a space
  const flags = process.env.BROWSER_FLAGS ?? ''
  const more = flags.split(flags.includes('\n') ? '\n' : ' ').filter(Boolean)
  const stdio = ['ignore', 'ignore', process.env.VERBOSE ? 'inherit' : 'ignore']
  if (process.env.FIREFOX) {
    // Nothing but the trial should touch the network.
    writeFileSync(join(profile, 'user.js'), [
      ['app.update.enabled', false], ['browser.shell.checkDefaultBrowser', false], ['datareporting.policy.dataSubmissionEnabled', false],
      ['toolkit.telemetry.enabled', false], ['network.captive-portal-service.enabled', false], ['network.connectivity-service.enabled', false],
      ['browser.aboutwelcome.enabled', false], ['app.normandy.enabled', false], ['services.settings.server', 'http://127.0.0.1:9'],
      ['extensions.getAddons.cache.enabled', false], ['browser.safebrowsing.malware.enabled', false], ['browser.safebrowsing.phishing.enabled', false]
    ].map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'))
    browser = spawn(process.env.FIREFOX, ['--headless', '--no-remote', '--profile', profile, ...more, url], { stdio })
    return
  }
  browser = spawn('google-chrome', [
    '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-gpu',
    '--disable-dev-shm-usage', ...more, `--user-data-dir=${profile}`, url
  ], { stdio })
})
setTimeout(() => { console.log('error time is up'); end(1) }, 60_000)
