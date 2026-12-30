// Runs WebAssembly slowly, and follows secrets through it: says where a branch, a `select`, an address, a length or a division depends on one.
// Valgrind can't do this for what an engine makes of the module, and neither can this: it speaks for the instructions as shipped.
const empty = 0x40
const names = {}
for (const [from, list] of [
  [0x45, 'i32.eqz i32.eq i32.ne i32.lt_s i32.lt_u i32.gt_s i32.gt_u i32.le_s i32.le_u i32.ge_s i32.ge_u'],
  [0x50, 'i64.eqz i64.eq i64.ne i64.lt_s i64.lt_u i64.gt_s i64.gt_u i64.le_s i64.le_u i64.ge_s i64.ge_u'],
  [0x67, 'i32.clz i32.ctz i32.popcnt i32.add i32.sub i32.mul i32.div_s i32.div_u i32.rem_s i32.rem_u i32.and i32.or i32.xor i32.shl i32.shr_s i32.shr_u i32.rotl i32.rotr'],
  [0x79, 'i64.clz i64.ctz i64.popcnt i64.add i64.sub i64.mul i64.div_s i64.div_u i64.rem_s i64.rem_u i64.and i64.or i64.xor i64.shl i64.shr_s i64.shr_u i64.rotl i64.rotr'],
  [0xa7, 'i32.wrap'], [0xac, 'i64.extend_s i64.extend_u'], [0xc0, 'i32.extend8_s i32.extend16_s i64.extend8_s i64.extend16_s i64.extend32_s']
]) list.split(' ').forEach((name, i) => { names[from + i] = name })

