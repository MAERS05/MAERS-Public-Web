/** 把管理表单的操作转换为云端草稿，并用已发布资料和队列还原当前编辑状态。 */

import { bilibiliVideoUrl, type MusicDLTrack } from '@/lib/audiovisual'
import { photoStorageAlbum, type GalleryData } from '@/lib/gallery-types'
import { sealKeyEnvelope } from '@/lib/keyring-crypto'
import { photoDisplayName } from '@/lib/photo-name'
import { protectedAssetUrl } from '@/lib/protected-category'
import { isRadioShow, radioEpisodeEntryId, radioSourceId, sameRadioEpisode, type RadioEpisodeSelection, type RadioSourceEpisodes, type RadioSourceShow } from '@/lib/radio'
import { radioTagSuggestions } from '@/lib/radio-tags'
import { isResourceCategoryIndex, videoCategoryItemId, type ResourceCategory } from '@/lib/resource-categories'
import { websiteUrl, type WebsiteDraft } from '@/lib/space'
import type { TagCategory } from '@/lib/tag-categories'
import { libraryAsset } from '@/lib/use-library'
import { isWorkCollection, type WorkCollection } from '@/lib/work-collections'
import { AdminError } from './api'
import { categoryPayload, checkUnchanged, overlayCategories, overlayOrders } from './cloud-categories'
import { collectionDraft, type CollectionDraft, cloudDocument, cloudIndexPaths, cloudScopes, cloudSpaceSnapshot, cloudWorkNode, cloudWorks,
  digest, type CloudScope, type ResourceDraft } from './cloud-library'
import type { CloudPrivateContent } from './cloud-private-content'
import { createCloudCollectionReader, notesOf, videoCatalog } from './cloud-collection-reader'
import { draftIdentity, emptyQueue, lookupRelay, pushRelay, uploadRelayMediaFile, uploadRelayPhoto, type RelayConnection, type RelayItem, type RelayQueue } from './cloud-relay'
import type { CollectionBackend } from './collection-backend'

const lookupGet = /^\/(?:tmdb\/(?:status|search|details)|catalog\/(?:(?:wmdb|steam|igdb|weread|douban|neodb)\/(?:search|details)|(?:musicdl|spotify)\/search|radio\/(?:search|episodes)|bilibili\/details))$/
const workProviders: Record<string, WorkCollection> = { tmdb: 'videos', wmdb: 'videos', igdb: 'games', steam: 'games', douban: 'literature', weread: 'literature' }
const tagScopes: Partial<Record<string, CloudScope>> = { musicdl: 'music', bilibili: 'video' }
const localOnly = () => new AdminError('此操作需要在电脑端连接本机后台后进行。', 403)

function changesFrom(next: Record<string, unknown>, previous: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(next).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(previous[key])))
}

function required<T>(value: T | undefined) {
  if (value === undefined) throw new AdminError('这项资料已更新，请重新读取。', 404)
  return value
}

function checkRevision(incoming: unknown, current: string) {
  if (incoming !== current) throw new AdminError('资料已在别处修改，请重新读取后保存。', 409, 'snapshot_conflict')
}

