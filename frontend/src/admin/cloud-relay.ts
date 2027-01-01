/** 同步 Worker 的连接、草稿拉取与提交、临时媒体上传协议。 */

import { AdminError, adminRequest } from './api'
import { draftPhotoIssue } from '../lib/draft-photo.ts'

export const cloudModule = 'studio-cloud'
const privateResourceAction = 'save-private'
const draftMediaPattern = /^(?:audios\/[0-9a-f]{32}\.(?:mp3|m4a|aac|wav|flac|ogg|opus|webm)|videos\/[0-9a-f]{32}\.(?:mp4|m4v|webm|mov|ogv)|library\/(?:audios|videos)\/[0-9a-f]{32}\.webp)$/
const draftMediaLimit = 25 * 1024 * 1024

export type RelayConnection = { endpoint: string; key: string }
export type RelayDraft = { module: string; action: string; data: Record<string, unknown>; timestamp: number; requestId: string }
export type RelayItem = { key: string; data: RelayDraft }
export type RelayQueue = { items: RelayItem[]; media: Record<string, string> }
export type ConnectedRelay = { connection: RelayConnection; queue: RelayQueue }
type RelayPage = { items: RelayItem[]; media?: [string, string][]; cursor?: string; offset?: number }

export const emptyQueue: RelayQueue = { items: [], media: {} }
const endpointKey = 'maers:cloud-sync:endpoint'

export function relayEndpoint() {
  try { return localStorage.getItem(endpointKey) || (location.protocol === 'https:' ? location.origin : '') }
  catch { return location.protocol === 'https:' ? location.origin : '' }
}

async function relayRequest<T>(connection: RelayConnection, path: string, body?: FormData | object, signal?: AbortSignal,
  timeout = body instanceof FormData ? 120_000 : 30_000, mediaToken?: string): Promise<T> {
  const deadline = AbortSignal.timeout(timeout)
  const headers = new Headers({ 'x-sync-key': connection.key })
  if (mediaToken) headers.set('x-private-media-token', mediaToken)
  if (body !== undefined && !(body instanceof FormData)) headers.set('Content-Type', 'application/json')
  const res = await fetch(connection.endpoint + path, {
    method: body === undefined ? 'GET' : 'POST', headers, cache: 'no-store', credentials: 'omit', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
  }).catch(() => { throw new Error('无法连接同步 Worker，请检查地址和网络后重试。') })
  const result = await res.json().catch(() => null)
  if (!res.ok) throw new AdminError(res.status === 401 ? '同步密钥不正确。' : result?.error || `云端同步请求失败（${res.status}）。`, res.status, result?.code)
  if (!result || typeof result !== 'object') throw new Error('该地址未提供云端同步接口。')
  return result as T
}

export function lookupRelay<T>(connection: RelayConnection, path: string, body?: object, signal?: AbortSignal) {
  return relayRequest<T>(connection, '/api/drafts/lookup' + path, body, signal, 50_000)
}

export async function connectRelay(endpoint: string, key: string): Promise<RelayConnection> {
  const url = new URL(endpoint.trim())
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请填写同步 Worker 的 HTTPS 地址。')
  }
  const connection = { endpoint: url.origin, key: key.trim() }
  if (!connection.key) throw new Error('请填写同步密钥。')
  const status = await relayRequest<{ status: string; kv_ready: boolean }>(connection, '/api/ping')
  if (status.status !== 'ok' || !status.kv_ready) throw new Error('同步 Worker 尚未绑定草稿 KV。')
  try { localStorage.setItem(endpointKey, connection.endpoint) } catch { /* Browser storage may be unavailable. */ }
  return connection
}

export async function pullRelay(connection: RelayConnection, signal?: AbortSignal): Promise<RelayQueue> {
  const items = new Map<string, RelayItem>()
  const media = new Map<string, string>()
  const visited = new Set<string>()
  let cursor: string | undefined = ''
  let offset = 0
  while (cursor !== undefined) {
    const position: string = new URLSearchParams({ cursor, offset: String(offset) }).toString()
    if (visited.has(position)) throw new Error('云端草稿分页未推进，请重新刷新。')
    visited.add(position)
    const page: RelayPage = await relayRequest<RelayPage>(
      connection, `/api/pull?${position}`, undefined, signal)
    if (!Array.isArray(page.items)) throw new Error('云端草稿格式不正确。')
    for (const entry of page.items) {
      if (entry?.data?.data && typeof entry.data.data === 'object' && !Array.isArray(entry.data.data) && typeof entry.key === 'string' && Number.isFinite(entry.data.timestamp) && canMergeRelay(entry)) {
        items.set(entry.key, entry)
      }
    }
    for (const [path, url] of page.media ?? []) media.set(path, url)
    cursor = page.cursor
    offset = page.offset ?? 0
  }
  return { items: [...items.values()].sort((a, b) => a.data.timestamp - b.data.timestamp || a.key.localeCompare(b.key)),
    media: Object.fromEntries(media) }
}

let lastTimestamp = 0
export function draftIdentity() {
  lastTimestamp = Math.max(Date.now(), lastTimestamp + 1)
  return { requestId: crypto.randomUUID(), timestamp: lastTimestamp }
}

export async function pushRelay(connection: RelayConnection, data: Record<string, unknown>, attempt: ReturnType<typeof draftIdentity>,
  privateResource = false): Promise<RelayItem> {
  const draft = { module: cloudModule, action: privateResource ? privateResourceAction : 'save', data, ...attempt }
  const result = await relayRequest<{ success: boolean }>(connection, '/api/drafts/push', draft)
  if (!result.success) throw new Error('云端未确认保存，请重试。')
  return { key: `sync_request_${draft.requestId}`, data: draft }
}