const s64 = x => BigInt.asIntN(64, x)
const u64 = x => BigInt.asUintN(64, x)
const bit = b => b ? 1 : 0
/** i32 as an unsigned number, i64 and v128 as an unsigned BigInt */
const does = {
  'i32.eqz': a => bit(!a), 'i32.eq': (a, b) => bit(a === b), 'i32.ne': (a, b) => bit(a !== b),
  'i32.lt_s': (a, b) => bit((a | 0) < (b | 0)), 'i32.lt_u': (a, b) => bit(a < b), 'i32.gt_s': (a, b) => bit((a | 0) > (b | 0)), 'i32.gt_u': (a, b) => bit(a > b),
  'i32.le_s': (a, b) => bit((a | 0) <= (b | 0)), 'i32.le_u': (a, b) => bit(a <= b), 'i32.ge_s': (a, b) => bit((a | 0) >= (b | 0)), 'i32.ge_u': (a, b) => bit(a >= b),
  'i32.clz': a => Math.clz32(a), 'i32.ctz': a => a ? 31 - Math.clz32(a & -a) : 32,
  'i32.popcnt': a => a.toString(2).replaceAll('0', '').length, 'i64.popcnt': a => BigInt(a.toString(2).replaceAll('0', '').length),
  'i64.clz': a => a ? BigInt(64 - a.toString(2).length) : 64n, 'i64.ctz': a => a ? BigInt((a & -a).toString(2).length - 1) : 64n,
  'i32.add': (a, b) => (a + b) >>> 0, 'i32.sub': (a, b) => (a - b) >>> 0, 'i32.mul': (a, b) => Math.imul(a, b) >>> 0,
  'i32.div_u': (a, b) => Math.floor(a / b), 'i32.rem_u': (a, b) => a % b, 'i32.div_s': (a, b) => ((a | 0) / (b | 0)) >>> 0, 'i32.rem_s': (a, b) => ((a | 0) % (b | 0)) >>> 0,
  'i32.and': (a, b) => (a & b) >>> 0, 'i32.or': (a, b) => (a | b) >>> 0, 'i32.xor': (a, b) => (a ^ b) >>> 0,
  'i32.shl': (a, b) => (a << b) >>> 0, 'i32.shr_s': (a, b) => (a >> b) >>> 0, 'i32.shr_u': (a, b) => a >>> b,
  'i32.rotl': (a, b) => (a << b | a >>> (32 - (b & 31)) % 32 * bit(b & 31)) >>> 0, 'i32.rotr': (a, b) => does['i32.rotl'](a, 32 - (b & 31)),
  'i64.eqz': a => bit(!a), 'i64.eq': (a, b) => bit(a === b), 'i64.ne': (a, b) => bit(a !== b),
  'i64.lt_s': (a, b) => bit(s64(a) < s64(b)), 'i64.lt_u': (a, b) => bit(a < b), 'i64.gt_s': (a, b) => bit(s64(a) > s64(b)), 'i64.gt_u': (a, b) => bit(a > b),
  'i64.le_s': (a, b) => bit(s64(a) <= s64(b)), 'i64.le_u': (a, b) => bit(a <= b), 'i64.ge_s': (a, b) => bit(s64(a) >= s64(b)), 'i64.ge_u': (a, b) => bit(a >= b),
  'i64.add': (a, b) => u64(a + b), 'i64.sub': (a, b) => u64(a - b), 'i64.mul': (a, b) => u64(a * b),
  'i64.div_u': (a, b) => a / b, 'i64.rem_u': (a, b) => a % b, 'i64.div_s': (a, b) => u64(s64(a) / s64(b)), 'i64.rem_s': (a, b) => u64(s64(a) % s64(b)),
  'i64.and': (a, b) => a & b, 'i64.or': (a, b) => a | b, 'i64.xor': (a, b) => a ^ b,
  'i64.shl': (a, b) => u64(a << (b & 63n)), 'i64.shr_s': (a, b) => u64(s64(a) >> (b & 63n)), 'i64.shr_u': (a, b) => a >> (b & 63n),
  'i64.rotl': (a, b) => u64(a << (b & 63n)) | a >> (64n - (b & 63n)), 'i64.rotr': (a, b) => does['i64.rotl'](a, 64n - (b & 63n)),
  'i32.wrap': a => Number(a & 0xffffffffn), 'i64.extend_s': a => u64(BigInt(a | 0)), 'i64.extend_u': a => BigInt(a),
  'i32.extend8_s': a => (a << 24 >> 24) >>> 0, 'i32.extend16_s': a => (a << 16 >> 16) >>> 0,
  'i64.extend8_s': a => u64(BigInt.asIntN(8, a)), 'i64.extend16_s': a => u64(BigInt.asIntN(16, a)), 'i64.extend32_s': a => u64(BigInt.asIntN(32, a))
}
const single = new Set(['i32.eqz', 'i64.eqz', 'i32.clz', 'i32.ctz', 'i32.popcnt', 'i64.clz', 'i64.ctz', 'i64.popcnt', 'i32.wrap', 'i64.extend_s', 'i64.extend_u', 'i32.extend8_s', 'i32.extend16_s', 'i64.extend8_s', 'i64.extend16_s', 'i64.extend32_s'])
/** Bytes, whether the value is a BigInt, and how many bits a signed one has */
const loads = { 0x28: [4], 0x29: [8, true], 0x2c: [1, false, 8], 0x2d: [1], 0x2e: [2, false, 16], 0x2f: [2], 0x30: [1, true, 8], 0x31: [1, true], 0x32: [2, true, 16], 0x33: [2, true], 0x34: [4, true, 32], 0x35: [4, true] }
const stores = { 0x36: 4, 0x37: 8, 0x3a: 1, 0x3b: 2, 0x3c: 1, 0x3d: 2, 0x3e: 4 }

