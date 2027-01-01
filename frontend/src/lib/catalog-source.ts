/** 影视、游戏和书单的外部来源标识、封面格式与标签元数据约定。 */

import type { WorkCollection } from './work-collections.ts'

export const sourceProviders = {
  videos: ['wmdb', 'tmdb', 'neodb'], literature: ['weread', 'douban', 'neodb'], games: ['steam', 'igdb', 'neodb'],
} as const satisfies Record<WorkCollection, readonly string[]>
export type SourceProvider = (typeof sourceProviders)[WorkCollection][number]
export type CatalogProvider = Exclude<SourceProvider, 'tmdb'>
export type TokenProvider = 'tmdb' | 'igdb' | 'weread' | 'netease' | 'qq' | 'spotify' | 'amap'
export const sourceNames = { tmdb: 'TMDB', wmdb: 'WMDB', steam: 'Steam 商店', igdb: 'IGDB（Pipeworx）', googlebooks: 'Google Books', weread: '微信读书', douban: '豆瓣读书', wumingbooks: '无名图书', ebooksassistant: 'eBooksAssistant', neodb: 'NeoDB', ludoteca: 'Ludoteca', netease: '网易云音乐', qq: 'QQ 音乐', spotify: 'Spotify', amap: '高德地图' } as const
export const filmCatalogKinds = { movie: '电影', tv: '电视剧', anime: '动画' } as const
export const neoDBCategories = { videos: ['movie', 'tv'], literature: ['book'], games: ['game'] } as const satisfies Record<WorkCollection, readonly string[]>

export type CoverAsset = { thumb: string; src: string; width: number | null; height: number | null }
type SourceEntry = {
  id: string
  title: string
  authors: string[]
  date: string
  overview: string
  cover: CoverAsset | null
  genres?: string[]
}
type BookMetadata = { publisher: string; isbn: string }
export type FilmCatalogMetadata = { mediaType: keyof typeof filmCatalogKinds; originalTitle: string; genres: string[]; countries: string[]; languages: string[]; duration: number | null }
export type NeoDBSource = SourceEntry & { provider: 'neodb'; url: string } & (
  | ({ category: 'book' } & BookMetadata)
  | ({ category: 'movie' | 'tv' } & FilmCatalogMetadata)
  | { category: 'game'; platforms: string[] }
)

export type CatalogSource = NeoDBSource | (SourceEntry & (
  { provider: 'weread'; publisher: string; isbn: string; url: string }
  | ({ provider: 'douban' } & BookMetadata)
  | ({ provider: 'wumingbooks' } & BookMetadata)
  | { provider: 'ebooksassistant'; publisher: string; isbn: string; url: string }
  | { provider: 'googlebooks'; publisher: string; isbn: string }
  | { provider: 'steam'; platforms: string[] }
  | { provider: 'igdb'; slug: string; platforms: string[] }
  | { provider: 'ludoteca'; platforms: string[] }
  | ({ provider: 'wmdb' } & FilmCatalogMetadata)
))

export function isFilmCatalogSource(source: CatalogSource | null | undefined): source is Extract<CatalogSource, FilmCatalogMetadata> {
  return Boolean(source && 'mediaType' in source)
}