export async function uploadRelayPhoto(connection: RelayConnection, file: File, category: string,
  access?: { group: string; token: string }) {
  if (!file.size || file.size > 25 * 1024 * 1024) throw new Error('请选择大小在 25 MiB 以内的图片。')
  const issue = await draftPhotoIssue(file)
  if (issue) throw new AdminError(issue, 400, 'draft_image_decode_failed')
  const body = new FormData()
  body.append('file', file)
  body.append('category', category)
  const query = access ? '?' + new URLSearchParams({ g: access.group }) : ''
  const value = await relayRequest<{ success: boolean; relPath: string; path: string }>(connection, '/api/drafts/upload' + query, body, undefined, 120_000, access?.token)
  if (!value.success || typeof value.path !== 'string' || typeof value.relPath !== 'string') throw new Error('云端未确认图片上传，请重试。')
  return value
}

export function isDraftMediaPath(value: unknown): value is string {
  return typeof value === 'string' && draftMediaPattern.test(value)
}

export async function uploadRelayMediaFile(connection: RelayConnection, file: File, path: string) {
  if (!isDraftMediaPath(path)) throw new Error('媒体草稿路径无效。')
  if (!file.size) throw new Error('请选择有效的媒体文件。')
  if (file.size > draftMediaLimit) {
    throw new Error('媒体草稿超过 KV 单文件 25 MiB 上限，无法上传，请压缩文件或在电脑本地后台上传。')
  }
  const query = new URLSearchParams({ path, size: String(file.size) })
  let response: Response
  try {
    response = await fetch(connection.endpoint + '/api/drafts/media-file?' + query, {
      method: 'POST', headers: { 'x-sync-key': connection.key, 'Content-Type': 'application/octet-stream' },
      body: file, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(180_000),
    })
  } catch {
    throw new Error('无法连接同步 Worker，请检查网络后重试。')
  }
  const result = await response.json().catch(() => null)
  if (!response.ok || !result?.success) {
    throw new AdminError(result?.error || `云端媒体上传失败（${response.status}）。`, response.status, result?.code)
  }
}

async function deleteRelayMediaFiles(connection: RelayConnection, paths: string[]) {
  if (!paths.length) return
  await relayRequest(connection, '/api/drafts/media-file/delete', { paths }).catch(() => {})
}

function draftMediaPaths(body: Record<string, unknown>) {
  const paths = new Set<string>()
  const add = (value: unknown) => {
    if (isDraftMediaPath(value)) paths.add(value)
    else if (typeof value === 'string' && value.startsWith('library/') && isDraftMediaPath(value.slice('library/'.length))) {
      paths.add(value.slice('library/'.length))
    }
  }
  const changes = body.changes as Record<string, unknown> | undefined
  if (changes && typeof changes === 'object') {
    add(changes.media)
    add(changes.cover)
    const item = changes.item as Record<string, unknown> | undefined
    if (item && typeof item === 'object') {
      add(item.cover)
      const episodes = item.episodes
      if (Array.isArray(episodes) && episodes[0] && typeof episodes[0] === 'object') {
        add((episodes[0] as Record<string, unknown>).audioUrl)
      }
    }
  }
  return [...paths]
}

export function isPrivateResourceDraft(item: RelayItem) {
  return item.data.module === cloudModule && item.data.action === privateResourceAction
}

export function canMergeRelay(item: RelayItem) {
  return isPrivateResourceDraft(item) || (item.data.module === cloudModule && item.data.action === 'save')
}

export async function mergeRelayItem(connection: RelayConnection, item: RelayItem, signal?: AbortSignal) {
  const body = item.data.data
  const privateResource = isPrivateResourceDraft(item)
  if (privateResource && (Object.keys(body).length !== 2 || typeof body.group !== 'string' || typeof body.enc !== 'string')) {
    throw new AdminError('加密资料草稿格式无效。', 400)
  }
  const query = new URLSearchParams({
    _relay_source: connection.endpoint, _relay_key: item.key, _relay_timestamp: String(item.data.timestamp),
  })
  const mediaPaths = draftMediaPaths(body)
  const result = await adminRequest<{ _draft_media?: string[]; msg?: 'duplicate_found' }>(`/relay/cloud-resource?${query}`, body, signal,
    mediaPaths.length ? 300_000 : 120_000, connection.key)
  try { await acknowledgeRelayItem(connection, item.key, signal, result._draft_media ?? []) }
  catch { throw new Error('电脑端已保存，云端确认未完成。请重试合并。') }
  await deleteRelayMediaFiles(connection, mediaPaths)
  return result.msg === 'duplicate_found'
}

export async function acknowledgeRelayItem(connection: RelayConnection, key: string, signal?: AbortSignal, media: string[] = []) {
  // 图片引用可能很多，先分批释放临时文件，最后确认草稿回执。
  let start = 0
  while (media.length - start > 49) {
    await relayRequest(connection, '/api/ack', { keys: [], media: media.slice(start, start + 49) }, signal)
    start += 49
  }
  const result = await relayRequest<{ success: boolean }>(connection, '/api/ack', { keys: [key], media: media.slice(start) }, signal)
  if (!result.success) throw new Error('云端确认未完成，请重试。')
}