export function cloudCollectionBackend(connection: RelayConnection | null, getQueue: () => RelayQueue,
  onSaved: (item?: RelayItem, image?: [string, string]) => void, privateContent?: CloudPrivateContent, autoTags = true): CollectionBackend {
  const attempts = new Map<string, { identity: ReturnType<typeof draftIdentity>; data: Promise<Record<string, unknown>> }>()
  const uploads = new WeakMap<File, { category: string; attempt: ReturnType<typeof draftIdentity>; result?: Awaited<ReturnType<typeof uploadRelayPhoto>> }>()
  const queue = () => connection ? getQueue() : emptyQueue
  const asset = (source: string) => protectedAssetUrl(source) ?? queue().media[source]
    ?? (/^(?:gallery|library)\//.test(source) ? libraryAsset(source) : source)
  const connected = () => {
    if (!connection) throw new AdminError('请在「云端同步」连接同步 Worker 后重试。', 401)
    return connection
  }

  const reader = createCloudCollectionReader(queue, connection?.endpoint, privateContent, autoTags)
  const { readIndex, drafts, covers, workLibrary, music, radio, video, space, gallery, categories, catalog, categoryTags } = reader

  async function save(draft: ResourceDraft | CollectionDraft, group?: string) {
    if ('changes' in draft) {
      if (!Object.keys(draft.changes).length) return
      const key = String(draft.previous?.source ?? draft.id)
      if (!draft.create) group ??= (await drafts()).groups.get(draft.scope + '/' + key)?.values().next().value
    }
    const config = connected()
    // 提交出错时保留同一个草稿编号，重试只会写入原队列位置。
    const key = await digest(JSON.stringify([group, draft]))
    let attempt = attempts.get(key)
    if (!attempt) {
      const grant = group ? privateContent?.grants.get(group) : undefined
      if (group && !grant) throw new AdminError('请重新解锁加密资料。', 403)
      const data = grant ? sealKeyEnvelope(draft, grant.raw).then((enc) => ({ group, enc })) : Promise.resolve(draft)
      attempt = { identity: draftIdentity(), data }
      attempts.set(key, attempt)
    }
    const data = await attempt.data.catch((error: unknown) => { attempts.delete(key); throw error })
    const item = await pushRelay(config, data, attempt.identity, Boolean(group))
    attempts.delete(key)
    onSaved(item)
  }

  async function deleteResource(scope: CloudScope, id: string, name: string, previous: Record<string, unknown>,
    itemId = id, options: { keepMembership?: boolean; uploaded?: boolean } = {}) {
    const group = (await drafts()).groups.get(scope + '/' + itemId)?.values().next().value
    await save({ operation: 'delete-resource', scope, id, payload: { name, itemId, previous, ...options } }, group)
  }

  async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const { pathname, searchParams } = new URL(path, 'https://localhost')
    const value = body as Record<string, unknown> | undefined
    const module = searchParams.get('module') ?? ''
    const scope = (searchParams.get('scope') ?? value?.scope ?? tagScopes[module] ?? module) as CloudScope
    const id = typeof value?.id === 'string' ? value.id : searchParams.get('id') ?? ''

    if (body === undefined ? lookupGet.test(pathname) : ['/space/fetch_meta', '/catalog/ytdlp/lookup'].includes(pathname)) {
      return lookupRelay<T>(connected(), path, value, signal)
    }

    async function read() {
      if (pathname === '/catalog/musicdl/tracks') return music(signal)
      if (pathname === '/catalog/radio/shows') return radio(signal)
      if (pathname === '/catalog/bilibili/videos') return video(signal)
      if (pathname === '/space/bookmarks') return cloudSpaceSnapshot(await space(signal))
      if (pathname === '/catalog/resource-category-covers') {
        const index = await readIndex('library/resource-categories.json', signal)
        if (!isResourceCategoryIndex(index)) throw new Error('资源类别索引格式不正确。')
        const pending = await drafts()
        const photos = await categories('photos', signal)
        const library = Object.entries(index).flatMap(([scope, rows]) =>
          overlayCategories(scope as CloudScope, rows.filter((row) => !row.locked), pending, covers))
        const names = [...photos, ...library].flatMap((row) => row.cover && !row.group ? [row.cover] : [])
        for (const item of queue().items) {
          const name = collectionDraft(item)?.payload.coverName
          if (typeof name === 'string') names.push(name)
        }
        return { covers: [...new Set(names)] }
      }
      if (pathname === '/catalog/resource-order') return { orders: overlayOrders(await drafts()) }
      if (pathname === '/catalog/resource-categories' && Object.hasOwn(cloudScopes, scope)) return { categories: await categories(scope, signal) }
      if (pathname === '/catalog/resource-category-tags' && Object.hasOwn(cloudScopes, scope)) {
        return categoryTags(scope, required((await categories(scope, signal)).find((item) => item.id === id)), signal)
      }
      if (pathname === '/cms/tag_catalog' && Object.hasOwn(cloudIndexPaths, scope)) return catalog(scope, signal)
      if (isWorkCollection(module)) {
        if (pathname === '/cms/fetch') return { root: (await workLibrary(module, signal)).works.map(cloudWorkNode) }
        if (pathname === '/cms/document') return cloudDocument(required((await workLibrary(module, signal)).works.find((item) => item.id === id)))
      }
      throw localOnly()
    }

    async function write(data: Record<string, unknown>) {
      connected()
      if (Object.hasOwn(cloudScopes, scope)) {
        if (pathname === '/catalog/resource-order') {
          const pending = await drafts()
          const before = overlayOrders(pending)[scope] ?? []
          checkUnchanged(data.previous, before)
          const hasPendingOrder = pending.items.some((item) => {
            const draft = collectionDraft(item)
            return draft?.scope === scope && draft.operation === 'order'
          })
          // New drafts extend the local saved order when merged. The published baseline
          // is complete only after a pending explicit reorder.
          const version = before.length || hasPendingOrder ? undefined
            : (await readIndex(cloudIndexPaths[scope], signal) as GalleryData).cloudOrderVersion
          const group = (await categories(scope, signal)).find((entry) => entry.group)?.group
          await save({ operation: 'order', scope, id: '', payload: { previous: hasPendingOrder ? before : [], order: data.order, version } }, group)
          return { order: data.order }
        }
        if (pathname === '/cms/tag_catalog') {
          const before = await catalog(scope, signal)
          checkUnchanged(data.previousCategories, before.categories)
          const group = (await categories(scope, signal)).find((entry) => entry.group)?.group
          await save({ operation: 'tags', scope, id: '', payload: data }, group)
          return { categories: data.categories }
        }
        if (pathname.startsWith('/catalog/resource-categor')) {
          const rows = await categories(scope, signal)
          const prior = (await drafts()).items.length
          const current = rows.find((row) => row.id === id)
          if (pathname === '/catalog/resource-categories/order') {
            checkUnchanged(data.previous, rows.map((row) => row.id))
            await save({ operation: 'category-order', scope, id: '', payload: data }, rows.find((row) => row.group)?.group)
          } else if (pathname === '/catalog/resource-categories') {
            const payload = await categoryPayload(scope, id, data, current)
            const group = current?.group ?? (data.data as ResourceCategory | null)?.group
            await save({ operation: 'category', scope, id, payload }, group)
          } else {
            const category = required(current)
            const group = category.group
            if (pathname === '/catalog/resource-category-tags') {
              const before = await categoryTags(scope, category, signal)
              checkRevision(data.revision, before.revision)
              const payload = { categories: data.categories, changes: data.changes,
                members: category.items, previousCategories: before.categories, tags: before.tags }
              await save({ operation: 'category-tags', scope, id, payload }, group)
              return categoryTags(scope, { ...category, tagCategories: data.categories as TagCategory[] }, signal)
            }
            if (pathname === '/catalog/resource-category-items') {
              if (!category.items.includes(String(data.itemId))) await save({ operation: 'attach', scope, id, payload: data }, group)
            } else if (pathname === '/catalog/resource-category-item-order') {
              checkUnchanged(data.previous, category.itemOrder ?? [])
              await save({ operation: 'item-order', scope, id, payload: data }, group)
            } else throw localOnly()
          }
          const pending = await drafts()
          const updated = overlayCategories(scope, rows, { ...pending, items: pending.items.slice(prior) }, covers)
          return { categories: updated, category: updated.find((row) => row.id === id) }
        }
      }
      if (pathname === '/photos/delete' || pathname === '/photos/update_tags') {
        const { photos } = await gallery(signal)
        const photo = required(photos.find((item) => item.id === id))
        const pending = await drafts()
        const actions = pending.items.map(collectionDraft)
        const upload = actions.find((item) => item?.operation === 'upload' && item.payload.photoId === id)
        const renamed = actions.some((item) => item?.operation === 'photo-notes' && item.id === id && typeof item.payload.name === 'string')
        // 原图尚未入库时，只有存储名能够关联本机随后按 EXIF 生成的默认名称。
        const name = upload && !renamed ? String(upload.payload.path).split('/').at(-1) : photo.name
        if (pathname === '/photos/delete') {
          await deleteResource('photos', id, photo.name, { ...notesOf(photo), name }, id, { uploaded: Boolean(upload) })
          return {}
        }
        if (typeof data.name === 'string') {
          checkUnchanged(data.previousName, photo.name)
          if (photos.some((item) => item.id !== id && photoDisplayName(item.name).toLowerCase() === data.name)) {
            throw new AdminError('图库中已有同名照片，请换一个时间。', 409)
          }
        }
        if (upload) {
          const group = pending.groups.get('photos/' + id)?.values().next().value
          const payload = { ...data, path: upload.payload.path, ...(data.name ? { previousName: name } : {}) }
          await save({ operation: 'photo-notes', scope: 'photos', id, payload }, group)
        } else {
          await save({ scope: 'photos', id, create: false, changes: data, previous: { ...notesOf(photo), name } })
        }
        return {}
      }
      if (pathname === '/cms/node' && searchParams.get('action') === 'delete' && isWorkCollection(module)) {
        const { works } = await workLibrary(module, signal)
        const work = required(works.find((item) => item.id === id))
        const { title, tags, revision } = await cloudDocument(work)
        const coverVersion = work.draftCover === undefined ? work.cloudEdit?.coverVersion : await digest(work.draftCover)
        await deleteResource(module, id, title, { title, tags, revision: revision || undefined, coverVersion })
        return {}
      }
      if (pathname === '/catalog/bilibili/videos/delete') {
        const catalog = await video(signal)
        checkRevision(data.revision, catalog.revision)
        const row = required(catalog.videos.find((item) => item.id === id))
        const itemId = videoCategoryItemId(row)
        const remaining = catalog.videos.filter((item) => item.id !== id)
        await deleteResource('video', id, row.title, { ...notesOf(row), title: row.title },
          itemId, { keepMembership: remaining.some((item) => videoCategoryItemId(item) === itemId) })
        return videoCatalog(remaining)
      }
      if (pathname === '/catalog/musicdl/tracks' && data.remove === true) {
        const library = await music(signal)
        const row = required(library.tracks.find((item) => item.id === id))
        await deleteResource('music', id, row.title, { ...notesOf(row), title: row.title, artist: row.artist, album: row.album })
        return { ...library, tracks: library.tracks.filter((item) => item.id !== id) }
      }
      if (pathname === '/catalog/radio/shows/update' && data.remove === true) {
        const row = required((await radio(signal)).shows.find((item) => item.id === id))
        await deleteResource('radio', id, row.title, { ...notesOf(row), title: row.title, url: row.url })
        return { id }
      }

      const create = data.create === true
      if (pathname === '/cms/document' && isWorkCollection(module)) {
        const { value: library, works } = await workLibrary(module, signal)
        const work = works.find((row) => row.id === id)
        const changes = data.data as Record<string, unknown>
        if (create && work) return cloudDocument(work)
        let previous: ResourceDraft['previous'] = null
        if (!create) {
          const existing = required(work)
          const base = await cloudDocument(existing)
          const incoming = data.previous as Record<string, unknown>
          if (['title', 'tags', 'coverImage', 'revision'].some((field) =>
            JSON.stringify(incoming[field]) !== JSON.stringify(base[field as keyof typeof base]))) {
            throw new AdminError('资料已在别处修改，请重新读取后保存。', 409, 'document_conflict')
          }
          const coverVersion = existing.draftCover === undefined ? existing.cloudEdit?.coverVersion : await digest(existing.draftCover)
          if (('content' in changes && !base.revision) || ('coverImage' in changes && !coverVersion)) {
            throw new Error('已发布的索引缺少编辑基线，请更新站点后重试。')
          }
          previous = { title: base.title, tags: base.tags, revision: base.revision, coverVersion }
        }
        if (typeof changes.content === 'string' && new TextEncoder().encode(changes.content).length > 2 * 1024 * 1024) {
          throw new Error('Markdown 正文最多 2 MiB。')
        }
        await save({ scope: module, id, create, changes, previous })
        const next = cloudWorks(module, library, await drafts(), autoTags).find((row) => row.id === id)
        return cloudDocument(required(next))
      }

      const source = /^(?:\/catalog)?\/(tmdb|wmdb|igdb|steam|douban|weread|neodb)\/save$/.exec(pathname)?.[1]
      if (create && source) {
        const target = source === 'neodb' ? data.module : workProviders[source]
        if (typeof target !== 'string' || !isWorkCollection(target)) throw new Error('资料来源与作品类型不匹配。')
        const changes = { title: data.title, [source === 'tmdb' ? 'tmdb' : 'catalogSource']: data.item }
        await save({ scope: target, id, create: true, changes, previous: null })
        return { id }
      }

      if (pathname === '/space/bookmarks') {
        const library = await space(signal)
        checkRevision(data.revision, (await cloudSpaceSnapshot(library)).revision)
        const isNew = data.action === 'create'
        const { id: _id, ...base } = isNew ? { id: '' } : required(library.websites.find((row) => row.id === id))
        if (data.action === 'delete' && 'name' in base) {
          await deleteResource('space', id, base.name, base)
          return cloudSpaceSnapshot({ ...library, websites: library.websites.filter((row) => row.id !== id) })
        }
        const fields = data.data as WebsiteDraft
        const input = fields.url.trim()
        const url = websiteUrl(input.includes('://') ? input : `https://${input}`)
        if (!url || (fields.icon.trim() && !websiteUrl(fields.icon.trim()))) throw new Error('请填写有效的网址和图标链接。')
        const next = { ...fields, url: input.includes('://') ? input : url.href, name: fields.name.trim() || url.hostname,
          content: fields.content.trim(), icon: fields.icon.trim() }
        await save({ scope: 'space', id, create: isNew, changes: changesFrom(next, base), previous: isNew ? null : base })
        const websites = isNew ? [{ ...next, id }, ...library.websites]
          : library.websites.map((row) => row.id === id ? { ...next, id } : row)
        return cloudSpaceSnapshot({ ...library, websites })
      }

      if (pathname === '/catalog/musicdl/tracks' && data.item) {
        const { id: trackId, ...changes } = data.item as MusicDLTrack
        const library = await music(signal)
        if (library.tracks.some((row) => row.id === trackId)) return library
        const tags = changes.tags ?? []
        if (autoTags && tags.length < 100) {
          const deadline = AbortSignal.timeout(42_000)
          const item = { id: trackId, title: changes.title, artist: changes.artist, album: changes.album, cover: '', duration: changes.duration }
          const suggestions = await lookupRelay<{ tags: string[] }>(connected(), '/catalog/musicdl/auto-tags', { item },
            signal ? AbortSignal.any([signal, deadline]) : deadline).catch(() => null)
          if (Array.isArray(suggestions?.tags)) {
            const merged = [...new Set([...tags, ...suggestions.tags.filter((tag) => typeof tag === 'string' && tag.length > 0
              && tag.length <= 64 && tag === tag.trim())])].slice(0, 100)
            if (merged.length) changes.tags = merged
          }
        }
        await save({ scope: 'music', id: trackId, create: true, changes, previous: null })
        return { ...library, tracks: [{ id: trackId, ...changes }, ...library.tracks] }
      }
      if (pathname === '/catalog/radio/shows' && data.item) {
        const target = data.categoryId ? required((await categories('radio', signal)).find((row) => row.id === data.categoryId)) : undefined
        const { sourceGenres, sourceTags, ...item } = data.item as RadioSourceShow
        let selection = data.episodeSelection as RadioEpisodeSelection | undefined
        let episode = item.episodes[0]
        if (item.kind === 'audiobook' && !selection) {
          // 有声书保留直接收录操作，先确定首集，再把它随草稿固定下来。
          const params = new URLSearchParams({ kind: item.kind, source: item.source, url: item.url, page: '1' })
          const firstPage = await lookupRelay<RadioSourceEpisodes>(connected(), `/catalog/radio/episodes?${params}`, undefined, signal)
          episode = firstPage.episodes[0]
          if (episode) selection = { id: episode.id, page: 1, catalog: firstPage.catalog }
        }
        if (!episode || !selection || selection.id !== episode.id) throw new AdminError('没有找到可收录的单集', 404)
        const sourceId = radioSourceId(item.id)
        const existing = (await radio(signal)).shows.find((row) => radioSourceId(row.id) === sourceId
          && (item.kind === 'audiobook' || sameRadioEpisode(episode, row.episodes[0])))
        if (existing && (!target || target.items.includes(existing.id))) {
          throw new AdminError(item.kind === 'audiobook' ? '这个节目已经收录' : '这一集已经收录', 409)
        }
        const show = existing ?? { ...item, id: radioEpisodeEntryId(item.id, episode.id), episodes: [episode],
          tags: autoTags ? radioTagSuggestions({ kind: item.kind, sourceGenres, sourceTags }) : [] }
        if (!isRadioShow(show)) throw new AdminError('节目单集格式不正确', 400)
        if (!existing) await save({ scope: 'radio', id: show.id, create: true,
          changes: { kind: show.kind, source: show.source, item: show, episodeSelection: selection }, previous: null })
        if (target) await save({ operation: 'attach', scope: 'radio', id: target.id, payload: { itemId: show.id } }, target.group)
        return show
      }
      if (pathname === '/catalog/bilibili/save' || pathname === '/catalog/ytdlp/save') {
        const bvid = typeof data.bvid === 'string' ? data.bvid : null
        const url = bvid ? bilibiliVideoUrl(bvid) : data.url
        if (typeof url !== 'string' || typeof data.title !== 'string') throw new Error('请先完成视频查询。')
        const sourceTags = bvid || !autoTags ? [] : [url.startsWith('https://www.youtube.com/watch?v=') ? 'YouTube' : '抖音']
        const author = autoTags && typeof data.author === 'string' ? data.author.trim().slice(0, 64) : ''
        const changes = { url, title: data.title.trim(), cover: data.cover ?? '',
          duration: data.duration ?? null, tags: author ? [...sourceTags, author] : sourceTags, customMarkdown: data.description ?? '' }
        await save({ scope: 'video', id: url, create: true, changes, previous: null })
        return { saved: true }
      }

      if (pathname === '/catalog/musicdl/track-tags') {
        const library = await music(signal)
        const row = required(library.tracks.find((item) => item.id === id))
        const previous = { ...notesOf(row), tags: data.previousTags, ...(data.previousMarkdown !== undefined ? { customMarkdown: data.previousMarkdown } : {}) }
        const changes = changesFrom({ tags: data.tags, customMarkdown: data.customMarkdown ?? previous.customMarkdown }, previous)
        await save({ scope: 'music', id, create: false, changes, previous })
        return { ...library, tracks: library.tracks.map((item) => item.id === id ? { ...item, ...changes } : item) }
      }
      if (pathname === '/catalog/radio/shows/update') {
        const row = required((await radio(signal)).shows.find((item) => item.id === id))
        const previous = { ...notesOf(row), title: row.title }
        const next = { title: row.title, tags: data.tags ?? previous.tags, customMarkdown: data.customMarkdown ?? previous.customMarkdown }
        if (data.title !== undefined) {
          if (row.source !== 'local') throw new AdminError('频道由来源提供', 400)
          const title = typeof data.title === 'string' ? data.title.trim() : ''
          if (!title || title.length > 300) throw new AdminError('请填写不超过 300 字的频道', 400)
          if (data.previousTitle !== undefined && title !== row.title) checkUnchanged(data.previousTitle, row.title)
          next.title = title
        }
        const changes = changesFrom(next, previous)
        await save({ scope: 'radio', id, create: false, changes, previous })
        return { ...row, ...changes }
      }
      if (pathname === '/catalog/bilibili/videos') {
        const catalog = await video(signal)
        checkRevision(data.revision, catalog.revision)
        const row = required(catalog.videos.find((item) => item.id === id))
        const previous = { ...notesOf(row), source: videoCategoryItemId(row) }
        const changes = changesFrom({ tags: data.tags, customMarkdown: data.customMarkdown ?? previous.customMarkdown }, previous)
        await save({ scope: 'video', id, create: false, changes, previous })
        return videoCatalog(catalog.videos.map((item) => item.id === id ? { ...item, ...changes } : item))
      }
      throw localOnly()
    }

    return await (value === undefined ? read() : write(value)) as T
  }

  return {
    online: true, request, asset, image: asset,
    passwordGroups: new Map([...(privateContent?.access.passwordGroups ?? [])].filter(([id]) => /^g_[a-f0-9]{32}$/.test(id))),
    isPrivateResource: reader.isPrivateResource,
    cover: (name) => {
      if (!name) return
      const source = covers.get(name) ?? name
      return asset(source.includes('/') ? source : 'library/media/' + source)
    },
    readIndex: async (path, signal) => {
      const file = path.split('?')[0]
      if (file === cloudIndexPaths.photos) return gallery(signal)
      const module = /^library\/([a-z]+)\.json$/.exec(file)?.[1]
      if (module && isWorkCollection(module)) {
        const { works } = await workLibrary(module, signal)
        return module === 'videos' ? { films: works } : { works }
      }
      return readIndex(path, signal)
    },
    async uploadLocalMedia(file, metadata, cover) {
      const config = connected()
      const kind = metadata.kind
      if (kind !== 'audio' && kind !== 'video' && kind !== 'radio') throw new Error('上传资料类型不正确')
      const identity = typeof metadata.id === 'string' ? metadata.id : ''
      if (!/^[0-9a-f]{32}$/.test(identity)) throw new Error('媒体上传编号无效')
      const extension = String(metadata.extension ?? '').toLowerCase()
      const medium = kind === 'video' ? 'video' : 'audio'
      const formats = kind === 'video'
        ? new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv'])
        : new Set(['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'webm'])
      if (!formats.has(extension)) throw new Error('请选择支持的音频或视频文件')
      if (!file.size) throw new Error('请选择支持的音频或视频文件')
      if (file.size > 25 * 1024 * 1024) throw new Error('媒体草稿超过 KV 单文件 25 MiB 上限，无法上传，请压缩文件或在电脑本地后台上传。')
      const coverFile = cover && cover.size ? cover : undefined
      if (coverFile && coverFile.size > 10 * 1024 * 1024) throw new Error('封面图片不能超过 10 MB')
      const title = String(metadata.title ?? '').trim()
      const maxTitle = medium === 'audio' ? 300 : 500
      if (!title || title.length > maxTitle) throw new Error('请填写有效的标题')
      const channel = kind === 'radio' ? String(metadata.channel ?? '').trim() : ''
      if (channel.length > 300) throw new Error('频道不能超过 300 字')
      const mediaPath = `${medium}s/${identity}.${extension}`
      const coverPath = coverFile ? `library/${medium}s/${identity}.webp` : ''
      await uploadRelayMediaFile(config, file, mediaPath)
      if (coverFile) {
        await uploadRelayMediaFile(config, coverFile, coverPath)
        onSaved(undefined, [coverPath, URL.createObjectURL(coverFile)])
      }
      if (kind === 'audio') {
        const artist = String(metadata.artist ?? '').trim()
        const album = String(metadata.album ?? '').trim()
        if (artist.length > 500 || album.length > 300) throw new Error('资料超过允许的长度')
        const id = `local:${identity}`
        await save({ scope: 'music', id, create: true, changes: { title, artist, album, cover: coverPath, media: mediaPath }, previous: null })
        return { id }
      }
      if (kind === 'video') {
        const description = String(metadata.description ?? '').trim()
        if (description.length > 20000) throw new Error('简介超过允许的长度')
        await save({ scope: 'video', id: mediaPath, create: true,
          changes: { title, media: mediaPath, cover: coverPath, tags: [], customMarkdown: description }, previous: null })
        return { id: mediaPath }
      }
      const author = String(metadata.author ?? '').trim()
      if (author.length > 500) throw new Error('资料超过允许的长度')
      const categoryId = typeof metadata.categoryId === 'string' ? metadata.categoryId : ''
      const target = categoryId ? required((await categories('radio')).find((row) => row.id === categoryId)) : undefined
      const showId = `podcast:local:${identity}`
      const show = {
        id: showId, kind: 'podcast', source: 'local', title: channel || title, author, cover: coverPath, url: '', customMarkdown: '',
        episodes: [{ id: identity, title, url: '', audioUrl: `library/audios/${identity}.${extension}`, duration: null, playable: true }],
        tags: [],
      }
      await save({ scope: 'radio', id: showId, create: true,
        changes: { kind: 'podcast', source: 'local', item: show, ...(target ? { categoryId: target.id } : {}) }, previous: null })
      if (target) await save({ operation: 'attach', scope: 'radio', id: target.id, payload: { itemId: showId } }, target.group)
      return { id: showId }
    },
    async uploadPhoto(file, category, placement) {
      const config = connected()
      const galleryUpload = category === photoStorageAlbum
      const id = placement?.categoryId ?? ''
      const target = id ? required((await categories('photos')).find((entry) => entry.id === id)) : undefined
      const group = target?.group
      const grant = group ? privateContent?.grants.get(group) : undefined
      if (group && !grant) throw new AdminError('请重新解锁加密相册。', 403)
      const access = group && grant ? { group, token: await digest('maers-private-access-v1|' + grant.raw) } : undefined
      const destination = [category, id, group].join('/')
      let upload = uploads.get(file)
      if (upload?.category !== destination) {
        upload = { category: destination, attempt: draftIdentity() }
        uploads.set(file, upload)
      }
      const uploaded = upload.result ??= await uploadRelayPhoto(config, file, category, access)
      const photoId = upload.attempt.requestId
      if (galleryUpload) {
        const payload = { path: uploaded.relPath, name: file.name, photoId }
        await save({ operation: 'upload', scope: 'photos', id, payload }, group)
      }
      onSaved(undefined, [uploaded.relPath, uploaded.path])
      uploads.delete(file)
      return { id: galleryUpload ? photoId : uploaded.relPath, path: uploaded.relPath, name: file.name,
        thumb: uploaded.path, preview: uploaded.path }
    },
  }
}
