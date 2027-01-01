/** 八个模块共用的逻辑类别、封面裁切位置与类别内资源筛选。 */

import type { VideoSource } from './audiovisual.ts'
import { orderResources } from './resource-order.ts'
import { publicHttpsUrl } from './public-url.ts'
import { isTagCategories, type TagCategory } from './tag-categories.ts'

export const resourceCategoryScopes = ['photos', 'music', 'radio', 'video', 'videos', 'literature', 'games', 'space'] as const
export const uncategorizedCategoryId = '/uncategorized'
export type ResourceCategoryScope = typeof resourceCategoryScopes[number]

const categoryResourceLabels = {
  photos: ['张', '照片'],
  music: ['首', '歌曲'],
  radio: ['档', '节目'],
  video: ['个', '视频'],
  videos: ['部', '影片'],
  literature: ['本', '书籍'],
  games: ['款', '游戏'],
  space: ['个', '网站'],
} as const satisfies Record<ResourceCategoryScope, readonly [unit: string, name: string]>

export function formatCategoryCount(scope: ResourceCategoryScope, count: number, display: 'short' | 'detail' = 'short') {
  const [unit, name] = categoryResourceLabels[scope]
  return `${count}${unit}${display === 'detail' ? name : ''}`
}

export type CoverPosition = { x: number; y: number }
export type ResourceCategory = { id: string; title: string; content?: string; cover: string | null; coverPreview?: string; coverPosition?: CoverPosition; items: string[]; coverItemId?: string; itemOrder?: string[]; tagCategories?: TagCategory[]; group?: string; locked?: true }
export type ResourceCategoryIndex = Partial<Record<ResourceCategoryScope, ResourceCategory[]>>
export type CategoryResource = { id: string; cover?: string | null }

export function uncategorizedResourceFilter(categories: readonly Pick<ResourceCategory, 'items'>[] | null) {
  const assigned = categories && new Set(categories.flatMap(({ items }) => items))
  return (id: string) => assigned !== null && !assigned.has(id)
}

export function resourceCategoryFilter(categories: readonly Pick<ResourceCategory, 'id' | 'items'>[] | null, selection?: string) {
  if (selection === uncategorizedCategoryId) return uncategorizedResourceFilter(categories)
  const category = selection ? categories?.find(({ id }) => id === selection) : undefined
  if (!category) return null
  const members = new Set(category.items)
  return (id: string) => members.has(id)
}

export function automaticCategoryCover(members: ReadonlySet<string>, resources: readonly CategoryResource[], itemOrder?: readonly string[]) {
  return orderResources(resources.filter(({ id, cover }) => cover && members.has(id)), itemOrder)[0]?.cover || undefined
}

export function categoryResourceCover(category: ResourceCategory, resources: readonly CategoryResource[]) {
  const selected = category.coverItemId ? resources.find(({ id }) => id === category.coverItemId)?.cover : undefined
  return selected || automaticCategoryCover(new Set(category.items), resources, category.itemOrder)
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const identity = /^[a-f0-9]{32}$/
const coverName = /^[a-z]+-[a-f0-9]{32}-[a-f0-9]{16}\.(?:jpe?g|png|webp|avif|gif|bmp|tiff?|heic|heif)$/
const coverDirectory = 'category-covers'

function isCoverName(name: unknown): name is string {
  return typeof name === 'string' && coverName.test(name)
    && resourceCategoryScopes.some((scope) => name.startsWith(`${scope}-`))
}

export function isCoverPosition(value: unknown): value is CoverPosition {
  return record(value) && Object.keys(value).length === 2
    && [value.x, value.y].every((axis) => typeof axis === 'number' && axis >= 0 && axis <= 100)
}

export function categoryCoverRenditions(name: string, privateKeys: ReadonlySet<string>) {
  const stem = name.replace(/\.[^.]+$/, '')
  const original = `photos/images/${coverDirectory}/${name}`
  const thumbnail = `photos/thumbnails/${coverDirectory}/${stem}.webp`
  const preview = `photos/previews/${coverDirectory}/${stem}.avif`
  if ([original, thumbnail, preview].some((key) => privateKeys.has(key))) return null
  return { thumbnail, preview }
}

function isItemOrder(value: unknown, items: string[]) {
  if (value === undefined) return true
  const members = new Set(items)
  return Array.isArray(value) && value.every((id) => members.has(id)) && new Set(value).size === value.length
}

export function isResourceCategoryIndex(value: unknown): value is ResourceCategoryIndex {
  return record(value) && Object.entries(value).every(([scope, categories]) => {
    if (!resourceCategoryScopes.some((key) => key === scope) || !Array.isArray(categories)) return false
    return categories.every((category: unknown) => record(category)
      && typeof category.id === 'string' && identity.test(category.id)
      && typeof category.title === 'string' && category.title.trim().length > 0
      && (category.group === undefined || (typeof category.group === 'string' && /^g_[a-f0-9]{32}$/.test(category.group)))
      && (category.locked === undefined || category.locked === true)
      && (category.content === undefined || typeof category.content === 'string')
      && (category.cover === null || isCoverName(category.cover))
      && (category.coverPosition === undefined || isCoverPosition(category.coverPosition))
      && (category.coverPreview === undefined || (typeof category.coverPreview === 'string'
        && (/^library\/media\/[a-f0-9]{64}\.avif$/.test(category.coverPreview) || Boolean(publicHttpsUrl(category.coverPreview)))))
      && (category.tagCategories === undefined || isTagCategories(category.tagCategories))
      && Array.isArray(category.items) && category.items.every((id) => typeof id === 'string' && id.trim())
      && (category.coverItemId === undefined || (category.cover === null && category.items.includes(category.coverItemId)))
      && isItemOrder(category.itemOrder, category.items))
  })
}

export function videoCategoryItemId(video: VideoSource): string {
  if (video.media !== undefined) return video.media
  return video.bvid ?? video.url
}

export function categoryVideoItems<T extends VideoSource>(videos: T[]) {
  return new Map(videos.map((video) => [videoCategoryItemId(video), video]))
}
