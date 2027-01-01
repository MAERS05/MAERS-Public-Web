/** 解释草稿中的模块、操作和基线，构造后台用的资源列表和详情。 */

import { bilibiliVideoId, type VideoSource } from '@/lib/audiovisual'
import type { CatalogSource, CoverAsset } from '@/lib/catalog-source'
import { libraryWorks, type LibraryVideo, type Work, type WorkLibraryData } from '@/lib/library-types'
import { filmSourceTagNames } from '@/lib/film-tags'
import { gamePlatformTagNames, gameSourceTagNames } from '@/lib/game-tags'
import { galleryPhotoDate, type GalleryPhoto } from '@/lib/gallery-types'
import { photoNameParts } from '@/lib/photo-name'
import { videoCategoryItemId } from '@/lib/resource-categories'
import { transformCustomTags, type TagChange } from '@/lib/tag-categories'
import type { SpaceIndex, SpaceSnapshot } from '@/lib/space'
import type { WorkCollection } from '@/lib/work-collections'
import { cloudModule, isPrivateResourceDraft, type RelayItem, type RelayQueue } from './cloud-relay'
import { tmdbImage, type CustomDocument, type TmdbItem, type WorkNode } from './types'

export const cloudScopes = {
  photos: '相册', videos: '影视', games: '游戏', literature: '书单', music: '音乐', video: '视频', radio: '电台', space: '网站',
} as const
export type CloudScope = keyof typeof cloudScopes
export type ResourceDraft = { scope: CloudScope; id: string; create: boolean; changes: Record<string, unknown>; previous: Record<string, unknown> | null }

export const cloudIndexPaths: Record<CloudScope, string> = {
  photos: 'gallery/index.json', videos: 'library/videos.json', games: 'library/games.json', literature: 'library/literature.json',
  music: 'library/musicdl-tracks.json', video: 'library/music.json', radio: 'library/radio.json', space: 'library/space.json',
}

export const operationLabels = {
  category: '编辑类别', attach: '添加资源', 'category-order': '类别排序', 'item-order': '内部排序', order: '全部排序',
  'delete-resource': '删除资源', tags: '标签管理', 'category-tags': '类别标签', upload: '上传照片', 'photo-notes': '编辑照片',
  favorite: '编辑收藏',
} as const

export type CollectionDraft = {
  operation: keyof typeof operationLabels
  scope: CloudScope
  id: string
  payload: Record<string, unknown>
}

export function collectionDraft(item: RelayItem): CollectionDraft | null {
  const value = item.data.data
  return item.data.module === cloudModule && item.data.action === 'save' && typeof value.scope === 'string'
    && Object.hasOwn(cloudScopes, value.scope) && typeof value.id === 'string'
    && typeof value.operation === 'string' && Object.hasOwn(operationLabels, value.operation)
    && value.payload !== null && typeof value.payload === 'object' && !Array.isArray(value.payload)
    ? value as CollectionDraft : null
}

export function resourceDraft(item: RelayItem): ResourceDraft | null {
  const value = item.data.data
  return item.data.module === cloudModule && item.data.action === 'save' && typeof value.scope === 'string'
    && Object.hasOwn(cloudScopes, value.scope) && typeof value.id === 'string' && typeof value.create === 'boolean'
    && value.changes !== null && typeof value.changes === 'object' && !Array.isArray(value.changes)
    ? value as ResourceDraft : null
}

function uploadedPhoto(payload: Record<string, unknown>, timestamp: number): GalleryPhoto {
  const path = String(payload.path)
  const name = photoNameParts(String(payload.name)).stem + photoNameParts(path).extension
  return { id: String(payload.photoId), name, thumb: path, src: path, original: path,
    width: 0, height: 0, thumbWidth: 0, date: galleryPhotoDate(name, timestamp / 1000), tags: [] }
}

export function applyPhotoChanges<T extends { tags?: string[]; customMarkdown?: string }>(row: T, changes: Record<string, unknown>) {
  return {
    ...row,
    ...(typeof changes.name === 'string' ? { name: changes.name, date: galleryPhotoDate(changes.name, null) } : {}),
    ...(Array.isArray(changes.tags) ? { tags: changes.tags } : {}),
    ...(typeof changes.customMarkdown === 'string' ? { customMarkdown: changes.customMarkdown } : {}),
  }
}

