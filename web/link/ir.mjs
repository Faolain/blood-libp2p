// Prepares the linked program, as LLVM's text, for a small download: node ir.mjs IN OUT LISTS
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { divide, plain } from './graph.mjs'
import { parts, unused } from './parts.mjs'

const [input, output, lists] = process.argv.slice(2)
const lines = readFileSync(input, 'utf8').split('\n')
const symbols = text => [...text.matchAll(/@(?:"([^"]+)"|([\w.$-]+))/g)].map(m => m[1] ?? m[2])
const groups = word => new Set(lines.filter(l => l.startsWith('attributes #') && l.includes(word)).map(l => l.split(' ')[1]))
const has = (line, group) => line.match(/ #\d+/g)?.some(a => group.has(a.trim()))

const exported = groups('"wasm-export-name"')
const functions = new Map()
const [exports, runtime, addressed] = [[], [], []]
for (let i = 0; i < lines.length; i++) {
  if (lines[i].startsWith('define ')) {
    const at = i
    while (lines[i] !== '}') i++
    const name = symbols(lines[at])[0]
    functions.set(name, { at, end: i, name: plain(name), uses: symbols(lines.slice(at + 1, i).join('\n')) })
    if (has(lines[at], exported)) exports.push(name)
    // Code generation adds calls to the runtime, such as __multi3.
    else if (!/blood|^qfnthunk_/.test(name) && !/^define (internal|private) /.test(lines[at])) runtime.push(name)
  } else if (lines[i].startsWith('@') && !lines[i].startsWith('@llvm.')) {
    addressed.push(...symbols(lines[i]).slice(1))
  }
}
const uses = f => functions.get(f)?.uses.filter(name => functions.has(name)) ?? []
const select = patterns => [...functions.keys()].filter(f => patterns.some(p => p.test(functions.get(f).name)))
const mark = f => { lines[functions.get(f).at] = lines[functions.get(f).at].replace(/( noinline)? (#\d+)(?=[^#]*$)/, ' noinline $2') }

// The settings of a node are plain fields, so whether p2p.web turns one on is in its source alone.
const source = readdirSync('pkg/web').filter(f => f.endsWith('.blood')).map(f => readFileSync('pkg/web/' + f, 'utf8')).join('\n')
const left = unused.filter(({ name, starts, setting }) => {
  const used = select([starts]).length || setting?.test(source)
  if (used) console.log('kept in the main module, because p2p.web uses it:', name)
  return !used
})
/** Gives the function that says whether something is there another body. */
function answer (present, before, body) {
  const [f] = select([present])
  if (!f) throw Error('Not in the program: ' + present)
  const { at, end } = functions.get(f)
  // `true.black_box()`. LLVM has seen no value there, so nobody can have left out the question.
  if (!/^\s*ret i1 %/.test(lines[end - 1]) || end - at > 12 || !lines.slice(at, end).some(l => l.includes(' asm '))) throw Error('Unexpected code in ' + present)
  lines.fill('', at + 1, end)
  lines[at] = before + lines[at].replace(/ (noinline )?#\d+ (?=[^#]*$)/, ' noinline nounwind ')
  lines[at + 1] = body
}
for (const { entries, present } of left) {
  answer(present, '', '  ret i1 false')
  // LLVM drops them for that, so what they need doesn't count here.
  for (const f of select(entries)) functions.get(f).uses = []
}

// A trap that notes where it happened takes a tenth of the module, and nothing reads the note.
for (let i = 1; i < lines.length; i++) {
  if (/^\s*unreachable/.test(lines[i])) lines[i - 1] = lines[i - 1].replace(/^\s*(tail )?call void @__blood_trap_\w+\(.*/, '  call void @llvm.trap()')
}

// A part brings the byte that says it is there. Without it the memory has a zero in that place.
for (const [name, { present }] of Object.entries(parts)) {
  answer(present, `@"here ${name}" = internal constant i8 1, section "part_${name}"\n`, `  %here = load volatile i8, ptr @"here ${name}"\n  %yes = icmp ne i8 %here, 0\n  ret i1 %yes`)
}

// The steps of ChaCha20 and Poly1305 for long data. std wants them inlined, but at `--opt z` Blood 0.0.25 leaves
// that to LLVM (anomalyco/blood 10103), and as calls they take twice the time.
const steps = ['cc_qr', 'cc_batch_col', 'cc_batch_diag', 'cc_batch_init', 'cc_batch_add', 'cc_batch_words_mac', 'cc_batch_xor_512', 'cc_transpose8', 'cc_transpose_xor8', 'cc_poly_step_raw']
const quick = steps.flatMap(name => [...functions.keys()].filter(f => functions.get(f).name === 'std.crypto.' + name))
// Which of them Blood has put into their callers by itself changes with the rest of the program. If most are gone, std has other names for them.
if (quick.length < steps.length / 2) throw Error('No longer in std: ' + steps.join())
for (const f of quick) lines[functions.get(f).at] = lines[functions.get(f).at].replace(/ (#\d+)(?=[^#]*$)/, ' alwaysinline $1')

// LLVM would put a function with one caller into it, whatever its size. The browser then optimizes 60 KB at once when
// a few lines of it are busy, just as the first data comes in.
for (const [f, { at, end }] of functions) if (end - at > 100 && !quick.includes(f)) mark(f)

const names = Object.keys(parts)
const sets = divide([...exports, ...runtime, ...addressed], uses, names.map(name => select(parts[name].entries)))
for (const set of sets) {
  const outside = new Set([...functions.keys()].filter(f => !set.has(f)).flatMap(uses))
  for (const f of set) if (outside.has(f)) mark(f)
}

// The constants that only one part uses go with it. split.mjs finds them by the names of their segments.
const constants = new Map()
for (let i = 0; i < lines.length; i++) if (/^@.* (constant|global) /.test(lines[i])) constants.set(symbols(lines[i])[0], { at: i, uses: symbols(lines[i]).slice(1), homes: new Set() })
const place = (name, home) => {
  const c = constants.get(name)
  if (!c || c.homes.has(home)) return
  c.homes.add(home)
  for (const other of c.uses) place(other, home)
}
for (const [name, c] of constants) if (!/ (private|internal|hidden|linkonce_odr) /.test(lines[c.at]) || / (global|thread_local) /.test(lines[c.at])) place(name, '')
for (const f of functions.values()) f.home = ''
sets.forEach((set, i) => { for (const f of set) functions.get(f).home = names[i] })
for (const { uses, home } of functions.values()) for (const name of uses) place(name, home)
for (const { at, homes } of constants.values()) {
  const [home] = homes
  // With `unnamed_addr` LLVM would take a section for text that may be merged as soon as one constant looks like that.
  if (homes.size === 1 && home && !/, section /.test(lines[at])) lines[at] = lines[at].replace(/ (local_)?unnamed_addr /, ' ').replace(/(, comdat[^,]*)?(, align \d+)?$/, `, section "part_${home}"$1$2`)
}
writeFileSync(output, lines.join('\n'))
writeFileSync(lists, JSON.stringify({ exports, runtime, unused: left.map(u => u.name), parts: Object.fromEntries(names.map((name, i) => [name, [...sets[i]]])) }))
