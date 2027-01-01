/** 把照片真源转换为观看端图库，供 Vite 本机预览和静态发布共用。 */

import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin } from 'vite'
import { comparePhotoDates, galleryPhotoDate, photoStorageAlbum, type GalleryAlbum, type GalleryData, type GalleryPhoto } from '../src/lib/gallery-types.ts'
import { categoryCoverRenditions, isResourceCategoryIndex } from '../src/lib/resource-categories.ts'
import { orderResources } from '../src/lib/resource-order.ts'
import { groupTags, isTagCategories, type TagCategory } from '../src/lib/tag-categories.ts'
import { orderVersion, readResourceOrders, resourceOrderFile } from './resource-order.ts'
import { readResourceFavorites, resourceFavoritesFile } from './resource-favorites.ts'
import { resourceFavoritesChangedEvent } from '../src/lib/resource-favorites.ts'
import { adminCategoryPreview, categoryMetadataFiles, categoryMetadataVersion, createProtectedExport, referencedMedia, viewerProtectionIndex } from './protected-categories.ts'
import { privateGalleryPhotoSource, viewerProtectionFile, type ViewerProtectionIndex } from '../src/lib/category-protection-format.ts'
import { imageDimension, imageMimeTypes, localPublicationFile, notifyPublicDataChanged, publicationConfigFile, publicationPhotoKey, publicObjectUrl, readImageSize, readMediaPublicBase, readPrivateMediaBase } from './publication-assets.ts'

type JsonRecord = Record<string, unknown>
type Media = { source: string; size: number; mime: string }
const record = (value: unknown): value is JsonRecord => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const normalizedKey = (value: unknown) => typeof value === 'string' ? value.replaceAll('\\', '/').toLowerCase() : ''

function photoTags(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== 'string')) throw new Error('照片标签格式无效')
  return value
}

