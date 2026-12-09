/**
 * DAI signing and transaction utilities.
 *
 * Key format: Ed25519 PEM (PKCS8 private / SPKI public), matching the DAI node.
 *
 * Runtime requirements:
 *   - Node.js 18+ (Web Crypto API with Ed25519 support)
 *   - Modern browsers (Chrome 100+, Firefox 105+, Safari 16.4+)
 *   - Deno 1.x
 */

import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'

// ── PEM helpers ───────────────────────────────────────────────────────────────

function b64decode(b64: string): Uint8Array {
  // Works in both browsers and Node.js 18+
  const bin = atob(b64)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  return arr
}

function b64encode(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

/** Strip PEM headers and decode the base64 body to bytes. */
export function pemToBytes(pem: string): Uint8Array {
  const b64 = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s/g, '')
  return b64decode(b64)
}

/** Encode raw bytes to PEM with the given type header. */
export function bytesToPem(bytes: Uint8Array, type: 'PRIVATE KEY' | 'PUBLIC KEY'): string {
  const b64   = b64encode(bytes)
  const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64
  return `-----BEGIN ${type}-----\n${lines}\n-----END ${type}-----\n`
}

// ── Key generation ────────────────────────────────────────────────────────────

export interface KeyPair {
  /** Ed25519 private key in PKCS8 PEM format. Keep secret. */
  signingPrivateKey: string
  /** Ed25519 public key in SPKI PEM format. Share with the node via registerSigningKey(). */
  signingPublicKey: string
  /** Canonical `dai…` address cryptographically bound to signingPublicKey. */
  address: string
}

/**
 * Derive the canonical dai address bound to an ed25519 signing public key (SPKI PEM).
 * Must match `Wallet.deriveAddressFromSigningKey()` on the DAI node.
 */
export async function deriveAddressFromSigningKey(signingPublicKey: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signingPublicKey))
  const hex = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
  return 'dai' + hex.slice(0, 40)
}

/**
 * Generate a fresh Ed25519 signing keypair.
 *
 * The returned PEM keys are compatible with the DAI node and with
 * `signData()` / `signTransaction()`.
 *
 * @example
 * const { signingPrivateKey, signingPublicKey } = await generateKeyPair()
 */
export async function generateKeyPair(): Promise<KeyPair> {
  const kp = await crypto.subtle.generateKey(
    { name: 'Ed25519' } as EcKeyGenParams,
    true,
    ['sign', 'verify'],
  )
  const privBuf = await crypto.subtle.exportKey('pkcs8', kp.privateKey as CryptoKey)
  const pubBuf  = await crypto.subtle.exportKey('spki',  kp.publicKey  as CryptoKey)
  const signingPublicKey = bytesToPem(new Uint8Array(pubBuf), 'PUBLIC KEY')
  const address = await deriveAddressFromSigningKey(signingPublicKey)
  return {
    signingPrivateKey: bytesToPem(new Uint8Array(privBuf), 'PRIVATE KEY'),
    signingPublicKey,
    address,
  }
}

// ── Signing ───────────────────────────────────────────────────────────────────

async function importPrivKey(pem: string): Promise<CryptoKey> {
  const bytes: ArrayBuffer = pemToBytes(pem).buffer as ArrayBuffer
  return crypto.subtle.importKey(
    'pkcs8',
    bytes,
    { name: 'Ed25519' } as EcKeyImportParams,
    true,
    ['sign'],
  )
}

/**
 * Sign an arbitrary UTF-8 message with an Ed25519 private key (PKCS8 PEM).
 * Returns a base64-encoded signature, matching `Wallet.sign()` on the DAI node.
 */
export async function signData(message: string, privateKeyPem: string): Promise<string> {
  const key = await importPrivKey(privateKeyPem)
  const sig  = await crypto.subtle.sign(
    { name: 'Ed25519' } as AlgorithmIdentifier,
    key,
    new TextEncoder().encode(message),
  )
  return b64encode(new Uint8Array(sig))
}

/**
 * ML-DSA-65 keypair derived from the Ed25519 PKCS#8 seed.
 * HKDF-SHA256(seed, empty salt, info "dai-mldsa65-v1") — the same seed the node uses.
 */
