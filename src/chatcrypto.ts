/**
 * chat-crypto — portable public-job chat encryption for the DAI SDK.
 *
 * Public compute jobs are raced by miners the requester doesn't control, so the
 * on-chain record of the prompt/reply is sealed to the requester:
 *
 *     v1  X25519 → HKDF-SHA256 → AES-256-GCM
 *     v2  X25519 + ML-KEM-768 → HKDF-SHA256 → AES-256-GCM
 *
 * Byte-identical to the node reference (dai-miner `src/security/chat-crypto.js`).
 * v2 is written only when the caller passes the recipient's ML-KEM-768 public key.
 * Implemented with @noble (pure JS) so it behaves the same in Node, browsers and
 * React Native. See CHAT-CRYPTO.md for the wire format.
 */
import { x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'
import { gcm } from '@noble/ciphers/aes.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'

const SEAL_INFO = new TextEncoder().encode('dai-chat-seal-v1')
const SEAL_INFO_V2 = new TextEncoder().encode('dai-chat-seal-v2')
const SCALAR_INFO = new TextEncoder().encode('dai-x25519-v1')
const MLKEM_INFO = new TextEncoder().encode('dai-mlkem768-v1')

export interface SealedEnvelope {
  v: 1 | 2
  alg: 'x25519-hkdf-sha256-aes256gcm' | 'x25519-mlkem768-hkdf-sha256-aes256gcm'
  epk: string // base64 raw 32-byte ephemeral public key
  kem?: string // v2: base64 1088-byte ML-KEM-768 ciphertext
  iv: string // base64 12-byte IV
  ct: string // base64 (ciphertext ‖ 16-byte GCM tag)
}

// Base64 without depending on Node's Buffer types (SDK targets browsers/RN too).
const _Buffer = (globalThis as { Buffer?: { from(a: unknown, enc?: string): Uint8Array & { toString(enc: string): string } } }).Buffer
function b64e(u: Uint8Array): string {
  if (_Buffer) return _Buffer.from(u).toString('base64')
  let s = ''
  for (const b of u) s += String.fromCharCode(b)
  return btoa(s)
}
function b64d(s: string): Uint8Array {
  if (_Buffer) return new Uint8Array(_Buffer.from(s, 'base64'))
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
}
const utf8 = (s: string) => new TextEncoder().encode(s)
const fromUtf8 = (u: Uint8Array) => new TextDecoder().decode(u)

/**
 * Deterministically derive the wallet's X25519 encryption keypair from a stable
 * secret (its ed25519 signing private key PEM), matching the node. The public key is
 * what you register via {@link DAIClient.registerKeyPair}; the private scalar opens
 * sealed replies.
 */
export interface EncryptionKeypair {
  publicKeyB64: string
  privateKeyB64: string
  mlkemPublicKeyB64: string
  mlkemSeedB64: string
}

export function deriveEncryptionKeypair(stableSecret: string | Uint8Array): EncryptionKeypair {
  const ikm = typeof stableSecret === 'string' ? utf8(stableSecret) : stableSecret
  const scalar = hkdf(sha256, ikm, new Uint8Array(0), SCALAR_INFO, 32)
  const mlkemSeed = hkdf(sha256, ikm, new Uint8Array(0), MLKEM_INFO, 64)
  const { publicKey } = ml_kem768.keygen(mlkemSeed)
  return {
    publicKeyB64: b64e(x25519.getPublicKey(scalar)),
    privateKeyB64: b64e(scalar),
    mlkemPublicKeyB64: b64e(publicKey),
    mlkemSeedB64: b64e(mlkemSeed),
  }
}

function deriveKey(shared: Uint8Array, recipientPub: Uint8Array, epk: Uint8Array): Uint8Array {
  const salt = new Uint8Array(recipientPub.length + epk.length)
  salt.set(recipientPub, 0)
  salt.set(epk, recipientPub.length)
  return hkdf(sha256, shared, salt, SEAL_INFO, 32)
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

function deriveKeyV2(xShared: Uint8Array, kemSs: Uint8Array, recipientPub: Uint8Array, epk: Uint8Array, mlkemPub: Uint8Array, kemCt: Uint8Array): Uint8Array {
  return hkdf(sha256, concat(xShared, kemSs), concat(recipientPub, epk, mlkemPub, kemCt), SEAL_INFO_V2, 32)
}

function readOpenKey(privateScalarB64: string | { privateKeyB64?: string; mlkemSeedB64?: string }, mlkemSeedB64?: string | null) {
  if (privateScalarB64 && typeof privateScalarB64 === 'object') {
    return { x25519: privateScalarB64.privateKeyB64 || '', mlkem: privateScalarB64.mlkemSeedB64 || mlkemSeedB64 || null }
  }
  return { x25519: privateScalarB64, mlkem: mlkemSeedB64 || null }
}

/**
 * Seal a plaintext to a recipient's raw X25519 public key (base64).
 * Pass the raw ML-KEM-768 public key (1184 bytes, base64) to write a v2 envelope.
 */
export function seal(recipientPubB64: string, plaintext: string | Uint8Array, mlkemPubB64?: string | null): SealedEnvelope {
  const recipientPub = b64d(recipientPubB64)
  if (recipientPub.length !== 32) throw new Error('recipient X25519 pubkey must be 32 bytes')
  const esk = x25519.utils.randomSecretKey()
  const epk = x25519.getPublicKey(esk)
  const shared = x25519.getSharedSecret(esk, recipientPub)
  const pt = typeof plaintext === 'string' ? utf8(plaintext) : plaintext
  if (!mlkemPubB64) {
    const key = deriveKey(shared, recipientPub, epk)
    const iv = randomBytes(12)
    const ct = gcm(key, iv).encrypt(pt)
    return { v: 1, alg: 'x25519-hkdf-sha256-aes256gcm', epk: b64e(epk), iv: b64e(iv), ct: b64e(ct) }
  }
  const mlkemPub = b64d(mlkemPubB64)
  if (mlkemPub.length !== 1184) throw new Error('recipient ML-KEM-768 pubkey must be 1184 bytes')
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(mlkemPub)
  const key = deriveKeyV2(shared, sharedSecret, recipientPub, epk, mlkemPub, cipherText)
  const iv = randomBytes(12)
  const ct = gcm(key, iv).encrypt(pt)
  return {
    v: 2,
    alg: 'x25519-mlkem768-hkdf-sha256-aes256gcm',
    epk: b64e(epk),
    kem: b64e(cipherText),
    iv: b64e(iv),
    ct: b64e(ct),
  }
}

/**
 * Open an envelope. v1 takes the X25519 scalar. v2 also takes the 64-byte
 * ML-KEM seed, as the third argument or as `{ privateKeyB64, mlkemSeedB64 }`.
 */
export function open(env: SealedEnvelope, privateScalarB64: string | { privateKeyB64?: string; mlkemSeedB64?: string }, mlkemSeedB64?: string | null): string {
  if (!env || (env.v !== 1 && env.v !== 2)) throw new Error('unsupported chat-crypto envelope')
  const key = readOpenKey(privateScalarB64, mlkemSeedB64)
  const scalar = b64d(key.x25519)
  const recipientPub = x25519.getPublicKey(scalar)
  const epk = b64d(env.epk)
  const shared = x25519.getSharedSecret(scalar, epk)
  if (env.v === 1) {
    const aesKey = deriveKey(shared, recipientPub, epk)
    return fromUtf8(gcm(aesKey, b64d(env.iv)).decrypt(b64d(env.ct)))
  }
  if (!key.mlkem || !env.kem) throw new Error('v2 envelope needs the ML-KEM-768 seed')
  const seed = b64d(key.mlkem)
  if (seed.length !== 64) throw new Error('ML-KEM-768 seed must be 64 bytes')
  const kemCt = b64d(env.kem)
  if (kemCt.length !== 1088) throw new Error('bad chat-crypto envelope')
  const expanded = ml_kem768.keygen(seed)
  const kemSs = ml_kem768.decapsulate(kemCt, expanded.secretKey)
  const aesKey = deriveKeyV2(shared, kemSs, recipientPub, epk, expanded.publicKey, kemCt)
  return fromUtf8(gcm(aesKey, b64d(env.iv)).decrypt(b64d(env.ct)))
}

export function sealJSON(recipientPubB64: string, obj: unknown, mlkemPubB64?: string | null): SealedEnvelope {
  return seal(recipientPubB64, JSON.stringify(obj), mlkemPubB64)
}
export function openJSON<T = unknown>(env: SealedEnvelope, privateScalarB64: string | { privateKeyB64?: string; mlkemSeedB64?: string }, mlkemSeedB64?: string | null): T {
  return JSON.parse(open(env, privateScalarB64, mlkemSeedB64)) as T
}

/** True if `x` looks like a chat-crypto envelope (vs cleartext). */
export function isEnvelope(x: unknown): x is SealedEnvelope {
  if (!x || typeof x !== 'object') return false
  const e = x as SealedEnvelope
  if (typeof e.epk !== 'string' || typeof e.ct !== 'string') return false
  if (e.v === 1) return true
  return e.v === 2 && typeof e.kem === 'string'
}
