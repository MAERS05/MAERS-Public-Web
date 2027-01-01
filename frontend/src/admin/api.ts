/** 本机管理 API 的连接、会话请求和文件上传边界。 */

export class AdminError extends Error {
  status: number
  code?: string
  constructor(message: string, status: number, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

let sessionToken = ''

async function readResponse<T>(response: Response): Promise<T> {
  const value = await response.json().catch(() => null)
  if (!response.ok) throw new AdminError(value?.error || value?.message || `请求未完成（${response.status}）`, response.status, value?.code)
  if (!value || typeof value !== 'object') throw new AdminError('后台返回了无效内容，请确认已启动本项目后端', 502)
  return value as T
}

export type StorageProgress = { message: string; done: number; total: number; canPause?: boolean; pauseRequested?: boolean }
type StudioStatus = { state: string; message: string; draining?: boolean; storageSync?: StorageProgress | null }

export function readStudioStatus(signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(5_000)
  return fetch('/api/studio/status', {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline, cache: 'no-store',
  }).then(readResponse<StudioStatus>)
}

export async function connectAdmin(signal?: AbortSignal) {
  const session = await fetch('/api/session', { signal, cache: 'no-store', credentials: 'include', headers: { 'X-MAERS-Client': 'studio' } }).then(readResponse<{ token: string }>)
  if (typeof session.token !== 'string' || !session.token) throw new AdminError('无法建立后台会话，请重新连接', 403)
  sessionToken = session.token
}

export async function pauseStorageSync() {
  const signal = AbortSignal.timeout(5_000)
  await connectAdmin(signal)
  await adminRequest('/studio/storage-pause', {}, signal)
}

export async function adminRequest<T>(path: string, body?: unknown, signal?: AbortSignal, timeout: number | null = 45_000, relayKey?: string): Promise<T> {
  try {
    const deadline = timeout === null ? undefined : AbortSignal.timeout(timeout)
    const response = await fetch(`/api${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'include', cache: 'no-store', signal: signal && deadline ? AbortSignal.any([signal, deadline]) : signal ?? deadline,
      headers: { 'X-MAERS-Token': sessionToken, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(relayKey ? { 'X-MAERS-Relay-Key': relayKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return await readResponse<T>(response)
  } catch (error) {
    if (error instanceof AdminError || signal?.aborted) throw error
    throw new AdminError('无法连接本机后台。请运行项目根目录的 Maersy.exe，然后重新连接。', 0)
  }
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试'

export function adminLibraryAsset(source: string) {
  return /^(?:gallery|library)\//.test(source) ? '/api/private/media/category-preview/' + source : source
}

export function categoryCoverUrl(cover: string | null | undefined) {
  if (cover?.startsWith('/api/private/media/')) return cover
  return cover ? `/api/private/media/_category-cover?${new URLSearchParams({ name: cover })}` : undefined
}

export function adminImageUrl(src: string) {
  return doubanBookCoverPattern.test(src) ? `/api/library/douban/cover?${new URLSearchParams({ url: src })}` : src
}

export type UploadedPhoto = { id: string; name: string; path: string; thumb: string; preview: string; msg?: string }

export async function uploadPhoto(file: File, category: string, { categoryId }: {
  categoryId?: string
} = {}): Promise<UploadedPhoto> {
  const query = new URLSearchParams({ category, name: file.name })
  if (categoryId) query.set('categoryId', categoryId)
  try {
    const response = await fetch(`/upload?${query}`, {
      method: 'POST', credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(120000),
      headers: { 'X-MAERS-Token': sessionToken, 'Content-Type': file.type || 'application/octet-stream' }, body: file,
    })
    return await readResponse(response)
  } catch (error) {
    if (error instanceof AdminError) throw error
    throw new AdminError('图片上传未完成，请检查本机后台后重试。', 0)
  }
}

export async function uploadLocalMedia(file: File, metadata: Record<string, string>, cover?: File) {
  const header = JSON.stringify(cover ? { ...metadata, coverSize: cover.size } : metadata) + '\n'
  try {
    const response = await fetch('/api/catalog/local-media', {
      method: 'POST', credentials: 'include', cache: 'no-store',
      headers: { 'X-MAERS-Token': sessionToken, 'Content-Type': 'application/octet-stream' },
      body: new Blob(cover ? [header, cover, file] : [header, file]),
    })
    return await readResponse<{ id: string }>(response)
  } catch (error) {
    if (error instanceof AdminError) throw error
    throw new AdminError('媒体文件上传未完成，请检查本机后台后重试。', 0)
  }
}

import { doubanBookCoverPattern } from '@/lib/catalog-source'