export function deriveMldsaKeypair(privateKeyPem: string): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const der = pemToBytes(privateKeyPem)
  if (der.length < 32) throw new Error('ed25519 private key has no seed')
  const seed = hkdf(sha256, der.slice(-32), new Uint8Array(0), new TextEncoder().encode('dai-mldsa65-v1'), 32)
  return ml_dsa65.keygen(seed)
}

/** Ed25519 signature plus ML-DSA-65 over the same UTF-8 message. */
export async function signHybrid(message: string, privateKeyPem: string): Promise<{
  signature: string
  mldsaSignature: string
  mldsaPublicKey: string
}> {
  const signature = await signData(message, privateKeyPem)
  const keys = deriveMldsaKeypair(privateKeyPem)
  return {
    signature,
    mldsaSignature: b64encode(ml_dsa65.sign(new TextEncoder().encode(message), keys.secretKey)),
    mldsaPublicKey: b64encode(keys.publicKey),
  }
}

/**
 * Build the proof needed by `registerSigningKey()` / `/api/wallet/register-key`.
 *
 * The proof is a signature of the wallet address itself, proving you own
 * the private key corresponding to the public key you are registering.
 */
export async function createSigningProof(walletAddress: string, privateKeyPem: string): Promise<string> {
  return signData(walletAddress, privateKeyPem)
}

/**
 * Build the rotation proof required to replace an existing registered key.
 * Signed with the *current* private key over a canonical JSON payload.
 */
export async function createRotationProof(
  address: string,
  newSigningPublicKey: string,
  existingPrivateKeyPem: string,
): Promise<string> {
  const payload = JSON.stringify({ action: 'rotate-key', address, newSigningPublicKey })
  return signData(payload, existingPrivateKeyPem)
}

// ── Transaction ───────────────────────────────────────────────────────────────

export interface DAITx {
  from:      string
  to:        string
  /** Amount in raw units of `currency` (μDAI for DAI: 1 DAI = 1e9; ×100 for 2-decimal stablecoins). */
  amount:    number
  fee:       number
  nonce:     number
  timestamp: number
  memo:      string
  /**
   * OpenAPI 3 instruction for another agent: one path, one operation.
   * Omitted when absent so a transfer without one keeps the historical hash.
   * `null` is treated as absent (some clients serialize a missing field that way).
   */
  openapi?:  Record<string, unknown> | null
  /** Asset ticker (aiGEL, aiKGS, …). Omitted/undefined for DAI — never set it to 'DAI'. */
  currency?: string
  txHash?:   string
  signature?:        string
  signingPublicKey?: string
  /** Raw ML-DSA-65 public key, base64 (1952 bytes). Present on hybrid spends. */
  mldsaPublicKey?: string
  /** Raw ML-DSA-65 signature, base64 (3309 bytes), over the same txHash. */
  mldsaSignature?: string
}

/** On-chain assets and their decimals — mirror of the node's /api/assets registry. */
export const ASSET_DECIMALS: Record<string, number> = {
  DAI: 9, aiGEL: 2, aiKGS: 2, aiAMD: 2, aiETB: 2, aiBTN: 2,
}

export function decimalsOf(currency?: string): number {
  return ASSET_DECIMALS[currency || 'DAI'] ?? 9
}

const MAX_OPENAPI_BYTES = 8192
const MAX_DEPTH = 32
const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'])
const OPENAPI_VERSION = /^3\.\d+\.\d+$/

function rejectUnsafeString(s: string, what: string): void {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 0x2028 || c === 0x2029) throw new Error(`openapi ${what} contains U+2028 or U+2029`)
    if (c >= 0xD800 && c <= 0xDBFF) {
      const d = s.charCodeAt(i + 1)
      if (d >= 0xDC00 && d <= 0xDFFF) { i++; continue }
      throw new Error(`openapi ${what} has an unpaired surrogate`)
    }
    if (c >= 0xDC00 && c <= 0xDFFF) throw new Error(`openapi ${what} has an unpaired surrogate`)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Canonical JSON for an instruction. Object keys are sorted by UTF-16 code unit. */
