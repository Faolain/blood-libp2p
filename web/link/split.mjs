// Moves the functions that only one part needs out of the module: node split.mjs IN LISTS OUT
// writes OUT.wasm and OUT-<part>.wasm. They share memory, table and stack. The main module calls into a part through table
// slots that the part fills when it is instantiated, and a part imports what it needs from the main module's exports.
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { divide, plain } from './graph.mjs'
import { parts } from './parts.mjs'

const [input, lists, output] = process.argv.slice(2)
const listed = JSON.parse(readFileSync(lists)).parts
const bytes = readFileSync(input)
let at = 8

const u32 = () => {
  let n = 0
  for (let shift = 0; ; shift += 7) {
    const b = bytes[at++]
    n += (b & 127) * 2 ** shift
    if (b < 128) return n
  }
}
const skip = () => { while (bytes[at++] > 127); }
const take = n => bytes.subarray(at, at += n)
const leb = n => {
  const out = []
  do { out.push(n % 128 + (n > 127 ? 128 : 0)); n = Math.floor(n / 128) } while (n)
  return out
}
// i32.const takes a signed number.
const constant = n => [0x41, ...(n % 128 < 64 && n < 64 ? [n] : [...leb(n).slice(0, -1), ...(leb(n).at(-1) < 64 ? [leb(n).at(-1)] : [leb(n).at(-1) | 128, 0])])]
const vector = items => [leb(items.length), ...items]
const flat = x => Buffer.concat(x.map(i => typeof i === 'number' ? Buffer.of(i) : Array.isArray(i) ? flat(i) : i))
const text = s => [leb(Buffer.byteLength(s)), Buffer.from(s)]
const sized = x => { const data = flat([x]); return [leb(data.length), data] }
const list = read => Array.from({ length: u32() }, read)
const limits = () => {
  const flags = bytes[at++]
  return { flags, min: u32(), max: flags & 1 ? u32() : undefined }
}
const memarg = () => {
  if (u32() & 64) skip()
  skip()
}

/** Finds the places in a function's code that name another function. */
function calls (end) {
  const found = []
  const note = () => {
    const from = at
    found.push({ from, f: u32(), to: at })
  }
  while (at < end) {
    const op = bytes[at++]
    if (op === 0x10 || op === 0x12 || op === 0xd2) note()
    else if (op >= 2 && op <= 4) { if (bytes[at] === 0x40 || bytes[at] >= 0x6f) at++; else skip() }
    else if (op === 0x0c || op === 0x0d || (op >= 0x20 && op <= 0x22) || op === 0x42 || op === 0x41 || op === 0x25 || op === 0x26) skip()
    else if (op === 0x23 || op === 0x24) { if (u32()) throw Error('A second global') }
    else if (op === 0x0e) list(skip) && skip()
    else if (op === 0x11 || op === 0x13) { skip(); skip() }
    else if (op === 0x1c) list(skip)
    else if (op >= 0x28 && op <= 0x3e) memarg()
    else if (op === 0x3f || op === 0x40 || op === 0xd0) at++
    else if (op === 0x43) at += 4
    else if (op === 0x44) at += 8
    else if (op === 0xfc) {
      const sub = u32()
      if (sub === 8 || sub === 9 || sub > 11) throw Error('Unexpected instruction 0xfc ' + sub)
      if (sub > 7) { skip(); if (sub === 10) skip() }
    } else if (op === 0xfd) {
      const sub = u32()
      if (sub <= 11 || sub === 92 || sub === 93) memarg()
      else if (sub === 12 || sub === 13) at += 16
      else if (sub >= 21 && sub <= 34) at++
      else if (sub >= 84 && sub <= 91) { memarg(); at++ }
    } else if (!(op <= 1 || op === 5 || op === 0x0b || op === 0x0f || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4) || op === 0xd1)) {
      throw Error('Unexpected instruction 0x' + op.toString(16))
    }
  }
  return found
}

