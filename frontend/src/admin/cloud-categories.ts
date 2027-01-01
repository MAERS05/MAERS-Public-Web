/** 把云端类别、排序和标签草稿叠加到已发布的列表供后台编辑。 */

import type { ResourceCategory } from '@/lib/resource-categories'
import { orderResources, videoOrderRows, type ResourceOrders } from '@/lib/resource-order'
import { transformCustomTags, type TagCatalog, type TagCategory, type TagChange } from '@/lib/tag-categories'
import { AdminError } from './api'
import { collectionDraft, resourceDraft, videoDraftRow, digest, type CloudScope, type CollectionDraft } from './cloud-library'
import type { RelayQueue } from './cloud-relay'

export function checkUnchanged(previous: unknown, current: unknown) {
  if (JSON.stringify(previous) !== JSON.stringify(current)) {
    throw new AdminError('资料已变化，请重新打开后再保存。', 409, 'snapshot_conflict')
  }
}

// Only persist the editable baseline. Preview URLs can contain temporary access tokens.
export function categoryBase(category?: ResourceCategory | null) {
  if (!category) return null
  const { title, content, items, cover, coverItemId, coverPosition, group, itemOrder } = category
  return { title, content, items, cover, coverItemId, coverPosition, group, itemOrder }
}

export async function categoryPayload(scope: CloudScope, id: string, body: Record<string, unknown>, current?: ResourceCategory) {
  const previous = categoryBase(body.previous as ResourceCategory | null)
  checkUnchanged(previous, categoryBase(current))
  const { data, image, storedCover, coverItemId, coverPosition } = body
  const fields = data as Partial<ResourceCategory> | null
  if ((!current && (!fields?.title || !fields.items)) ||
      (fields?.title !== undefined && (!fields.title.trim() || fields.title.trim().length > 100))) {
    throw new Error('类别名称请填写 1–100 字。')
  }
  if (typeof coverItemId === 'string' && !current?.items.includes(coverItemId)) throw new Error('请选择当前类别中的封面。')
  const payload: Record<string, unknown> = { previous, data, image, storedCover, coverItemId, coverPosition }
  if (typeof image === 'string') {
    const bytes = Uint8Array.from(atob(image), (c) => c.charCodeAt(0))
    payload.coverName = [scope, id, (await digest(bytes.buffer)).slice(0, 16)].join('-') + '.webp'
  }
  return payload
}

function imageUrl(value: string) {
  const format = value.startsWith('/9j/') ? 'jpeg' : value.startsWith('UklG') ? 'webp'
    : value.startsWith('R0lG') ? 'gif' : value.startsWith('AAAA') ? 'avif' : 'png'
  return 'data:image/' + format + ';base64,' + value
}

export function collectCovers(queue: RelayQueue, covers: Map<string, string>) {
  for (const item of queue.items) {
    const draft = collectionDraft(item)
    if (draft?.operation !== 'category') continue
    const { coverName, image } = draft.payload
    if (typeof coverName === 'string' && typeof image === 'string') covers.set(coverName, imageUrl(image))
  }
}

function editCategory(current: ResourceCategory | undefined, { id, payload }: CollectionDraft, covers: Map<string, string>) {
  const { data, image, coverName, storedCover, coverItemId, coverPosition } = payload
  const category: ResourceCategory = { id, title: '', items: [], cover: null, ...current, ...data as Partial<ResourceCategory> }
  if (!category.group) {
    delete category.group
    delete category.tagCategories
  }
  const changed = image !== undefined || storedCover !== undefined || coverItemId !== undefined
  const removed = category.coverItemId && !category.items.includes(category.coverItemId)
  if (changed || removed) {
    category.cover = typeof storedCover === 'string' ? storedCover : typeof coverName === 'string' ? coverName : null
    category.coverItemId = typeof coverItemId === 'string' ? coverItemId : undefined
    category.coverPreview = category.cover ? covers.get(category.cover) : undefined
  }
  if (changed || removed || coverPosition !== undefined) {
    category.coverPosition = (coverPosition ?? undefined) as ResourceCategory['coverPosition']
  }
  if (category.itemOrder) {
    const members = new Set(category.items)
    category.itemOrder = category.itemOrder.filter((key) => members.has(key))
    if (!category.itemOrder.length) delete category.itemOrder
  }
  return category
}

