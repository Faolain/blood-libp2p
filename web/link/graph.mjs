/** The name in the source: `blood$p2p.swarm_p2p.swarm.settle_1952…$31a2…` is p2p.swarm.settle. */
export function plain (symbol) {
  return symbol.replace(/^blood\$/, '').replace(/\$[0-9a-f]{32}(\.llvm\.\d+)?$/, '')
    .replace(/^([\w.]+?)_(?=\1\.)/, '').replace(/_[0-9a-f]{20,}$/, '').replace(/(\.Machine_for_\w+)_[0-9a-f]{10}$/, '$1')
}

/** Everything that `from` leads to, without what only `stop` leads to. */
export function reach (from, uses, stop) {
  const seen = new Set()
  const todo = [...from]
  while (todo.length) {
    const f = todo.pop()
    if (seen.has(f) || stop.has(f)) continue
    seen.add(f)
    todo.push(...uses(f))
  }
  return seen
}

/** For each set of entries, the functions that nothing but this set leads to. A part may call another one's entries. */
export function divide (roots, uses, entries) {
  const main = reach(roots, uses, new Set(entries.flatMap(e => [...e])))
  const reached = entries.map((e, k) => reach(e, uses, new Set([...main, ...entries.flatMap((o, i) => i === k ? [] : [...o])])))
  return reached.map(set => new Set([...set].filter(f => reached.every(other => other === set || !other.has(f)))))
}
