/** 按模块生成发布索引，并把公开资源和密码组授权资源分开输出。 */

import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'
import { bilibiliCoverUrl, douyinCoverUrl, douyinVideoUrl, isMusicDLTrack, localMediaFile, videoTags, youtubeCoverUrl, youtubeVideoId, youtubeVideoUrl, type MusicDLTrackLibrary } from '../src/lib/audiovisual.ts'
import type { WrappedAvAsset } from '../src/lib/category-protection-format.ts'
import { activeFilmProvider, bookIsbnPattern, doubanBookCoverPattern, doubanBookIdPattern, ebooksAssistantLinkPattern, filmCatalogKinds, googleBooksCoverPattern, igdbCoverPattern, igdbSlugPattern, isFilmCatalogSource, isSteamAppId, ludotecaCoverPattern, ludotecaIdPattern, neoDBCategories, neoDBCoverPattern, neoDBItemUrl, sourceProviders, steamCoverPattern, wereadLinkPattern, wumingBooksCoverPattern, type CatalogSource, type FilmCatalogMetadata } from '../src/lib/catalog-source.ts'
import { libraryWorks, workCoverSource, workMarkdown, type Film, type LibraryVideo, type MusicData, type Work, type WorkLibraryData } from '../src/lib/library-types.ts'
import { isRadioLibrary, localRadioAudio, type RadioLibrary } from '../src/lib/radio.ts'
import { categoryCoverRenditions, categoryResourceCover, isResourceCategoryIndex, resourceCategoryScopes, videoCategoryItemId, type ResourceCategory, type ResourceCategoryIndex, type ResourceCategoryScope } from '../src/lib/resource-categories.ts'
import { orderResources, videoOrderRows } from '../src/lib/resource-order.ts'
import { publicHttpsUrl } from '../src/lib/public-url.ts'
import { filmCatalogTagNames, filmLanguages, filmRegions } from '../src/lib/film-tags.ts'
import { spaceIndex, websiteUrl, type SpaceLibraryData } from '../src/lib/space.ts'
import { defaultSiteName, isSiteSettings, type SiteSettings } from '../src/lib/site-settings.ts'
import { groupTags, isTagCategories, type TagCategory } from '../src/lib/tag-categories.ts'
import { isWorkCollection, workCollections, type WorkCollection } from '../src/lib/work-collections.ts'
import { adminCategoryPreview, categoryMetadataFiles, categoryMetadataVersion, createProtectedExport, protectedMembers, referencedMedia } from './protected-categories.ts'
import { orderVersion, readResourceOrders, resourceOrderFile } from './resource-order.ts'
import { readResourceFavorites, resourceFavoritesFile } from './resource-favorites.ts'
import { resourceFavoritesChangedEvent, type ResourceFavorites } from '../src/lib/resource-favorites.ts'
import { imageDimension, imageMimeTypes, localPublicationFile, notifyPublicDataChanged, publicationConfigFile, publicationObjectKey, publicationPhotoKey, publicObjectUrl, readAvPublicBases, readImageSize, readMediaPublicBase, readPrivateMediaBase } from './publication-assets.ts'

type Row = Record<string, unknown>
type Media = { source: string; size: number; mime: string; seekable?: boolean }

function mediaRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  return start <= end ? { start, end } : null
}
const record = (value: unknown): value is Row => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown) => typeof value === 'string' ? value : ''
const normalized = (value: unknown) => text(value).replaceAll('\\', '/').toLowerCase()
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

function withSourceOverview(content: string, overview: string) {
  if (!overview || content.replaceAll('\r\n', '\n').includes(overview.replaceAll('\r\n', '\n'))) return content
  const body = content.startsWith('\ufeff') ? content.slice(1) : content
  const bom = content.slice(0, content.length - body.length)
  return bom + (body.trim() ? overview + '\n\n' + body : overview)
}
const kinds = ['电影', '电视剧', '动画', '综艺', '纪录片', 'AI短剧', '短剧']
const statuses = new Set(['看过', '看完', '在看', '想看', '未看'])

function customUrlPoster(node: Row): Work['poster'] {
  const value = text(node.coverImage)
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    return { thumb: value, src: value, width: null, height: null }
  } catch { return null }
}