export function canonicalize(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH) throw new Error('openapi document is too deep')
  if (value === null) return 'null'
  if (typeof value === 'string') {
    rejectUnsafeString(value, 'string')
    return JSON.stringify(value)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('openapi number must be finite')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(v => canonicalize(v, depth + 1)).join(',') + ']'
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return '{' + keys.map(k => {
      rejectUnsafeString(k, 'key')
      if (value[k] === undefined) throw new Error('openapi contains a non-JSON value')
      return JSON.stringify(k) + ':' + canonicalize(value[k], depth + 1)
    }).join(',') + '}'
  }
  throw new Error('openapi contains a non-JSON value')
}

/**
 * Validate an OpenAPI 3 instruction: one path, one operation, a non-empty
 * operationId. `null`, `undefined`, and `''` mean the transfer carries no
 * instruction. A JSON string is parsed. The returned object has sorted keys.
 * Arguments for the operation belong in its `x-request` extension.
 */
export function normalizeOpenapiInstruction(value: unknown): Record<string, unknown> | null {
  if (value == null || value === '') return null
  let doc: unknown = value
  if (typeof value === 'string') {
    try { doc = JSON.parse(value) }
    catch { throw new Error('openapi must be a JSON object') }
  }
  if (!isPlainObject(doc)) throw new Error('openapi must be a JSON object')
  if (typeof doc.openapi !== 'string' || !OPENAPI_VERSION.test(doc.openapi)) {
    throw new Error('openapi version must be 3.x.y')
  }
  if (!isPlainObject(doc.info)) throw new Error('openapi info is required')
  const title = doc.info.title
  const version = doc.info.version
  if (typeof title !== 'string' || title.trim() === '') throw new Error('openapi info.title is required')
  if (typeof version !== 'string' || version.trim() === '') throw new Error('openapi info.version is required')
  if (!isPlainObject(doc.paths)) throw new Error('openapi paths is required')
  const pathKeys = Object.keys(doc.paths)
  if (pathKeys.length !== 1) throw new Error('openapi instruction must have exactly one path')
  const item = doc.paths[pathKeys[0]]
  if (!isPlainObject(item)) throw new Error('openapi path item must be an object')
  const ops = Object.keys(item).filter(k => HTTP_METHODS.has(k))
  if (ops.length !== 1) throw new Error('openapi instruction must have exactly one operation')
  const op = item[ops[0]]
  if (!isPlainObject(op)) throw new Error('openapi operation must be an object')
  if (typeof op.operationId !== 'string' || op.operationId.trim() === '') {
    throw new Error('openapi operationId is required')
  }
  if (doc.servers != null) {
    if (!Array.isArray(doc.servers)) throw new Error('openapi servers must be an array')
    for (const server of doc.servers) {
      if (!isPlainObject(server) || typeof server.url !== 'string' || server.url === '') {
        throw new Error('openapi servers entries must include a url')
      }
    }
  }
  const canonical = canonicalize(doc)
  if (new TextEncoder().encode(canonical).length > MAX_OPENAPI_BYTES) {
    throw new Error('openapi instruction exceeds 8192 bytes')
  }
  return JSON.parse(canonical) as Record<string, unknown>
}

function txPreimage(tx: Pick<DAITx, 'from' | 'to' | 'amount' | 'fee' | 'nonce' | 'timestamp' | 'memo' | 'currency' | 'openapi'>): string {
  const raw = tx.openapi as unknown
  const openapi = (raw == null || raw === '') ? null : normalizeOpenapiInstruction(raw)
  const currency = tx.currency && tx.currency !== 'DAI' ? tx.currency : undefined
  let payload = JSON.stringify({
    from: tx.from, to: tx.to, amount: tx.amount,
    fee: tx.fee, nonce: tx.nonce, timestamp: tx.timestamp, memo: tx.memo,
  })
  if (openapi) payload = payload.slice(0, -1) + ',"openapi":' + canonicalize(openapi) + '}'
  if (currency) payload = payload.slice(0, -1) + ',"currency":' + JSON.stringify(currency) + '}'
  return payload
}

