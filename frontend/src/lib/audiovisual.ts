/** 管理、播放和构建共用的音乐与视频条目格式、来源标识和链接校验。 */

import { isTagCategories, type TagCategory } from './tag-categories.ts'

export const bilibiliEndpoint = '/catalog/bilibili'
export const bilibiliName = '哔哩哔哩'
export const bilibiliVideoUrl = (bvid: string) => `https://www.bilibili.com/video/${bvid}/`
export function bilibiliVideoId(value: string) {
  if (/^BV[0-9A-Za-z]{10}$/.test(value)) return value
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol) || !['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(url.hostname)) return null
    return /^\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/.exec(url.pathname)?.[1] ?? null
  } catch { return null }
}
export const youtubeVideoUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`
export const ytdlpEndpoint = '/catalog/ytdlp'
export const musicDLEndpoint = '/catalog/musicdl'
export const localMediaTypes = {
  audio: { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac',
    ogg: 'audio/ogg', opus: 'audio/ogg', webm: 'audio/webm' },
  video: { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg' },
} as const
export type LocalMediaKind = keyof typeof localMediaTypes

export function localMediaFile(kind: LocalMediaKind, value: unknown, identity?: string) {
  if (typeof value !== 'string') return null
  const match = /^(audio|video)s?\/([a-f0-9]{32})\.([a-z0-9]+)$/.exec(value)
  const types: Record<string, string> = localMediaTypes[kind]
  if (!match || match[1] !== kind || (identity !== undefined && match[2] !== identity) || !Object.hasOwn(types, match[3])) return null
  return { key: value, storageKey: `${kind}s/${match[2]}.${match[3]}`, mime: types[match[3]] }
}

export function localMediaCover(kind: LocalMediaKind, value: unknown, identity?: string): string | null {
  if (typeof value !== 'string') return null
  const match = /^library\/(audio|video)s\/([a-f0-9]{32})\.webp$/.exec(value)
  return match && match[1] === kind && (identity === undefined || match[2] === identity) ? value : null
}

export const musicDLSources = { netease: '网易云音乐', qq: 'QQ 音乐', apple: 'Apple Music', spotify: 'Spotify' } as const
export type MusicDLSource = keyof typeof musicDLSources
export const musicQualities = { standard: '标准', high: '高', lossless: '无损' } as const
export type MusicQuality = keyof typeof musicQualities

export function isMusicQuality(value: unknown): value is MusicQuality {
  return typeof value === 'string' && Object.hasOwn(musicQualities, value)
}

export type MediaTextFields = { description?: string; customMarkdown?: string }
export type MusicDLTrack = {
  id: `${MusicDLSource | 'local'}:${string}`; title: string; artist: string; album: string; cover: string; duration?: number; preview?: string; tags?: string[]; media?: string
  playbackUrl?: string
} & MediaTextFields
export type MusicDLTrackLibrary = { tracks: MusicDLTrack[]; order?: string[]; tagCategories?: TagCategory[] }
export type MusicDLSearchResult = {
  results: MusicDLTrack[]; unavailable: MusicDLSource[]; fullAudioUrls?: Record<string, string>
  nextPages?: Partial<Record<MusicDLSource, number>>
}
export type VideoSource = { bvid: string; url?: never; media?: never }
  | { bvid?: never; url: string; media?: never }
  | { bvid?: never; url?: never; media: string }
export type ExternalVideoPreview = { url: string; title: string; cover: string; duration: number | null; warning?: string; description?: string; author?: string }

export function musicDLSourceName(id: MusicDLTrack['id']) {
  return id.startsWith('local:') ? '自建' : musicDLSources[id.slice(0, id.indexOf(':')) as MusicDLSource]
}

export function audioCount(entries: readonly unknown[]) {
  return `${entries.length} 首单曲`
}

export function audioTimeLabel(seconds: number) {
  const elapsed = Math.floor(seconds)
  return `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`
}

const musicDLSourceRules = {
  netease: {
    id: /^[1-9][0-9]{0,19}$/,
    link: 'https://music.163.com/song?id=',
    cover: /^https:\/\/p[0-9]+\.music\.126\.net\/[A-Za-z0-9_=-]+\/[0-9]+\.(?:jpe?g|png|webp)$/,
    audioHost: /^m[0-9]+(?:c[0-9]+)?\.music\.126\.net$/,
    audioPath: /\.(?:mp3|m4a|aac|flac)$/,
  },
  qq: {
    id: /^[A-Za-z0-9]{1,30}$/,
    link: 'https://y.qq.com/n/ryqq/songDetail/',
    cover: /^https:\/\/y\.gtimg\.cn\/music\/photo_new\/T002R800x800M000[A-Za-z0-9]{1,30}\.jpg$/,
    audioHost: /^[a-z0-9-]+\.stream\.qqmusic\.qq\.com$/,
    audioPath: /\.(?:mp3|m4a|flac|ogg)$/,
  },
  apple: {
    id: /^[1-9][0-9]{0,19}$/,
    link: 'https://music.apple.com/us/song/',
    cover: /^https:\/\/is[0-9]+(?:-ssl)?\.mzstatic\.com\/image\/thumb\/[A-Za-z0-9%._,/=-]+\.(?:jpe?g|png|webp)$/,
    audioHost: /^audio(?:-ssl)?\.itunes\.apple\.com$/,
    audioPath: /^\/[A-Za-z0-9._%/-]+\.(?:m4a|mp3|aac)$/,
  },
  spotify: {
    id: /^[A-Za-z0-9]{22}$/,
    link: 'https://open.spotify.com/track/',
    cover: /^https:\/\/(?:i\.scdn\.co|image-cdn-ak\.spotifycdn\.com)\/image\/[0-9a-f]{40}$/,
    audioHost: /^(?:p\.scdn\.co|(?:p|audio-preview)\.spotifycdn\.com)$/,
    audioPath: /^\/mp3-preview\/[A-Za-z0-9]+$/,
  },
} satisfies Record<MusicDLSource, { id: RegExp; link: string; cover: RegExp; audioHost: RegExp; audioPath: RegExp }>

function musicDLTrackRef(id: string) {
  const [source, value, extra] = id.split(':')
  if (!value || extra !== undefined || !Object.hasOwn(musicDLSourceRules, source)) return null
  const rules = musicDLSourceRules[source as MusicDLSource]
  return rules.id.test(value) ? { source, value, rules } : null
}

export function musicDLTrackUrl(id: string) {
  const track = musicDLTrackRef(id)
  return track ? track.rules.link + track.value : null
}

export type MusicProviderTrack = { source: 'apple' | 'spotify'; id: string; url: string; embedUrl: string }

export function musicDLProviderTrack(id: string): MusicProviderTrack | null {
  const track = musicDLTrackRef(id)
  if (!track || (track.source !== 'apple' && track.source !== 'spotify')) return null
  return { source: track.source, id: track.value, url: track.rules.link + track.value,
    embedUrl: track.source === 'apple' ? `https://embed.music.apple.com/us/song/${track.value}`
      : `https://open.spotify.com/embed/track/${track.value}` }
}