function catalogSource(value: unknown, module: WorkCollection): CatalogSource | null {
  if (!record(value)) return null
  const { provider } = value
  if (provider !== 'googlebooks' && provider !== 'steam' && provider !== 'igdb' && provider !== 'weread' && provider !== 'douban' && provider !== 'wumingbooks' && provider !== 'ebooksassistant' && provider !== 'wmdb' && provider !== 'neodb' && provider !== 'ludoteca') return null
  const collectionMatches = sourceProviders[module].some((candidate) => candidate === provider)
    || (module === 'literature' && (provider === 'googlebooks' || provider === 'ebooksassistant' || provider === 'wumingbooks'))
    || (module === 'games' && provider === 'ludoteca')
  if (!collectionMatches) return null
  const id = text(value.id)
  const ids = { googlebooks: /^[A-Za-z0-9_-]{1,64}$/, igdb: /^[1-9][0-9]{0,9}$/, weread: /^[1-9][0-9]{0,19}$/, douban: doubanBookIdPattern, wumingbooks: bookIsbnPattern, ebooksassistant: /^97[89][0-9]{10}$/, wmdb: /^[1-9][0-9]{0,15}$/, neodb: /^[A-Za-z0-9]{1,22}$/, ludoteca: ludotecaIdPattern }
  if (provider === 'steam' ? !isSteamAppId(id) : !ids[provider].test(id) || (provider === 'igdb' && Number(id) > 2147483647)) return null
  const image = {
    googlebooks: googleBooksCoverPattern,
    igdb: igdbCoverPattern,
    steam: steamCoverPattern,
    douban: doubanBookCoverPattern,
    ebooksassistant: doubanBookCoverPattern,
    wumingbooks: wumingBooksCoverPattern,
    weread: /^https:\/\/(?:cdn\.weread\.qq\.com\/weread\/cover|wfqqreader-1252317822\.(?:image|picsh)\.myqcloud\.com\/cover)\/(?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_-]+\.(?:png|jpe?g|webp|avif)$/i,
    wmdb: /^https:\/\/img\.wmdb\.tv\/movie\/poster\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:jpe?g|png|webp|avif)$/i,
    neodb: neoDBCoverPattern,
    ludoteca: ludotecaCoverPattern,
  }[provider]
  const dimension = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 10000 ? value : null
  const cover = record(value.cover) && image.test(text(value.cover.src)) && image.test(text(value.cover.thumb))
    ? { src: text(value.cover.src), thumb: text(value.cover.thumb), width: dimension(value.cover.width), height: dimension(value.cover.height) }
    : null
  const genres = strings(value.genres).filter((name) => name && name.length <= 64).slice(0, 20)
  const common = {
    id, title: text(value.title).slice(0, 500), date: text(value.date).slice(0, 10),
    authors: strings(value.authors).slice(0, 20).map((author) => author.slice(0, 200)),
    overview: text(value.overview).slice(0, 20000), cover, ...(genres.length ? { genres } : {}),
  }
  const filmFields = (): FilmCatalogMetadata | null => {
    const mediaType = value.mediaType
    if (mediaType !== 'movie' && mediaType !== 'tv' && mediaType !== 'anime') return null
    const tags = (values: unknown) => strings(values).filter((tag) => tag && tag.length <= 64).slice(0, 20)
    return { mediaType, originalTitle: text(value.originalTitle).slice(0, 500),
      genres: tags(value.genres), countries: tags(value.countries), languages: tags(value.languages), duration: dimension(value.duration) }
  }
  if (provider === 'wmdb') {
    const fields = filmFields()
    return fields ? { ...common, provider, ...fields } : null
  }
  const platforms = strings(value.platforms).filter((name) => name && name.length <= 100).slice(0, 20)
  if (provider === 'steam' || provider === 'ludoteca') return common.title ? { ...common, provider, platforms } : null
  if (provider === 'igdb') {
    const slug = text(value.slug)
    if (!igdbSlugPattern.test(slug)) return null
    return { ...common, provider, slug, platforms }
  }
  const isbn = text(value.isbn)
  const book = { ...common, publisher: text(value.publisher).slice(0, 200),
    isbn: bookIsbnPattern.test(isbn) ? isbn : '' }
  if (provider === 'neodb') {
    const category = value.category
    if (category !== 'movie' && category !== 'tv' && category !== 'book' && category !== 'game') return null
    const url = neoDBItemUrl(value.url, id, category)
    if (!url || !common.title || !neoDBCategories[module].some((candidate) => candidate === category)) return null
    if (category === 'book') return { ...book, provider, category, url }
    if (category === 'game') return { ...common, provider, category, url, platforms }
    const fields = filmFields()
    return fields ? { ...common, provider, category, url, ...fields, ...filmCatalogTagNames({ provider, ...fields }) } : null
  }
  if (provider === 'googlebooks') return { ...book, provider }
  if (provider === 'douban') return common.title ? { ...book, provider } : null
  if (provider === 'wumingbooks') return common.title && id === book.isbn ? { ...book, provider } : null
  const url = text(value.url)
  if (provider === 'ebooksassistant') return common.title && id === book.isbn
    ? { ...book, provider, url: ebooksAssistantLinkPattern.test(url) ? url : '' } : null
  return {
    ...book, provider,
    url: url.length <= 500 && wereadLinkPattern.test(url) ? url : '',
  }
}

/** 用户设置的作品封面优先于资料来源封面。 */
export function tmdbPoster(node: Row): Film['poster'] {
  if (text(node.coverImage) || !record(node.tmdb) || !record(node.tmdb.cover)) return null
  const cover = node.tmdb.cover
  const file = text(cover.filePath), size = text(cover.size), preview = text(cover.previewSize)
  const validSize = /^(original|[wh][1-9][0-9]{0,4})$/
  if (!/^\/[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp|avif)$/i.test(file) || !validSize.test(size) || !validSize.test(preview)
    || typeof cover.width !== 'number' || typeof cover.height !== 'number' || !Number.isInteger(cover.width) || !Number.isInteger(cover.height)
    || Math.min(cover.width, cover.height) <= 0 || Math.max(cover.width, cover.height) > 100000) return null
  const base = 'https://image.tmdb.org/t/p/'
  return { thumb: base + preview + file, src: base + size + file, width: cover.width, height: cover.height }
}