const raw = {}
const types = []
const imports = []
const symbols = []
const segments = []
const labels = []
let table, codes, elements, exported, kinds
while (at < bytes.length) {
  const id = bytes[at++]
  const size = u32()
  const from = at
  raw[id] = bytes.subarray(from, from + size)
  if (id === 1) list(() => { at++; types.push({ params: list(() => at++).length }); list(() => at++) })
  else if (id === 2) list(() => {
    const start = at
    take(u32())
    take(u32())
    if (bytes[at++]) throw Error('Expected imported functions only')
    imports.push({ type: u32(), raw: bytes.subarray(start, at) })
  })
  else if (id === 3) kinds = list(u32)
  else if (id === 4) table = list(() => { at++; return limits() })
  else if (id === 7) exported = list(() => ({ name: take(u32()).toString(), kind: bytes[at++], index: u32() }))
  else if (id === 9) elements = list(() => {
    if (u32() || bytes[at++] !== 0x41) throw Error('Unexpected table contents')
    const offset = u32()
    at++
    return { offset, functions: list(u32) }
  })
  else if (id === 10) codes = list(() => {
    const end = u32() + at
    const start = at
    const locals = u32()
    for (let i = 0; i < locals; i++) { skip(); at++ }
    return { start, calls: calls(end), end }
  })
  else if (id === 11) list(() => {
    const start = at
    if (u32() || bytes[at++] !== 0x41) throw Error('Unexpected data')
    skip()
    at++
    take(u32())
    segments.push(bytes.subarray(start, at))
  })
  else if (id === 0 && take(u32()).toString() === 'name') while (at < from + size) {
    const kind = bytes[at++]
    const end = u32() + at
    if (kind === 1) list(() => { symbols[u32()] = take(u32()).toString() })
    if (kind === 9) list(() => { labels[u32()] = take(u32()).toString() })
    at = end
  }
  at = from + size
}
if (raw[8] || table.length !== 1) throw Error('Unexpected sections')

const own = i => codes[i - imports.length]
const type = i => i < imports.length ? imports[i].type : kinds[i - imports.length]
const uses = i => own(i)?.calls.map(c => c.f) ?? []
const names = Object.keys(listed)
const wanted = names.map(name => {
  const set = new Set(listed[name])
  return new Set(kinds.map((_, i) => i + imports.length).filter(i => set.has(symbols[i])))
})
const slots = elements.flatMap(e => e.functions.map((f, i) => [e.offset + i, f]))
const held = new Set(wanted.flatMap(set => [...set]))
const roots = [...exported.filter(e => e.kind === 0).map(e => e.index), ...slots.map(([, f]) => f).filter(f => !held.has(f))]
for (const [, f] of slots) {
  const name = names.find(name => parts[name].entries.some(p => p.test(plain(symbols[f]))))
  if (name) throw Error(`A table or an address leads to ${plain(symbols[f])} of ${name}`)
}
const sets = divide(roots, uses, wanted).map(set => new Set([...set].filter(own)))
const data = home => vector(segments.filter((_, i) => (names.includes(labels[i]?.slice(5)) ? labels[i].slice(5) : '') === home))
const home = new Map(sets.flatMap((set, k) => [...set].map(f => [f, k])))

const everything = Array.from({ length: imports.length + codes.length }, (_, i) => i)
const crossing = [...new Set(everything.flatMap(i => uses(i).filter(f => home.has(f) && home.get(f) !== home.get(i))))]
const slotOf = new Map(crossing.map((f, i) => [f, table[0].min + i]))
const short = new Map(everything.filter(i => !home.has(i) || slotOf.has(i)).map((f, i) => [f, '$' + i.toString(36)]))

function code (i, number) {
  const { start, end, calls } = own(i)
  const out = []
  let from = start
  for (const c of calls) {
    out.push(bytes.subarray(from, c.from), leb(number.get(c.f)))
    from = c.to
  }
  out.push(bytes.subarray(from, end))
  return sized(out)
}
function fill (entries, number) {
  const runs = []
  for (const [slot, f] of entries.sort((a, b) => a[0] - b[0])) {
    if (runs.length && runs.at(-1).next === slot) runs.at(-1).items.push(leb(number.get(f)))
    else runs.push({ from: slot, items: [leb(number.get(f))] })
    runs.at(-1).next = slot + 1
  }
  return vector(runs.map(r => [0, constant(r.from), 0x0b, vector(r.items)]))
}
function module (sections) {
  return flat([bytes.subarray(0, 8), ...sections.map(([id, content]) => {
    return [id, sized(content)]
  })])
}
const numbered = functions => new Map(functions.map((f, i) => [f, i]))

