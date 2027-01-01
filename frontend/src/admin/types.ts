/** 管理后台来源查询、连接实测和内容详情使用的数据结构。 */

import type { CatalogSource, CoverAsset } from '@/lib/catalog-source'

export type CoverSelection = {
  filePath: string
  kind: 'poster' | 'backdrop'
  width: number
  height: number
  size: string
  previewSize: string
}

export type TmdbItem = {
  id: number
  mediaType: 'movie' | 'tv'
  title: string
  originalTitle: string
  overview: string
  releaseDate: string
  url: string
  genres: string[]
  countries: string[]
  countryCodes?: string[]
  languages?: string[]
  duration: number | null
  credits?: { name: string; job: string }[]
  cover: CoverSelection | null
}

export type TmdbResult = Pick<TmdbItem, 'id' | 'mediaType' | 'title' | 'originalTitle' | 'overview' | 'releaseDate' | 'url'> & { coverUrl: string | null }
export type SearchResponse = { results: TmdbResult[]; page: number; totalPages: number; totalResults: number }
export type TmdbCover = Omit<CoverSelection, 'size'> & {
  language: string | null
  format: string
  previewUrl: string
  variants: { size: string; url: string }[]
}
export type DetailResponse = { item: TmdbItem; covers: TmdbCover[] }
export type CatalogDetailResponse = { item: CatalogSource; covers: CoverAsset[] }
export type TokenStatus = { configured: boolean; source: 'local' | 'environment' | null; localConfigured: boolean }
export type TokenConnection = { status: TokenStatus | null; error?: string }
export type TmdbStatus = TokenStatus
export type ProbeResult = { ok: boolean; elapsedMs: number; checkedAt: string; message: string }

export type WorkNode = {
  id: string
  type: string
  title: string
  coverImage?: string
  tmdb?: TmdbItem | null
  catalogSource?: CatalogSource
  platforms?: string[]
  filmSourceProvider?: 'tmdb' | 'wmdb' | 'neodb'
  tags?: string[]
}

export type CustomDocument = {
  id: string
  title: string
  tags: string[]
  coverImage: string
  content: string
  revision: string
}

export function publicWorkNodes(nodes: WorkNode[]): WorkNode[] {
  return nodes.filter((node) => node.type === 'note').map((node) => {
    const platforms = node.platforms ?? (node.catalogSource && 'platforms' in node.catalogSource ? node.catalogSource.platforms : undefined)
    return platforms !== undefined ? { ...node, platforms } : node
  })
}

export function tmdbImage(cover: CoverSelection | TmdbCover, size?: string) {
  return `https://image.tmdb.org/t/p/${size || cover.previewSize}${cover.filePath}`
}
