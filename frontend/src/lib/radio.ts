/** 电台频道、单集标识与索引校验，构建和播放入口遵循同一规则。 */

import { localMediaCover, localMediaFile } from './audiovisual.ts'
import { websiteUrl } from './space.ts'
import { isTagCategories, type TagCategory } from './tag-categories.ts'

export const radioSources = { ximalaya: '喜马拉雅', neodb: 'NeoDB', itunes: 'iTunes', local: '自建' } as const
export type RadioSource = keyof typeof radioSources

export type RadioEpisode = {
  id: string
  title: string
  url: string
  audioUrl: string
  playbackUrl?: string
  duration: number | null
  playable?: boolean
}

type RadioEpisodePage = { episodes: RadioEpisode[]; hasMore: boolean }
export type RadioEpisodeCatalog = 'ximalaya' | 'neodb' | 'feed' | 'itunes'
export type RadioSourceEpisodes = RadioEpisodePage & { catalog: RadioEpisodeCatalog }
export type RadioEpisodeSelection = { id: string; page: number; catalog: RadioEpisodeCatalog }
export type RadioShow = {
  episodes: RadioEpisode[]
  id: string
  kind: 'podcast' | 'audiobook'
  source: RadioSource
  title: string
  author: string
  cover: string
  url: string
  customMarkdown: string
  sourceMarkdown?: string
  tags?: string[]
  feedUrl?: string
}
export type RadioSourceShow = RadioShow & { sourceGenres?: string[]; sourceTags?: string[] }
export type RadioLibrary = { shows: RadioShow[]; tagCategories?: TagCategory[] }

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const link = (value: unknown) => value === '' || Boolean(websiteUrl(value))
const count = (value: unknown) => value === null || typeof value === 'number' && Number.isInteger(value) && value >= 0
const localRadioPrefix = 'podcast:local:'
const numericIdentity = /^[1-9][0-9]{0,19}$/
const episodeIdentity = /^[A-Za-z0-9_-]{1,80}$/

export function radioSourceId(id: string) {
  return id.split(':', 3).slice(1).join(':')
}

export function radioEpisodeEntryId(showId: string, episodeId: string) {
  return `${showId.split(':', 3).join(':')}:${episodeId}`
}

export function isRadioEpisodeEntryId(id: string, episode: string) {
  const parts = id.split(':')
  const [kind, source, channel = '', selected] = parts
  // 自建节目的文件、条目和单集复用同一个上传编号。
  if (source === 'local') return parts.length === 3 && kind === 'podcast' && channel === episode && /^[a-f0-9]{32}$/.test(channel)
  if (parts.length !== 4 || selected !== episode || !episodeIdentity.test(episode)) return false
  return source === 'ximalaya'
    ? (kind === 'podcast' || kind === 'audiobook') && numericIdentity.test(channel) && numericIdentity.test(episode)
    : kind === 'podcast' && (source === 'neodb' || source === 'itunes') && episodeIdentity.test(channel)
}

export function sameRadioEpisode(left: RadioEpisode, right: RadioEpisode) {
  return left.id === right.id || Boolean(left.audioUrl && left.audioUrl === right.audioUrl)
}

export function radioEpisodeTitle(show: Pick<RadioShow, 'title' | 'episodes'>) {
  return show.episodes[0]?.title.trim() || show.title
}

export function localRadioAudio(id: string, url: unknown) {
  if (!id.startsWith(localRadioPrefix) || typeof url !== 'string' || !url.startsWith('library/')) return null
  return localMediaFile('audio', url.slice('library/'.length), id.slice(localRadioPrefix.length))
}

function hasRadioEpisodes(value: unknown, localId?: string): value is { episodes: RadioEpisode[] } {
  return record(value) && Array.isArray(value.episodes) && value.episodes.every((episode) =>
    record(episode) && typeof episode.id === 'string' && typeof episode.title === 'string'
    && (localId === undefined ? link(episode.url) && link(episode.audioUrl)
      : episode.url === '' && Boolean(localRadioAudio(localId, episode.audioUrl)))
    && count(episode.duration) && (episode.playable === undefined || typeof episode.playable === 'boolean'))
}

export function isRadioShow(value: unknown): value is RadioShow {
  if (!record(value) || (value.kind !== 'podcast' && value.kind !== 'audiobook')
    || typeof value.source !== 'string' || !Object.hasOwn(radioSources, value.source)
    || typeof value.id !== 'string' || typeof value.title !== 'string' || typeof value.author !== 'string'
    || typeof value.customMarkdown !== 'string'
    || (value.tags !== undefined && (!Array.isArray(value.tags) || !value.tags.every((tag) => typeof tag === 'string')))
    || (value.feedUrl !== undefined && !websiteUrl(value.feedUrl))) return false
  const { id, kind, source } = value
  if (source === 'local') {
    return kind === 'podcast' && value.url === ''
      && (value.cover === '' || Boolean(localMediaCover('audio', value.cover, id.slice(localRadioPrefix.length))))
      && hasRadioEpisodes(value, id) && value.episodes.length === 1
      && isRadioEpisodeEntryId(id, value.episodes[0].id)
  }
  return link(value.cover) && Boolean(websiteUrl(value.url)) && hasRadioEpisodes(value)
    && value.episodes.length === 1
    && id.startsWith(`${kind}:${source}:`) && isRadioEpisodeEntryId(id, value.episodes[0].id)
}

export function isRadioLibrary(value: unknown): value is RadioLibrary {
  return record(value) && Array.isArray(value.shows) && value.shows.every(isRadioShow)
    && (value.tagCategories === undefined || isTagCategories(value.tagCategories))
}