for (const f of crossing) {
  const name = names[home.get(f)]
  if (home.get(f) !== undefined && !parts[name].entries.some(p => p.test(plain(symbols[f])))) throw Error(plain(symbols[f]) + ' is called from outside of ' + name)
}
// So a part only fits the main module it was made with, by the same rules. This tells builds apart, and proves nothing about a file.
const rules = ['split.mjs', 'graph.mjs'].map(file => readFileSync(new URL(file, import.meta.url)))
const build = '$' + [bytes, readFileSync(lists), ...rules].reduce((hash, data) => hash.update(data), createHash('sha256')).digest('hex').slice(0, 16)

const needed = new Set()
names.forEach((name, k) => {
  const mine = [...sets[k]].sort((a, b) => a - b)
  const outside = [...new Set(mine.flatMap(uses))].filter(f => !sets[k].has(f)).sort((a, b) => a - b)
  for (const f of outside) needed.add(f)
  const number = numbered([...outside, ...mine])
  const tail = { flags: 0, min: 1 }
  writeFileSync(output + '-' + name + '.wasm', module([
    [1, raw[1]],
    [2, vector([
      [text('core'), text('memory'), 2, tail.flags, tail.min],
      [text('core'), text(build), 1, 0x70, 0, leb(table[0].min + crossing.length)],
      [text('core'), text('$stack'), 3, 0x7f, 1],
      ...outside.map(f => [text('core'), text(short.get(f)), 0, leb(type(f))])
    ])],
    [3, vector(mine.map(f => leb(type(f))))],
    // web/host.js looks for the name.
    [7, vector([[text(name), 1, 0]])],
    [9, fill([...slots.filter(([, f]) => sets[k].has(f)), ...crossing.filter(f => sets[k].has(f)).map(f => [slotOf.get(f), f])], number)],
    [10, vector(mine.map(f => code(f, number)))],
    [11, data(name)]
  ]))
  // Nobody needs the names of these at run time, but tests do.
  writeFileSync(output + '-' + name + '.txt', number.size - mine.length + '\n' + mine.map(f => plain(symbols[f])).join('\n') + '\n')
  console.log(name, mine.length, 'functions, uses', outside.length, 'and is called at', crossing.filter(f => sets[k].has(f)).map(f => plain(symbols[f])).join(' '))
})

const kept = everything.slice(imports.length).filter(f => !home.has(f) || slotOf.has(f))
const number = numbered([...imports.keys(), ...kept])
const call = f => {
  const { params } = types[type(f)]
  return sized([0, Array.from({ length: params }, (_, i) => [0x20, leb(i)]), constant(slotOf.get(f)), 0x11, leb(type(f)), 0, 0x0b])
}
const size = leb(table[0].min + crossing.length)
writeFileSync(output + '.wasm', module([
  [1, raw[1]],
  [2, raw[2]],
  [3, vector(kept.map(f => leb(type(f))))],
  [4, vector([[0x70, 1, size, size]])],
  [5, raw[5]],
  [6, raw[6]],
  [7, vector([
    ...exported.map(e => [text(e.name), e.kind, leb(e.kind ? e.index : number.get(e.index))]),
    [text(build), 1, 0], [text('$stack'), 3, 0],
    ...[...needed].sort((a, b) => a - b).map(f => [text(short.get(f)), 0, leb(number.get(f))])
  ])],
  [9, fill(slots.filter(([, f]) => !home.has(f)), number)],
  [10, vector(kept.map(f => home.has(f) ? call(f) : code(f, number)))],
  [11, data('')],
  [0, [text('name'), 1, sized(vector(kept.map(f => [leb(number.get(f)), text(plain(symbols[f]))])))]]
]))
