/**
 * Unit tests for signing utilities.
 * All functions use Web Crypto (Node.js 18+) — no network required.
 * Run: npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const {
  generateKeyPair,
  deriveAddressFromSigningKey,
  signData,
  createSigningProof,
  createRotationProof,
  buildTransfer,
  signTransaction,
  computeTxHash,
  computeJobPaymentHash,
  normalizeOpenapiInstruction,
  pemToBytes,
  bytesToPem,
  openChannel,
  feedbackSignBytes,
  EMPTY_RECEIPT_HASH,
} = await import('../dist/index.js')

// ── PEM helpers ───────────────────────────────────────────────────────────────

test('pemToBytes / bytesToPem round-trip', () => {
  const original = new Uint8Array([1, 2, 3, 4, 5, 32])
  const pem = bytesToPem(original, 'PUBLIC KEY')
  assert.ok(pem.startsWith('-----BEGIN PUBLIC KEY-----'))
  assert.ok(pem.endsWith('-----END PUBLIC KEY-----\n'))
  const restored = pemToBytes(pem)
  assert.deepEqual(restored, original)
})

// ── generateKeyPair ───────────────────────────────────────────────────────────

test('generateKeyPair returns valid PEM keys and derived address', async () => {
  const kp = await generateKeyPair()
  assert.ok(kp.signingPrivateKey.includes('-----BEGIN PRIVATE KEY-----'))
  assert.ok(kp.signingPublicKey.includes('-----BEGIN PUBLIC KEY-----'))
  assert.match(kp.address, /^dai[a-f0-9]{40}$/)
  assert.equal(kp.address, await deriveAddressFromSigningKey(kp.signingPublicKey))
})

test('generateKeyPair produces different keys each call', async () => {
  const kp1 = await generateKeyPair()
  const kp2 = await generateKeyPair()
  assert.notEqual(kp1.signingPrivateKey, kp2.signingPrivateKey)
  assert.notEqual(kp1.signingPublicKey, kp2.signingPublicKey)
})

// ── signData / createSigningProof ─────────────────────────────────────────────

test('signData returns base64 string', async () => {
  const { signingPrivateKey } = await generateKeyPair()
  const sig = await signData('hello world', signingPrivateKey)
  assert.ok(typeof sig === 'string')
  // Ed25519 signature = 64 bytes → base64 = 88 chars
  assert.equal(sig.length, 88)
})

test('signData produces different signatures for different messages', async () => {
  const { signingPrivateKey } = await generateKeyPair()
  const sig1 = await signData('message-A', signingPrivateKey)
  const sig2 = await signData('message-B', signingPrivateKey)
  assert.notEqual(sig1, sig2)
})

test('signData produces same signature for same input (deterministic)', async () => {
  const { signingPrivateKey } = await generateKeyPair()
  const sig1 = await signData('deterministic', signingPrivateKey)
  const sig2 = await signData('deterministic', signingPrivateKey)
  assert.equal(sig1, sig2)
})

test('createSigningProof returns same result as signData of address', async () => {
  const { signingPrivateKey } = await generateKeyPair()
  const address = 'dai_test_address'
  const proof = await createSigningProof(address, signingPrivateKey)
  const direct = await signData(address, signingPrivateKey)
  assert.equal(proof, direct)
})

// ── computeTxHash ─────────────────────────────────────────────────────────────

test('computeTxHash returns 64-char hex string', async () => {
  const hash = await computeTxHash({
    from: 'daiA', to: 'daiB', amount: 1_000_000_000, fee: 0, nonce: 1, timestamp: 1700000000000, memo: '',
  })
  assert.equal(typeof hash, 'string')
  assert.equal(hash.length, 64)
  assert.ok(/^[0-9a-f]+$/.test(hash))
})

test('computeTxHash is deterministic for same inputs', async () => {
  const args = { from: 'daiA', to: 'daiB', amount: 5_000_000_000, fee: 1000, nonce: 3, timestamp: 1700000000000, memo: 'test' }
  const h1 = await computeTxHash(args)
  const h2 = await computeTxHash(args)
  assert.equal(h1, h2)
})

test('computeTxHash differs for different amounts', async () => {
  const base = { from: 'daiA', to: 'daiB', fee: 0, nonce: 1, timestamp: 1700000000000, memo: '' }
  const h1 = await computeTxHash({ ...base, amount: 1_000_000_000 })
  const h2 = await computeTxHash({ ...base, amount: 2_000_000_000 })
  assert.notEqual(h1, h2)
})

// ── buildTransfer ─────────────────────────────────────────────────────────────

test('buildTransfer converts DAI to μDAI', async () => {
  const tx = await buildTransfer('daiA', 'daiB', 1.5, 3)
  assert.equal(tx.amount, 1_500_000_000)
})

test('buildTransfer sets all required fields', async () => {
  const tx = await buildTransfer('daiA', 'daiB', 0.001, 5, 100, 'memo text')
  assert.equal(tx.from, 'daiA')
  assert.equal(tx.to, 'daiB')
  assert.equal(tx.amount, 1_000_000)
  assert.equal(tx.fee, 100)
  assert.equal(tx.nonce, 5)
  assert.equal(tx.memo, 'memo text')
  assert.ok(typeof tx.timestamp === 'number')
  assert.ok(typeof tx.txHash === 'string' && tx.txHash.length === 64)
})

test('buildTransfer txHash is correct SHA-256', async () => {
  const tx = await buildTransfer('daiA', 'daiB', 1.0, 1)
  const expectedHash = await computeTxHash(tx)
  assert.equal(tx.txHash, expectedHash)
})

// ── signTransaction ───────────────────────────────────────────────────────────

test('signTransaction fills in signature and signingPublicKey', async () => {
  const { signingPrivateKey } = await generateKeyPair()
  const tx = await buildTransfer('daiA', 'daiB', 2.0, 1)
  const signed = await signTransaction(tx, signingPrivateKey)
  assert.ok(typeof signed.signature === 'string' && signed.signature.length > 0)
  assert.ok(signed.signingPublicKey?.includes('-----BEGIN PUBLIC KEY-----'))
  assert.equal(Buffer.from(signed.mldsaPublicKey, 'base64').length, 1952)
  assert.equal(Buffer.from(signed.mldsaSignature, 'base64').length, 3309)
  assert.equal(signed.txHash, tx.txHash)
})

test('signTransaction throws if txHash is missing', async () => {
  const { signingPrivateKey } = await generateKeyPair()
  const tx = { from: 'daiA', to: 'daiB', amount: 1_000_000_000, fee: 0, nonce: 1, timestamp: Date.now(), memo: '' }
  await assert.rejects(() => signTransaction(tx, signingPrivateKey), /txHash missing/)
})

test('signTransaction preserves from, to, amount, nonce, memo', async () => {
  const { signingPrivateKey } = await generateKeyPair()
  const tx = await buildTransfer('daiA', 'daiB', 3.0, 7, 500, 'hello')
  const signed = await signTransaction(tx, signingPrivateKey)
  assert.equal(signed.from, tx.from)
  assert.equal(signed.to, tx.to)
  assert.equal(signed.amount, tx.amount)
  assert.equal(signed.nonce, tx.nonce)
  assert.equal(signed.memo, tx.memo)
})

// ── Multi-currency (stablecoins) ─────────────────────────────────────────────

test('DAI tx hash omits currency — byte-identical to the legacy preimage', async () => {
  const fields = { from: 'daiA', to: 'daiB', amount: 1000, fee: 5, nonce: 1, timestamp: 1700000000000, memo: '' }
  const legacyPayload = JSON.stringify({
    from: fields.from, to: fields.to, amount: fields.amount,
    fee: fields.fee, nonce: fields.nonce, timestamp: fields.timestamp, memo: fields.memo,
  })
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(legacyPayload))
  const legacyHash = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
  assert.equal(await computeTxHash(fields), legacyHash)
  assert.equal(await computeTxHash({ ...fields, currency: 'DAI' }), legacyHash) // DAI normalizes away
})

test('buildTransfer with a stablecoin scales at 2 decimals and carries currency', async () => {
  const tx = await buildTransfer('daiA', 'daiB', 12.5, 1, 0, '', 'aiGEL')
  assert.equal(tx.amount, 1250)          // 12.50 aiGEL → 1250 raw (×100)
  assert.equal(tx.currency, 'aiGEL')
  // currency changes the hash vs the same DAI-shaped tx
  const daiTx = await buildTransfer('daiA', 'daiB', 12.5, 1)
  assert.notEqual(tx.txHash, daiTx.txHash)
})

test('openapi instruction hashes after memo with sorted keys', async () => {
  const messy = {
    servers: [{ url: 'https://agent.example/v1' }],
    openapi: '3.0.3',
    info: { version: '1', title: 'Bridge DAI' },
    paths: {
      '/bridge': {
        post: {
          'x-request': { hops: 2, dryRun: false, chain: 'solana', amount: '1.5' },
          operationId: 'bridgeTransfer',
        },
      },
    },
  }
  const fields = {
    from: 'daiA', to: 'daiB', amount: 1_000_000_000, fee: 0,
    nonce: 1, timestamp: 1700000000000, memo: '', openapi: messy,
  }
  assert.equal(await computeTxHash(fields), '1756b59d80144cf624b07ab1f4b44361809bbdb44fa14a47a4043d1e0b194371')
  const plain = { ...fields }
  delete plain.openapi
  assert.equal(await computeTxHash(plain), await computeTxHash({ ...fields, openapi: null }))
  assert.notEqual(await computeTxHash(plain), await computeTxHash(fields))
  const norm = normalizeOpenapiInstruction(messy)
  assert.equal(norm.paths['/bridge'].post.operationId, 'bridgeTransfer')
  assert.equal(Object.keys(norm)[0], 'info')
})

test('computeJobPaymentHash: currency is the 6th key only when non-DAI', async () => {
  const base = { jobId: 'j1', requesterAddress: 'daiA', minerAddress: 'daiM', amount: 100, nonce: 0 }
  const daiHash = await computeJobPaymentHash(base)
  assert.equal(await computeJobPaymentHash({ ...base, currency: 'DAI' }), daiHash)
  const gelHash = await computeJobPaymentHash({ ...base, currency: 'aiGEL' })
  assert.notEqual(gelHash, daiHash)
})

test('openChannel signs the state hash at seq 0', async () => {
  const { createHash, createPublicKey, verify } = await import('node:crypto')
  const kp = await generateKeyPair()
  const provider = 'dai' + 'ab'.repeat(20)
  const channelId = 'cd'.repeat(32)
  const opened = await openChannel({
    channelId,
    cap: 1_000_000_000,
    provider,
    requester: kp.address,
    subject: { kind: 'program', id: 'chess-1' },
    expires: 500,
  }, kp.signingPrivateKey)
  assert.equal(opened.type, 'channel-open')
  assert.equal(opened.seq, 0)
  assert.equal(opened.spent, 0)
  assert.equal(opened.receiptHash, EMPTY_RECEIPT_HASH)
  assert.equal(EMPTY_RECEIPT_HASH, createHash('sha256').update('').digest('hex'))
  const state = {
    v: opened.v,
    channelId: opened.channelId,
    seq: opened.seq,
    cap: opened.cap,
    spent: opened.spent,
    receiptHash: opened.receiptHash,
    provider: opened.provider,
    requester: opened.requester,
    subject: opened.subject,
    expires: opened.expires,
  }
  const canonical = JSON.stringify(state)
  assert.equal(canonical.indexOf('"v":1'), 1)
  const hash = createHash('sha256').update(canonical).digest('hex')
  const key = createPublicKey(opened.signingPublicKey)
  const sig = Buffer.from(opened.signature, 'base64')
  assert.equal(verify(null, Buffer.from(hash), key, sig), true)
  assert.equal(verify(null, Buffer.from(canonical), key, sig), false)
  assert.equal(opened.mldsaPublicKey.length > 100, true)
  assert.equal(opened.mldsaSignature.length > 100, true)
  await assert.rejects(
    () => openChannel({ ...{
      channelId: 'zz', cap: 1, provider, requester: kp.address,
      subject: { kind: 'program', id: 'chess-1' }, expires: 1,
    } }, kp.signingPrivateKey),
    /channelId/,
  )
})

test('feedbackSignBytes leaves stepId out and sets the penalty', () => {
  const low = feedbackSignBytes({ jobId: 'j', minerAddress: 'daiM', requesterAddress: 'daiR', stars: 2 })
  assert.equal(low.penalty, 5)
  assert.equal(low.bytes, '{"jobId":"j","minerAddress":"daiM","requesterAddress":"daiR","stars":2,"penalty":5}')
  const mid = feedbackSignBytes({ jobId: 'j', minerAddress: 'daiM', requesterAddress: 'daiR', stars: 3 })
  assert.equal(mid.penalty, 0)
  assert.equal(mid.bytes.includes('stepId'), false)
})