export function overlayDrafts<T extends { id: string; tags?: string[]; customMarkdown?: string }>(scope: CloudScope, rows: T[], queue: RelayQueue,
  apply: (draft: ResourceDraft, row: T | undefined) => T | undefined) {
  const records = new Map(rows.map((row) => [row.id, row]))
  const created = new Set<string>()
  for (const item of queue.items) {
    const action = collectionDraft(item)
    if (action?.scope === scope) {
      const { operation, payload } = action
      if (operation === 'delete-resource') {
        records.delete(action.id)
        created.delete(action.id)
      } else if (operation === 'tags' || operation === 'category-tags') {
        const changes = payload.changes as TagChange[]
        const members = Array.isArray(payload.members) ? new Set(payload.members) : null
        if (changes.length) for (const [id, row] of records) {
          if (members && !members.has(scope === 'video' ? videoCategoryItemId(row as unknown as LibraryVideo) : id)) continue
          records.set(id, { ...row, tags: transformCustomTags(row.tags ?? [], changes) })
        }
      } else if (scope === 'photos' && operation === 'upload') {
        const photo = uploadedPhoto(payload, item.data.timestamp)
        if (!records.has(photo.id)) created.add(photo.id)
        records.set(photo.id, photo as unknown as T)
      } else if (scope === 'photos' && operation === 'photo-notes') {
        const row = records.get(action.id)
        if (row) records.set(action.id, applyPhotoChanges(row, payload))
      }
      continue
    }
    const draft = resourceDraft(item)
    if (draft?.scope !== scope) continue
    const current = records.get(draft.id)
    if (!current && !draft.create) continue
    const next = apply(draft, current)
    if (next) {
      if (!current) created.add(draft.id)
      records.set(draft.id, next)
    }
  }
  return [
    ...Array.from(created, (id) => records.get(id)!).reverse(),
    ...Array.from(records.values()).filter(({ id }) => !created.has(id)),
  ]
}

