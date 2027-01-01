/** 读取发布索引，叠加当前队列和已解锁的资源，得到线上后台编辑视图。 */

import { isMusicDLTrackLibrary, type MusicDLTrack, type MusicDLTrackLibrary } from '@/lib/audiovisual'
import type { GalleryData } from '@/lib/gallery-types'
import { isWorkLibraryData, libraryWorks, type LibraryVideo, type MusicData } from '@/lib/library-types'
import { isRadioLibrary, isRadioShow, type RadioLibrary } from '@/lib/radio'
import { isResourceCategoryIndex, videoCategoryItemId, type ResourceCategory } from '@/lib/resource-categories'
import { orderResources } from '@/lib/resource-order'
import { isSpaceLibraryData, type SpaceLibraryData, type Website } from '@/lib/space'
import { libraryAsset } from '@/lib/use-library'
import type { WorkCollection } from '@/lib/work-collections'
import { overlayCategories, overlayTags } from './cloud-categories'
import { applyPhotoChanges, cloudIndexPaths, cloudWorks, digest, overlayDrafts, videoDraftRow, type CloudScope } from './cloud-library'
import { privateResourceQueue, type CloudPrivateContent } from './cloud-private-content'
import type { RelayQueue } from './cloud-relay'

export function notesOf(item: { tags?: string[]; customMarkdown?: string }) {
  return { tags: item.tags ?? [], customMarkdown: item.customMarkdown ?? '' }
}

function mergeRows<T extends { id: string }>(base: T[], additional: T[]) {
  return [...new Map([...base, ...additional].map((row) => [row.id, row])).values()]
}

export function videoCatalog(rows: LibraryVideo[]) {
  const videos = rows.map((row) => ({ ...row, cover: row.cover ?? '', tags: row.tags ?? [] }))
  const snapshot = videos.map((row) => [row.id, videoCategoryItemId(row), row.title, row.cover, ...Object.values(notesOf(row))])
  return digest(JSON.stringify(snapshot)).then((revision) => ({ videos, revision }))
}