export function parse (bytes) {
  let at = 8
  const u32 = () => { let n = 0; for (let k = 1; ; k *= 128) { const b = bytes[at++]; n += (b & 127) * k; if (b < 128) return n } }
  const signed = () => { let n = 0n; for (let k = 0n; ;) { const b = bytes[at++]; n |= BigInt(b & 127) << k; k += 7n; if (b < 128) return b & 64 ? n - (1n << k) : n } }
  const list = read => Array.from({ length: u32() }, read)
  const text = () => { const n = u32(); return Buffer.from(bytes.subarray(at, at += n)).toString() }
  const constant = () => { const op = bytes[at++]; const n = op === 0x23 ? u32() : Number(signed()) >>> 0; at++; return n }
  const m = { types: [], imports: [], functions: [], exports: new Map(), elements: [], data: [], globals: [], table: 0, pages: 0, symbols: new Map() }
  const code = end => {
    const out = []
    const open = []
    while (at < end) {
      const from = at
      const op = bytes[at++]
      let [a, b] = [0, 0]
      if (op >= 2 && op <= 4) {
        const t = bytes[at] === empty || bytes[at] >= 0x6f ? bytes[at++] : m.types[u32()]
        a = typeof t === 'object' ? [t.params, t.results] : [0, t === empty ? 0 : 1]
        open.push(out.length)
      } else if (op === 5) out[open.at(-1)].other = out.length
      else if (op === 0x0b) {
        if (open.length) {
          const start = out[open.pop()]
          start.end = out.length
          if (start.other !== undefined) out[start.other].end = out.length
        }
      } else if (op === 0x0c || op === 0x0d || op === 0x10 || (op >= 0x20 && op <= 0x24)) a = u32()
      else if (op === 0x0e) { a = list(u32); a.push(u32()) }
      else if (op === 0x11) { a = u32(); u32() }
      else if (op === 0x1c) list(u32)
      else if (op >= 0x28 && op <= 0x3e) { u32(); a = u32() }
      else if (op === 0x3f || op === 0x40) at++
      else if (op === 0x41) a = Number(signed()) >>> 0
      else if (op === 0x42) a = u64(signed())
      else if (op === 0xfc) { a = u32(); if (a === 10) at += 2; else if (a === 11) at++; else if (a > 7) throw Error('0xfc ' + a) }
      else if (op === 0xfd) {
        a = u32()
        if (a <= 11 || a === 92 || a === 93) { u32(); b = u32() }
        else if (a === 12) { for (let i = 0; i < 16; i++) b = BigInt(b) | BigInt(bytes[at++]) << BigInt(8 * i) }
        else if (a === 13) b = bytes.subarray(at, at += 16)
        else if (a >= 21 && a <= 34) b = bytes[at++]
        else if (a >= 84 && a <= 91) { u32(); b = [u32(), bytes[at++]] }
      }
      out.push({ op, a, b, from })
    }
    return out
  }
  while (at < bytes.length) {
    const id = bytes[at++]
    const size = u32()
    const end = at + size
    if (id === 1) m.types = list(() => { at++; const params = list(() => at++).length; return { params, results: list(() => at++).length } })
    else if (id === 2) m.imports = list(() => {
      const [module, name, kind] = [text(), text(), bytes[at++]]
      let type
      if (kind === 0) type = m.types[u32()]
      else if (kind === 3) at += 2
      else { if (kind === 1) at++; if (u32() & 1) u32(); u32() }
      return { module, name, kind, type }
    })
    else if (id === 3) m.functions = list(() => ({ type: m.types[u32()] }))
    else if (id === 4) list(() => { at++; const f = u32(); m.table = u32(); if (f & 1) u32() })
    else if (id === 5) list(() => { const f = u32(); m.pages = u32(); if (f & 1) u32() })
    else if (id === 6) m.globals = list(() => { at += 2; return constant() })
    else if (id === 7) list(() => { const name = text(); m.exports.set(name, { kind: bytes[at++], index: u32() }) })
    else if (id === 9) m.elements = list(() => { u32(); at++; const offset = Number(signed()); at++; return { offset, functions: list(u32) } })
    else if (id === 10) list((_, i) => {
      const stop = u32() + at
      m.functions[i].locals = list(() => { const n = u32(); return Array(n).fill(bytes[at++] === 0x7f ? 0 : 0n) }).flat()
      m.functions[i].code = code(stop)
    })
    else if (id === 11) m.data = list(() => { u32(); at++; const offset = Number(signed()) >>> 0; at++; const n = u32(); return { offset, bytes: bytes.subarray(at, at += n) } })
    else if (id === 0 && text() === 'name') while (at < end) {
      const kind = bytes[at++]
      const stop = u32() + at
      if (kind === 1) list(() => m.symbols.set(u32(), text()))
      at = stop
    }
    at = end
  }
  return m
}

