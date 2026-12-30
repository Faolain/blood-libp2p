// What GossipSub counts for the register of the application, under js-libp2p's names: what became of messages, topics and peers. Its
// metrics about its own insides, such as the sizes of its caches and why each peer entered a mesh, have no counterpart in Blood.
const total = (name, help, ...labelNames) => ({ name: `gossipsub_${name}`, help, labelNames })
const byTopic = (name, help) => total(name, help, 'topic')
const configs = {
  enabled: total('protocol', 'Status of enabled protocols', 'protocol'),
  joined: total('topic_subscription_status', 'Status of our subscription to this topic', 'topicStr'),
  peers: total('topic_peer_count', 'Number of peers subscribed to each topic', 'topicStr'),
  mesh: total('mesh_peer_count', 'Number of peers in our mesh', 'topicStr'),
  accept: byTopic('accepted_messages_total', 'Total accepted messages for each topic'),
  ignore: byTopic('ignored_messages_total', 'Total ignored messages for each topic'),
  reject: byTopic('rejected_messages_total', 'Total rejected messages for each topic'),
  hits: total('async_validation_mcache_hit_total', 'Async validation result reported by the user layer', 'hit'),
  published: byTopic('msg_publish_count_total', 'Total count of msg published by topic'),
  publishedTo: byTopic('msg_publish_peers_total', 'Total count of peers that we publish a msg to'),
  publishedBytes: byTopic('msg_publish_bytes_total', 'Total count of msg publish data.length bytes'),
  received: byTopic('msg_received_prevalidation_total', 'Total count of recv msgs before any validation'),
  valid: byTopic('pre_validation_valid_total', 'Total count of valid messages received'),
  duplicate: byTopic('pre_validation_duplicate_total', 'Total count of duplicate messages received'),
  invalid: byTopic('pre_validation_invalid_total', 'Total count of invalid messages received'),
  invalidByTopic: byTopic('msg_received_invalid_by_topic_total', 'Tracks specific invalid message by topic'),
  threshold: total('peers_by_score_threshold_count', 'Current count of peers by score threshold', 'threshold')
}
// In the order in which the swarm gives them
const plain = [
  ['rpc_recv_count_total', 'RPC recv'], ['rpc_sent_count_total', 'RPC sent'], ['rpc_sent_message_total', 'RPC sent'], ['rpc_recv_graft_total', 'RPC recv'],
  ['rpc_recv_prune_total', 'RPC recv'], ['idontwant_rcv_msgids_total', 'Total received IDONTWANT messages'], ['rpc_sent_graft_total', 'RPC sent'],
  ['rpc_sent_prune_total', 'RPC sent'], ['rpc_sent_idontwant_total', 'RPC sent']
]

/** `read` asks the swarm for what it has counted. */
export function meter (register, labels, protocols, thresholds, read) {
  const gauges = Object.fromEntries(Object.entries(configs).map(([key, config]) => [key, register.gauge(config)]))
  const counters = plain.map(([name, help]) => register.gauge({ name: 'gossipsub_' + name, help }))
  const message = register.gauge({ name: 'gossipsub_rpc_recv_message_total', help: 'RPC recv' })
  const average = register.avgMinMax?.({ name: 'gossipsub_score', help: 'Avg min max of gossip scores' })
  const labelled = topic => ({ topic: labels?.get(topic) ?? topic })
  // Several topics can have one label, and the swarm counts from the start each time that the node starts.
  let before = new Map()
  // What the validators of the page have turned down, by topic
  let refused = new Map()
  const raise = (gauge, values, key, now) => {
    const more = now - (before.get(key) ?? 0)
    // One that a validator turned down after we had counted it as valid
    if (more <= 0) return
    before.set(key, now)
    values ? gauge.inc(values, more) : gauge.inc(more)
  }
  function update () {
    const [all, topics, scores] = read()
    all.forEach((n, i) => raise(counters[i], undefined, i, n))
    raise(message, undefined, 'messages', topics.reduce((sum, [, [received]]) => sum + received, 0))
    for (const [topic, [received, duplicates, broken, mesh, peers]] of topics) {
      if (!topic) continue
      const invalid = broken + (refused.get(topic) ?? 0)
      const label = labelled(topic)
      const counted = { received, valid: received - duplicates - invalid, duplicate: duplicates, invalid, invalidByTopic: invalid }
      for (const [key, n] of Object.entries(counted)) raise(gauges[key], label, key + ' ' + topic, n)
      gauges.mesh.set({ topicStr: topic }, mesh)
      gauges.peers.set({ topicStr: topic }, peers)
    }
    for (const [threshold, least] of Object.entries(thresholds)) gauges.threshold.set({ threshold }, scores.filter(n => n >= least).length)
    average?.set(scores)
  }
  for (const protocol of protocols) gauges.enabled.set({ protocol }, 1)
  message.addCollect?.(update)
  return {
    update,
    restart () {
      before = new Map()
      refused = new Map()
    },
    refused (topic) { refused.set(topic, (refused.get(topic) ?? 0) + 1) },
    joined (topicStr, on) {
      gauges.joined.set({ topicStr }, Number(on))
      gauges.mesh.set({ topicStr }, 0)
    },
    reported (topic, acceptance) {
      gauges.hits.inc({ hit: topic === undefined ? 'miss' : 'hit' })
      if (topic !== undefined) gauges[acceptance]?.inc(labelled(topic))
    },
    published (topic, peers, size) {
      const label = labelled(topic)
      gauges.published.inc(label, 1)
      gauges.publishedTo.inc(label, peers)
      gauges.publishedBytes.inc(label, peers * size)
    }
  }
}