export function overlayCategories(scope: CloudScope, base: ResourceCategory[], queue: RelayQueue, covers: Map<string, string>) {
  const entries = new Map(base.map((category) => [category.id, category]))
  for (const row of base) if (row.cover && row.coverPreview) covers.set(row.cover, row.coverPreview)
  collectCovers(queue, covers)
  for (const item of queue.items) {
    const draft = collectionDraft(item)
    if (!draft || draft.scope !== scope) continue
    const { operation, id, payload } = draft
    const current = entries.get(id)
    if (operation === 'delete-resource') {
      if (payload.keepMembership) continue
      const itemId = String(payload.itemId)
      for (const [key, row] of entries) {
        if (!row.items.includes(itemId)) continue
        entries.set(key, editCategory(row, { ...draft, id: key, payload: {
          data: { items: row.items.filter((member) => member !== itemId) },
        } }, covers))
      }
    } else if (operation === 'category-order') {
      const ordered = orderResources([...entries.values()], payload.order as string[])
      entries.clear()
      for (const row of ordered) entries.set(row.id, row)
    } else if (operation === 'tags') {
      for (const [key, row] of entries) {
        if (!row.tagCategories) continue
        const tagCategories = row.group ? row.tagCategories.map((group) => ({
          name: group.name, tags: transformCustomTags(group.tags, payload.changes as TagChange[]),
        })) : undefined
        entries.set(key, { ...row, tagCategories })
      }
    } else if (operation === 'category') {
      if (!payload.data) entries.delete(id)
      else if (current || !payload.previous) entries.set(id, editCategory(current, draft, covers))
    } else if (current) {
      if (operation === 'attach' || operation === 'upload') {
        const key = String(payload.itemId ?? payload.photoId)
        if (!current.items.includes(key)) entries.set(id, {
          ...current, items: [key, ...current.items],
          ...(current.itemOrder?.length ? { itemOrder: [key, ...current.itemOrder] } : {}),
        })
      } else if (operation === 'item-order') entries.set(id, { ...current, itemOrder: payload.order as string[] })
      else if (operation === 'category-tags') entries.set(id, { ...current, tagCategories: payload.categories as TagCategory[] })
    }
  }
  return [...entries.values()]
}

export function overlayOrders(queue: RelayQueue): ResourceOrders {
  const orders: ResourceOrders = {}
  for (const item of queue.items) {
    const draft = collectionDraft(item)
    if (draft?.operation === 'order') {
      orders[draft.scope] = draft.payload.order as string[]
      continue
    }
    const resource = resourceDraft(item)
    const scope = draft?.operation === 'upload' ? 'photos' : resource?.scope
    if (!scope) continue
    let id = draft?.operation === 'upload' ? String(draft.payload.photoId) : resource?.create ? resource.id : undefined
    if (id && scope === 'video' && resource) {
      const video = videoDraftRow(id, resource.changes)
      id = video ? videoOrderRows([video])[0].id : undefined
    }
    if (id) orders[scope] = [id, ...(orders[scope] ?? []).filter((key) => key !== id)]
  }
  return orders
}

export function overlayTags(scope: CloudScope, base: TagCategory[] | undefined, queue: RelayQueue): TagCatalog {
  let categories = base ?? []
  for (const item of queue.items) {
    const draft = collectionDraft(item)
    if (draft?.scope === scope && draft.operation === 'tags') categories = draft.payload.categories as TagCategory[]
  }
  return { categories }
}
