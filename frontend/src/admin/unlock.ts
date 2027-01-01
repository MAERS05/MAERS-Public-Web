/** 本机与线上后台的入口验证，以及校验所需索引和会话接口。 */

import { AdminError, adminRequest, connectAdmin, readStudioStatus, type StorageProgress } from './api'
import { managementKeys, sha256Hex, verifyMaster, type Keyring } from '@/lib/keyring-crypto'
import { publishedAdminSessionPath, viewerProtectionFile, type ViewerProtectionIndex } from '@/lib/category-protection-format'
import type { TmdbStatus } from './types'

export type KeyringSnapshot = { keyring: Keyring | null; revision: string | null; usage: Record<string, number> }

export async function loadKeyring(signal?: AbortSignal) {
  return adminRequest<KeyringSnapshot>('/crypto/keyring', undefined, signal)
}

export function saveKeyring(snapshot: KeyringSnapshot, ring: Keyring) {
  return adminRequest('/crypto/keyring', { ...ring, updated: new Date().toISOString(), _expected: snapshot.revision })
}

export function startAdminSession(keys: Record<string, string>, remember = false, signal?: AbortSignal) {
  return adminRequest<{ lease: string }>('/crypto/admin-session', { keys, ...(remember && { remember: true }) }, signal)
}

export type AdminEntryResult = { phase: 'setup' | 'password' } | { phase: 'ready'; status: TmdbStatus }

async function publishedSession(method: 'GET' | 'POST' | 'DELETE', signal?: AbortSignal, proof?: string) {
  if (location.protocol !== 'https:') return false
  const response = await fetch(import.meta.env.BASE_URL + publishedAdminSessionPath.slice(1), {
    method, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: proof ? { 'X-MAERS-Admin-Proof': proof } : undefined,
  })
  if ([404, 503].includes(response.status) || !response.headers.get('Content-Type')?.includes('application/json')) return false
  if (!response.ok) throw new Error('线上后台会话操作失败，请重试。')
  const { authorized } = await response.json() as { authorized?: boolean }
  return authorized === true
}

export function checkPublishedSession(signal: AbortSignal) {
  return publishedSession('GET', signal).catch(() => false)
}

export function closePublishedSession() {
  return publishedSession('DELETE')
}

export async function verifyPublishedMaster(password: string) {
  if (!globalThis.isSecureContext || !crypto.subtle) throw new Error('请通过 HTTPS 或本机地址打开后台。')
  const response = await fetch(import.meta.env.BASE_URL + viewerProtectionFile, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20_000),
  }).catch(() => { throw new Error('无法读取站点的主密码校验数据，请重试。') })
  if (!response.ok) throw new Error('无法读取站点的主密码校验数据，请重试。')
  const index: ViewerProtectionIndex | null = await response.json().catch(() => null)
  const key = index?.master?.key
  if (!index || !key?.pw) throw new Error('站点尚未发布主密码校验数据。请在本机后台确认主密码后重新发布站点。')
  const raw = await verifyMaster(key, password)
  if (index?.master?.proofHash) {
    const proof = await sha256Hex('maers-admin-entry-v1|' + key.pw.wrap + '|' + raw)
    await publishedSession('POST', undefined, proof)
  }
  return { index, raw }
}

export async function openAdminEntry({ password, launchTicket, signal, onStorageSync }: {
  password?: string; launchTicket?: string; signal?: AbortSignal; onStorageSync?: (progress: StorageProgress | null) => void
} = {}): Promise<AdminEntryResult> {
  let studio = await readStudioStatus(signal)
  while (studio.state === 'ready' && !studio.draining && studio.storageSync && onStorageSync) {
    onStorageSync(studio.storageSync)
    await new Promise<void>((resolve) => window.setTimeout(resolve, 1000))
    signal?.throwIfAborted()
    studio = await readStudioStatus(signal)
  }
  onStorageSync?.(null)
  if (studio.state !== 'ready' || studio.draining) throw new AdminError(studio.message || '后台正在启动，请稍后重新连接', 503)
  if (studio.storageSync) throw new AdminError(`${studio.storageSync.message}，请在同步完成后重试。`, 503)

  const deadline = AbortSignal.timeout(20_000)
  const request = signal ? AbortSignal.any([signal, deadline]) : deadline
  request.throwIfAborted()
  await connectAdmin(request)
  request.throwIfAborted()
  if (password !== undefined) {
    const { keyring: ring } = await loadKeyring(request)
    if (!ring?.pw) throw new Error('缺少密钥环，请先恢复完整的密钥环备份')
    const keys = await managementKeys(ring, await verifyMaster(ring, password))
    request.throwIfAborted()
    await startAdminSession(keys, false, request)
  } else if (launchTicket) {
    try {
      await adminRequest('/crypto/local-session', { ticket: launchTicket }, request)
    } catch (error) {
      if (!(error instanceof AdminError) || !['invalid_local_launch', 'local_password_required', 'local_enrollment_required'].includes(error.code ?? '')) throw error
    }
  }
  const access = await adminRequest<{ configured: boolean; authorized: boolean }>(
    '/crypto/admin-status', undefined, request,
  )
  if (typeof access.authorized !== 'boolean' || typeof access.configured !== 'boolean') {
    throw new Error('请重新运行 Maersy.exe，加载新版后台验证服务。')
  }
  if (!access.configured) return { phase: 'setup' }
  if (!access.authorized) {
    if (password !== undefined) throw new Error('后台会话未建立，请确认浏览器允许本站 Cookie 后重试。')
    return { phase: 'password' }
  }
  try {
    const status = await adminRequest<TmdbStatus>('/tmdb/status', undefined, request)
    return { phase: 'ready', status }
  } catch (error) {
    if (password === undefined && error instanceof AdminError && error.code === 'private_admin_required') return { phase: 'password' }
    throw error
  }
}
