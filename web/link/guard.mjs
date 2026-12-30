// Stops the build if anything can get to a part without asking whether it is there: node guard.mjs SIMPLIFIED.ll LISTS [PART...]
//
// For each part LLVM simplifies the whole program once more, with a `present` that says no. That drops whatever only runs after a yes.
// If an entry of the part can still be reached then, a page without the part could run into it. So this looks at what the program does, not at how
// often it calls something: a call that has lost its check shows, and so does one that is in both branches of an if.
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { plain, reach } from './graph.mjs'
import { parts, unused } from './parts.mjs'

const [input, lists, ...only] = process.argv.slice(2)
const { exports, runtime, unused: left } = JSON.parse(readFileSync(lists))
const text = readFileSync(input, 'utf8')
const named = line => [...line.matchAll(/@(?:"([^"]+)"|([\w.$-]+))/g)].map(m => m[1] ?? m[2])

function read (program) {
  const functions = new Map()
  const addressed = []
  let body
  for (const line of program.split('\n')) {
    if (line.startsWith('define ')) functions.set(named(line)[0], body = [])
    else if (line === '}') body = undefined
    else if (body) body.push(...named(line))
    else if (line.startsWith('@')) addressed.push(...named(line).slice(1))
  }
  return { functions, addressed, uses: f => functions.get(f)?.filter(g => functions.has(g)) ?? [] }
}

/** The program as it is in a page where `present` says no. */
function without (present) {
  const line = text.split('\n').find(l => l.startsWith('define ') && present.test(plain(named(l)[0])))
  if (!line) throw Error('Not in the program: ' + present)
  const at = text.indexOf(line)
  const changed = text.slice(0, at) + line + '\n  ret i1 false' + text.slice(text.indexOf('\n}\n', at))
  return new Promise((resolve, reject) => {
    const opt = spawn('opt', ['-passes=internalize,ipsccp,simplifycfg,globaldce', '-internalize-public-api-list=' + [...exports, ...runtime].join(), '-S', '-o', '-', '-'],
      { stdio: ['pipe', 'pipe', 'inherit'] })
    const out = []
    opt.stdout.on('data', data => out.push(data))
    opt.on('error', reject)
    opt.on('close', code => code ? reject(Error('opt failed')) : resolve(Buffer.concat(out).toString()))
    opt.stdin.on('error', reject)
    opt.stdin.end(changed)
  })
}

const whole = read(text)
const faults = []
/** The calls into `entries` that `program` can still make. */
function ways ({ functions, addressed, uses }, { entries, except }) {
  const roots = [...exports, ...runtime, ...addressed]
  const inside = new Set([...functions.keys()].filter(f => entries.some(p => p.test(plain(f)))))
  const found = stop => new Set([...reach(roots, uses, new Set([...inside, ...stop]))].flatMap(f => uses(f).filter(g => inside.has(g)).map(g => `${plain(f)} calls ${plain(g)}`)))
  const all = found([])
  if (!except) return [...all]
  const others = found([...functions.keys()].filter(f => except.through.test(plain(f))))
  return [...all].filter(way => !except.calls.includes(way) || others.has(way))
}
const asks = present => present.source.match(/has_\w+/)[0] + '()'

for (const [name, { entries }] of Object.entries(parts)) {
  // Whoever calls through such an address isn't known.
  for (const f of new Set([...exports, ...runtime, ...whole.addressed])) if (entries.some(p => p.test(plain(f)))) faults.push(`an export or a global names ${plain(f)} of ${name}`)
}
await Promise.all(Object.entries(parts).filter(([name]) => !only.length || only.includes(name)).map(async ([name, part]) => {
  for (const way of ways(read(await without(part.present)), part)) faults.push(`${way} of ${name} without asking ${asks(part.present)} before, and would end the node of a page that hasn't loaded ${name}`)
}))
for (const one of unused.filter(u => left.includes(u.name))) {
  for (const way of ways(whole, one)) faults.push(`${way} without asking ${asks(one.present)} before, and would bring ${one.name}, which no page can use, into every download`)
}
if (faults.length) throw Error('See web/link/parts.mjs:\n' + faults.sort().join('\n'))