export const igdbSlugPattern = /^[a-z0-9_-]{1,250}$/
export const igdbCoverPattern = /^https:\/\/images\.igdb\.com\/igdb\/image\/upload\/t_(?:cover_big|original)\/[A-Za-z0-9_-]{1,80}\.jpg$/
export const steamCoverPattern = /^https:\/\/(?:shared\.(?:akamai|fastly)|cdn\.(?:akamai|cloudflare))\.steamstatic\.com\/(?:store_item_assets\/)?steam\/apps\/[1-9][0-9]{0,9}\/(?:[a-f0-9]{40}\/)?[A-Za-z0-9_-]+\.(?:jpe?g|png|webp)(?:\?t=[0-9]{1,14})?$/i
export const wereadLinkPattern = /^https:\/\/weread\.qq\.com\/(?:book-detail|web\/(?:bookDetail|reader)\/[A-Za-z0-9_-]+)(?:\?[A-Za-z0-9._~%=&+-]+)?$/
export const bookIsbnPattern = /^(?:[0-9]{9}[0-9X]|[0-9]{13})$/
export const wumingBooksCoverPattern = /^https:\/\/www\.book345\.com\/covers\/(?:s\/)?(?:[0-9]{9}[0-9X]|[0-9]{13})\.(?:jpe?g|png|webp|avif)$/i
export const ebooksAssistantLinkPattern = /^https:\/\/book\.douban\.com\/subject\/[1-9][0-9]{0,15}\/?$/
export const doubanBookIdPattern = /^[1-9][0-9]{0,15}$/
export const doubanBookCoverPattern = /^https:\/\/img[0-9]+\.doubanio\.com\/view\/subject\/[lsm]\/public\/[A-Za-z0-9_-]+\.(?:jpe?g|png|webp)$/i
export const googleBooksCoverPattern = /^https:\/\/books\.google\.com\/books\/content\?id=[A-Za-z0-9_-]{1,64}&printsec=frontcover&img=1&zoom=[1-6]$/
export const neoDBCoverPattern = /^https:\/\/(?:neodb\.social|eggplant\.place|film\.upstairs\.cn)\/m\/(?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_-]+\.(?:jpe?g|png|webp|avif)$/i
export const ludotecaIdPattern = /^LDT-[1-9][0-9]{0,19}$/
export const ludotecaCoverPattern = /^https:\/\/ludoteca\.dev\/portadas\/[A-Za-z0-9_-]+\.(?:webp|jpe?g|png|avif)$/i
const neoDBItemPattern = /^https:\/\/(?:neodb\.social|eggplant\.place|film\.upstairs\.cn)\/(movie|tv(?:\/season|\/episode)?|book|game)\/([A-Za-z0-9]{1,22})$/

export function neoDBItemUrl(url: unknown, id: string, category: NeoDBSource['category']) {
  if (typeof url !== 'string') return null
  const match = neoDBItemPattern.exec(url)
  if (!match || match[2] !== id) return null
  const itemCategory = match[1].split('/')[0]
  return itemCategory === category ? url : null
}

export function activeFilmProvider(node: { tmdb?: unknown; catalogSource?: { provider?: unknown } | null; filmSourceProvider?: unknown }) {
  const provider = node.catalogSource?.provider
  return (provider === 'wmdb' || provider === 'neodb') && (node.filmSourceProvider !== 'tmdb' || !node.tmdb)
    ? provider : node.tmdb ? 'tmdb' as const : undefined
}

export function sourceEndpoint(provider: SourceProvider | TokenProvider) {
  return provider === 'tmdb' ? '/tmdb' : `/catalog/${provider}`
}

export function isSteamAppId(id: string) {
  return /^[1-9][0-9]{0,9}$/.test(id) && Number(id) <= 4294967295
}

export function catalogSourceUrl(source: CatalogSource): string | null {
  if (source.provider === 'neodb') return neoDBItemUrl(source.url, source.id, source.category)
  if (source.provider === 'weread') return wereadLinkPattern.test(source.url) ? source.url : null
  if (source.provider === 'douban') return doubanBookIdPattern.test(source.id) ? `https://book.douban.com/subject/${source.id}/` : null
  if (source.provider === 'wumingbooks') return bookIsbnPattern.test(source.id) ? `https://www.book345.com/detail/${source.id}` : null
  if (source.provider === 'ebooksassistant') return ebooksAssistantLinkPattern.test(source.url) ? source.url : null
  if (source.provider === 'wmdb') return `https://wmdb.tv/zh/search?${new URLSearchParams({ q: source.title })}`
  if (source.provider === 'igdb') return igdbSlugPattern.test(source.slug) ? `https://www.igdb.com/games/${source.slug}` : null
  if (source.provider === 'googlebooks') return `https://books.google.com/books?id=${source.id}`
  if (source.provider === 'ludoteca') return ludotecaIdPattern.test(source.id) ? `https://ludoteca.dev/id/${source.id}` : null
  return isSteamAppId(source.id) ? `https://store.steampowered.com/app/${source.id}/` : null
}
