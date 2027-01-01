/** 将图库文件名转换成展示名称，供照片卡片和详情共用。 */

import { galleryPhotoDate } from './gallery-types.ts'

export const photoDisplayName = (name: string) => name.replace(/_[a-f\d]{32}(?=\.[^.]+$|$)/i, '')

export function photoNameParts(name: string) {
  const display = photoDisplayName(name)
  const dot = display.lastIndexOf('.')
  return dot > 0 ? { stem: display.slice(0, dot), extension: display.slice(dot) } : { stem: display, extension: '' }
}

export function validPhotoNameStem(stem: string) {
  return /^\d{8}_(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(stem) && galleryPhotoDate(stem, null) !== null
}
