/** 索引中的影视、游戏、书单和视频结构，以及作品正文和封面取值规则。 */

import type { CatalogSource, CoverAsset } from './catalog-source.ts'
import type { VideoSource } from './audiovisual.ts'

export type LibraryVideo = {
  id: string
  title: string
  cover?: string | null
  tags?: string[]
  customMarkdown?: string
  playbackUrl?: string
} & VideoSource

export type MusicData = {
  tracks: LibraryVideo[]
  tagCategories?: import('./tag-categories.ts').TagCategory[]
}

export type FilmSource = {
  title: string
  originalTitle: string
  overview: string
  releaseDate: string
  genres: string[]
  countries: string[]
  languages: string[]
  duration: number | null
  credits: { name: string; job: string }[]
}

export type Work = {
  id: string
  title: string
  tags: string[]
  poster: CoverAsset | null
  customMarkdown: string
  platforms?: string[]
  source?: FilmSource | null
  tmdbUrl?: string
  catalogSource?: CatalogSource
  cloudEdit?: { coverVersion: string; revision?: string; inlineContent?: string }
}

export function workMarkdown(body: string, overview = '') {
  const markdown = body.trim()
  const introduction = overview.trim()
  if (!introduction || markdown.replaceAll('\r\n', '\n').includes(introduction.replaceAll('\r\n', '\n'))) return markdown
  return markdown ? `${introduction}\n\n${markdown}` : introduction
}

export function workCoverSource(poster: CoverAsset, large = false) {
  return large || poster.src.startsWith('library/media/') ? poster.src : poster.thumb
}

export type Film = Work & {
  kind: string
  country: string
  status: string
  source: FilmSource | null
}

type WorkTags = { tagCategories?: import('./tag-categories.ts').TagCategory[] }
export type WorkLibraryData = WorkTags & ({ films: Film[] } | { works: Work[] })

export function isWorkLibraryData(value: unknown): value is WorkLibraryData {
  return value !== null && typeof value === 'object'
    && (('films' in value && Array.isArray(value.films)) || ('works' in value && Array.isArray(value.works)))
}

export function libraryWorks(data: WorkLibraryData): Work[] {
  return 'films' in data ? data.films : data.works
}
