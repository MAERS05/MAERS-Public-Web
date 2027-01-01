/** 指定各类资源可搜索的字段，让管理后台和观看端匹配一致。 */

import { photoDisplayName } from './photo-name.ts'

type SearchPart = string | null | undefined | readonly string[]

function joinSearch(...parts: SearchPart[]) {
  const values: string[] = []
  for (const part of parts) {
    if (typeof part === 'string') {
      if (part) values.push(part)
    } else if (part) {
      for (const value of part) if (value) values.push(value)
    }
  }
  return values.join(' ')
}

export const searchLabels = {
  photos: '搜索照片、日期或标签',
  music: '搜索歌曲、专辑、艺人或标签',
  radio: '搜索单集、频道、作者或标签',
  video: '搜索视频或标签',
  space: '搜索网站名称、网址或标签',
} as const

export function workSearchLabel(titleField: string) {
  return `搜索${titleField}或标签`
}

export function photoSearchText(photo: { name: string; date?: string | null; tags?: readonly string[] }) {
  return joinSearch(photoDisplayName(photo.name), photo.name, photo.date, photo.tags)
}

export function musicSearchText(track: { title?: string; artist?: string; artists?: string; album?: string; tags?: readonly string[] }) {
  return joinSearch(track.title, track.artist, track.artists, track.album, track.tags)
}

export function radioSearchText(show: { title?: string; author?: string; tags?: readonly string[]; episodes?: readonly { title: string }[] }) {
  return joinSearch(show.episodes?.[0]?.title, show.title, show.author, show.tags)
}

export function videoSearchText(video: {
  title?: string; tags?: readonly string[]
  bvid?: string; url?: string; media?: string
}) {
  return joinSearch(video.title, video.tags, video.bvid, video.url, video.media)
}

export function websiteSearchText(website: { name?: string; url?: string; tags?: readonly string[] }) {
  return joinSearch(website.name, website.url, website.tags)
}

export function workSearchText(work: { title?: string; tags?: readonly string[] }) {
  return joinSearch(work.title, work.tags)
}
