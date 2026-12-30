import { error } from './values.js'
import { isStartable } from './interface.js'
import { defaultLogger } from './logger.js'
import { whole, belongs, ofSwarm } from './options.js'

const optional = ['metrics', 'connectionProtector', 'dns', 'engine']
const stages = ['beforeStart', 'start', 'afterStart', 'beforeStop', 'stop', 'afterStop']

// What the parts of a node know each other by. Each finds the others here once it needs them.
export function defaultComponents (init = {}, node) {
  const parts = { ...init, logger: init.logger ?? defaultLogger() }
  let started = false
  const own = { components: parts, isStarted: () => started, then: undefined }
  for (const stage of stages) {
    own[stage] = async () => {
      await Promise.all(Object.values(parts).filter(isStartable).map(async part => part[stage]?.()))
      if (stage === 'start') started = true
      if (stage === 'stop') started = false
    }
  }
  const container = new Proxy({}, {
    get (_, name) {
      if (typeof name !== 'string' || Object.hasOwn(own, name)) return own[name]
      const found = parts[name]
      if (found == null && !optional.includes(name)) throw error('MissingServiceError', `${name} not set`)
      return found
    },
    set (_, name, value) {
      parts[name] = value
      if (node) belongs(value, own[whole])
      return true
    },
    has: (_, name) => name in parts
  })
  if (node) {
    own[whole] = new Proxy(node, {
      get (_, name) {
        if (name === 'own' || name === 'registered') return true
        if (name === 'container') return container
        if (name === 'parts' || name === 'status') return node[name]
        return ofSwarm.includes(name) ? parts.engine?.[name].bind(parts.engine) : parts[name]
      }
    })
    for (const part of [own[whole], parts.events, parts.peerId]) belongs(part, own[whole])
  }
  return container
}
const symbolic = (service, name) => {
  const list = service?.[Symbol.for('@libp2p/service-' + name)]
  return Array.isArray(list) ? list : []
}
export function checkServiceDependencies ({ components }) {
  const parts = Object.values(components)
  const offered = new Set(parts.flatMap(part => symbolic(part, 'capabilities')))
  for (const part of parts) {
    for (const wanted of symbolic(part, 'dependencies')) {
      if (offered.has(wanted)) continue
      throw error('UnmetServiceDependenciesError', `Service "${part[Symbol.toStringTag] ?? part}" required capability "${wanted}" but it was not provided by any component, you may need to add additional configuration when creating your node.`)
    }
  }
}
