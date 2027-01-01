/** 云端草稿被丢弃后的本机历史；只保存摘要，不保存草稿正文。 */

export type DiscardedDraftReason = 'manual' | 'merge'
export type DraftFailure = { status: number; message: string; code?: string }

export type DiscardedDraftRecord = {
  id: string
  key: string
  label: string
  scope: string
  discardedAt: number
  reason: DiscardedDraftReason
  failure?: DraftFailure
}

const storageKey = 'maers:cloud-sync:discarded-drafts:v1'
export const discardedDraftLimit = 50

type StorageReader = Pick<Storage, 'getItem'>
type StorageWriter = Pick<Storage, 'setItem'>

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}

export function draftFailure(error: DraftFailure, secret: string): DraftFailure {
  const message = (secret ? error.message.replaceAll(secret, '[已隐藏]') : error.message)
    .replace(/enc:[A-Za-z0-9+/=.]+/g, '[已隐藏]').replace(/\s+/g, ' ').trim().slice(0, 500)
  const code = error.code && /^[a-z0-9_-]{1,80}$/i.test(error.code) ? error.code : undefined
  return { status: error.status, message: message || '合并失败', ...(code ? { code } : {}) }
}

export function canDiscard(failure: DraftFailure) {
  return [400, 404, 409].includes(failure.status) || ['draft_image_missing', 'draft_media_missing'].includes(failure.code ?? '')
}

export function canAutoDiscard(failure: DraftFailure, previous: DraftFailure = failure) {
  return [400, 404, 409].includes(failure.status) && failure.code !== 'relay_media_unavailable'
    && failure.code !== 'draft_image_decode_failed'
    && previous.status === failure.status && previous.code === failure.code && previous.message === failure.message
}

function isFailure(value: unknown): value is DraftFailure {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const failure = value as Record<string, unknown>
  return typeof failure.status === 'number' && Number.isInteger(failure.status) && failure.status >= 400 && failure.status < 600
    && typeof failure.message === 'string' && failure.message.length > 0 && failure.message.length <= 500
    && (failure.code === undefined || typeof failure.code === 'string' && /^[a-z0-9_-]{1,80}$/i.test(failure.code))
}

function isRecord(value: unknown): value is DiscardedDraftRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return typeof row.id === 'string' && row.id.length > 0 && row.id.length <= 80
    && typeof row.key === 'string' && row.key.length > 0 && row.key.length <= 200
    && typeof row.label === 'string' && row.label.length > 0 && row.label.length <= 500
    && typeof row.scope === 'string' && row.scope.length > 0 && row.scope.length <= 100
    && typeof row.discardedAt === 'number' && Number.isFinite(row.discardedAt) && Math.abs(row.discardedAt) <= 8.64e15
    && (row.reason === 'manual' || row.reason === 'merge')
    && (row.failure === undefined || isFailure(row.failure))
}

/** 新记录置顶，并按条数上限截断。 */
export function appendDiscardedDraft(records: readonly DiscardedDraftRecord[], record: DiscardedDraftRecord): DiscardedDraftRecord[] {
  return [record, ...records.filter(({ id }) => id !== record.id)].slice(0, discardedDraftLimit)
}

export function readDiscardedDrafts(storage?: StorageReader): DiscardedDraftRecord[] {
  const target = storage ?? browserStorage()
  if (!target) return []
  try {
    const parsed: unknown = JSON.parse(target.getItem(storageKey) ?? '[]')
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isRecord).sort((a, b) => b.discardedAt - a.discardedAt).slice(0, discardedDraftLimit)
  } catch {
    return []
  }
}

export function writeDiscardedDrafts(records: readonly DiscardedDraftRecord[], storage?: StorageWriter) {
  const target = storage ?? browserStorage()
  if (!target) return
  try {
    target.setItem(storageKey, JSON.stringify(records.slice(0, discardedDraftLimit)))
  } catch {
    // 浏览器存储不可用时，本次会话仍保留内存中的记录。
  }
}