export function createCloudCollectionReader(queue: () => RelayQueue, endpoint: string | undefined,
  privateContent: CloudPrivateContent | undefined, autoTags: boolean) {
  let memberships = privateContent?.groups
  async function readIndex(file: string, signal?: AbortSignal) {
    const response = await fetch(libraryAsset(file.split('?')[0]), { cache: 'no-store', signal })
    if (!response.ok) throw new Error('暂时无法读取已发布的资料，请重试。')
    return response.json() as Promise<unknown>
  }

  const covers = new Map<string, string>()
  let opened: { source: RelayQueue; result: ReturnType<typeof privateResourceQueue> } | undefined

  // 同一批草稿只还原一次。较早请求返回时，群组归属应以最新队列为准。
  function drafts() {
    const source = queue()
    if (opened?.source !== source) {
      const result = privateResourceQueue(source, privateContent, endpoint).then((pending) => {
        if (source === queue()) memberships = pending.groups
        return pending
      })
      opened = { source, result }
    }
    return opened.result
  }

  function protectedRows<T>(scope: CloudScope, select: (data: unknown) => T[]): T[] {
    return [...(privateContent?.access.categories ?? [])].flatMap(([key, entry]) =>
      key.startsWith(scope + '/') ? select(entry.data) : [])
  }

  async function workLibrary(scope: WorkCollection, signal?: AbortSignal) {
    const value = await readIndex(cloudIndexPaths[scope], signal)
    if (!isWorkLibraryData(value)) throw new Error('作品索引格式不正确。')
    const additional = protectedRows(scope, (data) => isWorkLibraryData(data) ? libraryWorks(data) : [])
    const library = { works: mergeRows(libraryWorks(value), additional) }
    return { value: library, works: cloudWorks(scope, library, await drafts(), autoTags) }
  }

  async function music(signal?: AbortSignal): Promise<MusicDLTrackLibrary> {
    const value = await readIndex(cloudIndexPaths.music, signal)
    if (!isMusicDLTrackLibrary(value)) throw new Error('音乐索引格式不正确。')
    const additional = protectedRows('music', (data) => isMusicDLTrackLibrary(data) ? data.tracks : [])
    const pending = await drafts()
    const tracks = overlayDrafts('music', orderResources(mergeRows(value.tracks, additional), value.order), pending,
      ({ id, changes }, row) => ({ ...row, ...changes, id } as MusicDLTrack))
    return { ...value, tracks, tagCategories: overlayTags('music', value.tagCategories, pending).categories }
  }

  async function radio(signal?: AbortSignal): Promise<RadioLibrary> {
    const value = await readIndex(cloudIndexPaths.radio, signal)
    if (!isRadioLibrary(value)) throw new Error('节目索引格式不正确。')
    const additional = protectedRows('radio', (data) => isRadioLibrary(data) ? data.shows : [])
    const pending = await drafts()
    const shows = overlayDrafts('radio', mergeRows(value.shows, additional), pending,
      ({ id, changes }, row) => {
        if (row) return { ...row, ...changes }
        if (isRadioShow(changes.item) && changes.item.id === id) return changes.item
      })
    return { ...value, shows, tagCategories: overlayTags('radio', value.tagCategories, pending).categories }
  }

  async function video(signal?: AbortSignal) {
    const value = await readIndex(cloudIndexPaths.video, signal) as MusicData
    if (!Array.isArray(value?.tracks)) throw new Error('视频索引格式不正确。')
    const additional = protectedRows('video', (data) => (data as MusicData).tracks ?? [])
    return videoCatalog(overlayDrafts('video', mergeRows(value.tracks, additional), await drafts(),
      ({ id, changes }, row) => row ? { ...row, ...changes } : videoDraftRow(id, changes)))
  }

  async function space(signal?: AbortSignal): Promise<SpaceLibraryData> {
    const value = await readIndex(cloudIndexPaths.space, signal)
    if (!isSpaceLibraryData(value)) throw new Error('网站索引格式不正确。')
    const additional = protectedRows('space', (data) => isSpaceLibraryData(data) ? [data] : [])
    const websites = overlayDrafts('space', mergeRows(value.websites, additional.flatMap(({ websites }) => websites)), await drafts(),
      ({ id, changes }, row) => ({ ...row, ...changes, id } as Website))
    return { ...value, websites }
  }

  async function gallery(signal?: AbortSignal): Promise<GalleryData> {
    const value = await readIndex(cloudIndexPaths.photos, signal) as GalleryData
    if (!Array.isArray(value?.albums) || !Array.isArray(value.photos)) throw new Error('相册数据格式不正确。')
    const additional = privateContent?.access.albums ?? []
    const pending = await drafts()
    const photos = overlayDrafts('photos', mergeRows(value.photos, additional.flatMap(({ photos }) => photos)), pending,
      ({ changes }, row) => row && applyPhotoChanges(row, changes))
    for (const photo of photos) {
      if (photo.thumb.startsWith('photos/images/_cloud_private/') && pending.media[photo.thumb]) {
        photo.thumb = photo.src = pending.media[photo.thumb]
      }
    }
    return { ...value, photos, albums: mergeRows(value.albums, additional.flatMap(({ albums }) => albums)),
      tagCategories: overlayTags('photos', value.tagCategories, pending).categories }
  }

  async function categories(scope: CloudScope, signal?: AbortSignal) {
    let entries: ResourceCategory[]
    if (scope === 'photos') {
      const value = await readIndex(cloudIndexPaths.photos, signal) as GalleryData
      const albums = mergeRows(value.albums, privateContent?.access.albums.flatMap(({ albums }) => albums) ?? [])
      entries = albums.filter(({ locked }) => !locked).map((album) => ({
        ...album, cover: album.coverName ?? null,
        coverPreview: album.coverPreview || album.coverImage,
      }))
    } else {
      const value = await readIndex('library/resource-categories.json', signal)
      if (!isResourceCategoryIndex(value)) throw new Error('资源类别索引格式不正确。')
      entries = (value[scope] ?? []).flatMap((entry) => {
        const opened = privateContent?.access.categories.get(scope + '/' + entry.id)?.category
        return opened ? [opened] : entry.locked ? [] : [entry]
      })
    }
    const rows = entries.map((row) => ({ ...row, group: privateContent?.categoryGroups.get(scope + '/' + row.id) }))
    return overlayCategories(scope, rows, await drafts(), covers)
  }

  async function catalog(scope: CloudScope, signal?: AbortSignal) {
    const index = await readIndex(cloudIndexPaths[scope], signal) as Pick<GalleryData, 'tagCategories'>
    return overlayTags(scope, index.tagCategories, await drafts())
  }

  async function resources(scope: CloudScope, signal?: AbortSignal): Promise<{ id: string; tags?: string[] }[]> {
    switch (scope) {
      case 'photos': return (await gallery(signal)).photos
      case 'music': return (await music(signal)).tracks
      case 'radio': return (await radio(signal)).shows
      case 'video': return (await video(signal)).videos.map((row) => ({ id: videoCategoryItemId(row), tags: row.tags }))
      case 'space': return (await space(signal)).websites
      default: return (await workLibrary(scope, signal)).works
    }
  }

  async function categoryTags(scope: CloudScope, category: ResourceCategory, signal?: AbortSignal) {
    const members = new Set(category.items)
    const rows = (await resources(scope, signal)).filter((row) => members.has(row.id))
    const tags = new Set(rows.flatMap((row) => row.tags ?? []))
    const groups = category.tagCategories ?? (await catalog(scope, signal)).categories
    const categories = groups.map((group) => ({ name: group.name, tags: group.tags.filter((tag) => tags.has(tag)) }))
      .filter((group) => group.tags.length || category.tagCategories)
    const revision = await digest(JSON.stringify([category.items, rows.map(({ id, tags }) => [id, tags]), categories]))
    return { category, categories, tags: [...tags], revision }
  }

  return { readIndex, drafts, covers, workLibrary, music, radio, video, space, gallery, categories, catalog, categoryTags,
    isPrivateResource: (scope: CloudScope, id: string) => memberships?.has(`${scope}/${id}`) ?? false }
}