/** Publish only the viewing fields and display images; keep source data read-only. */
export function librarySource(dataRoot: string, backend = 'http://127.0.0.1:8001', buildCache?: string): Plugin {
  const root = realpathSync(dataRoot)
  const musicFile = path.join(root, 'data/music-data.json')
  const videoTagsFile = path.join(root, 'data/tags/cms-bilibili-tag-categories.json')
  const musicDLTracksFile = path.join(root, 'data/musicdl-tracks.json')
  const radioFile = path.join(root, 'data/radio.json')
  const radioTagsFile = path.join(root, 'data/tags/cms-radio-tag-categories.json')
  const musicDLTagsFile = path.join(root, 'data/tags/cms-musicdl-tag-categories.json')
  const spaceFile = path.join(root, 'data/space-tree.json')
  const spaceTagsFile = path.join(root, 'data/tags/space-tag-categories.json')
  const photosFile = path.join(root, 'data/photos-data.json')
  const privateKeysFile = path.join(root, '_studio/.local/private-photo-keys.json')
  const orderFile = resourceOrderFile(root)
  const favoritesFile = resourceFavoritesFile(root)
  const categoryFile = path.join(root, 'data/resource-categories.json')
  const avFile = path.join(root, 'data/av-storage.json')
  const metadata = categoryMetadataFiles(root)
  const siteSettingsName = 'site-settings.json'
  const siteSettingsFile = path.join(root, 'data', siteSettingsName)
  const publishingFile = publicationConfigFile(root)
  const siteViewTextFile = fileURLToPath(new URL('../../_studio/services/site-view-text.json', import.meta.url))
  const workSources = Object.keys(workCollections).filter(isWorkCollection).map((module) => ({
    module,
    treeFile: path.join(root, 'data', `${module}-tree.json`),
    categoriesFile: path.join(root, 'data', 'tags', `cms-${module}-tag-categories.json`),
  }))
  const files = [musicFile, videoTagsFile, musicDLTracksFile, musicDLTagsFile, radioFile, radioTagsFile, spaceFile, spaceTagsFile, photosFile, privateKeysFile, orderFile,
    ...metadata, publishingFile, avFile, siteSettingsFile, siteViewTextFile, favoritesFile, ...workSources.flatMap(({ treeFile, categoriesFile }) => [treeFile, categoriesFile])]
  type LibrarySnapshot = MusicData | MusicDLTrackLibrary | RadioLibrary | SpaceLibraryData | WorkLibraryData | ResourceCategoryIndex | ResourceFavorites
  type Snapshot = { libraries: Map<string, LibrarySnapshot>; media: Map<string, Media>; full: Map<string, LibrarySnapshot>
    allMedia: Map<string, Media>; sealed: ReturnType<typeof createProtectedExport>; version: string }
  let snapshot: Snapshot | null = null
  let buildSnapshot: Snapshot | null = null
  let cacheDirectory: string | undefined

  function readSiteSettings(): SiteSettings {
    try {
      const stored: unknown = existsSync(siteSettingsFile) ? JSON.parse(readFileSync(siteSettingsFile, 'utf8'))
        : { name: defaultSiteName }
      if (!isSiteSettings(stored)) return { name: defaultSiteName }
      const settings = {
        name: stored.name,
        viewText: stored.viewText ?? JSON.parse(readFileSync(siteViewTextFile, 'utf8')),
        ...(stored.autoTags !== undefined ? { autoTags: stored.autoTags } : {}),
      }
      return isSiteSettings(settings) ? settings : { name: stored.name }
    } catch {
      return { name: defaultSiteName }
    }
  }

  function load() {
    const version = categoryMetadataVersion([...metadata, publishingFile, avFile, favoritesFile])
    if (snapshot?.version === version) return snapshot
    const orders = readResourceOrders(orderFile)
    const videoData: unknown = JSON.parse(readFileSync(musicFile, 'utf8'))
    const photos: unknown = JSON.parse(readFileSync(photosFile, 'utf8'))
    const privateKeys: unknown = existsSync(privateKeysFile) ? JSON.parse(readFileSync(privateKeysFile, 'utf8')) : []
    if (!Array.isArray(videoData) || !record(photos)
      || !Array.isArray(privateKeys) || privateKeys.some((key) => typeof key !== 'string')) throw new Error('收藏索引格式无效')
    const privateSet = new Set(privateKeys.map(normalized))
    const storedCategories: unknown = existsSync(categoryFile) ? JSON.parse(readFileSync(categoryFile, 'utf8')) : {}
    if (!isResourceCategoryIndex(storedCategories)) throw new Error('资源类别索引格式无效')
    const sourceAv: unknown = existsSync(avFile) ? JSON.parse(readFileSync(avFile, 'utf8')) : {}
    if (!record(sourceAv)) throw new Error('音视频存储索引格式无效')
    const avIndex = sourceAv
    const lockedAv = {
      music: protectedMembers(storedCategories.music ?? []),
      radio: protectedMembers(storedCategories.radio ?? []),
      video: protectedMembers(storedCategories.video ?? []),
    }
    const hostedAv = new Map<string, { url: string; protected?: Omit<WrappedAvAsset, 'wrappedKey'>; wrapped?: Row }>()
    const music: MusicData = { tracks: [] }
    const videoOccurrences = new Map<string, number>()
    const media = new Map<string, Media>()
    const mediaBase = readMediaPublicBase(publishingFile)
    const avBases = readAvPublicBases(publishingFile)
    const privateAvBase = readPrivateMediaBase(publishingFile)

    function register(source: string) {
      const stat = statSync(source)
      const extension = path.extname(source).toLowerCase()
      const hash = createHash('sha256').update(source).update(`${stat.mtimeMs}:${stat.size}`).digest('hex')
      const name = `media/${hash}${extension}`
      media.set(name, { source, size: stat.size, mime: imageMimeTypes[extension] })
      return `library/${name}`
    }

    function registerLocal({ key, storageKey, mime }: NonNullable<ReturnType<typeof localMediaFile>>, seekable = true) {
      if (privateSet.has(normalized(key)) || privateSet.has(normalized(storageKey))) return
      const entry = seekable ? avIndex[storageKey] : undefined
      if (record(entry)) {
        const url = publicHttpsUrl(entry.url)
        if (url && entry.scope === 'public') {
          const kind = mime.startsWith('audio/') ? 'audio' : 'video'
          const objectKey = publicationObjectKey(entry.key, privateSet)
          const published = objectKey?.startsWith(`av/public/${kind}s/`) ? publicObjectUrl(avBases[kind], objectKey) : undefined
          hostedAv.set(`library/${key}`, { url: published ?? publicHttpsUrl(entry.automaticUrl)?.href ?? url.href })
        }
        if (url && entry.scope === 'private' && record(entry.wrapped) && typeof entry.size === 'number'
          && Number.isSafeInteger(entry.size) && entry.size > 0) {
          const identity = /^\/av\/encrypted\/([a-f0-9]{32})\.bin$/.exec(url.pathname)?.[1]
          if (identity) {
            const playbackUrl = publicObjectUrl(privateAvBase, url.pathname.slice(1)) ?? url.href
            hostedAv.set(`library/${key}`, { url: playbackUrl, wrapped: entry.wrapped,
              protected: { path: `category-protected/library-assets/${identity}`, url: playbackUrl, size: entry.size, mime } })
          }
        }
      }
      const original = path.join(root, key)
      const source = existsSync(original) ? original : path.join(root, storageKey)
      if (!existsSync(source) || realpathSync(source).toLowerCase() !== source.toLowerCase()) return
      const stat = statSync(source)
      if (!stat.isFile()) return
      media.set(key, { source, size: stat.size, mime, seekable })
      return `library/${key}`
    }

    function publicPlaybackUrl(scope: keyof typeof lockedAv, id: string, source: string) {
      const entry = hostedAv.get(source)
      return entry && !entry.protected && !lockedAv[scope].has(id) ? entry.url : undefined
    }

    function cloudCategoryAssets(data: unknown, groupId: string, dekId: string) {
      const assets: Record<string, WrappedAvAsset> = {}
      for (const source of referencedMedia(data, hostedAv)) {
        const hosted = hostedAv.get(source)!
        const wrapped = hosted.wrapped?.[groupId]
        if (!hosted.protected || !record(wrapped) || wrapped.dekId !== dekId || typeof wrapped.wrappedKey !== 'string') continue
        assets[source] = { ...hosted.protected, wrappedKey: wrapped.wrappedKey }
      }
      return assets
    }

    function registerLocalCover(value: unknown, local: NonNullable<ReturnType<typeof localMediaFile>>, scope: 'music' | 'radio' | 'video') {
      const key = local.storageKey.replace(/\.[a-z0-9]+$/, '.webp')
      if (value !== `library/${key}`) return
      const storageKey = `photos/images/${scope}covers/${path.posix.basename(key)}`
      return registerLocal({ key, storageKey, mime: 'image/webp' }, false)
    }

    function indexedPoster(row: Row, category: string): Work['poster'] {
      const coverKey = (value: unknown) => {
        const key = publicationPhotoKey(value, privateSet)
        const [, rendition, directory] = key?.split('/') ?? []
        if (directory === category && rendition !== 'images') return key
      }
      const thumbKey = coverKey(row.thumb)
      const previewKey = coverKey(row.preview)
      const localPreview = localPublicationFile(root, previewKey)
      const thumbFile = localPublicationFile(root, thumbKey) ?? localPreview
      const previewFile = localPreview ?? thumbFile
      const thumb = thumbFile ? register(thumbFile) : publicObjectUrl(mediaBase, thumbKey ?? previewKey)
      const src = previewFile ? register(previewFile) : publicObjectUrl(mediaBase, previewKey ?? thumbKey)
      if (!thumb || !src) return null
      const size = thumbFile ? readImageSize(thumbFile) : row
      return { thumb, src, width: imageDimension(size.width) || null, height: imageDimension(size.height) || null }
    }

    for (const album of videoData) {
      if (!record(album) || !text(album.title)) continue
      const bvid = text(album.bvid)
      const youtubeId = youtubeVideoId(album.url)
      const url = youtubeId ? youtubeVideoUrl(youtubeId) : douyinVideoUrl(album.url)
      const local = localMediaFile('video', album.media)
      const source = /^BV[0-9A-Za-z]{10}$/.test(bvid) ? { bvid } : local ? { media: local.key } : url ? { url } : null
      if (!source) continue
      const identity = source.bvid ?? source.url ?? source.media
      if (!identity) continue
      if (source.media && local) registerLocal(local)
      const cover = source.bvid ? bilibiliCoverUrl(album.cover)
        : source.media && local ? registerLocalCover(album.cover, local, 'video') ?? null
        : youtubeId ? youtubeCoverUrl(album.cover, youtubeId) : douyinCoverUrl(album.cover)
      const tags = videoTags(album.tags)
      const wholeVideoId = createHash('sha256').update(identity).digest('hex').slice(0, 24)
      const occurrence = (videoOccurrences.get(wholeVideoId) ?? 0) + 1
      videoOccurrences.set(wholeVideoId, occurrence)
      const id = occurrence === 1 ? wholeVideoId : `${wholeVideoId}-${occurrence}`
      music.tracks.push({ id, title: text(album.title), ...source, cover, tags,
        customMarkdown: text(album.customMarkdown) || undefined,
        playbackUrl: source.media ? publicPlaybackUrl('video', source.media, `library/${source.media}`) : undefined })
    }
    const videoTagCategories: unknown = existsSync(videoTagsFile) ? JSON.parse(readFileSync(videoTagsFile, 'utf8')) : []
    if (!isTagCategories(videoTagCategories)) throw new Error('视频标签分类格式无效')
    music.tagCategories = groupTags(videoTagCategories, music.tracks.flatMap((track) => track.tags ?? []))
    if (orders.video?.length) {
      music.tracks = orderResources(videoOrderRows(music.tracks), orders.video).map(({ item }) => item)
    }

    const trackRows: unknown = existsSync(musicDLTracksFile) ? JSON.parse(readFileSync(musicDLTracksFile, 'utf8')) : []
    if (!Array.isArray(trackRows)) throw new Error('MusicDL 单曲索引格式无效')
    const tracks = trackRows.flatMap((row) => {
      if (!record(row) || !isMusicDLTrack(row)) return []
      const local = localMediaFile('audio', row.media)
      if (local) registerLocal(local)
      const cover = local ? registerLocalCover(row.cover, local, 'music') ?? '' : row.cover
      return [{ id: row.id, title: row.title, artist: row.artist, album: row.album, cover, duration: row.duration,
        tags: row.tags, description: row.description, customMarkdown: row.customMarkdown, media: local?.key,
        playbackUrl: local ? publicPlaybackUrl('music', row.id, `library/${local.key}`) : undefined }]
    })
    const trackTagCategories: unknown = existsSync(musicDLTagsFile) ? JSON.parse(readFileSync(musicDLTagsFile, 'utf8')) : []
    if (!isTagCategories(trackTagCategories)) throw new Error('音乐标签分类格式无效')
    const musicTagCategories = groupTags(trackTagCategories, tracks.flatMap((track) => track.tags ?? []))
    const publicMusicIds = new Set<string>(tracks.map((track) => track.id))
    const musicOrder = orders.music?.filter((id) => publicMusicIds.has(id))
    const radio: unknown = existsSync(radioFile) ? JSON.parse(readFileSync(radioFile, 'utf8')) : { shows: [] }
    if (!isRadioLibrary(radio)) throw new Error('电台索引格式无效')
    const radioShows = radio.shows.map(({ feedUrl: _feed, sourceMarkdown: _sourceMarkdown, ...show }) => {
      const episode = show.episodes[0]
      const local = localRadioAudio(show.id, episode?.audioUrl)
      if (local) registerLocal(local)
      const episodes = episode ? [{ ...episode,
        playbackUrl: local ? publicPlaybackUrl('radio', show.id, episode.audioUrl) : undefined }] : []
      const cover = local ? registerLocalCover(show.cover, local, 'radio') ?? '' : show.cover
      return { ...show, cover, episodes }
    })
    const radioCategories: unknown = existsSync(radioTagsFile) ? JSON.parse(readFileSync(radioTagsFile, 'utf8')) : []
    if (!isTagCategories(radioCategories)) throw new Error('电台标签分类格式无效')
    const radioTagCategories = groupTags(radioCategories, radioShows.flatMap((show) => show.tags ?? []))
    const space = spaceIndex(existsSync(spaceFile) ? JSON.parse(readFileSync(spaceFile, 'utf8')) : { root: [] })
    const websites = space.websites.flatMap((website) => {
      const url = websiteUrl(website.url)
      return url ? [{ ...website, url: url.href, icon: websiteUrl(website.icon)?.href ?? '' }] : []
    })
    const categories: unknown = existsSync(spaceTagsFile) ? JSON.parse(readFileSync(spaceTagsFile, 'utf8')) : []
    if (!isTagCategories(categories)) throw new Error('网站标签分类格式无效')
    const tagCategories = groupTags(categories, websites.flatMap((website) => website.tags))
    const libraries = new Map<string, LibrarySnapshot>([
      ['music.json', music],
      ['musicdl-tracks.json', { tracks, tagCategories: musicTagCategories, ...(musicOrder?.length ? { order: musicOrder } : {}) }],
      ['radio.json', { shows: orderResources(radioShows, orders.radio), tagCategories: radioTagCategories }],
      ['space.json', { websites: orderResources(websites, orders.space), tagCategories }],
    ])
    const publicTags = {
      music: new Map<string, string[]>(tracks.map(({ id, tags }) => [id, tags ?? []])),
      radio: new Map<string, string[]>(radioShows.map(({ id, tags }) => [id, tags ?? []])),
      video: new Map(music.tracks.map((track) => [videoCategoryItemId(track), track.tags ?? []])),
      space: new Map(websites.map(({ id, tags }) => [id, tags])),
      videos: new Map<string, string[]>(),
      literature: new Map<string, string[]>(),
      games: new Map<string, string[]>(),
    }

    for (const { module, treeFile, categoriesFile } of workSources) {
      const isFilm = module === 'videos'
      const tree: unknown = isFilm || existsSync(treeFile) ? JSON.parse(readFileSync(treeFile, 'utf8')) : { root: [] }
      const categories: unknown = existsSync(categoriesFile) ? JSON.parse(readFileSync(categoriesFile, 'utf8')) : []
      const { label, coverCategory } = workCollections[module]
      if (!record(tree) || !Array.isArray(tree.root)) throw new Error(`${label}索引格式无效`)
      if (!isTagCategories(categories)) throw new Error(`${label}标签分类格式无效`)
      const publicCategories = categories
      const countryTags = new Set(publicCategories.flatMap(({ name, tags }) => ['国家', '地区', '国家/地区'].includes(name) ? tags : []))
      const covers = photos[coverCategory]
      const coverRows = new Map<string, Row>()
      if (Array.isArray(covers)) for (const row of covers) {
        if (record(row) && !['path', 'thumb', 'preview'].some((key) => privateSet.has(normalized(row[key])))) coverRows.set(normalized(row.path), row)
      }
      const entries: WorkLibraryData = isFilm ? { films: [] } : { works: [] }

      function visit(nodes: unknown[]) {
        for (const node of nodes) {
          if (!record(node)) continue
          if (node.type === 'note' && text(node.id) && text(node.title)) {
            const tags = [...new Set(strings(node.tags))]
            const row = coverRows.get(normalized(node.coverImage))
            const poster = (row ? indexedPoster(row, coverCategory) : null) ?? customUrlPoster(node)
            const storedContent = text(node.content)
            const coverVersion = createHash('sha256').update(text(node.coverImage)).digest('hex')
            const contentFields = (overview: string) => {
              const editable = node.customBodySaved === true ? storedContent : withSourceOverview(storedContent, overview)
              return {
                cloudEdit: {
                  coverVersion,
                  revision: createHash('sha256').update(editable).digest('hex'),
                  ...(editable ? { inlineContent: editable } : {}),
                },
                customMarkdown: workMarkdown(storedContent, node.customBodySaved === true ? '' : overview),
              }
            }
            const work = { id: text(node.id), title: text(node.title), tags }

            if ('films' in entries) {
              const catalog = catalogSource(node.catalogSource, module)
              const tmdbData = record(node.tmdb) ? node.tmdb : null
              const provider = activeFilmProvider({ tmdb: tmdbData, catalogSource: catalog, filmSourceProvider: node.filmSourceProvider })
              const filmCatalog = isFilmCatalogSource(catalog) && catalog.provider === provider ? catalog : null
              const tmdb = provider === 'tmdb' ? tmdbData : null
              const countries = filmCatalog?.countries ?? (tmdb ? filmRegions(strings(tmdb.countries), strings(tmdb.countryCodes)) : [])
              const languages = filmCatalog?.languages ?? (tmdb ? filmLanguages(strings(tmdb.languages)) : [])
              const genres = filmCatalog?.genres ?? strings(tmdb?.genres)
              const source: Film['source'] = filmCatalog ? {
                title: filmCatalog.title, originalTitle: filmCatalog.originalTitle, overview: filmCatalog.overview, releaseDate: filmCatalog.date,
                genres, countries, languages, duration: filmCatalog.duration,
                credits: filmCatalog.authors.map((name) => ({ name, job: '导演' })),
              } : tmdb ? {
                title: text(tmdb.title), originalTitle: text(tmdb.originalTitle), overview: text(tmdb.overview),
                releaseDate: text(tmdb.releaseDate), genres, countries, languages,
                duration: typeof tmdb.duration === 'number' && tmdb.duration > 0 ? tmdb.duration : null,
                credits: Array.isArray(tmdb.credits) ? tmdb.credits.flatMap((person) => record(person) && text(person.name) && text(person.job)
                  ? [{ name: text(person.name), job: text(person.job) }] : []) : [],
              } : null
              const kind = kinds.find((value) => tags.includes(value)) || (filmCatalog ? filmCatalogKinds[filmCatalog.mediaType] : tmdb ? tmdb.mediaType === 'tv' ? '电视剧' : '电影' : '其它')
              const tmdbUrl = tmdb && ['movie', 'tv'].includes(text(tmdb.mediaType)) && typeof tmdb.id === 'number'
                && Number.isSafeInteger(tmdb.id) && tmdb.id > 0 && tmdb.id <= 2147483647
                ? `https://www.themoviedb.org/${tmdb.mediaType}/${tmdb.id}` : null
              entries.films.push({
                ...work, ...contentFields(source?.overview ?? ''), kind, poster: poster || (filmCatalog ? !text(node.coverImage) ? filmCatalog.cover : null : tmdbPoster(node)),
                country: tags.find((tag) => countryTags.has(tag)) || countries[0] || '',
                status: tags.find((tag) => statuses.has(tag)) || '',
                source,
                ...(filmCatalog ? { catalogSource: filmCatalog } : {}),
                ...(tmdbUrl ? { tmdbUrl } : {}),
              })
            } else {
              const source = catalogSource(node.catalogSource, module)
              entries.works.push({
                ...work, ...contentFields(source?.overview ?? ''),
                poster: poster || (!text(node.coverImage) ? source?.cover ?? null : null),
                ...(source ? { catalogSource: source } : {}),
                ...(module === 'games' && source && 'platforms' in source ? { platforms: source.platforms } : {}),
              })
            }
          }
        }
      }
      visit(tree.root)
      const works = libraryWorks(entries)
      entries.tagCategories = groupTags(publicCategories, works.flatMap((work) => work.tags))
      publicTags[module] = new Map(works.map(({ id, tags }) => [id, tags]))
      if ('films' in entries) entries.films = orderResources(entries.films, orders[module])
      else entries.works = orderResources(entries.works, orders[module])
      libraries.set(`${module}.json`, entries)
    }
    // 公布的索引和解锁后的索引使用同一份归一化资料，按类别决定各自可见的条目。
    const publicCategories: ResourceCategoryIndex = {}
    const fullCategories: ResourceCategoryIndex = {}
    const favorites = readResourceFavorites(root)
    const visible = new Map(libraries)
    const allFiles = new Map([...media].map(([name, file]) => ['library/' + name, file]))
    const sealed = createProtectedExport(root, 'library', allFiles, cacheDirectory)
    const fileName = (scope: Exclude<ResourceCategoryScope, 'photos'>) => scope === 'music' ? 'musicdl-tracks.json'
      : scope === 'video' ? 'music.json' : scope + '.json'

    function selectScope(scope: Exclude<ResourceCategoryScope, 'photos'>, includes: (id: string) => boolean):
      MusicData | MusicDLTrackLibrary | RadioLibrary | SpaceLibraryData | WorkLibraryData {
      const filename = fileName(scope)
      if (scope === 'video') {
        const tracks = music.tracks.filter((track) => includes(videoCategoryItemId(track)))
        return { tracks, tagCategories: groupTags(music.tagCategories ?? [], tracks.flatMap(({ tags }) => tags ?? [])) }
      }
      if (scope === 'music') {
        const data = libraries.get(filename) as MusicDLTrackLibrary
        const tracks = data.tracks.filter(({ id }) => includes(id))
        return { tracks, order: data.order?.filter(includes),
          tagCategories: groupTags(data.tagCategories ?? [], tracks.flatMap(({ tags }) => tags ?? [])) }
      }
      if (scope === 'radio') {
        const data = libraries.get(filename) as RadioLibrary
        const shows = data.shows.filter(({ id }) => includes(id))
        return { shows, tagCategories: groupTags(data.tagCategories ?? [], shows.flatMap(({ tags }) => tags ?? [])) }
      }
      if (scope === 'space') {
        const data = libraries.get(filename) as SpaceLibraryData
        const websites = data.websites.filter(({ id }) => includes(id))
        return { websites,
          tagCategories: groupTags(data.tagCategories, websites.flatMap(({ tags }) => tags)) }
      }
      const data = libraries.get(filename) as WorkLibraryData
      const tags = groupTags(data.tagCategories ?? [], libraryWorks(data).filter(({ id }) => includes(id)).flatMap(({ tags }) => tags))
      return 'films' in data ? { ...data, tagCategories: tags, films: data.films.filter(({ id }) => includes(id)) }
        : { ...data, tagCategories: tags, works: data.works.filter(({ id }) => includes(id)) }
    }

    function protectedCategoryCover(category: ResourceCategory, data: ReturnType<typeof selectScope>) {
      if (category.cover || category.coverPreview) return category.coverPreview
      const resources = 'tracks' in data ? orderResources(data.tracks.map((track) => ({
        id: 'artist' in track ? track.id : videoCategoryItemId(track), cover: track.cover,
      })), 'order' in data ? data.order : undefined)
        : 'shows' in data ? data.shows
        : 'websites' in data ? data.websites.map(({ id, icon }) => ({ id, cover: icon }))
        : libraryWorks(data).map(({ id, poster }) => ({ id, cover: poster && workCoverSource(poster, true) }))
      return categoryResourceCover(category, resources)
    }

    function categoryCoverFile(key: string) {
      return localPublicationFile(root, publicationObjectKey(key, privateSet))
    }

    for (const scope of resourceCategoryScopes) {
      if (scope === 'photos') continue
      const categories = storedCategories[scope]
      if (!categories?.length) continue
      const locked = protectedMembers(categories)
      const hasLocked = categories.some(({ group }) => group)
      if (hasLocked) visible.set(fileName(scope), selectScope(scope, (id) => !locked.has(id)))
      const sharedGroups = (libraries.get(fileName(scope)) as { tagCategories?: TagCategory[] }).tagCategories ?? []
      const full = categories.map(({ id, title, content, cover, items, coverItemId, coverPosition, itemOrder, tagCategories, group }) => {
        const renditions = cover ? categoryCoverRenditions(cover, privateSet) : null
        const thumb = renditions ? categoryCoverFile(renditions.thumbnail) : undefined
        const preview = renditions ? categoryCoverFile(renditions.preview) : undefined
        if (thumb) media.set(`media/${cover}`, { source: thumb, size: statSync(thumb).size, mime: 'image/webp' })
        const coverPreview = preview ? register(preview) : thumb ? undefined : publicObjectUrl(mediaBase, renditions?.preview)
        const tags = publicTags[scope]
        const members = items.filter((item) => tags.has(item))
        return {
          id, title, cover: thumb || coverPreview ? cover : null, items: members,
          ...(coverPreview ? { coverPreview } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(coverItemId && members.includes(coverItemId) ? { coverItemId } : {}),
          ...(coverPosition ? { coverPosition } : {}),
          ...(itemOrder !== undefined ? { itemOrder: itemOrder.filter((item) => tags.has(item)) } : {}),
          ...(tagCategories !== undefined ? { tagCategories: groupTags(group ? tagCategories : sharedGroups,
            members.flatMap((item) => tags.get(item) ?? []), Boolean(group)) } : {}),
        }
      })
      fullCategories[scope] = full
      // Include covers registered while projecting this scope before sealing its categories.
      for (const [name, file] of media) allFiles.set('library/' + name, file)
      publicCategories[scope] = full.map((category, index): ResourceCategory => {
        const group = categories[index].group
        if (group) {
          const members = new Set(category.items)
          const data = selectScope(scope, (id) => members.has(id))
          const coverPreview = protectedCategoryCover(category, data)
          const favoriteIds = (favorites[scope] ?? []).filter((id) => members.has(id))
          sealed.seal(scope, category.id, group, { ...category, coverPreview }, { ...data, favoriteIds },
            ({ dek_id }) => cloudCategoryAssets(data, group, dek_id))
          return { id: category.id, title: '加密类别', cover: null, items: [], locked: true }
        }
        if (!hasLocked) return category
        const items = category.items.filter((id) => !locked.has(id))
        const members = new Set(items)
        return { ...category, items, coverItemId: category.coverItemId && members.has(category.coverItemId) ? category.coverItemId : undefined,
          itemOrder: category.itemOrder?.filter((id) => members.has(id)),
          tagCategories: category.tagCategories && groupTags(category.tagCategories, items.flatMap((id) => publicTags[scope].get(id) ?? [])),
        }
      })
    }
    libraries.set('resource-categories.json', fullCategories)
    visible.set('resource-categories.json', publicCategories)
    const publicFavorites: ResourceFavorites = {}
    for (const scope of resourceCategoryScopes) {
      if (scope === 'photos') continue
      const snapshot = visible.get(fileName(scope))
      if (snapshot) Object.assign(snapshot, { cloudOrderVersion: orderVersion(orders[scope]) })
      const selected = new Set(favorites[scope] ?? [])
      if (!selected.size || !snapshot) continue
      const data = snapshot as ReturnType<typeof selectScope>
      const ids = 'tracks' in data ? data.tracks.map((track) => scope === 'video' ? videoCategoryItemId(track as LibraryVideo) : track.id)
        : 'shows' in data ? data.shows.map(({ id }) => id)
        : 'websites' in data ? data.websites.map(({ id }) => id)
        : libraryWorks(data).map(({ id }) => id)
      const published = [...new Set(ids.filter((id) => selected.has(id)))]
      if (published.length) publicFavorites[scope] = published
    }
    visible.set('resource-favorites.json', publicFavorites)
    sealed.finish()
    // 有加密类别时，依据公开索引的实际引用筛选静态媒体。
    const retained = sealed.envelopes.size ? referencedMedia([...visible.values()], allFiles) : null
    const publicMedia = new Map([...media].filter(([name]) => {
      const key = 'library/' + name
      return !hostedAv.has(key) && (!retained || retained.has(key))
    }))
    snapshot = { libraries: visible, media: publicMedia, full: libraries, allMedia: media, sealed, version }
    return snapshot
  }

  async function serve(req: IncomingMessage, res: ServerResponse, next: () => void, preview = false) {
    if (!['GET', 'HEAD'].includes(req.method || '')) { next(); return }
    const key = new URL(req.url || '/', 'http://localhost').pathname.slice(1)
    try {
      const isSettings = key === siteSettingsName
      const library = isSettings && !preview ? undefined : load()
      if (preview && library?.sealed.envelopes.size && !await adminCategoryPreview(backend, req)) {
        res.statusCode = 403; res.end(); return
      }
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      const data = isSettings ? readSiteSettings() : (preview ? library?.full : library?.libraries)?.get(key)
      if (data) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data))
        return
      }
      const file = (preview ? library?.allMedia : library?.media)?.get(key)
      if (!file) { res.statusCode = 404; res.end(); return }
      res.setHeader('Content-Type', file.mime)
      if (file.seekable) res.setHeader('Accept-Ranges', 'bytes')
      let range: { start: number; end: number } | null = null
      if (req.method === 'GET' && file.seekable && req.headers.range) {
        range = mediaRange(req.headers.range, file.size)
        if (!range) {
          res.statusCode = 416
          res.setHeader('Content-Range', `bytes */${file.size}`)
          res.end()
          return
        }
        res.statusCode = 206
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${file.size}`)
      }
      res.setHeader('Content-Length', range ? range.end - range.start + 1 : file.size)
      if (req.method === 'HEAD') { res.end(); return }
      const stream = createReadStream(file.source, range ?? undefined)
      stream.on('error', () => res.destroy())
      res.once('close', () => stream.destroy())
      stream.pipe(res)
    } catch (error) {
      console.error('Library source:', error)
      res.statusCode = 500
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: '收藏资料读取失败，请检查数据文件。' }))
    }
  }

  return {
    name: 'maers-library-source',
    configResolved(config) {
      cacheDirectory = config.command === 'build' && config.build.write ? buildCache : undefined
    },
    configureServer(server) {
      server.middlewares.use('/library/', serve)
      server.middlewares.use('/api/private/media/category-preview/library/', (req, res, next) => void serve(req, res, next, true))
      server.middlewares.use('/category-protected/', (req, res, next) => {
        if (/^\/photos(?:\/|-assets\/)/.test(req.url || '')) { next(); return }
        try { load().sealed.serve(req, res, next) }
        catch { res.statusCode = 500; res.end() }
      })
      // Watch the data directory so the first settings save is detected too.
      const coverRoots = ['musiccovers', 'radiocovers', 'videocovers'].map((folder) => path.join(root, 'photos', 'images', folder))
      server.watcher.add([...files, ...coverRoots, path.dirname(siteSettingsFile)])
      const watched = new Set(files.map((file) => path.resolve(file).toLowerCase()))
      const favoritePath = path.resolve(favoritesFile).toLowerCase()
      const settingsPaths = new Set([siteSettingsFile, siteViewTextFile].map((file) => path.resolve(file).toLowerCase()))
      const watchedDirectories = coverRoots.map((directory) => directory.toLowerCase() + path.sep)
      const invalidate = (file: string) => {
        const absolute = path.resolve(file).toLowerCase()
        if (!watched.has(absolute) && !watchedDirectories.some((directory) => absolute.startsWith(directory))) return
        if (!settingsPaths.has(absolute)) snapshot = null
        notifyPublicDataChanged(server, absolute === favoritePath ? resourceFavoritesChangedEvent : undefined)
      }
      for (const event of ['change', 'add', 'unlink'] as const) server.watcher.on(event, invalidate)
      server.httpServer?.once('close', () => {
        for (const event of ['change', 'add', 'unlink'] as const) server.watcher.off(event, invalidate)
      })
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/private/media/category-preview/library/', (req, res, next) => void serve(req, res, next, true))
    },
    generateBundle() {
      const library = buildSnapshot = load()
      this.emitFile({ type: 'asset', fileName: `library/${siteSettingsName}`, source: JSON.stringify(readSiteSettings()) })
      for (const [name, data] of library.libraries) this.emitFile({ type: 'asset', fileName: `library/${name}`, source: JSON.stringify(data) })
      for (const [fileName, data] of library.sealed.envelopes) this.emitFile({ type: 'asset', fileName, source: JSON.stringify(data) })
    },
    writeBundle(output) {
      if (!output.dir) throw new Error('收藏资料构建需要目录输出')
      const destination = path.resolve(output.dir, 'library')
      mkdirSync(path.join(destination, 'media'), { recursive: true })
      const library = buildSnapshot ?? load()
      for (const [name, file] of library.media) {
        const target = path.join(destination, name)
        mkdirSync(path.dirname(target), { recursive: true })
        copyFileSync(file.source, target)
      }
      library.sealed.write(output.dir)
    },
  }
}
