// What a page downloads only if it configures it, and what no page can configure yet.
//
// Every function that is reached through a part's entries alone leaves the main module with them. An entry that runs without
// its part traps, which ends the node, and a peer could make that happen. So whoever calls one asks `present` first, a function of ours in
// Blood that says whether the part is there, and guard.mjs stops the build if there is a way to an entry that doesn't. A forgotten entry
// only costs size.

/** Files next to libp2p.wasm, by the last part of their names. index.js asks for them. */
export const parts = {
  ed25519: {
    entries: [/^std\.crypto\.(ed25519_|x25519_public$|ed_scale|hmac_sha512(_into|_oneshot_into)?$)/],
    present: /^p2p\.peer\.has_ed25519$/,
    // The nonces of ECDSA are made by code of std and tls that could use any hash. It takes the one that is as long as what is signed,
    // which `ecdsa_sign` has as [u8; 32], so SHA-256. Only for these calls, and only on the way through that function.
    except: {
      through: /^p2p\.peer\.ecdsa_sign$/,
      calls: ['tls.hmac_into calls std.crypto.hmac_sha512_into', 'std.crypto.hmac_sha384_into calls std.crypto.hmac_sha512_oneshot_into']
    }
  },
  keys: {
    entries: [/^p2p\.peer\.(rsa_(verify|sign|private_check)|ecdsa_(verify|sign|private_read))$/],
    present: /^p2p\.peer\.has_rare_keys$/
  },
  mlkem: {
    entries: [/^p2p\.mlkem\./, /^p2p\.noise\.((write|read)_(e1|ekem1)|Handshake\.(hybrid|wipe_kem))$/, /^p2p\.web\.run_kem$/],
    present: /^p2p\.noise\.has_hybrid$/
  },
  tools: {
    entries: [/^p2p\.web\.(start_secure|run_secure|stretch)$/],
    present: /^p2p\.web\.has_tools$/
  },
  gossipsub: {
    entries: [
      /^p2p\.gossipsub\.Router\./,
      /^p2p\.swarm\.(gossip_(tick|meet|met|ready|read|send|identified|record|move|lost|keys)|pump)$/,
      /^p2p\.swarm\.Node\.(gossip_counts|count_gossip)$/,
      /^p2p\.web\.(pubsub|fields|counts_json)$/
    ],
    present: /^p2p\.swarm\.has_gossipsub$/
  },
  'kad-dht': {
    // The page has a DHT of its own, in p2p.web. Of the swarm's, which nothing starts, `unused` leaves out the rest.
    entries: [/^p2p\.kad\.Dht\./, /^p2p\.web\.dht_(new|call)$/],
    present: /^p2p\.web\.has_dht$/
  },
  transports: {
    entries: [
      /^p2p\.swarm\.(dial_(relayed|call|quic)|call_(addr|failed|through)|slot_addrs|udp_for|run_(engines|joining|calls)|(send|receive|close)_udp|close_own)$/,
      /^p2p\.swarm\.(pull|push|tunnel|leave_tunnel|relay_(tick|reached|unreached|left|dialing|stream_lost)|slot_asked|stop_asked|signal|ask_call|may_call)$/,
      /^p2p\.swarm\.(punch_(met|missed)|climb_left|note_(seen|end)|forget_witness|own_places)$/,
      /^p2p\.swarm\.(run_(restarts|doubts)|restart_stream|restarted|want_restart|moved_away|may_restart|doubt)$/,
      /^p2p\.swarm\.Node\.(reserve|release)$/,
      /^p2p\.proto\.relay\.Accept\.new$/,
      /^p2p\.web\.frame$/
    ],
    present: /^p2p\.swarm\.has_transports$/
  },
  autonat: {
    entries: [
      /^p2p\.swarm\.(reach_(tick|served1?|asked1?|stream_lost)|back_(sent|open|done|came))$/,
      /^p2p\.proto\.autonat[12]\.Serve\./,
      /^p2p\.web\.reach$/
    ],
    present: /^p2p\.swarm\.has_autonat$/
  }
}

/**
 * Left out as long as p2p.web calls none of the functions in `starts`, nor names the setting. `present` says no then, and the compiler
 * drops what it guards. An entry that something still calls would be in every page's download, so guard.mjs stops the build.
 */
export const unused = [
  {
    name: 'the DHT of the swarm',
    starts: /^p2p\.swarm\.Node\.start_kad$/,
    present: /^p2p\.swarm\.has_kad$/,
    entries: [/^p2p\.swarm\.(kad_(ask|serve|send|dial|open|cancel|failed|lost)|pump_kad|readmit|progress|find_job)$/]
  },
  {
    name: 'announcing keys',
    starts: /^p2p\.kad\.Dht\.(announce|resume_announcing|start_provide|restore)$/,
    present: /^p2p\.kad\.has_announcing$/,
    entries: [/^p2p\.kad\.(announce_step|searched|forget|try_next|land|announce_due|hurry|tell_rest|told_one|told_some|recall)$/]
  },
  {
    name: 'HTTP',
    starts: /^p2p\.swarm\.Node\.start_http$/,
    present: /^p2p\.swarm\.has_http$/,
    entries: [/^p2p\.swarm\.http_(stream|accept|lost)$/]
  },
  {
    name: 'rendezvous',
    starts: /^p2p\.swarm\.Node\.(register_at|search_at|serve_rendezvous)$/,
    present: /^p2p\.swarm\.has_rendezvous$/,
    entries: [/^p2p\.swarm\.(point_(asked|left|served|lost)|errands_(tick|met|left|unreached|moved)|errand_(failed|record)|ask_point|go|seek)$/, /^p2p\.proto\.rendezvous\./, /^p2p\.swarm\.Machine_for_p2p_proto_rendezvous/]
  },
  {
    name: 'perf',
    starts: /^p2p\.swarm\.Node\.perf$/,
    setting: /serve_perf/,
    present: /^p2p\.swarm\.has_perf$/,
    entries: [/^p2p\.proto\.perf\./, /^p2p\.swarm\.Machine_for_p2p_proto_perf/]
  },
  {
    // The service for it is in the page, dcutr.js.
    name: 'hole punching of the swarm',
    starts: /^$/,
    setting: /hole_punching/,
    present: /^p2p\.swarm\.has_punching$/,
    entries: [/^p2p\.swarm\.(punch_(tick|dial|places|setup|leading|follow|following)|may_lead|start_climb|climb|climb_failed|listening_port)$/]
  },
  {
    name: 'relay server',
    starts: /^p2p\.swarm\.Node\.serve_relay$/,
    present: /^p2p\.swarm\.has_relaying$/,
    entries: [/^p2p\.swarm\.(hop_asked|target_asked|pass_on|part|refuse_hop)$/, /^p2p\.proto\.relay\.(Hop|Relay|Circuit)\./]
  }
]
