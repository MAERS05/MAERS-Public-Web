/** 根据发布的授权加载可编辑的私密类别，并在内存中应用对应草稿。 */

import type { ViewerProtectionIndex } from '@/lib/category-protection-format'
import { openLinkedGroup, readKeyEnvelope, sha256Hex } from '@/lib/keyring-crypto'
import { readViewerAccess, type ViewerAccess, type ViewerGroupGrant } from '@/lib/viewer-access'
import { collectionDraft, draftLabel, resourceDraft, type CollectionDraft } from './cloud-library'
import { isPrivateResourceDraft, type RelayItem, type RelayQueue } from './cloud-relay'

export type CloudPrivateContent = {
  categoryGroups: ReadonlyMap<string, string>
  access: ViewerAccess
  grants: ReadonlyMap<string, ViewerGroupGrant>
  groups: ReadonlyMap<string, ReadonlyMap<string, string>>
}

export async function openCloudPrivateContent(index: ViewerProtectionIndex, raw: string): Promise<CloudPrivateContent> {
  const categories = index.categories ?? []
  const categoryGroups = new Map(categories.map(({ scope, id, group }) => [scope + '/' + id, group]))
  const needed = Object.keys(index.groups)
  const grants = new Map<string, ViewerGroupGrant>()
  const master = index.master
  if (master) await Promise.all([...needed].map(async (group) => {
    const slot = index.groups[group]
    if (!slot) return
    const wrap = master.wraps?.[group]
    if (wrap) grants.set(group, { dekId: slot.dek_id, raw: await openLinkedGroup(group, slot, wrap, raw) })
    else throw new Error('密码组密钥环不完整')
  }))
  const access = await readViewerAccess({ ...index, categories }, grants, AbortSignal.timeout(25_000))
  const groups = new Map<string, Map<string, string>>()
  const albums = new Map(access.albums.flatMap(({ albums }) => albums.map((album) => [album.id, album] as const)))
  for (const { scope, id, group } of categories) {
    const category = scope === 'photos' ? albums.get(id) : access.categories.get(`${scope}/${id}`)?.category
    for (const item of category?.items ?? []) {
      const key = `${scope}/${item}`
      const memberships = groups.get(key) ?? new Map<string, string>()
      memberships.set(id, group)
      groups.set(key, memberships)
    }
  }
  return { access, grants, groups, categoryGroups }
}

// Keep category IDs separate: removing one of two memberships in the same group
// must not make a subsequent edit public.
function updateMemberships(groups: Map<string, Map<string, string>>, action: CollectionDraft, group: string) {
  const { scope, id, operation, payload } = action
  const assign = (item: string, next?: string) => {
    const key = scope + '/' + item
    const memberships = groups.get(key) ?? new Map<string, string>()
    if (next) memberships.set(id, next)
    else memberships.delete(id)
    if (memberships.size) groups.set(key, memberships)
    else groups.delete(key)
  }
  if (operation === 'delete-resource' && !payload.keepMembership) {
    groups.delete(scope + '/' + String(payload.itemId))
  } else if (operation === 'attach' || operation === 'upload') {
    assign(String(payload.itemId ?? payload.photoId), group)
  } else if (operation === 'category') {
    const before = payload.previous as { items: string[]; group?: string } | null
    const after = payload.data as { items?: string[]; group?: string | null } | null
    if (after && !('items' in after || 'group' in after)) return
    const next = after && ('group' in after ? after.group : before?.group)
    for (const item of before?.items ?? []) assign(item)
    if (next) for (const item of after?.items ?? before?.items ?? []) assign(item, next)
  }
}

export async function privateResourceQueue(queue: RelayQueue, content?: CloudPrivateContent, connectionOrigin?: string) {
  const groups = new Map(Array.from(content?.groups ?? [], ([key, memberships]) => [key, new Map(memberships)]))
  if (!content) return { ...queue, groups }
  const media = { ...queue.media }
  const opened = await Promise.all(queue.items.map(async (item) => {
    if (!isPrivateResourceDraft(item)) return item
    const { group, enc } = item.data.data
    if (typeof group !== 'string' || typeof enc !== 'string') return null
    const grant = content.grants.get(group)
    if (!grant) return null
    const data = await readKeyEnvelope<Record<string, unknown>>(enc, grant.raw).catch(() => null)
    if (!data) return null
    const opened = { ...item, data: { ...item.data, action: 'save', data } }
    const action = collectionDraft(opened)
    const draft = action ?? resourceDraft(opened)
    if (!draft || ('create' in draft && draft.create)) return null
    if (action?.operation === 'upload') {
      const path = String(action.payload.path)
      if (!/^photos\/images\/_cloud_private\/[a-z0-9.-]+$/i.test(path)) return null
      const url = media[path]
      if (url && connectionOrigin) {
        const preview = new URL(url)
        if (preview.origin !== connectionOrigin || preview.pathname !== '/private/' + path) return null
        const token = await sha256Hex('maers-private-access-v1|' + grant.raw)
        preview.searchParams.set('t', token)
        preview.searchParams.set('g', group)
        media[path] = preview.href
      }
    }
    return opened
  }))
  const items = opened.flatMap((item, index) => {
    if (!item) return []
    const source = queue.items[index]
    const group = isPrivateResourceDraft(source) ? source.data.data.group as string : undefined
    const action = collectionDraft(item)
    if (action && group) updateMemberships(groups, action, group)
    const draft = resourceDraft(item)
    if (draft) {
      const membership = groups.get(draft.scope + '/' + String(draft.previous?.source ?? draft.id))
      if (group ? !membership || ![...membership.values()].includes(group) : membership) return []
    }
    return [item]
  })
  return { media, items, groups }
}

/**
 * 解锁后可读的草稿标题；密钥未解锁或解密失败时返回 null，由调用方使用通用文案。
 * 只用于展示，不改变草稿本身。
 */
export async function privateDraftLabel(item: RelayItem, content?: CloudPrivateContent): Promise<string | null> {
  if (!content || !isPrivateResourceDraft(item)) return null
  const { group, enc } = item.data.data
  if (typeof group !== 'string' || typeof enc !== 'string') return null
  const grant = content.grants.get(group)
  if (!grant) return null
  const data = await readKeyEnvelope<Record<string, unknown>>(enc, grant.raw).catch(() => null)
  if (!data) return null
  const opened = { ...item, data: { ...item.data, action: 'save', data } }
  return collectionDraft(opened) || resourceDraft(opened) ? draftLabel(opened) : null
}
