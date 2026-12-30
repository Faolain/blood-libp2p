// Where we differ from js-libp2p on purpose, or its specs read private fields. suite.mjs and compare.mjs fail on anything that isn't here, on
// anything here that no longer happens or happens for another reason, and if another number of tests ran.
//
// error: the name and the first line of the message. A row also says why that is no fault that a user could notice, by a run that has to pass:
//   with    the same test with one thing replaced. `rsa`: keys of 2048 bits instead of 512. `interface`: our error classes instead of js-libp2p's
//           `also` names tests that pass anyway, but perhaps only for that, and have to pass there too
//   insides our own test of the same behaviour, in insides.mjs
// `kind` is one of the `classes` in members.mjs, by which the inventory sorts too.
const small = 'The test makes an RSA key of 512 bits. We refuse less than 2048.'
const fields = 'The test reads or replaces a private field.'

export const suites = {
  compliance: {
    files: ['compliance.mjs', 'transport.mjs'],
    tests: 80,
    also: { rsa: ['outbound', 'inbound'].map(way => `interface-connection-encrypter compliance tests > remote peer id parsed from a string > should not match an RSA peer id against a different key on ${way} connections`) },
    known: ['should match an RSA peer id on outbound connections', 'should match an RSA peer id on inbound connections',
      'should return the key of an RSA peer on inbound connections without an expected peer'].map(name => ({
      test: 'interface-connection-encrypter compliance tests > remote peer id parsed from a string > ' + name,
      error: 'InvalidPrivateKeyError: Invalid private key', why: small, kind: 'c', with: 'rsa'
    }))
  },
  upstream: {
    files: ['upstream.mjs'],
    tests: 422,
    also: { rsa: ['getPublicKey > rejects a public key that does not match the requested peer', 'save > should not set a public key that does not match an RSA peer id'] },
    known: [
      ...['should get key from the peer store', 'should query content routing when the key is not in the keystore'].map(name => ({
        test: 'getPublicKey > ' + name, error: 'InvalidParametersError: Invalid parameters', why: small, kind: 'c', with: 'rsa'
      })),
      {
        test: 'Connection Manager > should throw when setMaxConnections is less than 1',
        error: "AssertionError: expected [Function] to throw 'InvalidParametersError' but 'InvalidParametersError: Connection Ma…' was thrown",
        // An error can only be an instance of a class that its maker has, and we don't ship js-libp2p's packages. `err.name`
        // tells errors apart, as in js-libp2p's own code. A page that is built with ours in place of that package has instances too.
        why: 'Same name and message, but the test wants an instance of the class in @libp2p/interface, and ours has its own.', kind: 'd', with: 'interface'
      },
      {
        test: 'connection monitor > should clean up timeout signal listeners after each heartbeat',
        error: "TypeError: Cannot read properties of undefined (reading 'cleanUp')", why: fields, kind: 'c', insides: 'every ping gives its time limit back'
      },
      {
        test: 'Connection Manager > should correctly parse and store allow and deny lists as IpNet objects in ConnectionManager',
        error: 'AssertionError: expected undefined to deeply equal [ { …(2) }, { …(2) }, { …(2) } ]', why: fields, kind: 'c', insides: 'allow and deny lists take addresses and networks'
      },
      {
        test: 'connection-pruner > should correctly parse and store allow list as IpNet objects in ConnectionPruner',
        error: 'AssertionError: expected undefined to deeply equal [ { …(2) }, { …(2) }, { …(2) }, …(1) ]', why: fields, kind: 'c', insides: 'allow and deny lists take addresses and networks'
      },
      ...[['inbound', 'The operation was …'], ['outbound', 'Protocol selection…']].map(([direction, message]) => ({
        test: `connection-gater > intercept ${direction} encrypted`,
        error: `AssertionError: expected EncryptionFailedError: ${message} to have property 'name' of 'ConnectionInterceptedError', but got 'EncryptionFailedError'`,
        why: fields, kind: 'c', insides: 'the gater can refuse a connection once it is encrypted'
      })),
      {
        test: 'PersistentPeerStore > should allow concurrent merging',
        error: "AssertionError: expected @libp2p/peer-store{} to have nested property 'store.locks'", why: fields, kind: 'c', insides: 'writes to one peer at the same time all count, and leave no lock'
      },
      {
        test: 'save > should not store a public key if already stored',
        error: "TypeError: Cannot read properties of undefined (reading 'save')", why: fields, kind: 'c', insides: 'the peer store writes down only public keys that the ID lacks'
      },
      {
        test: 'save > should not store a public key if part of peer id',
        error: "TypeError: Cannot read properties of undefined (reading 'datastore')", why: fields, kind: 'c', insides: 'the peer store writes down only public keys that the ID lacks'
      }
    ]
  }
}

// What compare.mjs sees in a page: the number of answers, and those that differ, with both values.
export const differential = {
  answers: 27,
  known: {
    'errors.afterStop': { js: 'TimeoutError', ours: 'NotStartedError', why: 'js-libp2p lets a stopped node dial until the time is up.', kind: 'b' },
    timeout: { js: 120000, ours: Infinity, why: 'js-libp2p names a limit for idle streams that it never applies. We have none unless the page sets it, and say so.', kind: 'b' },
    idle: { js: ['open', ['open'], true], ours: ['aborted', ['close', 'open'], true], why: 'The page has set inactivityTimeout. We apply it.', kind: 'b' },
    idleError: { js: 'Error', ours: 'InactivityTimeoutError', why: 'As above. In js-libp2p the stream ends only when the test cleans up.', kind: 'b' }
  }
}