export function musicDLPlaybackUrl(value: unknown, id: string) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value)) return null
  const track = musicDLTrackRef(id)
  if (!track) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && track.rules.audioHost.test(url.hostname) && track.rules.audioPath.test(url.pathname) ? url.href : null
  } catch { return null }
}

export function isMusicDLTrack(value: unknown): value is MusicDLTrack {
  if (value === null || typeof value !== 'object') return false
  const row = value as Partial<MusicDLTrack>
  if (typeof row.id !== 'string') return false
  const track = musicDLTrackRef(row.id)
  const local = row.id.startsWith('local:') && localMediaFile('audio', row.media, row.id.slice('local:'.length))
  return Boolean(track ? row.media === undefined : local)
    && typeof row.title === 'string' && Boolean(row.title.trim()) && row.title.length <= 300
    && typeof row.artist === 'string' && row.artist.length <= 500
    && typeof row.album === 'string' && row.album.length <= 300
    && typeof row.cover === 'string' && row.cover.length <= 500
    && (row.duration === undefined || (Number.isInteger(row.duration) && row.duration > 0 && row.duration <= 86400))
    && (row.tags === undefined || (Array.isArray(row.tags) && row.tags.every((tag) => typeof tag === 'string')))
    && (row.description === undefined || typeof row.description === 'string')
    && (row.customMarkdown === undefined || typeof row.customMarkdown === 'string')
    && (!row.cover || Boolean(track ? track.rules.cover.test(row.cover) : localMediaCover('audio', row.cover, row.id.slice('local:'.length))))
    && (row.preview === undefined || (typeof row.preview === 'string'
      && (track?.source === 'apple' || track?.source === 'spotify')
      && musicDLPlaybackUrl(row.preview, row.id) === row.preview))
}

export function isMusicDLTrackLibrary(value: unknown): value is MusicDLTrackLibrary {
  return value !== null && typeof value === 'object' && 'tracks' in value && Array.isArray(value.tracks) && value.tracks.every(isMusicDLTrack)
    && (!('order' in value) || (Array.isArray(value.order) && value.order.every((id) => typeof id === 'string')))
    && (!('tagCategories' in value) || isTagCategories(value.tagCategories))
}

export function youtubeVideoId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return /^https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})$/.exec(value)?.[1] ?? null
}

export function youtubeCoverUrl(value: unknown, videoId?: string): string | null {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\s\\]/.test(value)) return null
  try {
    const url = new URL(value)
    const match = /^\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp|avif)$/.exec(url.pathname)
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !/^(?:i[0-9]?\.ytimg\.com|img\.youtube\.com)$/.test(url.hostname)
      || !match || (videoId && videoId !== match[1])) return null
    url.hash = ''
    return url.href
  } catch { return null }
}

export function douyinVideoUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = /^https:\/\/www\.douyin\.com\/video\/([0-9]{19})$/.exec(value)?.[1]
  return id ? `https://www.douyin.com/video/${id}` : null
}

export function douyinCoverUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\s\\]/.test(value)) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !/^(?:[a-z0-9-]+\.)+(?:douyinpic\.com|douyinstatic\.com|byteimg\.com|pstatp\.com)$/.test(url.hostname)) return null
    url.hash = ''
    return url.href
  } catch { return null }
}

export function bilibiliCoverUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\s\\]/.test(value)) return null
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port
      || !/^(?:i\d+\.hdslb\.com|archive\.biliimg\.com)$/.test(url.hostname)) return null
    url.protocol = 'https:'
    url.hash = ''
    return url.href
  } catch { return null }
}

export function videoTags(value: unknown): string[] {
  const tags = Array.isArray(value) ? value : []
  return [...new Set(tags.filter((tag): tag is string => typeof tag === 'string').map((tag) => tag.trim()).filter(Boolean))]
}
