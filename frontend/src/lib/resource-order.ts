/** 类别与资源的手工顺序、默认排序和按名称等浏览排序规则。 */

import type { VideoSource } from './audiovisual.ts'

export type ResourceScope = 'photos' | 'music' | 'radio' | 'video' | 'videos' | 'literature' | 'games' | 'space'
export type ResourceOrders = Partial<Record<ResourceScope, string[]>>
export type ResourceSort = 'default' | 'name'

const nameCollator = new Intl.Collator('zh-CN', { numeric: true })

export function workTitleLabel(title: string) {
  return title.replace(/^《|》$/g, '')
}

export function resourceTitleForSort(scope: ResourceScope, title: string) {
  if (scope === 'video') return title.replace(/^[\s\p{P}\p{S}]+/u, '')
  if (scope === 'videos' || scope === 'games' || scope === 'literature') return workTitleLabel(title)
  return title
}

export function sortResources<T>(items: T[], sort: ResourceSort, name: (item: T) => string): T[] {
  return sort === 'name' ? items.toSorted((a, b) => nameCollator.compare(name(a), name(b))) : items
}

export function orderResources<T extends { id: string }>(items: T[], order?: readonly string[]): T[] {
  if (!order?.length) return items
  const position = new Map(order.map((id, index) => [id, index]))
  return items.toSorted((a, b) => (position.get(a.id) ?? order.length) - (position.get(b.id) ?? order.length))
}

export function orderByCategories<T extends { id: string; categoryItemId?: string }>(
  items: T[], categories: readonly { items: readonly string[]; itemOrder?: readonly string[] }[],
): T[] {
  const firstCategory = new Map<string, number>()
  categories.forEach(({ items }, index) => {
    for (const id of items) if (!firstCategory.has(id)) firstCategory.set(id, index)
  })

  const groups = categories.map(() => [] as { id: string; item: T }[])
  const uncategorized: T[] = []
  for (const item of items) {
    const id = item.categoryItemId ?? item.id
    const index = firstCategory.get(id)
    if (index === undefined) uncategorized.push(item)
    else groups[index].push({ id, item })
  }

  const categorized = groups.flatMap((group, index) =>
    orderResources(group, categories[index].itemOrder).map(({ item }) => item))
  return [...categorized, ...uncategorized]
}

export function videoOrderRows<T extends VideoSource>(videos: T[]) {
  const occurrences = new Map<string, number>()
  // Admin video IDs are array positions and change when other videos are deleted.
  return videos.map((item) => {
    const source = JSON.stringify([item.bvid ?? item.url ?? item.media])
    const occurrence = (occurrences.get(source) ?? 0) + 1
    occurrences.set(source, occurrence)
    return { id: `${source}:${occurrence}`, item }
  })
}
