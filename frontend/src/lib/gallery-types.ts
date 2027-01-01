/** 观看端图库与相册的数据约定，从文件名或拍摄时间显示日期。 */

export const photoStorageAlbum = 'album'
export const photoYearRange = { min: 1900, max: 9999 } as const

export type GalleryPhoto = {
  id: string
  name: string
  thumb: string
  thumbWidth: number
  src: string
  original: string | null
  width: number
  height: number
  date: string | null
  tags: string[]
  customMarkdown?: string
}

export type GalleryPhotoDetails = Pick<GalleryPhoto, 'name' | 'date' | 'tags' | 'customMarkdown'>

export type GalleryAlbum = {
  id: string
  title: string
  content?: string
  count: number
  items: string[]
  itemOrder?: string[]
  coverPhotoId: string | null
  coverName?: string
  coverItemId?: string
  coverImage?: string
  coverPreview?: string
  coverPosition?: import('./resource-categories.ts').CoverPosition
  locked?: true
  tagCategories?: import('./tag-categories.ts').TagCategory[]
}

export type GalleryData = {
  albums: GalleryAlbum[]
  photos: GalleryPhoto[]
  favoriteIds?: string[]
  customPhotoOrder?: true
  cloudOrderVersion?: string
  tagCategories?: import('./tag-categories.ts').TagCategory[]
}

function validPhotoYear(year: number) {
  return year >= photoYearRange.min && year <= photoYearRange.max
}

export function galleryPhotoDate(name: unknown, createdAt: unknown): string | null {
  const match = String(name || '').match(/(?:^|_)(\d{4})(\d{2})(\d{2})(?:_|-)/)
  if (match && validPhotoYear(Number(match[1]))) {
    const value = `${match[1]}-${match[2]}-${match[3]}`
    const parsed = new Date(`${value}T00:00:00Z`)
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value) return value
  }
  if (typeof createdAt === 'number' && createdAt !== 0) {
    const parsed = new Date(createdAt * 1000)
    if (validPhotoYear(parsed.getUTCFullYear())) return parsed.toISOString().slice(0, 10)
  }
  return null
}

export function comparePhotoDates(a: GalleryPhoto, b: GalleryPhoto, oldestFirst = false) {
  if (!a.date) return b.date ? 1 : 0
  if (!b.date) return -1
  return oldestFirst ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date)
}