/** Read-only adapter: export public photos, display sizes and originals for the lightbox. */
export function gallerySource(dataRoot: string, backend = 'http://127.0.0.1:8001', buildCache?: string): Plugin {
  const root = realpathSync(dataRoot)
  const tagsDirectory = path.join(root, 'data', 'tags')
  const photoTagsFile = path.join(tagsDirectory, 'photos-album-tag-categories.json')
  const orderFile = resourceOrderFile(root)
  const favoritesFile = resourceFavoritesFile(root)
  const categoryFile = path.join(root, 'data', 'resource-categories.json')
  const privatePhotoFile = path.join(root, 'data', 'private-gallery-photos.json')
  const treeFile = path.join(root, 'data', 'photos-data.json')
  const privateKeysFile = path.join(root, '_studio', '.local', 'private-photo-keys.json')
  const publishingFile = publicationConfigFile(root)
  const metadata = categoryMetadataFiles(root)
  const files = [
    treeFile,
    privateKeysFile,
    orderFile,
    favoritesFile,
    photoTagsFile,
    publishingFile,
    privatePhotoFile,
    ...metadata,
  ]
  type Snapshot = { data: GalleryData; media: Map<string, Media>; full: GalleryData; allMedia: Map<string, Media>
    sealed: ReturnType<typeof createProtectedExport>; protection: ViewerProtectionIndex; mediaBase?: URL; version: string;
    pendingPhotoSync: boolean }
  let snapshot: Snapshot | null = null
  let buildSnapshot: Snapshot | null = null
  let cacheDirectory: string | undefined

  function viewerData(gallery: Snapshot): GalleryData {
    if (!gallery.mediaBase) return gallery.data

    function publishedUrl(source: string) {
      const file = gallery.media.get(source.slice('gallery/'.length))
      if (!file) return source
      const key = path.relative(root, file.source).replaceAll(path.sep, '/')
      const [folder, , category] = key.split('/')
      if (folder !== 'photos' || category !== photoStorageAlbum) return source
      return publicObjectUrl(gallery.mediaBase, key) ?? source
    }

    // Published snapshots use the public media host. Development keeps available local files.
    return { ...gallery.data, photos: gallery.data.photos.map((photo) => ({
      ...photo, thumb: publishedUrl(photo.thumb), src: publishedUrl(photo.src),
      original: photo.original ? publishedUrl(photo.original) : null,
    })) }
  }

  function forPublication(gallery: Snapshot): Snapshot {
    const data = viewerData(gallery)
    if (data === gallery.data) return gallery
    const files = new Map([...gallery.media].map(([name, file]) => ['gallery/' + name, file]))
    const retained = referencedMedia(data, files)
    const media = new Map([...gallery.media].filter(([name]) => retained.has('gallery/' + name)))
    return { ...gallery, data, media }
  }

  function load() {
    const version = categoryMetadataVersion(files)
    if (snapshot?.version === version) return snapshot
    const tree: unknown = JSON.parse(readFileSync(treeFile, 'utf8'))
    const privateKeys: unknown = existsSync(privateKeysFile) ? JSON.parse(readFileSync(privateKeysFile, 'utf8')) : []
    const privatePhotos: unknown = existsSync(privatePhotoFile) ? JSON.parse(readFileSync(privatePhotoFile, 'utf8')) : {}
    const categories: unknown = existsSync(categoryFile) ? JSON.parse(readFileSync(categoryFile, 'utf8')) : {}
    if (!record(tree) || !isResourceCategoryIndex(categories) || !Array.isArray(privateKeys)
      || privateKeys.some((key) => typeof key !== 'string')) throw new Error('相册索引格式无效')
    const privateSet = new Set(privateKeys.map(normalizedKey))
    if (!record(privatePhotos)) throw new Error('私有照片同步清单格式不正确')
    const published = new Map<string, Set<string>>()
    for (const [id, entry] of Object.entries(privatePhotos)) {
      if (!record(entry) || !Array.isArray(entry.groups) || entry.groups.some((group) => typeof group !== 'string')) {
        throw new Error('私有照片同步清单格式不正确')
      }
      published.set(id, new Set(entry.groups as string[]))
    }
    const locked = new Map<string, Set<string>>()
    for (const { group, items } of categories.photos ?? []) {
      if (!group) continue
      for (const id of items) {
        const groups = locked.get(id) ?? new Set<string>()
        groups.add(group)
        locked.set(id, groups)
      }
    }
    let pendingPhotoSync = false
    const media = new Map<string, Media>()
    const data: GalleryData = { albums: [], photos: [] }
    const mediaBase = readMediaPublicBase(publishingFile)

    function readTagCategories(source: string): TagCategory[] {
      if (!existsSync(source)) return []
      if (realpathSync(source).toLowerCase() !== source.toLowerCase()) throw new Error('相册标签分类不能使用链接文件')
      const value: unknown = JSON.parse(readFileSync(source, 'utf8'))
      if (!isTagCategories(value)) throw new Error('相册标签分类格式无效')
      return value
    }

    function register(source: string): string {
      const stat = statSync(source)
      const key = createHash('sha256').update(source).update(`${stat.mtimeMs}:${stat.size}`).digest('hex')
      const extension = path.extname(source).toLowerCase()
      const name = `media/${key}${extension}`
      media.set(name, { source, size: stat.size, mime: imageMimeTypes[extension] })
      return `gallery/${name}`
    }

    function categoryCoverImages(name: string): Pick<GalleryAlbum, 'coverImage' | 'coverPreview'> {
      const renditions = categoryCoverRenditions(name, privateSet)
      if (!renditions) return {}
      const thumb = localPublicationFile(root, renditions.thumbnail)
      const preview = localPublicationFile(root, renditions.preview)
      if (!thumb && !preview) return {
        coverImage: publicObjectUrl(mediaBase, renditions.thumbnail),
        coverPreview: publicObjectUrl(mediaBase, renditions.preview),
      }
      return {
        ...(thumb ? { coverImage: register(thumb) } : {}),
        ...(preview ? { coverPreview: register(preview) } : {}),
      }
    }

    function readPhotos(rows: unknown[]): GalleryPhoto[] {
      const photos: GalleryPhoto[] = []
      for (const row of rows) {
        if (!record(row) || ['path', 'thumb', 'preview'].some((key) => privateSet.has(normalizedKey(row[key])))) continue
        const thumbKey = publicationPhotoKey(row.thumb, privateSet)
        const previewKey = publicationPhotoKey(row.preview, privateSet)
        const originalKey = publicationPhotoKey(row.path, privateSet)
        const localPreview = localPublicationFile(root, previewKey)
        const thumbFile = localPublicationFile(root, thumbKey) ?? localPreview
        const previewFile = localPreview ?? thumbFile
        const originalFile = localPublicationFile(root, originalKey)
        const groups = typeof row.id === 'string' ? locked.get(row.id) : undefined
        const synced = typeof row.id === 'string' ? published.get(row.id) : undefined
        const wasPrivate = Boolean(synced?.size)
        const ready = groups ? synced?.size === groups.size && [...groups].every((group) => synced.has(group)) : !wasPrivate
        const remote = (key?: string) => {
          if (!key) return undefined
          if (!ready && (mediaBase || wasPrivate)) {
            pendingPhotoSync = true
            return undefined
          }
          return groups && ready ? privateGalleryPhotoSource + key : publicObjectUrl(mediaBase, key)
        }
        const thumb = thumbFile ? register(thumbFile) : remote(thumbKey ?? previewKey)
        const src = previewFile ? register(previewFile) : remote(previewKey ?? thumbKey)
        if (!thumb || !src) continue
        if (typeof row.id !== 'string' || typeof row.name !== 'string') throw new Error('照片编号或名称无效')
        const dimensions = previewFile ? readImageSize(previewFile) : row
        const width = imageDimension(dimensions.width)
        const height = imageDimension(dimensions.height)
        const thumbWidth = thumbFile && thumbFile !== previewFile ? imageDimension(readImageSize(thumbFile).width)
          : thumbFile ? width : imageDimension(row.thumbWidth) || width
        const original = originalFile ? register(originalFile) : remote(originalKey)
        photos.push({
          id: row.id,
          name: row.name,
          thumb, thumbWidth, src, original: original ?? null, width, height,
          date: galleryPhotoDate(row.name, row.created_at), tags: photoTags(row.tags),
          customMarkdown: typeof row.customMarkdown === 'string' && row.customMarkdown.trim() ? row.customMarkdown : undefined,
        })
      }
      return photos
    }

    const sharedRows = tree[photoStorageAlbum]
    if (Array.isArray(sharedRows)) data.photos = readPhotos(sharedRows)
    const allTags = data.photos.flatMap((photo) => photo.tags)
    const sharedGroups = groupTags(readTagCategories(photoTagsFile), allTags, true)
    data.tagCategories = sharedGroups
    const orders = readResourceOrders(orderFile)
    const photoOrderIds = new Set(orders.photos)
    if (data.photos.some((photo) => photoOrderIds.has(photo.id))) {
      data.photos = orderResources(data.photos.toSorted(comparePhotoDates), orders.photos)
      data.customPhotoOrder = true
    }
    data.albums = (categories.photos ?? []).map((category) => {
        const members = new Set(category.items)
        const photos = orderResources(data.photos.filter((photo) => members.has(photo.id)), category.itemOrder)
        const coverPhoto = photos.find((photo) => photo.id === category.coverItemId) ?? photos[0]
        return {
          id: category.id, title: category.title,
          ...(category.content !== undefined ? { content: category.content } : {}),
          items: photos.map((photo) => photo.id), itemOrder: category.itemOrder,
          count: photos.length, coverPhotoId: coverPhoto?.id ?? null,
          ...(category.cover ? { coverName: category.cover } : {}),
          ...(category.coverItemId && members.has(category.coverItemId) ? { coverItemId: category.coverItemId } : {}),
          ...(category.cover ? categoryCoverImages(category.cover) : {}),
          coverPosition: category.coverPosition,
          tagCategories: groupTags((category.group ? category.tagCategories : undefined) ?? sharedGroups,
            photos.flatMap((photo) => photo.tags), Boolean(category.group)),
        }
    })
    const sealed = createProtectedExport(root, 'photos', new Map([...media].map(([name, file]) => ['gallery/' + name, file])), cacheDirectory)
    const favoriteIds = new Set(readResourceFavorites(root).photos ?? [])
    const lockedCategories = new Map((categories.photos ?? []).filter(({ group }) => group).map((category) => [category.id, category.group!]))
    let visible = data
    let publicMedia = media
    if (lockedCategories.size) {
      const publicPhotos = data.photos.filter(({ id }) => !locked.has(id))
      const albums = data.albums.map((album): GalleryAlbum => {
        const group = lockedCategories.get(album.id)
        if (group) {
          const members = new Set(album.items)
          sealed.seal('photos', album.id, group, album, {
            albums: [album], photos: data.photos.filter(({ id }) => members.has(id)),
            tagCategories: album.tagCategories,
            favoriteIds: [...favoriteIds].filter((id) => members.has(id)),
          })
          return { id: album.id, title: '加密类别', items: [], count: 0, coverPhotoId: null, locked: true }
        }
        const items = album.items.filter((id) => !locked.has(id))
        const members = new Set(items)
        const tags = publicPhotos.filter(({ id }) => members.has(id)).flatMap((photo) => photo.tags)
        return { ...album, items, count: items.length,
          coverItemId: album.coverItemId && members.has(album.coverItemId) ? album.coverItemId : undefined,
          coverPhotoId: album.coverPhotoId && members.has(album.coverPhotoId) ? album.coverPhotoId : items[0] ?? null,
          itemOrder: album.itemOrder?.filter((id) => members.has(id)),
          tagCategories: groupTags(album.tagCategories ?? [], tags),
        }
      })
      visible = { ...data, albums, photos: publicPhotos,
        tagCategories: groupTags(data.tagCategories ?? [], publicPhotos.flatMap((photo) => photo.tags)) }
      const files = new Map([...media].map(([name, file]) => ['gallery/' + name, file]))
      const retained = referencedMedia(visible, files)
      publicMedia = new Map([...media].filter(([name]) => retained.has('gallery/' + name)))
    }
    visible.cloudOrderVersion = orderVersion(orders.photos)
    visible = { ...visible, favoriteIds: visible.photos.map(({ id }) => id).filter((id) => favoriteIds.has(id)) }
    sealed.finish()
    const protection = viewerProtectionIndex(metadata[2], categories, readPrivateMediaBase(publishingFile)?.href)
    if (!protection.mediaBase && data.photos.some(({ src, thumb, original }) =>
      [src, thumb, original].some((source) => source?.startsWith(privateGalleryPhotoSource)))) {
      throw new Error('请配置私有相册读图地址后重新构建')
    }
    snapshot = { data: visible, media: publicMedia, full: data, allMedia: media, sealed, protection, mediaBase, version, pendingPhotoSync }
    return snapshot
  }

  async function serve(req: IncomingMessage, res: ServerResponse, next: () => void, preview = false) {
    if (!['GET', 'HEAD'].includes(req.method || '')) { next(); return }
    const url = new URL(req.url || '/', 'http://localhost')
    const pathname = url.pathname.slice(1)
    try {
      if (pathname === 'index.json' && url.searchParams.get('refresh') === '1') snapshot = null
      const gallery = load()
      if (preview && gallery.sealed.envelopes.size && !await adminCategoryPreview(backend, req)) {
        res.statusCode = 403; res.end(); return
      }
      if (pathname === 'index.json' || (!preview && 'gallery/' + pathname === viewerProtectionFile)) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        const data = pathname === 'index.json' ? (preview ? gallery.full : gallery.data) : gallery.protection
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data))
        return
      }
      const file = (preview ? gallery.allMedia : gallery.media).get(pathname)
      if (!file) { res.statusCode = 404; res.end(); return }
      res.setHeader('Content-Type', file.mime)
      res.setHeader('Content-Length', file.size)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (req.method === 'HEAD') { res.end(); return }
      const stream = createReadStream(file.source)
      stream.on('error', () => res.destroy())
      stream.pipe(res)
    } catch (error) {
      console.error('Gallery source:', error)
      res.statusCode = 500
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: '相册读取失败，请检查本机数据文件。' }))
    }
  }

  return {
    name: 'maers-gallery-source',
    configResolved(config) {
      cacheDirectory = config.command === 'build' && config.build.write ? buildCache : undefined
    },
    configureServer(server) {
      server.middlewares.use('/gallery/', serve)
      server.middlewares.use('/api/private/media/category-preview/gallery/', (req, res, next) => void serve(req, res, next, true))
      server.middlewares.use('/category-protected/', (req, res, next) => {
        if (!/^\/photos(?:\/|-assets\/)/.test(req.url || '')) { next(); return }
        try { load().sealed.serve(req, res, next) }
        catch { res.statusCode = 500; res.end() }
      })
      server.watcher.add([...files, tagsDirectory])
      const watched = new Set(files.map((file) => path.resolve(file).toLowerCase()))
      const favoritePath = path.resolve(favoritesFile).toLowerCase()
      const invalidate = (file: string) => {
        const absolute = path.resolve(file).toLowerCase()
        const photoTags = path.dirname(absolute) === tagsDirectory.toLowerCase() && /^photos(?:-.+)?-tag-categories\.json$/i.test(path.basename(absolute))
        if (!watched.has(absolute) && !photoTags) return
        snapshot = null
        notifyPublicDataChanged(server, absolute === favoritePath ? resourceFavoritesChangedEvent : undefined)
      }
      server.watcher.on('change', invalidate)
      server.watcher.on('add', invalidate)
      server.watcher.on('unlink', invalidate)
      server.httpServer?.once('close', () => {
        for (const event of ['change', 'add', 'unlink'] as const) server.watcher.off(event, invalidate)
      })
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/private/media/category-preview/gallery/', (req, res, next) => void serve(req, res, next, true))
    },
    generateBundle() {
      const source = load()
      if (source.pendingPhotoSync) throw new Error('相册加密状态有变更，请在本机后台同步到云端存储后再发布')
      const gallery = buildSnapshot = forPublication(source)
      this.emitFile({ type: 'asset', fileName: 'gallery/index.json', source: JSON.stringify(gallery.data) })
      this.emitFile({ type: 'asset', fileName: viewerProtectionFile, source: JSON.stringify(gallery.protection) })
      for (const [fileName, data] of gallery.sealed.envelopes) this.emitFile({ type: 'asset', fileName, source: JSON.stringify(data) })
    },
    writeBundle(output) {
      if (!output.dir) throw new Error('相册构建需要目录输出')
      const destination = path.resolve(output.dir, 'gallery', 'media')
      mkdirSync(destination, { recursive: true })
      // Copy from disk after bundling so large preview collections do not fill the JS heap.
      const gallery = buildSnapshot ?? load()
      for (const [name, file] of gallery.media) copyFileSync(file.source, path.join(destination, path.basename(name)))
      gallery.sealed.write(output.dir)
    },
  }
}