/** The main module and its parts. The names of their functions are only for the report. `host` has the main module's imports. */
export class Machine {
  /** Where something depended on a secret, and how often */
  found = new Map()
  /** Instructions so far */
  steps = 0
  /** Eight bytes that are public, though they come from a secret */
  open = new Set()
  #table = []
  #stack = [0]
  constructor ({ main, parts = {}, names = {}, host = {} }) {
    const core = parse(main)
    this.memory = new Uint8Array((core.pages + 64) * 65536)
    /** 1 for each byte that holds a secret */
    this.secret = new Uint8Array(this.memory.length)
    this.view = new DataView(this.memory.buffer)
    this.pages = core.pages
    this.#stack[0] = core.globals[0]
    const functions = this.#load('main', core, i => host[i.name])
    for (const [name, bytes] of Object.entries(parts)) {
      this.#load(name, { ...parse(bytes), symbols: names[name] ?? new Map() }, i => functions[core.exports.get(i.name)?.index] ?? (() => { throw Error('No ' + i.name) })())
    }
    this.exports = name => functions[core.exports.get(name).index]
  }
  #load (name, m, imported) {
    const own = m.functions.map((f, i) => ({ ...f, module: name, index: m.imports.filter(i => i.kind === 0).length + i }))
    const functions = [...m.imports.filter(i => i.kind === 0).map(i => {
      const f = imported(i)
      return typeof f === 'object' ? f : { type: i.type, host: f ?? (() => { throw Error('The host has no ' + i.name) }) }
    }), ...own]
    for (const f of own) {
      f.functions = functions
      f.types = m.types
      f.name = m.symbols.get(f.index) ?? '#' + f.index
    }
    for (const e of m.elements) e.functions.forEach((f, i) => { this.#table[e.offset + i] = functions[f] })
    for (const d of m.data) this.memory.set(d.bytes, d.offset)
    return functions
  }
  #note (f, { from }, what) {
    const place = `${what} in ${f.module} ${f.name} at ${from}`
    this.found.set(place, (this.found.get(place) ?? 0) + 1)
  }
  /** Calls with numbers, which are no secrets */
  call (name, ...args) { return this.run(this.exports(name), args, args.map(() => 0))[0][0] }
  run (f, args, dark) {
    if (f.host) return [[f.host(...args)].slice(0, f.type.results), [0]]
    const { memory, secret, view } = this
    const locals = [...args, ...f.locals]
    const hidden = [...dark, ...f.locals.map(() => 0)]
    const [values, taints, labels] = [[], [], []]
    const push = (v, t) => { values.push(v); taints.push(t) }
    const place = (i, offset, size) => {
      if (taints.pop()) this.#note(f, i, 'address')
      const p = values.pop() + offset
      if (p + size > this.pages * 65536) throw RangeError('Memory access out of bounds')
      return p
    }
    const covered = (p, n) => { for (let k = p; k < p + n; k++) if (secret[k]) return 1; return 0 }
    const leave = depth => {
      const label = labels[labels.length - 1 - depth]
      if (!label) return f.code.length
      const from = values.length - label.arity
      values.splice(label.height, from - label.height)
      taints.splice(label.height, from - label.height)
      labels.length -= label.loop ? depth : depth + 1
      return label.to
    }
    for (let pc = 0; pc < f.code.length; pc++) {
      const i = f.code[pc]
      const { op, a, b } = i
      this.steps++
      const name = names[op]
      if (name) {
        const y = values.pop()
        const t = taints.pop()
        if (!does[name]) throw Error('No ' + name)
        if (single.has(name)) { push(does[name](y), t); continue }
        const both = taints.pop() | t
        if (both && /div|rem/.test(name)) this.#note(f, i, 'division')
        push(does[name](values.pop(), y), both)
      } else if (loads[op]) {
        const [size, big, sign] = loads[op]
        const p = place(i, a, size)
        const t = covered(p, size)
        let v = size === 1 ? view.getUint8(p) : size === 2 ? view.getUint16(p, true) : size === 4 ? view.getUint32(p, true) : view.getBigUint64(p, true)
        if (big) v = BigInt(v)
        push(sign ? big ? u64(BigInt.asIntN(sign, v)) : (v << 32 - sign >> 32 - sign) >>> 0 : v, t)
      } else if (stores[op]) {
        const size = stores[op]
        const v = values.pop()
        const t = taints.pop()
        const p = place(i, a, size)
        const n = Number(BigInt.asUintN(32, BigInt(v)))
        if (size === 8) view.setBigUint64(p, v, true); else if (size === 4) view.setUint32(p, n, true); else if (size === 2) view.setUint16(p, n, true); else view.setUint8(p, n)
        secret.fill(size === 8 && this.open.has(v) ? 0 : t, p, p + size)
      } else switch (op) {
        case 0x00: throw new WebAssembly.RuntimeError('unreachable in ' + f.name)
        case 0x01: break
        case 0x02: case 0x03: labels.push({ to: op === 3 ? pc : i.end, height: values.length - a[0], arity: a[op === 3 ? 0 : 1], loop: op === 3 }); break
        case 0x04: {
          if (taints.pop()) this.#note(f, i, 'branch')
          const yes = values.pop()
          labels.push({ to: i.end, height: values.length - a[0], arity: a[1] })
          if (!yes) { if (i.other === undefined) labels.pop(); pc = i.other ?? i.end }
          break
        }
        case 0x05: labels.pop(); pc = i.end; break
        case 0x0b: labels.pop(); break
        case 0x0c: pc = leave(a); break
        case 0x0d: if (taints.pop()) this.#note(f, i, 'branch'); if (values.pop()) pc = leave(a); break
        case 0x0e: if (taints.pop()) this.#note(f, i, 'branch'); pc = leave(a[Math.min(values.pop(), a.length - 1)]); break
        case 0x0f: pc = f.code.length; break
        case 0x10: case 0x11: {
          if (op === 0x11 && taints.pop()) this.#note(f, i, 'branch')
          const g = op === 0x10 ? f.functions[a] : this.#table[values.pop()]
          if (!g) throw Error('Nothing to call')
          const n = g.type.params
          const [r, t] = this.run(g, n ? values.splice(-n) : [], n ? taints.splice(-n) : [])
          for (let k = 0; k < g.type.results; k++) push(typeof r[k] === 'boolean' ? Number(r[k]) : r[k], t[k])
          break
        }
        case 0x1a: values.pop(); taints.pop(); break
        case 0x1b: case 0x1c: {
          const c = values.pop()
          const dark = taints.pop()
          if (dark) this.#note(f, i, 'select')
          const [y, t] = [values.pop(), taints.pop()]
          const [x, s] = [values.pop(), taints.pop()]
          push(c ? x : y, dark | (c ? s : t))
          break
        }
        case 0x20: push(locals[a], hidden[a]); break
        case 0x21: locals[a] = values.pop(); hidden[a] = taints.pop(); break
        case 0x22: locals[a] = values.at(-1); hidden[a] = taints.at(-1); break
        case 0x23: push(this.#stack[0], 0); break
        case 0x24: if (taints.pop()) this.#note(f, i, 'address'); this.#stack[0] = values.pop(); break
        case 0x3f: push(this.pages, 0); break
        case 0x40: {
          const more = values.pop()
          const had = this.pages
          taints.pop()
          if ((had + more) * 65536 > memory.length) push(0xffffffff, 0); else { this.pages += more; push(had, 0) }
          break
        }
        case 0x41: case 0x42: push(a, 0); break
        case 0xfc: {
          if (a < 10) throw Error('0xfc ' + a)
          if (taints.pop()) this.#note(f, i, 'length')
          const n = values.pop()
          const [v, t] = [values.pop(), taints.pop()]
          const p = place(i, 0, n)
          if (a === 11) { memory.fill(v, p, p + n); secret.fill(t, p, p + n); break }
          if (t) this.#note(f, i, 'address')
          memory.copyWithin(p, v, v + n)
          secret.copyWithin(p, v, v + n)
          break
        }
        case 0xfd: this.#vector(i, a, b, { values, taints, push, place, covered }); break
        default: throw Error('No instruction ' + op.toString(16))
      }
    }
    const n = f.type.results
    return [n ? values.slice(-n) : [], n ? taints.slice(-n) : []]
  }
  #vector (i, op, imm, { values, taints, push, place, covered }) {
    const { view, secret } = this
    if (op === 0) {
      const p = place(i, imm, 16)
      push(view.getBigUint64(p, true) | view.getBigUint64(p + 8, true) << 64n, covered(p, 16))
    } else if (op === 11) {
      const [v, t] = [values.pop(), taints.pop()]
      const p = place(i, imm, 16)
      for (const k of [0, 8]) {
        const half = u64(v >> BigInt(8 * k))
        view.setBigUint64(p + k, half, true)
        secret.fill(this.open.has(half) ? 0 : t, p + k, p + k + 8)
      }
    } else if (op === 12) push(imm, 0)
    else if (op === 77) push(BigInt.asUintN(128, ~values.pop()), taints.pop())
    else if ([78, 80, 81].includes(op)) {
      const [y, t] = [values.pop(), taints.pop()]
      const x = values.pop()
      push(op === 78 ? x & y : op === 80 ? x | y : x ^ y, taints.pop() | t)
    } else throw Error('No vector instruction ' + op)
  }
}
