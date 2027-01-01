/** 读取站主的收藏索引，由各发布模块按可见资源生成初始收藏。 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { isResourceFavorites, type ResourceFavorites } from '../src/lib/resource-favorites.ts'

export const resourceFavoritesFile = (root: string) => path.join(root, 'data', 'resource-favorites.json')

export function readResourceFavorites(root: string): ResourceFavorites {
  const file = resourceFavoritesFile(root)
  if (!existsSync(file)) return {}
  const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!isResourceFavorites(data)) throw new Error('收藏记录格式不正确')
  return data
}
