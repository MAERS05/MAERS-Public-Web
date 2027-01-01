/** 解锁类别资料，并为关联的受保护媒体登记访问授权。 */

import { readKeyEnvelope, sha256Hex } from './keyring-crypto'
import { protectedChunkSize, type CategoryEnvelope, type ProtectedAsset, type ProtectedCategoryData } from './category-protection-format'
import type { ResourceCategoryScope } from './resource-categories'
import { registerViewerServiceWorker, viewerServiceWorkerUrl } from './viewer-service-worker'

const bytes = (encoded: string) => Uint8Array.from(atob(encoded), (letter) => letter.charCodeAt(0))
const staticAsset = (source: string) => import.meta.env.BASE_URL + source
const virtualDirectory = 'category-media/'

type MediaSession = {
  scope: ResourceCategoryScope
  members: ReadonlySet<string>
  proof: string
  assets: Record<string, ProtectedAsset>
}
const access = new Map<string, MediaSession>()
let worker: Promise<void> | undefined

export function clearProtectedAssetAccess() {
  access.clear()
}

function assetId(asset: ProtectedAsset) { return asset.path.split('/').at(-1) }

function respondToAsset(event: MessageEvent) {
  if (event.data?.type !== 'maers-category-asset' || !event.ports[0]) return
  const requested: unknown = event.data.id
  for (const session of access.values()) {
    const asset = Object.values(session.assets).find((file) => assetId(file) === requested)
    if (asset) {
      event.ports[0].postMessage({ asset, chunkSize: protectedChunkSize })
      return
    }
  }
  event.ports[0].postMessage(null)
}

async function mediaWorker() {
  if (!('serviceWorker' in navigator)) throw new Error('此浏览器无法打开加密媒体，请使用支持 Service Worker 的浏览器')
  const container = navigator.serviceWorker
  const script = viewerServiceWorkerUrl()
  container.addEventListener('message', respondToAsset)
  await registerViewerServiceWorker()
  if (container.controller?.scriptURL === script) return
  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      container.removeEventListener('controllerchange', changed)
      reject(new Error('加密媒体初始化未完成，请刷新页面后重试'))
    }, 10000)
    function changed() {
      if (container.controller?.scriptURL !== script) return
      window.clearTimeout(timer)
      container.removeEventListener('controllerchange', changed)
      resolve()
    }
    container.addEventListener('controllerchange', changed)
    changed()
  })
}

export function protectedAssetUrl(source: string) {
  for (const session of access.values()) {
    if (!Object.hasOwn(session.assets, source)) continue
    const identity = assetId(session.assets[source])
    if (identity) return staticAsset(virtualDirectory + identity)
  }
}

export function categoryPlaybackHeaders(scope: 'music' | 'radio', identity: string) {
  const session = Array.from(access.values()).find((entry) => entry.scope === scope && entry.members.has(identity))
  return session ? { 'X-MAERS-Category-Proof': session.proof } : undefined
}

export async function unlockCategory<T, C extends { id: string; items: string[] }>(
  scope: ResourceCategoryScope, identity: string, grant: { dekId: string; raw: string }, signal: AbortSignal,
) {
  const reference = 'category-protected/' + scope + '/' + identity + '.json'
  const response = await fetch(staticAsset(reference), { signal, cache: 'no-store', redirect: 'error' })
  if (!response.ok) throw new Error('加密类别暂时无法读取，请重试')
  const envelope: CategoryEnvelope = await response.json()
  const { dekId, raw } = grant
  if (envelope.group?.dek_id !== dekId) throw new Error('加密类别资料已变化，请重试')
  const { pkcs8 } = await readKeyEnvelope<{ pkcs8: string }>(envelope.privateKey, raw)
  const rsa = await crypto.subtle.importKey('pkcs8', bytes(pkcs8), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt'])
  const key = await crypto.subtle.decrypt('RSA-OAEP', rsa, bytes(envelope.contentKey))
  const keyBase64 = btoa(String.fromCharCode(...new Uint8Array(key)))
  const payload = await readKeyEnvelope<ProtectedCategoryData<T, C>>(envelope.ciphertext, keyBase64)
  if (payload?.category?.id !== identity || !Array.isArray(payload.category.items) || !payload.data || !payload.assets) {
    throw new Error('加密类别资料格式不正确')
  }
  const assets = { ...payload.assets }
  for (const [source, { wrappedKey, ...asset }] of Object.entries(payload.cloudAssets ?? {})) {
    const grant = new Uint8Array(await crypto.subtle.decrypt('RSA-OAEP', rsa, bytes(wrappedKey)))
    if (grant.length !== 64) throw new Error('加密音视频授权格式不正确')
    const key = btoa(String.fromCharCode(...grant.subarray(0, 32)))
    const token = Array.from(grant.subarray(32), (value) => value.toString(16).padStart(2, '0')).join('')
    assets[source] = { ...asset, key, token }
  }
  if (Object.keys(assets).length) {
    worker ??= mediaWorker().catch((error) => { worker = undefined; throw error })
    await worker
  }
  const proof = await sha256Hex('maers-category-access-v1|' + raw)
  signal.throwIfAborted()
  const session = { scope, assets, members: new Set(payload.category.items), proof }
  return { payload, activate: () => { access.set(reference, session) } }
}