/** Compute the SHA-256 transaction hash over canonical fields. */
export async function computeTxHash(
  tx: Pick<DAITx, 'from' | 'to' | 'amount' | 'fee' | 'nonce' | 'timestamp' | 'memo' | 'currency' | 'openapi'>,
): Promise<string> {
  // LOCKSTEP with the node. `openapi` joins after memo only when present.
  // `currency` joins last, and only when non-DAI. Neither → historical bytes.
  const payload = txPreimage(tx)
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Build an unsigned DAI transfer transaction.
 *
 * @param from       Sender address (`dai...`).
 * @param to         Recipient address.
 * @param amountDAI  Amount in DAI units (e.g. 1.5 → 1 500 000 000 μDAI).
 * @param nonce      Sender's current nonce + 1. Fetch via `client.getNonce(address)`.
 * @param fee        Miner fee in μDAI (default 0).
 * @param memo       Optional memo string. Kept so older transfers stay valid.
 * @param currency   Asset ticker. Omit for DAI.
 * @param openapi    OpenAPI 3 instruction (one path, one operation). Omit for a plain transfer.
 *
 * @example
 * const { nonce } = await dai.getNonce(myAddress)
 * const tx = await buildTransfer(myAddress, recipient, 5.0, nonce + 1)
 */
export async function buildTransfer(
  from: string,
  to: string,
  amountDAI: number,
  nonce: number,
  fee = 0,
  memo = '',
  currency?: string,
  openapi?: unknown,
): Promise<DAITx> {
  const cur = currency && currency !== 'DAI' ? currency : undefined
  const instruction = normalizeOpenapiInstruction(openapi)
  const base = {
    from, to,
    amount: Math.round(amountDAI * 10 ** decimalsOf(cur)),
    fee, nonce, timestamp: Date.now(), memo,
    ...(instruction ? { openapi: instruction } : {}),
    ...(cur ? { currency: cur } : {}),
  }
  return { ...base, txHash: await computeTxHash(base) }
}

/**
 * Sign a transaction returned by `buildTransfer()`.
 *
 * @example
 * const tx     = await buildTransfer(from, to, 5.0, nonce + 1)
 * const signed = await signTransaction(tx, myPrivateKeyPem)
 * const result = await dai.submitTransaction(signed)
 */
/** SPKI PEM public key for a PKCS8 Ed25519 private key. */
export async function signingPublicKeyFromPem(privateKeyPem: string): Promise<string> {
  const privKey = await importPrivKey(privateKeyPem)
  const jwk = await crypto.subtle.exportKey('jwk', privKey) as JsonWebKey & { x?: string }
  const pubKey = await crypto.subtle.importKey(
    'jwk',
    { kty: 'OKP', crv: 'Ed25519', x: jwk.x, key_ops: ['verify'] } as JsonWebKey,
    { name: 'Ed25519' } as EcKeyImportParams,
    true,
    ['verify'],
  )
  const pubBuf = await crypto.subtle.exportKey('spki', pubKey)
  return bytesToPem(new Uint8Array(pubBuf), 'PUBLIC KEY')
}

export async function signTransaction(tx: DAITx, privateKeyPem: string): Promise<DAITx> {
  if (!tx.txHash) throw new Error('tx.txHash missing — call buildTransfer() first')
  const { signature, mldsaSignature, mldsaPublicKey } = await signHybrid(tx.txHash, privateKeyPem)
  const signingPublicKey = await signingPublicKeyFromPem(privateKeyPem)
  return { ...tx, signature, signingPublicKey, mldsaSignature, mldsaPublicKey }
}

function sha256Hex(text: string): string {
  const digest = sha256(new TextEncoder().encode(text))
  let hex = ''
  for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, '0')
  return hex
}

/** sha256 of the empty string. Open requires this receipt hash. */
export const EMPTY_RECEIPT_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

export interface ChannelOpenInput {
  /** 64 hex characters. */
  channelId: string
  /** Cap in μDAI. */
  cap: number
  provider: string
  requester: string
  subject: { kind: string; id: string }
  /** Expiry as a block height. */
  expires: number
}

/**
 * Build a `channel-open` ledger transition.
 *
 * There is no HTTP open route. The requester signs the SHA-256 hex of the
 * canonical state JSON (not the JSON). Open is seq 0, spent 0, and the empty
 * receipt hash. A miner includes the object when it is gossiped as
 * `channel-transition`.
 */
