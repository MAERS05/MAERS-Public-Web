/** 密码组和恢复码共用的 Web Crypto 封装，对应项目密钥环格式。 */

import type { KeySlot as Slot, PasswordKey } from './category-protection-format'

export type PasswordGroup = PasswordKey & { name: string; master_wrap: string }
type ContentAccess = PasswordKey & { master_wrap: string; wraps: Record<string, string> }
export type Keyring = PasswordKey & {
  rc: Slot
  master_only: true
  updated?: string | number | null
  groups: Record<string, PasswordGroup>
  content?: ContentAccess
}

const encode = new TextEncoder()
const decode = new TextDecoder()
const bytes = (value: string) => Uint8Array.from(atob(value), (letter) => letter.charCodeAt(0))
const base64 = (value: Uint8Array) => btoa(String.fromCharCode(...value))
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size))
const recoveryAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const normalizeRecovery = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '')

export async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', encode.encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

const keyId = async (raw: string) => (await sha256Hex('maers-dek-id|' + raw)).slice(0, 16)

async function matches(raw: string, identity: string) {
  return /^[A-Za-z0-9+/]{43}=$/.test(raw) && await keyId(raw) === identity
}

async function wrappingKey(secret: string, salt: ReturnType<typeof bytes>, iterations: number, usage: KeyUsage) {
  const base = await crypto.subtle.importKey('raw', encode.encode(secret), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base,
    { name: 'AES-GCM', length: 256 }, false, [usage])
}

function importKey(raw: string, usage: KeyUsage) {
  return crypto.subtle.importKey('raw', bytes(raw), 'AES-GCM', false, [usage])
}

async function decrypt<T = { k?: string; purpose?: string; group?: string }>(value: string, key: CryptoKey): Promise<T> {
  const [iv, ciphertext, extra] = value.startsWith('enc:') ? value.slice(4).split('.') : []
  if (!iv || !ciphertext || extra !== undefined) throw new Error('密钥环格式不正确')
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(iv) }, key, bytes(ciphertext))
  return JSON.parse(decode.decode(plaintext))
}

export async function readKeyEnvelope<T>(value: string, raw: string): Promise<T> {
  return decrypt<T>(value, await importKey(raw, 'decrypt'))
}

async function encrypt(payload: object, key: CryptoKey) {
  const iv = random(12)
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encode.encode(JSON.stringify(payload)))
  return 'enc:' + base64(iv) + '.' + base64(new Uint8Array(encrypted))
}

export async function sealKeyEnvelope(payload: object, raw: string) {
  return encrypt(payload, await importKey(raw, 'encrypt'))
}

async function makeSlot(raw: string, secret: string, iter: number): Promise<Slot> {
  const salt = random(16)
  return { salt: base64(salt), iter, wrap: await encrypt({ k: raw }, await wrappingKey(secret, salt, iter, 'encrypt')) }
}

async function openSlot(slot: Slot, secret: string, identity: string) {
  if (!secret) return null
  try {
    const { k } = await decrypt(slot.wrap, await wrappingKey(secret, bytes(slot.salt), slot.iter, 'decrypt'))
    return typeof k === 'string' && await matches(k, identity) ? k : null
  } catch {
    return null
  }
}

export const passwordSlot = (raw: string, password: string) => makeSlot(raw, password, 600_000)
export const openPassword = (key: PasswordKey, password: string) => openSlot(key.pw, password, key.dek_id)
export const openRecovery = (ring: Keyring, code: string) => openSlot(ring.rc, normalizeRecovery(code), ring.dek_id)

export async function verifyMaster(ring: PasswordKey, password: string) {
  const raw = await openPassword(ring, password)
  if (!raw) throw new Error('密码错误')
  return raw
}

export function validatePassword(password: string, confirmation: string) {
  if (password.length < 8) throw new Error('密码至少 8 位')
  if (password !== confirmation) throw new Error('两次输入的密码不一致')
}

export async function checkNewMaster(ring: Keyring, password: string) {
  if (ring.content && await openPassword(ring.content, password)) throw new Error('主密码不能与副密码相同')
}

export async function newRecovery(raw: string) {
  const secret = Array.from(random(32), (value) => recoveryAlphabet[value % recoveryAlphabet.length]).join('')
  return { code: secret.match(/.{4}/g)!.join('-'), rc: await makeSlot(raw, secret, 100_000) }
}

export async function newMaster(password: string) {
  const raw = base64(random(32))
  const { code, rc } = await newRecovery(raw)
  const ring: Keyring = {
    v: 1, dek_id: await keyId(raw), master_only: true, groups: {},
    pw: await passwordSlot(raw, password), rc,
  }
  return { ring, raw, code }
}

async function readLinked(id: string, group: PasswordKey & { master_wrap: string }, key: CryptoKey) {
  try {
    const result = await decrypt(group.master_wrap, key)
    if (result.purpose === 'master-group-v1' && result.group === id
      && typeof result.k === 'string' && await matches(result.k, group.dek_id)) return result.k
  } catch { /* An unreadable slot is reported below. */ }
  throw new Error('密码组密钥无法读取，请检查密钥环备份')
}

export async function openLinkedGroup(id: string, group: PasswordKey, wrap: string, raw: string) {
  return readLinked(id, { ...group, master_wrap: wrap }, await importKey(raw, 'decrypt'))
}

export async function managementKeys(ring: Keyring, raw: string) {
  const master = await importKey(raw, 'decrypt')
  const keys: Record<string, string> = { default: raw }
  for (const [id, group] of Object.entries(ring.groups)) {
    keys[id] = await readLinked(id, group, master)
  }
  return keys
}

function wrapLinked(id: string, raw: string, wrapping: CryptoKey) {
  return encrypt({ purpose: 'master-group-v1', group: id, k: raw }, wrapping)
}

async function linkGroup(id: string, raw: string, master: string) {
  return wrapLinked(id, raw, await importKey(master, 'encrypt'))
}

export async function newGroupKey(id: string, password: string, master: string) {
  const raw = base64(random(32))
  return { v: 1 as const, dek_id: await keyId(raw), pw: await passwordSlot(raw, password),
    master_wrap: await linkGroup(id, raw, master) }
}

export async function refreshContentAccess(ring: Keyring, master: string): Promise<Keyring> {
  if (!ring.content) return ring
  const raw = await readLinked('content', ring.content, await importKey(master, 'decrypt'))
  const key = await importKey(raw, 'encrypt')
  const keys = await managementKeys(ring, master)
  const wraps: Record<string, string> = {}
  for (const id of Object.keys(ring.groups)) {
    wraps[id] = await wrapLinked(id, keys[id], key)
  }
  return { ...ring, content: { ...ring.content, wraps } }
}

export async function rotateMaster(ring: Keyring, master: string, password: string) {
  const next = await newMaster(password)
  const masterKey = await importKey(next.raw, 'encrypt')
  const keys = await managementKeys(ring, master)
  const groups: Record<string, PasswordGroup> = {}
  for (const [id, group] of Object.entries(ring.groups)) {
    groups[id] = { ...group, master_wrap: await wrapLinked(id, keys[id], masterKey) }
  }
  const content = ring.content
  return {
    raw: next.raw, code: next.code,
    ring: {
      ...ring, dek_id: next.ring.dek_id, pw: next.ring.pw, rc: next.ring.rc, groups,
      ...(content && { content: { ...content,
        master_wrap: await wrapLinked('content', await readLinked('content', content, await importKey(master, 'decrypt')), masterKey),
      } }),
    },
  }
}