export async function digest(value: string | ArrayBuffer) {
  const input = typeof value === 'string' ? new TextEncoder().encode(value) : value
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', input)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

const emptyCoverVersion = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const posterFromUrl = (src: string): CoverAsset => ({ src, thumb: src, width: null, height: null })
type OnlineWork = Work & { coverImage: string; tmdb?: TmdbItem; draftContent?: string; draftCover?: string }

function sourceFilm(work: Work): TmdbItem | undefined {
  const ref = work.tmdbUrl?.match(/^https:\/\/www\.themoviedb\.org\/(movie|tv)\/(\d+)$/)
  if (!ref || !work.source) return
  const cover = work.cloudEdit?.coverVersion === emptyCoverVersion
    ? work.poster?.thumb.match(/^https:\/\/image\.tmdb\.org\/t\/p\/([^/]+)(\/[^/?#]+)$/) : null
  return {
    ...work.source, id: Number(ref[2]), mediaType: ref[1] === 'tv' ? 'tv' : 'movie', url: work.tmdbUrl!,
    cover: cover ? { kind: 'poster', previewSize: cover[1], size: cover[1], filePath: cover[2],
      width: work.poster?.width ?? 0, height: work.poster?.height ?? 0 } : null,
  }
}

export function sourceTags(scope: WorkCollection, catalogSource?: CatalogSource, tmdb?: TmdbItem) {
  if (scope === 'videos') return filmSourceTagNames({ tmdb, catalogSource }).filter((name) => name.length <= 64)
  const authors = (catalogSource?.authors ?? []).map((name) => name.trim()).filter((name) => name && name.length <= 64)
  const genres = catalogSource?.genres ?? []
  const platforms = scope === 'games' && catalogSource && 'platforms' in catalogSource ? gamePlatformTagNames(catalogSource.platforms) : []
  const selected = scope === 'games' ? gameSourceTagNames(genres) : genres
  return [...new Set([...authors, ...selected, ...platforms])]
}

export function cloudWorks(scope: WorkCollection, library: WorkLibraryData, queue: RelayQueue, autoTags = true): OnlineWork[] {
  const rows = libraryWorks(library).map<OnlineWork>((work) => {
    const platforms = scope === 'games'
      ? work.platforms ?? (work.catalogSource && 'platforms' in work.catalogSource ? work.catalogSource.platforms : undefined) : undefined
    return {
      ...work, ...(platforms !== undefined ? { platforms } : {}), tmdb: sourceFilm(work),
      coverImage: work.cloudEdit?.coverVersion && work.cloudEdit.coverVersion !== emptyCoverVersion
        ? work.poster?.src || '已保存的自定义封面' : '',
    }
  })
  return overlayDrafts(scope, rows, queue, ({ id, changes }, existing) => {
    const item = changes.catalogSource as CatalogSource | undefined
    const tmdb = changes.tmdb as TmdbItem | undefined
    const row: OnlineWork = { id, title: '', tags: [], poster: null, customMarkdown: '', coverImage: '', ...existing }
    if (!existing && (item || tmdb)) {
      row.draftContent = (item?.overview ?? tmdb?.overview ?? '').trim()
      row.draftCover = ''
      if (autoTags) row.tags = sourceTags(scope, item, tmdb)
      row.catalogSource = item
      if (scope === 'games' && item && 'platforms' in item) row.platforms = item.platforms
      row.tmdb = tmdb
      row.poster = item?.cover ?? (tmdb?.cover ? posterFromUrl(tmdbImage(tmdb.cover)) : null)
    }
    if (typeof changes.title === 'string') row.title = changes.title
    if (Array.isArray(changes.tags)) row.tags = changes.tags
    if (typeof changes.content === 'string') row.draftContent = changes.content
    if (typeof changes.coverImage === 'string') {
      row.draftCover = row.coverImage = changes.coverImage
      const preview = queue.media[row.coverImage] || (/^https?:\/\//i.test(row.coverImage) ? row.coverImage : '')
      row.poster = preview ? posterFromUrl(preview) : row.catalogSource?.cover ??
        (row.tmdb?.cover ? posterFromUrl(tmdbImage(row.tmdb.cover)) : null)
    }
    return row
  })
}

export function cloudWorkNode({ id, title, tags, coverImage, tmdb, catalogSource, platforms }: OnlineWork): WorkNode {
  return { id, title, tags, coverImage, tmdb, catalogSource, ...(platforms !== undefined ? { platforms } : {}), type: 'note' }
}

export async function cloudDocument(work: OnlineWork): Promise<CustomDocument> {
  let revision = work.cloudEdit?.revision
  let content = work.cloudEdit?.inlineContent ?? work.customMarkdown
  if (work.draftContent !== undefined) {
    content = work.draftContent
    revision = await digest(content)
  }
  return { id: work.id, title: work.title, tags: work.tags, coverImage: work.coverImage, content, revision: revision ?? '' }
}

export function videoDraftRow(id: string, changes: Record<string, unknown>): LibraryVideo | undefined {
  if (typeof changes.title !== 'string') return
  if (typeof changes.media === 'string') {
    return { id, media: changes.media, title: changes.title, cover: typeof changes.cover === 'string' ? changes.cover : '',
      tags: Array.isArray(changes.tags) ? changes.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      customMarkdown: typeof changes.customMarkdown === 'string' ? changes.customMarkdown : '' }
  }
  if (typeof changes.url !== 'string') return
  const bvid = bilibiliVideoId(changes.url)
  const source: VideoSource = bvid ? { bvid } : { url: changes.url }
  return { ...source, id, title: changes.title,
    cover: typeof changes.cover === 'string' ? changes.cover : '', tags: [],
    customMarkdown: typeof changes.customMarkdown === 'string' ? changes.customMarkdown : '' }
}

export async function cloudSpaceSnapshot({ websites }: SpaceIndex): Promise<SpaceSnapshot> {
  const root = websites.map((website) => ({ ...website, type: 'link' }))
  return { root, revision: await digest(JSON.stringify(root)) }
}

export function draftLabel(item: RelayItem) {
  if (isPrivateResourceDraft(item)) return '加密资料草稿'
  const action = collectionDraft(item)
  if (action) {
    const { name, data, previous } = action.payload
    const category = (data ?? previous) as { title?: string } | null
    const label = action.operation !== 'category' ? operationLabels[action.operation]
      : !data ? '删除类别' : !previous ? '新建类别' : '编辑类别'
    return [label, name || category?.title || (previous as { title?: string })?.title].filter(Boolean).join(' · ')
  }
  const draft = resourceDraft(item)
  const source = draft?.changes ?? item.data.data
  const radio = source.item && typeof source.item === 'object' ? source.item as { title?: string; url?: string } : null
  const title = source.title || source.name || radio?.title || radio?.url || draft?.previous?.title || draft?.previous?.name
    || source.id || draft?.id || '云端草稿'
  return typeof title === 'string' ? title : '云端草稿'
}
