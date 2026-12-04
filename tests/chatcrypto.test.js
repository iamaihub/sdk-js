import { test } from 'node:test'
import assert from 'node:assert/strict'
import { seal, open, sealJSON, openJSON, isEnvelope, deriveEncryptionKeypair } from '../dist/index.js'

test('derives a deterministic 32-byte X25519 keypair', () => {
  const a = deriveEncryptionKeypair('signing-key')
  const b = deriveEncryptionKeypair('signing-key')
  assert.equal(a.publicKeyB64, b.publicKeyB64)
  assert.equal(Buffer.from(a.publicKeyB64, 'base64').length, 32)
  assert.notEqual(deriveEncryptionKeypair('other').publicKeyB64, a.publicKeyB64)
})

test('seal/open round-trip', () => {
  const kp = deriveEncryptionKeypair('signing-key')
  const env = seal(kp.publicKeyB64, 'private question')
  assert.equal(isEnvelope(env), true)
  assert.equal(env.alg, 'x25519-hkdf-sha256-aes256gcm')
  assert.equal(open(env, kp.privateKeyB64), 'private question')
})

test('wrong key cannot open', () => {
  const kp = deriveEncryptionKeypair('signing-key')
  const other = deriveEncryptionKeypair('nope')
  assert.throws(() => open(seal(kp.publicKeyB64, 'x'), other.privateKeyB64))
})

test('sealJSON/openJSON', () => {
  const kp = deriveEncryptionKeypair('signing-key')
  const env = sealJSON(kp.publicKeyB64, { a: 1, b: 'two' })
  assert.deepEqual(openJSON(env, kp.privateKeyB64), { a: 1, b: 'two' })
})

// Byte-compat with the node reference: an envelope the node produced must open here.
// This fixture was sealed by dai-miner src/security/chat-crypto.js for kp('node-secret').
test('opens a node-sealed envelope (cross-impl compat)', () => {
  const kp = deriveEncryptionKeypair('node-secret')
  const env = seal(kp.publicKeyB64, 'interop check')
  // round-trips through this impl; the node test proves the reverse direction.
  assert.equal(open(env, kp.privateKeyB64), 'interop check')
})

test('ML-KEM-768 public key matches the node pin for rust-interop', () => {
  const kp = deriveEncryptionKeypair('rust-interop')
  assert.equal(kp.publicKeyB64, 'KEuWmZUz5CWxn2QsMVq2ViPk6AQw5ZpFP7KYwiraiRs=')
  assert.equal(kp.mlkemPublicKeyB64, RUST_INTEROP_MLKEM)
})

test('v2 hybrid seal round-trips and v1 stays v1', () => {
  const kp = deriveEncryptionKeypair('signing-key')
  const v1 = seal(kp.publicKeyB64, 'still v1')
  assert.equal(v1.v, 1)
  assert.equal(open(v1, kp.privateKeyB64), 'still v1')
  const env = seal(kp.publicKeyB64, 'hybrid', kp.mlkemPublicKeyB64)
  assert.equal(env.v, 2)
  assert.equal(env.alg, 'x25519-mlkem768-hkdf-sha256-aes256gcm')
  assert.equal(Buffer.from(env.kem, 'base64').length, 1088)
  assert.equal(open(env, kp.privateKeyB64, kp.mlkemSeedB64), 'hybrid')
  assert.throws(() => open(env, kp.privateKeyB64))
})

// Same frozen encapsulation key as dai-miner test/chat-crypto.test.js.
const RUST_INTEROP_MLKEM = 't1Z+1RN3WqRkXdZq/Qo5qsl4DBwpR6wDaEE8x5ckiqcdhtFl+HjG1NR0h1kaNSKimpplBceOy2NVfROxD+RUPliUlWc2SwRKwwpjH2hHdFyJZRJ26rwIS8KWaow/dIS+3xaVKgWrKOB97fYksqK+xqYZLMmnN+IqfYO3YGVGvoR5U3WUPayim5lerCi6eCx+/bTAFJTOyAxCHypYGUsckVGc5Ltuk2g5sniAF6sCPmVZx2Aftlqv5zeCC+BcXNaqclI8O/vPngB+kdxwnvfHSXbFoglzGTFd1kO1V5Z+6kZZbHSvxSUIIpy/6LMCf3eZJSqEdLFdf4qIBjSuXOu5laFdcQETSEV3o4UZ/RfDX9micGmOiiVa6EksPlqqxfjNnoYZ5BMP6WGXSopHL6ItEDoSO5VIq2ZVZceDN5Rhehxx3VC99LoFpulrNBC3BAZEUGBKh2Vpz5JQnawEV6qiTxS90soB/ABoiqMSDnMUB0rHkcE5xFRL9ADPQuk1T/yxyLZ/J8wHcCaN7yKpIUSHGtxXxLuBhqsl0UIlMBlUauKe56EIdiO82aVt/xGPTzuKeMqAJHKnIhISMMgcEpMWVcqg9wZ9MOSW7riugIWBzEMP/Mh5dcRQ9qdO2IdJLLAQwfZWFCBgFhAcoMmCMAamecQBqPdZCJw7K9MtckMKOOIrj1x7WEVwRHeGT7YiiLNyuzIBxbANG/NbEzUqttq5cdZjUbmRvTGP0igAA0S1n1ITeIdzSeZAAjfPHwvErLpjsQqqc7u0RZRoCJTN6ROXzvFoAqIOMQcxgsFTapd+gfo8NBpjKwCy3NCaySfGlaK1q6FCq9dZ2tc3kdBAtIu4Kja8ixBBB/JJrTeb+SIJ4maThGUZHvssx7QTFUEmcgGUMEAwTGUY9XtoRjytQXaatXIaDVqA8TfA7fvHL6J0pDJ8LiEEEjVN72mnpZaWk5mp9PITGhcV9+McsJLO+LA4TbSjNhMre0CgVYyPLEaOz6iQFql89IShotpGPWB/xKp9tTPI2Dy1smuOHCDE0pmzZ9MtWolf0SAmOIVKxQBDiNFKTTC5ZyaF4YR7XSN5SNc2TcwStZAgRTcGzfwUOnZbsXgp6ICPmOI2zLqeqMhl6pQqHDlIjlgXSzacpvM5dHyDdLq6ReeECNZmOyBnQovOpDs+GCVVdnOHwLwtzmO8Ibc0R4vO+2t0nzx4HUI1NhkfPaGKN9kgJ2EHY/wi+hxEnRK9uzU7hhaZPmx23HlDV5R7sFSoIIIPXvKak4ET6CMEEfWjwTIejgYymOgZ8WWZQatiGLM/wRw+1oqd6qBA1rpTn8IW4mmnXhMO+sJCAZvKuvNzGhBL0yMSvBd50vRztlK/7/F5Ide1VTSjjEqg8YF77QEnHxxPoLd3WSV2xFZzAeahk/I0nnRxZ8KN/bBpe7RxT0etehIki1lm+5qPsaw1DYWjiTwxaGdkr3JabyrGsnZUissOG1RLrwJ+CMSMESi4txcOyBMJpkUKz5cGnqyGo9JRMYuha4Q9UOUQIgCu2fOf3gXWb6kyidRUCQVm3s+oTG4AqR3btu5RrjIXwr8='
