/** 在当前浏览器通过 IndexedDB 记住同步 Worker 的连接资料。 */

import type { RelayConnection } from './cloud-relay'

type SavedRelay = { endpoint: string; cipherKey: CryptoKey; iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer }

const databaseName = 'maers-cloud-sync'
const storeName = 'connection'
const connectionId = 'worker'
const encoder = new TextEncoder()

async function access<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1)
    request.onupgradeneeded = () => { request.result.createObjectStore(storeName) }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(storeName, mode)
      const request = operation(transaction.objectStore(storeName))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    db.close()
  }
}

export async function rememberRelay({ endpoint, key }: RelayConnection) {
  const cipherKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(endpoint) }, cipherKey, encoder.encode(key),
  )
  await access('readwrite', (store) => store.put({ endpoint, cipherKey, iv, ciphertext } satisfies SavedRelay, connectionId))
}

export async function readSavedRelay(): Promise<RelayConnection | null> {
  const saved = await access<SavedRelay | undefined>('readonly', (store) => store.get(connectionId))
  if (!saved) return null
  const url = new URL(saved.endpoint)
  if (url.protocol !== 'https:' || url.origin !== saved.endpoint) return null
  const key = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: saved.iv, additionalData: encoder.encode(saved.endpoint) }, saved.cipherKey, saved.ciphertext,
  )
  return { endpoint: saved.endpoint, key: new TextDecoder().decode(key) }
}

export async function forgetRelay() {
  await access('readwrite', (store) => store.delete(connectionId))
}