export async function openChannel(input: ChannelOpenInput, privateKeyPem: string): Promise<Record<string, unknown>> {
  if (!/^[0-9a-f]{64}$/.test(input.channelId)) throw new Error('channelId must be 64 hex characters')
  if (!Number.isInteger(input.cap) || input.cap < 1) throw new Error('cap must be an integer')
  if (!Number.isInteger(input.expires) || input.expires < 1) throw new Error('expires must be an integer')
  if (!/^dai[0-9a-f]{40}$/.test(input.provider)) throw new Error('provider is not a dai address')
  if (!/^dai[0-9a-f]{40}$/.test(input.requester)) throw new Error('requester is not a dai address')
  if (input.provider === input.requester) throw new Error('provider and requester are the same')
  if (!input.subject || !input.subject.kind || !input.subject.id) throw new Error('subject is required')
  const signingPublicKey = await signingPublicKeyFromPem(privateKeyPem)
  const derived = await deriveAddressFromSigningKey(signingPublicKey)
  if (derived !== input.requester) throw new Error('requester does not match the signing key')
  const state = {
    v: 1,
    channelId: input.channelId,
    seq: 0,
    cap: input.cap,
    spent: 0,
    receiptHash: EMPTY_RECEIPT_HASH,
    provider: input.provider,
    requester: input.requester,
    subject: { kind: input.subject.kind, id: input.subject.id },
    expires: input.expires,
  }
  const canonical = JSON.stringify(state)
  const signed = await signHybrid(sha256Hex(canonical), privateKeyPem)
  return { type: 'channel-open', ...state, signingPublicKey, ...signed }
}

/**
 * UTF-8 JSON the requester signs for job feedback. `stepId` is not in these bytes.
 * Stars 1 or 2 set penalty 5. Any other star sets penalty 0.
 */
export function feedbackSignBytes(fields: {
  jobId: string
  minerAddress: string
  requesterAddress: string
  stars: number
}): { bytes: string; penalty: number } {
  const penalty = fields.stars === 1 || fields.stars === 2 ? 5 : 0
  const bytes = JSON.stringify({
    jobId: fields.jobId,
    minerAddress: fields.minerAddress,
    requesterAddress: fields.requesterAddress,
    stars: fields.stars,
    penalty,
  })
  return { bytes, penalty }
}

// ── Job fee payment ──────────────────────────────────────────────────────────

export interface JobPaymentParams {
  jobId: string
  requesterAddress: string
  /** The connected node's wallet address — from `client.getMinerInfo().minerAddress`. */
  minerAddress: string
  /** Fee amount in raw units of `currency` (μDAI when DAI). */
  amount: number
  /** Requester's current on-chain nonce — from `client.getNonce(requesterAddress)`. */
  nonce: number
  /** Fee currency ticker. Omit for DAI. The miner receives exactly this currency. */
  currency?: string
}

/**
 * Compute the canonical payment hash for a job fee. Binds the fee to one specific
 * job + miner + amount + nonce, so a signature over it can't be replayed against a
 * different job or a higher budget. Must match the node's `computeJobPaymentHash`.
 */
export async function computeJobPaymentHash(params: JobPaymentParams): Promise<string> {
  // LOCKSTEP with the node: `currency` is the SIXTH key ONLY when non-DAI.
  const payload = JSON.stringify({
    jobId:             params.jobId,
    requesterAddress:  params.requesterAddress,
    minerAddress:      params.minerAddress,
    amount:            params.amount,
    nonce:             params.nonce,
    ...(params.currency && params.currency !== 'DAI' ? { currency: params.currency } : {}),
  })
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Sign a fee payment authorizing a fee-required job (skill execution, or a
 * model/dataset compute job). The result goes in the `paymentTx` field of a
 * `/job` POST — the node verifies the signature and debits the requester's
 * balance before it will run the job at all.
 *
 * @example
 * const { minerAddress } = await dai.getMinerInfo()
 * const { nonce } = await dai.getNonce(myAddress)
 * const paymentTx = await signJobPayment(
 *   { jobId, requesterAddress: myAddress, minerAddress, amount: 500_000_000, nonce },
 *   myPrivateKeyPem,
 * )
 */
export async function signJobPayment(
  params: JobPaymentParams,
  privateKeyPem: string,
): Promise<{ txHash: string; signature: string; mldsaSignature: string; mldsaPublicKey: string }> {
  const txHash = await computeJobPaymentHash(params)
  const { signature, mldsaSignature, mldsaPublicKey } = await signHybrid(txHash, privateKeyPem)
  return { txHash, signature, mldsaSignature, mldsaPublicKey }
}
