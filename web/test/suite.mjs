// Runs a group of js-libp2p's own tests and compares what fails with known.mjs: node web/test/suite.mjs compliance|upstream
import { registerHooks } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Mocha from 'mocha'
import { suites } from './known.mjs'

const group = process.argv[2]
const { files, tests, known, also } = suites[group]
const path = name => fileURLToPath(new URL(name, import.meta.url))
const replacements = { rsa: ['@libp2p/crypto/keys', './rsa.mjs'], interface: ['@libp2p/interface', '../index.js'] }
// A run of its own for tests that have to pass once one thing is replaced
const { REPLACE, ONLY } = process.env
if (REPLACE) {
  const [from, to] = replacements[REPLACE]
  registerHooks({
    resolve (name, context, next) {
      const inTest = /\/test\/upstream\.mjs$|\/interface-compliance-tests\//.test(context.parentURL)
      return name === from && inTest ? { shortCircuit: true, url: new URL(to, import.meta.url).href } : next(name, context)
    }
  })
}

const mocha = new Mocha({ timeout: 15000 })
for (const file of files) mocha.addFile(path(file))
const only = ONLY && JSON.parse(ONLY)
if (only) mocha.grep(new RegExp(`^(${only.map(name => name.replaceAll(' > ', ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`))
await mocha.loadFilesAsync()
const passed = []
const failed = []
const skipped = []
await new Promise(resolve => {
  const title = test => test.titlePath().join(' > ')
  mocha.run(resolve)
    .on('pass', test => passed.push(title(test)))
    .on('fail', (test, err) => failed.push([title(test), `${err.name}: ${String(err.message).split('\n')[0]}`]))
    .on('pending', test => skipped.push(title(test)))
})

const problems = []
if (only) {
  if (failed.length || passed.length !== only.length) problems.push(`${passed.length} of ${only.length} passed`)
} else {
  const left = new Set(known)
  for (const [test, error] of failed) {
    const row = [...left].find(k => k.test === test)
    left.delete(row)
    if (!row) problems.push(`new failure: ${test}\n    ${error}`)
    else if (row.error !== error) problems.push(`fails for another reason: ${test}\n    now      ${error}\n    expected ${row.error}`)
  }
  for (const test of skipped) problems.push('skipped: ' + test)
  // SPECS picks a few files of upstream.mjs. Then the others are missing, of course.
  if (!process.env.SPECS) {
    for (const { test } of left) problems.push(`${passed.includes(test) ? 'passes now, so take it off the list' : 'did not run'}: ${test}`)
    const ran = passed.length + failed.length + skipped.length
    if (ran !== tests) problems.push(`${ran} tests ran instead of ${tests}`)
    // Each known difference has a run that shows it to be harmless.
    for (const name of Object.keys(replacements)) {
      const list = [...known.filter(k => k.with === name).map(k => k.test), ...also[name] ?? []]
      if (!list.length) continue
      const { status, stdout, stderr } = spawnSync(process.execPath, [path('suite.mjs'), group], { encoding: 'utf8', env: { ...process.env, REPLACE: name, ONLY: JSON.stringify(list) } })
      console.log(`With ${replacements[name].join(' replaced by ')}: ${status ? 'FAILED\n' + stdout + stderr : list.length + ' passed that failed or prove little without'}`)
      if (status) problems.push(`fails also with ${name} replaced`)
    }
    const list = new Set(known.map(k => k.insides).filter(Boolean))
    if (list.size) {
      const { status, stdout, stderr } = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path('insides.mjs')], { encoding: 'utf8' })
      const good = new Set([...stdout.matchAll(/^ *ok \d+ - (.*)$/gm)].map(([, name]) => name))
      const missing = [...list].filter(name => !good.has(name))
      console.log(`insides.mjs: ${status || missing.length ? 'FAILED\n' + stdout + stderr : list.size + ' tests passed'}`)
      if (status) problems.push('insides.mjs fails')
      for (const name of missing) problems.push('not passed in insides.mjs: ' + name)
    }
  }
}
const differences = only ? [] : known.filter(k => failed.some(([test, error]) => test === k.test && error === k.error))
console.log(`\n${passed.length} passed, ${differences.length} known differences`)
for (const { test, why } of differences) console.log(`  ${test}\n    ${why}`)
for (const problem of problems) console.log('PROBLEM ' + problem)
process.exit(problems.length ? 1 : 0)
